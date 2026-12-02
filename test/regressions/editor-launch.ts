import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { WebSocket } from 'ws';
import { alive } from '../../src/alive.js';
import { editorLogPath } from '../../src/editor-log.js';
import { editorOpenOptionsOf, editorRestartTimeoutMs, openTheEditor } from '../../src/editor-open.js';
import { greetingFaults, withoutTrailingSeparator } from '../../src/godot-bridge.js';
import { runImport } from '../../src/headless.js';
import { EDITOR_ANSWERS } from '../../src/headless-operations.js';
import { idleClosed, idleSettled, portsIn } from '../../src/idle-close.js';
import { freePort } from '../../src/ports.js';
import { VERSION_MARKER } from '../../src/project-scan.js';
import { noteRestartBegun, restartNotePath } from '../../src/restart-note.js';
import { currentRunner, runLine } from '../../src/runner.js';
import { SERVER_VERSION } from '../../src/server-version.js';
import { installAddons, shippedEditorDigest, shippedRuntimeDigest } from '../../src/setup.js';
import { spawnHidden } from '../../src/spawn.js';
import { opTakes, TOOL_SPECS, toolSpec } from '../../src/tool-definitions.js';
import { endEnginesUnder } from '../support/engines.js';
import { greeting } from '../support/greeting.js';
import { asArray, asNumber, get, text } from '../support/json.js';
import type { JsonRpcMessage } from '../support/json-rpc.js';
import { isRecord, parseTextContent, textOf } from '../support/json-rpc.js';
import { runnerPrefix } from '../support/regression/class-lists.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { standInEngine } from '../support/regression/playing-editor.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { writeTree } from '../support/regression/scene-trees.js';
import { withStdioServer } from '../support/regression/stdio-server.js';
import { delay } from '../support/regression/waiting.js';
import { listenOnAReservedPort, reservePort, ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

/**
 * How long a server gets to end after its stdin closes before this calls it a hang.
 *
 * Long enough that what fails is a shutdown that never finishes rather than one that took a
 * moment longer than expected on a loaded runner.
 */
const SHUTDOWN_LIMIT_MS = 15_000;

/**
 * An editor a server opened is restarted by starting it again. One opened by hand restarts itself.
 *
 * Godot consumes the arguments an editor was started with and hands none of them back, so an editor
 * that restarts itself comes up without the ports it was moved to. That was answered by writing
 * those ports into Godot's editor settings, and there is one of those per engine version per
 * machine: a port chosen for one project became the number every other project's editor came up on,
 * and an editor opened by hand for something else inherited it and collided with the one it was
 * moved away from. Reported by another session, whose editor for one project was attached to a
 * server for another.
 *
 * Driven on the wire, because which of the two an editor gets is the whole of the fix: the fake
 * editor says whether a server opened it, and which way the server went is read off what it did
 * next. The engine is pointed at nothing on purpose. Starting an editor again needs one and looks
 * it up first, so an editor a server opened stops there and says so, which is the answer no editor
 * restarting itself could ever produce. And nothing here puts a real editor on anybody's desk.
 */
export async function testAnEditorAServerOpenedIsStartedAgain(): Promise<void> {
  for (const opened of [true, false]) {
    await restartAnEditorOpenedByAServerOrNot(opened);
  }
}

/** Restarts a fake editor that says whether a server opened it, and holds which way the server went. */
async function restartAnEditorOpenedByAServerOrNot(opened: boolean): Promise<void> {
  const port = await reservePort();
  const server = new ServerProcess({
    env: {
      GDHARNESS_BRIDGE_PORT: String(port),
      GODOT_PATH: join(tmpdir(), 'gdharness-no-such-engine'),
    },
  });
  let editor: WebSocket | null = null;
  try {
    await server.initialize('regression-test');
    const opening = new WebSocket(`ws://127.0.0.1:${port}/godot`);
    editor = opening;
    await new Promise<void>((settle, reject) => {
      opening.once('open', () => {
        settle();
      });
      opening.once('error', reject);
    });

    const asked: string[] = [];
    opening.on('message', (data: Buffer) => {
      const message: unknown = JSON.parse(data.toString('utf8'));
      const tool = get(message, 'tool');
      if (get(message, 'type') === 'tool_invoke' && typeof tool === 'string') {
        asked.push(tool);
      }
    });
    opening.send(JSON.stringify(greeting(process.cwd(), { opened_by_a_server: opened, hidden: false })));

    const greeted = await readTheGreetingOfTheFakeEditor(server);
    assert.ok(greeted, 'the server should read the greeting the editor sent');
    assert.equal(greeted['openedByAServer'], opened, 'and take the editor at its word about it');

    // An editor restarting itself comes back as it was, so hidden cannot be honoured there. It
    // was accepted and the window came back.
    if (!opened) {
      await assertAHiddenRestartOfAnEditorOpenedByHandIsRefused(server, asked);
    }

    const restart = server
      .request('tools/call', { name: 'editor_launch', arguments: { op: 'restart' } }, 20_000)
      .catch(() => null);

    if (opened) {
      assert.match(
        textOf(await restart) ?? '',
        /GODOT_PATH is set to .*gdharness-no-such-engine, which does not exist/,
        'an editor a server opened is started again, so it is the engine that stops it, and the refusal names the path this fixture set',
      );
      assert.equal(asked.includes('restart_editor'), false, 'and it is never asked to restart itself');
      return;
    }

    // The other way round waits for an editor to come back, which no fixture editor does, so the
    // answer is never awaited: what was asked for has already gone down the socket.
    let sent = false;
    for (let waited = 0; waited < 10_000 && !sent; waited += 100) {
      await delay(100);
      sent = asked.includes('restart_editor');
    }
    assert.ok(sent, 'an editor opened by hand is asked to restart itself');
    assert.equal(asked.includes('quit_editor'), false, 'and is never asked to go');
  } finally {
    editor?.terminate();
    await server.stop();
  }
}

/**
 * The editor's status once the server has read its greeting, or null when it never has.
 *
 * The greeting goes over the socket and the call over stdio, so the server can answer the
 * call before it has read the greeting: an editor it has not been told about is one it
 * restarts the other way, and this fixture then asserts the wrong half. Asked rather than
 * assumed, which is also what says the flag travelled.
 */
async function readTheGreetingOfTheFakeEditor(
  server: ServerProcess,
): Promise<Record<string, unknown> | null> {
  for (let waited = 0; waited < 10_000; waited += 100) {
    const status = parseTextContent(
      await server.request('tools/call', { name: 'editor_status', arguments: {} }, 20_000),
    );
    const said = isRecord(status) ? status['editor'] : null;
    if (isRecord(said) && typeof said['projectPath'] === 'string') {
      return said;
    }
    await delay(100);
  }
  return null;
}

/** A restart asked to come back hidden is refused for an editor opened by hand, and the editor is asked nothing. */
async function assertAHiddenRestartOfAnEditorOpenedByHandIsRefused(
  server: ServerProcess,
  asked: readonly string[],
): Promise<void> {
  // A restart that goes ahead waits for the editor to come back, which this one never does,
  // so the wait is cut short and read as no answer rather than left to fail as a timeout.
  const hidden =
    textOf(
      await server
        .request('tools/call', { name: 'editor_launch', arguments: { op: 'restart', hidden: true } }, 5_000)
        .catch(() => null),
    ) ?? 'no answer: the restart went ahead';
  assert.match(
    hidden,
    /opened by hand, and restarts itself as it was, so it cannot come back hidden/,
    hidden,
  );
  assert.equal(asked.includes('restart_editor'), false, 'and the editor was asked nothing');
}

/** What a restart of a stand-in editor came to: what it answered, what it was asked and what it reported. */
interface RestartOfAStandIn {
  readonly answer: string;
  readonly asked: readonly string[];
  readonly status: Record<string, unknown>;
}

/**
 * Restarts a stand-in editor that greets with [param saying], with the call's [param args], and
 * reports the answer, what the editor was asked and what editor_status said of it first.
 *
 * The engine is pointed at nothing, so an editor a server opened stops there and says so. A restart
 * that goes ahead on an editor opened elsewhere waits for a comeback no stand-in makes, so it is
 * read as soon as `restart_editor` has gone down the socket and the answer is then "no answer".
 */
async function restartAStandIn(
  saying: Record<string, unknown>,
  args: Record<string, unknown>,
): Promise<RestartOfAStandIn> {
  const port = await reservePort();
  const server = new ServerProcess({
    env: {
      GDHARNESS_BRIDGE_PORT: String(port),
      GODOT_PATH: join(tmpdir(), 'gdharness-no-such-engine'),
    },
  });
  let editor: WebSocket | null = null;
  try {
    await server.initialize('regression-test');
    const opening = new WebSocket(`ws://127.0.0.1:${port}/godot`);
    editor = opening;
    await new Promise<void>((settle, reject) => {
      opening.once('open', () => {
        settle();
      });
      opening.once('error', reject);
    });
    const asked: string[] = [];
    opening.on('message', (data: Buffer) => {
      const message: unknown = JSON.parse(data.toString('utf8'));
      const tool = get(message, 'tool');
      if (get(message, 'type') === 'tool_invoke' && typeof tool === 'string') {
        asked.push(tool);
      }
    });
    opening.send(JSON.stringify(greeting(process.cwd(), saying)));
    const status = await readTheGreetingOfTheFakeEditor(server);
    assert.ok(status, 'the server should read the greeting the editor sent');

    const replied: { text: string | null } = { text: null };
    server
      .request('tools/call', { name: 'editor_launch', arguments: { op: 'restart', ...args } }, 20_000)
      .then((reply) => {
        replied.text = textOf(reply) ?? '';
      })
      .catch(() => null);
    for (
      let waited = 0;
      waited < 10_000 && replied.text === null && !asked.includes('restart_editor');
      waited += 100
    ) {
      await delay(100);
    }
    return { answer: replied.text ?? 'no answer: the restart went ahead', asked, status };
  } finally {
    editor?.terminate();
    await server.stop();
  }
}

/** An editor opened by hand with no window is not asked to restart itself, so no window arrives on the desktop. */
export async function testAnEditorWithNoWindowIsNotRestartedIntoOne(): Promise<void> {
  const { answer, asked, status } = await restartAStandIn({ hidden: true }, {});
  assert.match(answer, /runs headless or hidden and was not opened by this server/, answer);
  assert.match(answer, /would put one on the desktop/, answer);
  assert.match(answer, /editor_launch close/, 'the steps that work are named');
  assert.match(answer, /editor_launch open with hidden: true/, answer);
  assert.equal(asked.includes('restart_editor'), false, 'and the editor was asked nothing');
  assert.equal(status['connected'], true, 'and it is left connected');
}

/** The refusal of hidden: true for an editor with no window says what the restart would really do. */
export async function testAHiddenRestartOfAnEditorWithNoWindowIsRefusedTruly(): Promise<void> {
  const { answer, asked } = await restartAStandIn({ hidden: true }, { hidden: true });
  assert.match(answer, /restarts itself with a window, so it cannot come back hidden/, answer);
  assert.doesNotMatch(answer, /as it was|opened by hand/, 'a window is not how it was');
  assert.equal(asked.includes('restart_editor'), false, 'and the editor was asked nothing');
}

/** A caller that asks for a window gets the self-restart on an editor that had none. */
export async function testAnEditorWithNoWindowRestartsWhenAWindowIsAskedFor(): Promise<void> {
  const { asked, answer } = await restartAStandIn({ hidden: true }, { hidden: false });
  assert.ok(asked.includes('restart_editor'), `the editor is asked to restart itself: ${answer}`);
}

/** An editor opened by hand with a window restarts itself with no argument, and is refused hidden: true. */
export async function testAnEditorOpenedByHandWithAWindowRestartsAsItWas(): Promise<void> {
  const plain = await restartAStandIn({ hidden: false }, {});
  assert.ok(plain.asked.includes('restart_editor'), `asked to restart itself: ${plain.answer}`);
  const wanting = await restartAStandIn({ hidden: false }, { hidden: true });
  assert.match(wanting.answer, /opened by hand, and restarts itself as it was/, wanting.answer);
  assert.equal(wanting.asked.includes('restart_editor'), false);
}

/** An editor a server opened is started again by the server, whether or not it has a window. */
export async function testAnEditorAServerOpenedIsNotJudgedByItsWindow(): Promise<void> {
  for (const hidden of [true, false]) {
    const { answer, asked } = await restartAStandIn({ hidden, opened_by_a_server: true }, {});
    assert.match(answer, /GODOT_PATH is set to .*gdharness-no-such-engine/, answer);
    assert.equal(
      asked.includes('restart_editor'),
      false,
      `hidden ${String(hidden)}: never asked to restart itself`,
    );
  }
}

/**
 * An editor another editor started, of one on a server's hidden desktop, is not restarted into a
 * window either. Godot's restart forwards neither `--headless` nor the marker after `--`, but the new
 * editor inherits the environment and the desktop, so the addon reads it as hidden through
 * `GDHARNESS_DESKTOP`, which a real window would need to see.
 */
export async function testAnEditorStartedByAHiddenEditorIsHiddenToo(): Promise<void> {
  const { answer, asked } = await restartAStandIn({ hidden: true, started_by_an_editor: true }, {});
  assert.match(answer, /runs headless or hidden and was not opened by this server/, answer);
  assert.equal(asked.includes('restart_editor'), false, 'and the editor was asked nothing');
}

/** Whether a restart is refused follows the hidden editor_status reports, and no other reading. */
export async function testARestartFollowsTheHiddenEditorStatusReports(): Promise<void> {
  for (const hidden of [true, false]) {
    const { status, asked } = await restartAStandIn({ hidden }, {});
    assert.equal(status['hidden'], hidden, JSON.stringify(status));
    assert.equal(asked.includes('restart_editor'), !hidden, `hidden ${String(hidden)}`);
  }
}

/** An editor opened elsewhere that never said whether it has a window is not restarted on a guess. */
export async function testAnEditorThatNeverSaidItHasNoWindowIsNotRestarted(): Promise<void> {
  const unsaid = await restartAStandIn({ hidden: undefined }, {});
  assert.match(unsaid.answer, /did not say whether it has a window/, unsaid.answer);
  assert.equal(unsaid.asked.includes('restart_editor'), false, 'it was asked nothing');
  const accepted = await restartAStandIn({ hidden: undefined }, { hidden: false });
  assert.ok(accepted.asked.includes('restart_editor'), 'and hidden: false accepts a window');
}

/** The editor_launch reference says what a restart of an editor opened elsewhere does. */
export function testTheLaunchDescriptionSaysWhatARestartOfAnotherEditorDoes(): void {
  assert.match(
    toolSpec('editor_launch')?.answer ?? '',
    /One opened by hand restarts itself and comes back with a window, so one with no window is refused unless hidden: false accepts one\./,
  );
}

/**
 * A call made while an editor is still arriving waits for it to settle and is then served.
 *
 * An editor is arriving from its socket opening until it has greeted and, when nobody's server
 * opened it, until its command line has been read. On the macOS editor leg a test editor read as
 * connected in that span had its first call refused as not connected. Here a fake editor opens the
 * socket, is read as arriving, is asked for a scene while it has not greeted, and greets without a
 * server's mark half a second later: the call reaches it only
 * after the greeting and the lookup, and answers with what the editor said.
 */
export async function testACallWaitsForAnArrivingEditor(): Promise<void> {
  const port = await reservePort();
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-arriving-'));
  writeFileSync(
    join(project, 'project.godot'),
    'config_version=5\n\n[application]\n\nconfig/name="Arriving"\n',
  );
  writeFileSync(join(project, 'main.tscn'), '[gd_scene format=3]\n\n[node name="Main" type="Node"]\n');
  const server = new ServerProcess({
    env: { GDHARNESS_BRIDGE_PORT: String(port), GODOT_PATH: join(tmpdir(), 'gdharness-no-such-engine') },
  });
  let editor: WebSocket | null = null;
  try {
    await server.initialize('regression-test');
    const socket = new WebSocket(`ws://127.0.0.1:${port}/godot`);
    editor = socket;
    await new Promise<void>((settle, reject) => {
      socket.once('open', () => {
        settle();
      });
      socket.once('error', reject);
    });
    // Held in an object, since the asking side sets it from inside a handler.
    const times: { asked: number | null } = { asked: null };
    socket.on('message', (data: Buffer) => {
      const message: unknown = JSON.parse(data.toString('utf8'));
      if (get(message, 'type') === 'tool_invoke' && get(message, 'tool') === 'list_scene_nodes') {
        times.asked = Date.now();
        socket.send(
          JSON.stringify({
            type: 'tool_result',
            id: get(message, 'id'),
            success: true,
            result: { nodes: ['Main'] },
          }),
        );
      }
    });
    let arriving: unknown = null;
    for (let waited = 0; waited < 10_000 && arriving === null; waited += 100) {
      const now = get(
        parseTextContent(await server.request('tools/call', { name: 'editor_status', arguments: {} })),
        'editor',
      );
      if (get(now, 'identifying') === true) {
        arriving = now;
      } else {
        await delay(100);
      }
    }
    assert.equal(
      get(arriving, 'connected'),
      false,
      `the socket is arriving, and not connected, before its greeting: ${JSON.stringify(arriving)}`,
    );
    const asked = server.request(
      'tools/call',
      { name: 'scene_tree', arguments: { projectPath: project, scenePath: 'res://main.tscn' } },
      30_000,
    );
    await delay(500);
    const greetedAt = Date.now();
    socket.send(
      // This process's pid, whose command line names no one-shot option, so the lookup takes it as
      // an editor. It is not a server's, so the lookup happens.
      JSON.stringify(greeting(project)),
    );
    const answered = textOf(await asked) ?? '';
    assert.match(answered, /Main/, `the call is served once the editor has settled: ${answered}`);
    assert.ok(
      times.asked !== null && times.asked >= greetedAt,
      `and reached the editor only after it greeted: asked at ${String(times.asked)}, greeted at ${greetedAt}`,
    );
    assert.match(server.stderr, /Godot editor identified: pid \d+/, 'after it had been looked up');
  } finally {
    editor?.terminate();
    await server.stop();
    rmSync(project, { recursive: true, force: true });
  }
}

/**
 * An editor refusing a class_name that a script declares and the class cache lacks is answered with
 * why. The editor knows a class_name from its last scan, which is what it wrote to the cache, so it
 * calls a class in a script written since then no class at all. The stand-in refuses both creates in
 * those words. Only the declared class gets the note naming the rescan.
 */
export async function testAnEditorRefusingAnUncachedClassSaysWhy(): Promise<void> {
  const port = await reservePort();
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-uncached-create-'));
  writeFileSync(
    join(project, 'project.godot'),
    'config_version=5\n\n[application]\n\nconfig/name="Uncached"\n',
  );
  mkdirSync(join(project, '.godot'));
  writeFileSync(join(project, '.godot', 'global_script_class_cache.cfg'), 'list=[]\n');
  writeFileSync(join(project, 'lamp_note.gd'), 'class_name LampNote\nextends Resource\n');
  const server = new ServerProcess({
    env: { GDHARNESS_BRIDGE_PORT: String(port), GODOT_PATH: join(tmpdir(), 'gdharness-no-such-engine') },
  });
  let editor: WebSocket | null = null;
  try {
    await server.initialize('regression-test');
    const socket = new WebSocket(`ws://127.0.0.1:${port}/godot`);
    editor = socket;
    await new Promise<void>((settle, reject) => {
      socket.once('open', () => {
        settle();
      });
      socket.once('error', reject);
    });
    const asked: string[] = [];
    socket.on('message', (data: Buffer) => {
      const message: unknown = JSON.parse(data.toString('utf8'));
      if (get(message, 'type') === 'tool_invoke' && get(message, 'tool') === 'create_resource') {
        const type = text(get(message, 'args', 'resourceType'));
        asked.push(type);
        socket.send(
          JSON.stringify({
            type: 'tool_result',
            id: get(message, 'id'),
            success: false,
            error: `${type} is neither an engine class nor a class_name in the project's class list.`,
          }),
        );
      }
    });
    socket.send(JSON.stringify(greeting(project)));
    for (let waited = 0; waited < 10_000; waited += 100) {
      const now = get(
        parseTextContent(await server.request('tools/call', { name: 'editor_status', arguments: {} })),
        'editor',
      );
      if (get(now, 'connected') === true) {
        break;
      }
      await delay(100);
    }
    const create = async (resourceType: string): Promise<string> =>
      textOf(
        await server.request(
          'tools/call',
          {
            name: 'resource_edit',
            arguments: { projectPath: project, op: 'create', resourcePath: 'made.tres', resourceType },
          },
          30_000,
        ),
      ) ?? '';
    const declared = await create('LampNote');
    assert.match(
      declared,
      /: LampNote is neither an engine class nor a class_name in the project's class list\./,
      declared,
    );
    assert.match(
      declared,
      /LampNote is declared in this project and missing from \.godot\/global_script_class_cache\.cfg, so a game launched now would not resolve it either\. Try editor_rescan first/,
      declared,
    );
    const undeclared = await create('Statz');
    assert.match(
      undeclared,
      /: Statz is neither an engine class nor a class_name in the project's class list\.$/,
      undeclared,
    );
    assert.deepEqual(asked, ['LampNote', 'Statz'], 'both creates reached the editor');
  } finally {
    editor?.terminate();
    await server.stop();
    rmSync(project, { recursive: true, force: true });
  }
}

/**
 * editor_status counts the requests calls are waiting on the editor for, not its own questions. It
 * asks what the editor is playing and scanning with a one-second wait, and an editor busy importing
 * answers later than that, so the questions are still out when it answers and when the next status
 * call counts. Counting them reported an idle editor with two requests pending, which a downstream
 * session took for two calls stuck in an editor that was importing. The fake editor takes 1.5s
 * over every answer, and holds one scene_tree call open to be the request that is pending.
 */
export async function testEditorStatusCountsOnlyOtherCallsInFlight(): Promise<void> {
  const port = await reservePort();
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-in-flight-'));
  writeFileSync(
    join(project, 'project.godot'),
    'config_version=5\n\n[application]\n\nconfig/name="InFlight"\n',
  );
  writeFileSync(join(project, 'main.tscn'), '[gd_scene format=3]\n\n[node name="Main" type="Node"]\n');
  const server = new ServerProcess({
    env: { GDHARNESS_BRIDGE_PORT: String(port), GODOT_PATH: join(tmpdir(), 'gdharness-no-such-engine') },
  });
  let editor: WebSocket | null = null;
  try {
    await server.initialize('regression-test');
    const socket = new WebSocket(`ws://127.0.0.1:${port}/godot`);
    editor = socket;
    await new Promise<void>((settle, reject) => {
      socket.once('open', () => {
        settle();
      });
      socket.once('error', reject);
    });
    const held: { id: string | null } = { id: null };
    socket.on('message', (data: Buffer) => {
      const message: unknown = JSON.parse(data.toString('utf8'));
      const id = get(message, 'id');
      if (get(message, 'type') !== 'tool_invoke' || typeof id !== 'string') {
        return;
      }
      if (get(message, 'tool') === 'list_scene_nodes') {
        held.id = id;
        return;
      }
      setTimeout(() => {
        socket.send(JSON.stringify({ type: 'tool_result', id, success: true, result: { ok: true } }));
      }, 1500);
    });
    socket.send(JSON.stringify(greeting(project)));
    const status = async (): Promise<unknown> =>
      parseTextContent(await server.request('tools/call', { name: 'editor_status', arguments: {} }, 20_000));
    let idle: unknown = null;
    for (let waited = 0; waited < 10_000; waited += 100) {
      idle = await status();
      if (typeof get(idle, 'editor', 'projectPath') === 'string') {
        break;
      }
      await delay(100);
    }
    assert.equal(
      typeof get(idle, 'editor', 'projectPath'),
      'string',
      'the fake editor should have been greeted',
    );
    // Asked straight after the one before, whose questions are still out.
    idle = await status();
    assert.deepEqual(
      { pending: get(idle, 'editor', 'pendingRequests'), tools: get(idle, 'editor', 'pendingRequestTools') },
      { pending: 0, tools: undefined },
      `an idle editor has nothing pending, whatever the status calls asked: ${JSON.stringify(get(idle, 'editor'))}`,
    );

    const asked = server.request(
      'tools/call',
      { name: 'scene_tree', arguments: { projectPath: project, scenePath: 'res://main.tscn' } },
      30_000,
    );
    for (let waited = 0; waited < 10_000 && held.id === null; waited += 50) {
      await delay(50);
    }
    assert.ok(held.id !== null, 'scene_tree should have reached the editor');
    const busy = await status();
    assert.equal(get(busy, 'editor', 'pendingRequests'), 1, JSON.stringify(get(busy, 'editor')));
    const tools = asArray(get(busy, 'editor', 'pendingRequestTools'));
    assert.deepEqual(
      tools.map((entry) => get(entry, 'tool')),
      ['list_scene_nodes'],
      `the one pending is the call that is waiting, named: ${JSON.stringify(tools)}`,
    );
    const waitedMs = get(tools[0], 'forMs');
    // At least the second the status call waited on its own questions.
    assert.ok(
      typeof waitedMs === 'number' && waitedMs >= 900,
      `with how long it has waited: ${String(waitedMs)}`,
    );

    socket.send(
      JSON.stringify({ type: 'tool_result', id: held.id, success: true, result: { nodes: ['Main'] } }),
    );
    const read = parseTextContent(await asked);
    assert.deepEqual(
      { nodes: get(read, 'nodes'), readBy: get(read, 'readBy') },
      { nodes: ['Main'], readBy: 'the editor' },
      `the held call is answered once the editor answers it, naming the editor as the reader: ${JSON.stringify(read)}`,
    );
    const after = await status();
    assert.equal(get(after, 'editor', 'pendingRequests'), 0, JSON.stringify(get(after, 'editor')));
    // A write through the editor names it too, as a headless write names its engine.
    const written = parseTextContent(
      await server.request(
        'tools/call',
        {
          name: 'scene_node',
          arguments: { projectPath: project, scenePath: 'res://main.tscn', op: 'delete', nodePath: 'Gone' },
        },
        30_000,
      ),
    );
    assert.deepEqual(
      { ok: get(written, 'ok'), writtenBy: get(written, 'writtenBy') },
      { ok: true, writtenBy: 'the editor' },
      JSON.stringify(written),
    );
  } finally {
    editor?.terminate();
    await server.stop();
    rmSync(project, { recursive: true, force: true });
  }
}

/**
 * An editor_status asked while an editor arrives describes one moment.
 *
 * The editor's play and scan were asked beside the slow questions about the process table, and
 * the connection was read after those. An editor that finished arriving in between was answered as
 * connected with `scan: null` and nothing asked of it, which a probe read as the editor having no
 * open scenes to report. The stand-in greets as the call is sent, and every attempt where the server
 * says the editor connected during the call must carry the editor's answers.
 */
export async function testAStatusDuringArrivalIsOfOneMoment(): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-status-arrival-'));
  writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
  // The state needs the greeting's read of the process table, which identifies the editor, to end
  // while the call's own read is under way. Both start a moment apart and take about as long, so
  // on POSIX the first read once armed is held until a later one ends. Windows lists through its
  // own query, which is slow enough there that the race is met within the tries.
  const held = process.platform === 'win32' ? null : join(project, 'ps-held');
  const shimCalls = (): string => callsOfThePsShim(held);
  if (held !== null) {
    writeThePsShimThatHoldsTheFirstRead(held);
  }
  const port = await reservePort();
  const server = new ServerProcess({
    env: {
      GDHARNESS_BRIDGE_PORT: String(port),
      GDHARNESS_PROJECT: project,
      GDHARNESS_DEBUG: '1',
      GODOT_PATH: join(tmpdir(), 'gdharness-no-such-engine'),
      ...(held === null ? {} : { PATH: `${held}${delimiter}${process.env['PATH'] ?? ''}` }),
    },
  });
  const marker = 'editor_status: the editor connected during the call';
  const marked = (): number => server.stderr.split(marker).length - 1;
  // The language server's port accepts and the debug adapter's does not, so each reading is one
  // that was taken rather than one left at a default.
  const languageServer = createServer();
  const lspPort = await new Promise<number>((settle) => {
    languageServer.listen(0, '127.0.0.1', () => {
      const address = languageServer.address();
      settle(typeof address === 'object' && address !== null ? address.port : 0);
    });
  });
  const dapPort = await reservePort();
  let met = 0;
  let attempts = 0;
  const began = Date.now();
  const phases: string[] = [];
  const mark = (what: string): void => {
    phases.push(`${String(Date.now() - began)}ms ${what}`);
  };
  // Twice on Linux this ran until the runner cut it off, which says nothing of where it stood.
  const watchdog = setTimeout(() => {
    console.error(
      `testAStatusDuringArrivalIsOfOneMoment is still running. Its phases:\n${phases.join('\n')}\nThe shim was called as:\n${shimCalls()}\n${server.stderr.slice(-4000)}`,
    );
  }, 120_000);
  watchdog.unref();
  try {
    await server.initialize('regression-test');
    mark('initialised');
    // One try where the first read is held, since a held read meets the state on its first try or
    // says why it did not. Twenty tries of a hold that never took ran past a part's whole budget.
    const arrival: StatusArrival = { project, port, held, server, lspPort, dapPort, mark, marked, shimCalls };
    for (; attempts < (held === null ? 20 : 1) && met === 0; attempts += 1) {
      if (await attemptAStatusDuringArrival(arrival, attempts)) {
        met += 1;
      }
    }
    // The state is a race between the greeting and the process table, so it is tried until met. A
    // platform that never meets it in twenty tries says so rather than passing on the attempts.
    assert.ok(
      met > 0,
      `the editor never connected during a status call in ${String(attempts)} tries. The shim was called as:\n${shimCalls()}\n${server.stderr}`,
    );
    if (held !== null) {
      assert.equal(attempts, 1, 'with the first read held, the first try meets the state');
    }
  } finally {
    clearTimeout(watchdog);
    await server.stop();
    languageServer.close();
    rmSync(project, { recursive: true, force: true });
  }
}

/** What the `ps` shim logged, or (none) when there is no shim or nothing called it. */
function callsOfThePsShim(held: string | null): string {
  const calls = held === null ? '' : join(held, 'calls');
  return calls !== '' && existsSync(calls) ? readFileSync(calls, 'utf8') : '(none)';
}

/** A `ps` that holds back the first read made once it is armed until a later one has ended. */
function writeThePsShimThatHoldsTheFirstRead(held: string): void {
  mkdirSync(held);
  writeTree(held, {
    ps: [
      '#!/bin/sh',
      `held='${held}'`,
      'echo "$$ armed=$([ -f "$held/armed" ] && echo yes || echo no) $*" >> "$held/calls"',
      'if [ -f "$held/armed" ] && mkdir "$held/first" 2>/dev/null; then',
      '  until [ -f "$held/released" ]; do sleep 0.01; done',
      '  sleep 0.2',
      '  exec /bin/ps "$@"',
      'fi',
      '/bin/ps "$@"',
      'said=$?',
      '[ -f "$held/armed" ] && touch "$held/released"',
      'exit $said',
      '',
    ].join('\n'),
  });
  chmodSync(join(held, 'ps'), 0o755);
}

/** What the attempts of the status-during-arrival case share. */
interface StatusArrival {
  readonly project: string;
  readonly port: number;
  readonly held: string | null;
  readonly server: ServerProcess;
  readonly lspPort: number;
  readonly dapPort: number;
  readonly mark: (what: string) => void;
  readonly marked: () => number;
  readonly shimCalls: () => string;
}

/** A fake editor that answers the server's scan and play questions with fixed readings. */
async function dialAsAnEditorThatAnswersStatus(port: number): Promise<WebSocket> {
  const socket = new WebSocket(`ws://127.0.0.1:${port}/godot`);
  await new Promise<void>((settle, reject) => {
    socket.once('open', () => {
      settle();
    });
    socket.once('error', reject);
  });
  socket.on('message', (raw: Buffer) => {
    const message: unknown = JSON.parse(String(raw));
    if (!isRecord(message) || message['type'] !== 'tool_invoke') {
      return;
    }
    const result =
      message['tool'] === 'scan_status'
        ? {
            ok: true,
            openScenes: ['res://shown.tscn'],
            editedScene: 'res://shown.tscn',
            unsavedScenes: [],
            scanning: false,
            importing: false,
            sinceScanFinishedMs: 5,
          }
        : message['tool'] === 'playing_status'
          ? { ok: true, playing: false, scenePath: '', debugPort: 0 }
          : { ok: true };
    socket.send(JSON.stringify({ type: 'tool_result', id: message['id'], success: true, result }));
  });
  return socket;
}

/** Waits until the shim's first read is held, which says whether the hold took. */
async function waitForTheFirstReadToBeHeld(held: string): Promise<boolean> {
  const first = join(held, 'first');
  for (let waited = 0; !existsSync(first) && waited < 10_000; waited += 10) {
    await delay(10);
  }
  return existsSync(first);
}

/** Polls the status until the editor reads as gone and no longer identifying. */
async function waitForTheEditorToReadAsGone(server: ServerProcess): Promise<void> {
  // By the clock rather than by the delays, which leave out the status calls between them.
  for (const until = Date.now() + 5000; Date.now() < until; ) {
    const now = get(
      parseTextContent(await server.request('tools/call', { name: 'editor_status', arguments: {} })),
      'editor',
    );
    if (get(now, 'connected') === false && get(now, 'identifying') !== true) {
      break;
    }
    await delay(50);
  }
}

/** One try of the status-during-arrival race. Answers whether the server met the state, having held what it answered. */
async function attemptAStatusDuringArrival(arrival: StatusArrival, attempts: number): Promise<boolean> {
  const { project, port, held, server, lspPort, dapPort, mark, marked, shimCalls } = arrival;
  mark(`attempt ${String(attempts + 1)}`);
  const socket = await dialAsAnEditorThatAnswersStatus(port);
  const before = marked();
  if (held !== null) {
    rmSync(join(held, 'first'), { recursive: true, force: true });
    rmSync(join(held, 'released'), { force: true });
    writeFileSync(join(held, 'armed'), '');
  }
  const asking = server.request('tools/call', { name: 'editor_status', arguments: {} });
  const askedAt = Date.now();
  const holding = held !== null && (await waitForTheFirstReadToBeHeld(held));
  const greetedAfter = Date.now() - askedAt;
  mark(holding ? 'first read held, greeting' : 'greeting');
  socket.send(JSON.stringify(greeting(project, { lsp_port: lspPort, dap_port: dapPort })));
  const answer = parseTextContent(await asking);
  mark('status answered');
  const editor = get(answer, 'editor');
  if (held !== null) {
    rmSync(join(held, 'armed'));
    assert.ok(
      holding,
      `the status call ran no ps in ${String(greetedAfter)} ms, so the hold never took. The shim was called as:\n${shimCalls()}\nThe call answered: ${JSON.stringify(answer)}\n${server.stderr}`,
    );
  }
  const met = marked() > before;
  if (met) {
    assert.deepEqual(
      [
        get(editor, 'connected'),
        get(editor, 'scan', 'finishedMsAgo'),
        get(editor, 'openScenes'),
        get(editor, 'lspListening'),
        get(editor, 'dapListening'),
      ],
      [true, 5, ['res://shown.tscn'], true, false],
      `connected during the call, and asked: ${JSON.stringify(editor)}`,
    );
  }
  socket.close();
  await waitForTheEditorToReadAsGone(server);
  mark('closed');
  return met;
}

/**
 * An editor that has connected and not yet greeted is described as that, and nothing is read off it.
 *
 * The socket opens a frame before the greeting, longer on an editor that is importing, and every
 * field the greeting carries is undefined in between. Read in the gap:
 * - the version compared as stale and a healthy editor was sent to a restart
 * - the opener read as "by hand", so a restart asked the editor to restart itself, which brings
 *   back an editor a server opened without its ports
 * - the console was refused as not ours.
 *
 * The fake editor holds its greeting while each is asked, then greets as an editor a server opened
 * while the restart waits.
 */
export async function testAnEditorIsReadOnceItHasSaidWhoItIs(): Promise<void> {
  const port = await reservePort();
  const server = new ServerProcess({
    env: { GDHARNESS_BRIDGE_PORT: String(port), GODOT_PATH: join(tmpdir(), 'gdharness-no-such-engine') },
  });
  let editor: WebSocket | null = null;
  try {
    await server.initialize('regression-test');
    const socket = new WebSocket(`ws://127.0.0.1:${port}/godot`);
    editor = socket;
    await new Promise<void>((settle, reject) => {
      socket.once('open', () => {
        settle();
      });
      socket.once('error', reject);
    });
    const asked: string[] = [];
    socket.on('message', (data: Buffer) => {
      const message: unknown = JSON.parse(data.toString('utf8'));
      const tool = get(message, 'tool');
      if (get(message, 'type') === 'tool_invoke' && typeof tool === 'string') {
        asked.push(tool);
      }
    });
    const call = async (name: string, args: Record<string, unknown>, ms = 20_000): Promise<string> =>
      textOf(await server.request('tools/call', { name, arguments: args }, ms)) ?? '';

    let gap: unknown = null;
    for (let waited = 0; waited < 10_000; waited += 100) {
      const now = get(
        parseTextContent(await server.request('tools/call', { name: 'editor_status', arguments: {} })),
        'editor',
      );
      if (get(now, 'identifying') === true) {
        gap = now;
        break;
      }
      await delay(100);
    }
    assert.ok(gap !== null, 'the socket should be read as arriving before any greeting');
    assert.equal(get(gap, 'connected'), false, `and not as connected: ${JSON.stringify(gap)}`);
    assert.match(text(get(gap, 'greeting')), /has not yet said who it is/, JSON.stringify(gap));
    assert.equal(
      get(gap, 'addonIsStale'),
      undefined,
      `nothing is said about its addon yet: ${JSON.stringify(gap)}`,
    );
    assert.equal(get(gap, 'staleNote'), undefined, JSON.stringify(gap));
    assert.equal(get(gap, 'breakpointsAtRisk'), undefined, JSON.stringify(gap));
    assert.match(
      await call('editor_output', { op: 'editor' }),
      /has opened the bridge and has not yet said who it is/,
      'the console is not refused as another',
    );

    // Asked in the gap, and greeted while it waits: the answer is the path an editor a server opened
    // takes, which stops at the engine here, and the editor is never asked to restart itself.
    // A restart that goes the other way waits for an editor to come back, which this one never
    // does, so the answer is cut short rather than left to fail as a timeout.
    const restart = call('editor_launch', { op: 'restart' }).catch(
      () => 'no answer: it waited for a comeback',
    );
    await delay(500);
    socket.send(JSON.stringify(greeting(process.cwd(), { opened_by_a_server: true })));
    const answered = await restart;
    assert.match(
      answered,
      /GODOT_PATH is set to .*gdharness-no-such-engine, which does not exist/,
      `the restart waited for the greeting and took the server's path: ${answered}`,
    );
    assert.equal(asked.includes('restart_editor'), false, 'and the editor was not asked to restart itself');

    const greeted = get(
      parseTextContent(await server.request('tools/call', { name: 'editor_status', arguments: {} })),
      'editor',
    );
    assert.equal(get(greeted, 'greeting'), undefined, `greeted, the note goes: ${JSON.stringify(greeted)}`);
    assert.equal(get(greeted, 'addonIsStale'), false, `and the addon is judged: ${JSON.stringify(greeted)}`);
  } finally {
    editor?.terminate();
    await server.stop();
  }

  // An editor that never greets holds a restart only as long as the greeting wait, and is refused
  // with what to do rather than restarted on a guess.
  const silentPort = await reservePort();
  const silentServer = new ServerProcess({
    env: {
      GDHARNESS_BRIDGE_PORT: String(silentPort),
      GODOT_PATH: join(tmpdir(), 'gdharness-no-such-engine'),
      // Short, since the silent editor's restart waits all of it out. Only here: the first server's
      // wait also covers the greeting and the command-line lookup after it.
      GDHARNESS_GREETING_WAIT_MS: '2000',
    },
  });
  let silent: WebSocket | null = null;
  try {
    await silentServer.initialize('regression-test');
    const socket = new WebSocket(`ws://127.0.0.1:${silentPort}/godot`);
    silent = socket;
    await new Promise<void>((settle, reject) => {
      socket.once('open', () => {
        settle();
      });
      socket.once('error', reject);
    });
    const asked: string[] = [];
    socket.on('message', (data: Buffer) => {
      const message: unknown = JSON.parse(data.toString('utf8'));
      const tool = get(message, 'tool');
      if (get(message, 'type') === 'tool_invoke' && typeof tool === 'string') {
        asked.push(tool);
      }
    });
    let arriving = false;
    for (let waited = 0; waited < 10_000 && !arriving; waited += 100) {
      await delay(100);
      const now = parseTextContent(
        await silentServer.request('tools/call', { name: 'editor_status', arguments: {} }),
      );
      arriving = get(now, 'editor', 'identifying') === true;
    }
    assert.ok(arriving, 'the silent editor should be read as arriving');
    const refused =
      textOf(
        await silentServer
          .request('tools/call', { name: 'editor_launch', arguments: { op: 'restart' } }, 30_000)
          .catch(() => null),
      ) ?? 'no answer: it waited for a comeback';
    assert.match(refused, /has not said who it is within 2s/, refused);
    assert.deepEqual(
      asked.filter((tool) => tool === 'restart_editor' || tool === 'quit_editor'),
      [],
      `and the editor was neither asked to restart nor to go: ${asked.join(', ')}`,
    );
  } finally {
    silent?.terminate();
    await silentServer.stop();
  }
}

/**
 * A restart whose old editor does not go in time starts no replacement.
 *
 * The result of the wait for the old editor to exit was ignored, so a save that ran long, or a tool
 * script holding up the exit, had the replacement launched onto ports the old one still held. It
 * bound neither, reported both, and the answer said restarted. The editor here answers the quit and
 * its pid is a live stand-in that never exits. The timeout is shortened so the case waits seconds.
 */
export async function testARestartWaitsForTheOldEditorToGo(): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-slow-exit-'));
  writeFileSync(
    join(project, 'project.godot'),
    '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="SlowExit"\n',
  );
  // Detached so it is nobody's job object and outlives nothing by accident. Ended in the finally.
  const lingering = spawnHidden(process.execPath, ['-e', 'setTimeout(() => {}, 120000)'], {
    detached: true,
    stdio: 'ignore',
  });
  const port = await reservePort();
  const server = new ServerProcess({
    env: {
      GDHARNESS_BRIDGE_PORT: String(port),
      GDHARNESS_PROJECT: project,
      GODOT_PATH: standInEngine(),
      GDHARNESS_EDITOR_RESTART_TIMEOUT_MS: '2000',
    },
  });
  let editor: WebSocket | null = null;
  try {
    const pid = lingering.pid ?? 0;
    assert.ok(pid > 0 && alive(pid), 'the fixture needs a live process for the old editor');
    await server.initialize('regression-test');
    const socket = new WebSocket(`ws://127.0.0.1:${port}/godot`);
    editor = socket;
    await new Promise<void>((settle, reject) => {
      socket.once('open', () => {
        settle();
      });
      socket.once('error', reject);
    });
    const asked: string[] = [];
    socket.on('message', (raw: Buffer) => {
      const message: unknown = JSON.parse(String(raw));
      if (isRecord(message) && message['type'] === 'tool_invoke') {
        asked.push(String(message['tool']));
        socket.send(JSON.stringify({ type: 'tool_result', id: message['id'], success: true, result: {} }));
      }
    });
    socket.send(JSON.stringify(greeting(project, { editor_pid: pid, opened_by_a_server: true })));
    let greeted = false;
    for (let waited = 0; waited < 10_000 && !greeted; waited += 100) {
      await delay(100);
      const now = parseTextContent(
        await server.request('tools/call', { name: 'editor_status', arguments: {} }),
      );
      greeted = get(now, 'editor', 'editorPid') === pid;
    }
    assert.ok(greeted, 'the fake editor should have been greeted');

    const answer =
      textOf(
        await server
          .request('tools/call', { name: 'editor_launch', arguments: { op: 'restart' } }, 30_000)
          .catch(() => null),
      ) ?? 'no answer';
    assert.ok(asked.includes('quit_editor'), `the editor was asked to go: ${asked.join(', ')}`);
    assert.match(
      answer,
      new RegExp(`pid ${pid} is still running after 2s, so no replacement was started`),
      `a restart whose old editor stays is not carried on with: ${answer}`,
    );
    assert.equal(existsSync(restartNotePath(project)), false, 'and the restart, answered, owes nothing');
  } finally {
    editor?.terminate();
    await server.stop();
    lingering.kill();
    sweep(project);
  }
}

/**
 * A greeting is this release's only when it holds every field this release sends, each typed.
 *
 * The integration case below drops one field. This renders the rest, since a field left off the
 * list is one whose absence lets another release's editor through. The list is read off the
 * stand-in greeting rather than written here, so a field the addon starts sending reaches this case.
 */
export function testEveryGreetingFieldIsRequired(): void {
  const full = greeting('/p');
  assert.deepEqual(greetingFaults(full), [], `the full greeting is this release's: ${JSON.stringify(full)}`);
  const fields = Object.keys(full).filter((field) => field !== 'type');
  assert.equal(fields.length, 11, `every field the addon sends: ${fields.join(', ')}`);
  for (const field of fields) {
    assert.deepEqual(greetingFaults(greeting('/p', { [field]: undefined })), [field], `${field} left out`);
    const wrong = typeof full[field] === 'string' ? 7 : 'seven';
    assert.deepEqual(greetingFaults(greeting('/p', { [field]: wrong })), [field], `${field} mistyped`);
  }
}

/**
 * The restart timeout is read as whole digits. A near miss such as `1e5` or `90s` falls back to the
 * default instead of becoming a timeout of a few milliseconds that gives up at once.
 */
export function testTheRestartTimeoutReadsWholeDigitsOnly(): void {
  const name = 'GDHARNESS_EDITOR_RESTART_TIMEOUT_MS';
  const before = process.env[name];
  try {
    for (const [value, wanted] of [
      ['120000', 120_000],
      [' 5000 ', 5000],
      ['1e5', 90_000],
      ['120_000', 90_000],
      ['90s', 90_000],
      ['2.5e5', 90_000],
      ['0', 90_000],
      ['-5', 90_000],
      ['banana', 90_000],
      ['99999999999999999999', 90_000],
    ] as const) {
      process.env[name] = value;
      assert.equal(editorRestartTimeoutMs(), wanted, value);
    }
    delete process.env[name];
    assert.equal(editorRestartTimeoutMs(), 90_000);
  } finally {
    if (before === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = before;
    }
  }
}

/**
 * `gdharness editor open` refuses a project the editor would never reach a server from, and says
 * why, as the server's own editor_launch does: no addon, and an addon of another release.
 */
export async function testEditorOpenRefusesAnAddonThatCannotConnect(): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-open-'));
  try {
    writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
    const start = { hidden: true, silent: true, until: null };
    const bare = await openTheEditor({ projectPath: project, start }, 'unused-engine', 'unused-holder');
    assert.ok('refused' in bare, JSON.stringify(bare));
    assert.match('refused' in bare ? bare.refused : '', /addon is not installed/);

    installAddons(project);
    writeFileSync(
      join(project, 'project.godot'),
      'config_version=5\n\n[editor_plugins]\n\nenabled=PackedStringArray("res://addons/gdharness_editor/plugin.cfg")\n',
    );
    writeFileSync(join(project, 'addons', 'gdharness_editor', '.gdharness-digest'), 'another\n');
    const another = await openTheEditor({ projectPath: project, start }, 'unused-engine', 'unused-holder');
    assert.ok('refused' in another, JSON.stringify(another));
    assert.match('refused' in another ? another.refused : '', /would be asked nothing but to quit/);
  } finally {
    sweep(project);
  }
}

/** An open under way elsewhere, or an engine that will not start, is refused with the reason. */
export async function testEditorOpenRefusesAnOpenUnderWayAndAnEngineThatWillNotStart(): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-open-'));
  try {
    installAddons(project);
    writeFileSync(
      join(project, 'project.godot'),
      'config_version=5\n\n[editor_plugins]\n\nenabled=PackedStringArray("res://addons/gdharness_editor/plugin.cfg")\n',
    );
    const options = { projectPath: project, start: { hidden: false, silent: true, until: null } };
    await noteRestartBegun({
      projectPath: project,
      editorPid: null,
      ports: { lsp: 6005, dap: 6006 },
      quitAt: new Date().toISOString(),
      byPid: process.pid,
    });
    const underway = await openTheEditor(options, 'unused-engine', 'unused-holder');
    assert.ok('refused' in underway, JSON.stringify(underway));
    assert.match(
      'refused' in underway ? underway.refused : '',
      /A restart of this project's editor is under way/,
    );
    rmSync(restartNotePath(project), { force: true });
    const unstarted = await openTheEditor(options, join(project, 'no-such-engine'), 'unused-holder');
    assert.ok('refused' in unstarted, JSON.stringify(unstarted));
    assert.match('refused' in unstarted ? unstarted.refused : '', /^Could not start the editor: .+/);
  } finally {
    sweep(project);
  }
}

/** Each way `gdharness editor` can be misspelt is refused with a sentence naming the fault. */
export function testEditorOpenOptionsRefuseEachMisuse(): void {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-open-'));
  try {
    writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
    const refusals: [string[], RegExp][] = [
      [[], /gdharness editor takes open, not nothing/],
      [['close'], /gdharness editor takes open, not close/],
      [['open', '--until'], /--until takes a process id, not nothing/],
      [['open', '--until', 'x'], /--until takes a process id, not x/],
      [['open', '--bogus'], /Unknown option --bogus/],
      [['open', 'one', 'two'], /takes one project, and was given one and two/],
      [['open', 'missing'], /Not a Godot project/],
      [['open', '--until', '2147483646'], /Process 2147483646 is not running/],
    ];
    for (const [args, message] of refusals) {
      assert.throws(() => editorOpenOptionsOf(args, project), message, args.join(' '));
    }
    const hidden = editorOpenOptionsOf(['open', '--hidden'], project);
    assert.deepEqual(hidden.start, { hidden: true, silent: true, until: null });
    assert.equal(hidden.projectPath, project);
  } finally {
    sweep(project);
  }
}

/**
 * An editor on another release's addon is asked nothing but to quit, and every other call is
 * refused with what brings it into step.
 *
 * The server and the addons of one release work with each other only, so an answer from another
 * release's editor is that release's answer. Two ways to be another release: a digest that is not
 * the shipped one, and a greeting short of a field this release sends. The project holds no addons
 * of this server's, so the remedy is the upgrade command before the restart.
 */
export async function testAnEditorOfAnotherReleaseIsAskedNothing(): Promise<void> {
  const version = SERVER_VERSION.replaceAll('.', '\\.');
  const upgrade = runLine(currentRunner(), SERVER_VERSION, 'upgrade');
  await anAddonLackingAnOp(
    { addon_version: '1.0.0', addon_digest: 'another' },
    async (read, _, call, invoked, server) => {
      assert.match(
        read,
        new RegExp(
          `^The editor is running the 1\\.0\\.0 addon while this server ships ${version}, so this server asks it nothing but to quit:`,
        ),
        read,
      );
      assert.ok(read.includes(upgrade), `with the command that brings it into step: ${read}`);
      const modified = await call({ op: 'modify', properties: {} });
      assert.match(
        modified,
        /^The editor is running the 1\.0\.0 addon/,
        `an op it has is refused too: ${modified}`,
      );
      const status: unknown = JSON.parse(await call(null));
      assert.equal(get(status, 'editor', 'addonIsStale'), true, JSON.stringify(status));
      assert.match(
        text(get(status, 'editor', 'staleNote')),
        /asks it nothing but to quit/,
        JSON.stringify(status),
      );
      assert.deepEqual(invoked, [], 'and nothing was sent to the editor');
      // But to quit: the remedy the note names has to reach it. The stand-in answers the quit
      // with an error, so the close stops there and nothing waits on or signals its process.
      const closed = textOf(
        await server.request('tools/call', { name: 'editor_launch', arguments: { op: 'close' } }),
      );
      assert.deepEqual(invoked, ['quit_editor'], `the close is the one call it is sent: ${String(closed)}`);
    },
  );
  await anAddonLackingAnOp({ syncs_breakpoints: undefined }, (read, _, __, invoked) => {
    assert.match(
      read,
      new RegExp(
        `^The editor is running a different build of the ${version} addon from the one this server ships`,
      ),
      `a greeting short of a field is another release's: ${read}`,
    );
    assert.deepEqual(invoked, []);
  });
}

/**
 * A rename or a move written while the editor is of another release says the files are written and
 * why the editor did not take them.
 *
 * The editor's rescan is refused with plain text, and the answer was a defect report that never
 * said the files had changed.
 */
export async function testAWriteBesideAnEditorOfAnotherReleaseIsSaidToBeWritten(): Promise<void> {
  if (!resolveGodotPath()) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('write beside another release skipped (Godot not found)');
    return;
  }
  await anAddonLackingAnOp(
    { addon_version: '1.0.0', addon_digest: 'another' },
    async (_, project, __, invoked, server) => {
      const ask = async (name: string, args: Record<string, unknown>): Promise<unknown> => {
        const answered = await server.request(
          'tools/call',
          { name, arguments: name === 'editor_status' ? args : { projectPath: project, ...args } },
          ENGINE_CALL_TIMEOUT_MS,
        );
        assert.notEqual(get(answered, 'result', 'isError'), true, textOf(answered) ?? '');
        return parseTextContent(answered);
      };
      writeFileSync(join(project, 'hero.gd'), 'class_name Hero\nextends Node\n');
      writeFileSync(join(project, 'user.gd'), 'extends Node\n\nvar hero: Hero\n');
      const renamed = await ask('script_edit', {
        op: 'rename',
        scriptPath: 'hero.gd',
        symbol: 'Hero',
        newName: 'Champion',
      });
      const shown = JSON.stringify(renamed);
      assert.deepEqual([get(renamed, 'written'), get(renamed, 'ok')], [true, false], shown);
      assert.match(
        readFileSync(join(project, 'user.gd'), 'utf8'),
        /var hero: Champion/,
        'the files are written',
      );
      assert.match(
        text(get(renamed, 'editor', 'rescanRefused')),
        /^The editor is running the 1\.0\.0 addon/,
        shown,
      );
      assert.match(text(get(renamed, 'note')), /The rename was written/, shown);
      assert.match(text(get(renamed, 'note')), /did not take the written files/, shown);

      writeFileSync(join(project, 'item.tres'), '[gd_resource type="Resource" format=3]\n');
      const moved = await ask('resource_edit', {
        op: 'move',
        resourcePath: 'res://item.tres',
        newPath: 'res://kept/item.tres',
      });
      const movedShown = JSON.stringify(moved);
      assert.deepEqual([get(moved, 'written'), get(moved, 'ok')], [true, false], movedShown);
      assert.ok(existsSync(join(project, 'kept', 'item.tres')), 'the file is where it was moved');
      assert.match(
        text(get(moved, 'editor', 'rescanRefused')),
        /^The editor is running the 1\.0\.0 addon/,
        movedShown,
      );
      assert.match(text(get(moved, 'note')), /The move was made/, movedShown);
      assert.deepEqual(invoked, [], 'and the editor was sent nothing');
    },
  );
}

/**
 * An addon of this server's own build lacking a command is not called older. A script of the
 * addon that failed to compile in the editor leaves the commands it holds unregistered, and the
 * refusal sent the caller to restart into the same failure. Found when an addon script was edited
 * into one the engine refused under warnings as errors.
 */
export async function testACurrentAddonLackingAnOpSaysAScriptFailedToLoad(): Promise<void> {
  await anAddonLackingAnOp({}, async (read, project, call, invoked) => {
    assert.match(
      read,
      new RegExp(
        `^The editor's gdharness addon is this ${SERVER_VERSION.replaceAll('.', '\\.')} server's own and still has no resource_edit read, so a script of the addon failed to load in this editor`,
      ),
      read,
    );
    assert.ok(read.includes(editorLogPath(project)), `it names the log to read: ${read}`);
    assert.doesNotMatch(read, /older than|editor_launch restart/, read);
    assert.ok(invoked.includes('read_resource'), `the editor was asked: ${invoked.join(', ')}`);
    // An op the addon has is answered as usual, so the refusal above is about the op.
    const modified = await call({ op: 'modify', properties: {} });
    assert.match(modified, /"ok": true/, modified);
    // A refusal from the editor names the tool and op called, not the command the editor runs,
    // which a probe pass went looking for as a tool of that name.
    const refused = await call({ op: 'modify', properties: { nonesuch: 1 } });
    assert.match(
      refused,
      /^The editor answered resource_edit modify with an error: Theme has no property nonesuch/,
      refused,
    );
  });
}

/**
 * A fake editor greeting with [param overrides] that has every command but read_resource, and the
 * answer to resource_edit read handed to [param judge], with a way to make more resource_edit
 * calls (null for editor_status), the commands the editor was sent, and the server for any other.
 */
async function anAddonLackingAnOp(
  overrides: Readonly<Record<string, unknown>>,
  judge: (
    read: string,
    project: string,
    call: (args: Record<string, unknown> | null) => Promise<string>,
    invoked: readonly string[],
    server: ServerProcess,
  ) => void | Promise<void>,
): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-old-addon-'));
  writeFileSync(join(project, 'project.godot'), '; Engine configuration file.\nconfig_version=5\n');
  const port = await reservePort();
  const server = new ServerProcess({
    env: { GDHARNESS_BRIDGE_PORT: String(port), GDHARNESS_PROJECT: project },
  });
  let editor: WebSocket | null = null;
  try {
    await server.initialize('regression-test');
    const socket = new WebSocket(`ws://127.0.0.1:${port}/godot`);
    editor = socket;
    await new Promise<void>((settle, reject) => {
      socket.once('open', () => {
        settle();
      });
      socket.once('error', reject);
    });
    const invoked: string[] = [];
    socket.on('message', (raw: Buffer) => {
      const message: unknown = JSON.parse(String(raw));
      if (isRecord(message) && message['type'] === 'tool_invoke') {
        invoked.push(String(message['tool']));
        // What an addon whose script did not load answers for a command it does not have, and a
        // refusal of its own for a property no resource has.
        const known = message['tool'] === 'modify_resource';
        const refused = known && JSON.stringify(message['args']).includes('nonesuch');
        socket.send(
          JSON.stringify(
            known && !refused
              ? { type: 'tool_result', id: message['id'], success: true, result: { ok: true } }
              : {
                  type: 'tool_result',
                  id: message['id'],
                  success: false,
                  error: refused
                    ? 'Theme has no property nonesuch'
                    : `Unknown tool: ${String(message['tool'])}`,
                },
          ),
        );
      }
    });
    const version = overrides['addon_version'] ?? SERVER_VERSION;
    socket.send(JSON.stringify(greeting(project, { opened_by_a_server: true, ...overrides })));
    let greeted = false;
    for (let waited = 0; waited < 10_000 && !greeted; waited += 100) {
      await delay(100);
      const now = parseTextContent(
        await server.request('tools/call', { name: 'editor_status', arguments: {} }),
      );
      greeted = get(now, 'editor', 'addonVersion') === version;
    }
    assert.ok(greeted, 'the fake editor should have been greeted');
    // editor_status asks the editor what it is playing and scanning, which is not what is judged.
    invoked.length = 0;

    const call = async (args: Record<string, unknown> | null): Promise<string> =>
      textOf(
        await server.request(
          'tools/call',
          args === null
            ? { name: 'editor_status', arguments: {} }
            : {
                name: 'resource_edit',
                arguments: { projectPath: project, resourcePath: 'res://ui.tres', ...args },
              },
        ),
      ) ?? '';
    await judge(await call({ op: 'read' }), project, call, invoked, server);
  } finally {
    editor?.terminate();
    await server.stop();
    sweep(project);
  }
}

/**
 * A close is answered once the editor has gone, and not while it lingers.
 *
 * A hidden editor has no window, so close is the only way to end one short of killing it. The
 * editor that goes rewrites project.godot on its way out, dropping a key named at its default as a
 * real one does, and the answer has to say which. The one that stays is refused rather than called
 * closed. Both stand-ins are processes of their own, detached, so whether one is alive is the
 * operating system's answer and not the test's.
 */
export async function testAnEditorCloseWaitsForItToGo(): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-close-'));
  const spelled = project.replaceAll('\\', '/');
  // With the addon, so that a call made after the close meets a project an editor could connect
  // from, and is answered about the close rather than about the addon.
  const settings =
    '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Close"\n\n[editor_plugins]\nenabled=PackedStringArray("res://addons/gdharness_editor/plugin.cfg")\n';
  mkdirSync(join(project, 'addons', 'gdharness_editor'), { recursive: true });
  writeFileSync(
    join(project, 'project.godot'),
    `${settings}\n[debug]\n\ngdscript/warnings/unused_variable=0\n`,
  );
  const standIn = () =>
    spawnHidden(process.execPath, ['-e', 'setTimeout(() => {}, 120000)'], {
      detached: true,
      stdio: 'ignore',
    });
  const stays = standIn();
  const goes = standIn();

  const closeWith = async (
    pid: number,
    onQuit: (socket: WebSocket) => void,
  ): Promise<{ answer: string; asked: string[]; after: unknown; rebind: string }> => {
    const port = await reservePort();
    const server = new ServerProcess({
      env: {
        GDHARNESS_BRIDGE_PORT: String(port),
        GDHARNESS_PROJECT: project,
        GDHARNESS_EDITOR_RESTART_TIMEOUT_MS: '2000',
      },
    });
    let editor: WebSocket | null = null;
    try {
      await server.initialize('regression-test');
      const socket = new WebSocket(`ws://127.0.0.1:${port}/godot`);
      editor = socket;
      await new Promise<void>((settle, reject) => {
        socket.once('open', () => {
          settle();
        });
        socket.once('error', reject);
      });
      const asked: string[] = [];
      socket.on('message', (raw: Buffer) => {
        const message: unknown = JSON.parse(String(raw));
        if (isRecord(message) && message['type'] === 'tool_invoke') {
          asked.push(String(message['tool']));
          const result =
            message['tool'] === 'quit_editor'
              ? { ok: true, quitting: true, saved: ['res://main.tscn', 'res://level.tscn'] }
              : { ok: true };
          socket.send(JSON.stringify({ type: 'tool_result', id: message['id'], success: true, result }));
          if (message['tool'] === 'quit_editor') {
            onQuit(socket);
          }
        }
      });
      socket.send(
        // As the editor spells the project: globalize_path("res://"), forward slashes and one at the end.
        JSON.stringify(greeting(`${spelled}/`, { editor_pid: pid, opened_by_a_server: true })),
      );
      let greeted = false;
      for (let waited = 0; waited < 10_000 && !greeted; waited += 100) {
        await delay(100);
        const now = parseTextContent(
          await server.request('tools/call', { name: 'editor_status', arguments: {} }),
        );
        greeted = get(now, 'editor', 'editorPid') === pid;
      }
      assert.ok(greeted, 'the fake editor should have been greeted');
      const answer =
        textOf(
          await server
            .request('tools/call', { name: 'editor_launch', arguments: { op: 'close' } }, 30_000)
            .catch(() => null),
        ) ?? 'no answer';
      socket.terminate();
      // Disconnected, as an editor that has gone is, before the server is asked what is coming.
      let after: unknown = null;
      for (let waited = 0; waited < 5000; waited += 100) {
        after = get(
          parseTextContent(await server.request('tools/call', { name: 'editor_status', arguments: {} })),
          'editor',
        );
        if (get(after, 'connected') === false) {
          break;
        }
        await delay(100);
      }
      const rebind =
        textOf(await server.request('tools/call', { name: 'editor_launch', arguments: { op: 'rebind' } })) ??
        'no answer';
      return { answer, asked, after, rebind };
    } finally {
      editor?.terminate();
      await server.stop();
    }
  };

  try {
    const lingering = stays.pid ?? 0;
    const leaving = goes.pid ?? 0;
    assert.ok(alive(lingering) && alive(leaving), 'the fixture needs two live stand-ins');

    const refused = await closeWith(lingering, () => undefined);
    assert.ok(
      refused.asked.includes('quit_editor'),
      `the editor was asked to go: ${refused.asked.join(', ')}`,
    );
    assert.match(
      refused.answer,
      new RegExp(`pid ${lingering} is still running after 2s`),
      `an editor that stays is not answered as closed: ${refused.answer}`,
    );

    const closed = await closeWith(leaving, (socket) => {
      writeFileSync(join(project, 'project.godot'), settings);
      goes.kill();
      // An editor's connection ends with its process, and the close waits for both.
      socket.terminate();
    });
    const answered: unknown = JSON.parse(closed.answer);
    assert.equal(get(answered, 'closed'), true, closed.answer);
    assert.equal(get(answered, 'editorPid'), leaving, closed.answer);
    assert.equal(
      get(answered, 'projectPath'),
      spelled,
      'the project as a path, without the slash the editor ends it in',
    );
    // A root keeps its separator, since without it C: names a drive's current directory.
    assert.deepEqual(['C:/', 'C:\\', '/', 'D:/game/', '/home/game/'].map(withoutTrailingSeparator), [
      'C:/',
      'C:\\',
      '/',
      'D:/game',
      '/home/game',
    ]);
    assert.equal(alive(leaving), false, 'and it had gone by the time it was answered');
    assert.match(
      JSON.stringify(get(answered, 'settingsDropped')),
      /gdscript\/warnings\/unused_variable/,
      `the save on its way out is reported with what it dropped: ${closed.answer}`,
    );
    // A server seconds old would otherwise say an editor may yet connect, which is its grace window
    // for one already running, and the caller would wait on the editor it has just closed.
    assert.equal(get(closed.after, 'connected'), false, JSON.stringify(closed.after));
    assert.equal(get(closed.after, 'mayYetConnect'), false, JSON.stringify(closed.after));
    assert.equal(get(closed.after, 'closedHere', 'editorPid'), leaving, JSON.stringify(closed.after));
    // And the one refused, still running, is not said to be closed.
    assert.equal(get(refused.after, 'closedHere'), undefined, JSON.stringify(refused.after));
    assert.deepEqual(
      get(answered, 'savedScenes'),
      ['res://main.tscn', 'res://level.tscn'],
      `the close names the scenes it saved: ${closed.answer}`,
    );
    // A call needing the editor says the same as editor_status: the editor was closed here, and
    // none is coming until one is opened.
    assert.ok(
      closed.rebind.startsWith(
        `Editor not connected: this server closed the editor, pid ${leaving}, on request at `,
      ),
      closed.rebind,
    );
    assert.match(closed.rebind, /editor_launch open starts one on the project/, closed.rebind);
    assert.ok(
      refused.rebind.startsWith(
        'Editor not connected: no Godot editor with the gdharness editor addon has reached this server.',
      ),
      `while a server that closed nothing says only that none has reached it: ${refused.rebind}`,
    );

    const nobody = new ServerProcess({ env: { GDHARNESS_BRIDGE_PORT: String(await reservePort()) } });
    try {
      await nobody.initialize('regression-test');
      assert.match(
        textOf(await nobody.request('tools/call', { name: 'editor_launch', arguments: { op: 'close' } })) ??
          '',
        /No editor is connected, so there is nothing to close/,
      );
    } finally {
      await nobody.stop();
    }
  } finally {
    stays.kill();
    goes.kill();
    sweep(project);
  }
}

/**
 * The server's half of a hidden editor quitting unused. It tells the editor calls are coming, since
 * most never reach it. A call met by the editor's word that it is quitting is asked again of the
 * editor that comes in its place, once the one quitting has gone. The record the editor wrote names
 * the editor in editor_status, and an editor connecting removes it.
 */
export async function testACallMetByAnEditorQuittingUnusedIsAskedAgain(): Promise<void> {
  await aCallMetByAnEditorQuitting(false);
}

/**
 * A call the editor quitting unused never answered is asked again too. Its turning-away reply can
 * be lost, since Godot sends what it queued on a later frame and the quit can come first. The
 * record names that editor, which is how the server knows the call was not run.
 */
export async function testACallAnEditorQuittingUnusedLeftUnansweredIsAskedAgain(): Promise<void> {
  await aCallMetByAnEditorQuitting(true);
}

/**
 * The editor quitting meets a call: it says so, or with [dropsItsReply] it goes with the call
 * unanswered. Either way the call is asked again of the editor that comes in its place.
 */
async function aCallMetByAnEditorQuitting(dropsItsReply: boolean): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-idle-'));
  const spelled = project.replaceAll('\\', '/');
  writeFileSync(
    join(project, 'project.godot'),
    'config_version=5\n\n[application]\nconfig/name="Idle"\n\n[editor_plugins]\nenabled=PackedStringArray("res://addons/gdharness_editor/plugin.cfg")\n',
  );
  mkdirSync(join(project, 'addons', 'gdharness_editor'), { recursive: true });
  mkdirSync(join(project, '.godot'));
  const record = join(project, '.godot', 'gdharness-editor-idle.json');
  const standIn = () =>
    spawnHidden(process.execPath, ['-e', 'setTimeout(() => {}, 120000)'], {
      detached: true,
      stdio: 'ignore',
    });
  const quitting = standIn();
  const first = standIn();
  const second = standIn();
  const writeRecord = (): void => {
    writeFileSync(
      record,
      JSON.stringify({
        pid: quitting.pid,
        // As the addon writes it, after the editor it names started.
        closedAt: `${new Date().toISOString().slice(0, 19)}Z`,
        idleMinutes: 10,
        arguments: ['--path', spelled, '--editor', '--', '--gdharness-hidden'],
        scenes: ['res://main.tscn', 'res://level.tscn'],
      }),
    );
  };
  const port = await reservePort();
  const server = new ServerProcess({
    env: {
      GDHARNESS_BRIDGE_PORT: String(port),
      GDHARNESS_PROJECT: project,
      GDHARNESS_EDITOR_RESTART_TIMEOUT_MS: '10000',
      GDHARNESS_ACTIVITY_MS: '200',
    },
  });
  const sockets: WebSocket[] = [];
  const anEditor = async (
    pid: number,
    answer: (socket: WebSocket, message: Record<string, unknown>) => void,
  ): Promise<string[]> => {
    const socket = new WebSocket(`ws://127.0.0.1:${port}/godot`);
    sockets.push(socket);
    await new Promise<void>((settle, reject) => {
      socket.once('open', () => {
        settle();
      });
      socket.once('error', reject);
    });
    const heard: string[] = [];
    socket.on('message', (raw: Buffer) => {
      const message: unknown = JSON.parse(String(raw));
      if (isRecord(message)) {
        heard.push(String(message['type']));
        if (message['type'] === 'tool_invoke') {
          answer(socket, message);
        }
      }
    });
    socket.send(JSON.stringify(greeting(`${spelled}/`, { editor_pid: pid, opened_by_a_server: true })));
    return heard;
  };
  const status = async (): Promise<unknown> =>
    get(
      parseTextContent(await server.request('tools/call', { name: 'editor_status', arguments: {} })),
      'editor',
    );
  const greetedBy = async (pid: number): Promise<void> => {
    for (let waited = 0; waited < 10_000; waited += 100) {
      if (get(await status(), 'editorPid') === pid) {
        return;
      }
      await delay(100);
    }
    assert.fail(`the fake editor ${pid} should have been greeted`);
  };
  try {
    assert.ok(alive(quitting.pid ?? 0) && alive(first.pid ?? 0), 'the fixture needs live stand-ins');
    await server.initialize('regression-test');

    writeRecord();
    const before = await status();
    assert.deepEqual(
      [get(before, 'quitUnused', 'editorPid'), get(before, 'quitUnused', 'scenes')],
      [quitting.pid, ['res://main.tscn', 'res://level.tscn']],
      `the editor that quit is named with its scenes: ${JSON.stringify(before)}`,
    );
    assert.match(
      String(get(before, 'quitUnused', 'note')),
      /^The hidden editor quit after 10 minutes with no call, as gdharness\/editor\/idle_close_minutes says\./,
      JSON.stringify(before),
    );

    const answeredFirst: string[] = [];
    // An editor that drops its reply is the one the record names, as only the editor quitting
    // writes it. One that says it is quitting is told apart by that alone.
    const firstPid = (dropsItsReply ? quitting.pid : first.pid) ?? 0;
    const heardFirst = await anEditor(firstPid, (socket, message) => {
      // What the server asks an editor on its own as it connects.
      if (message['tool'] !== 'get_project_setting') {
        socket.send(JSON.stringify({ type: 'tool_result', id: message['id'], success: true, result: {} }));
        return;
      }
      answeredFirst.push(message['tool']);
      if (dropsItsReply) {
        socket.terminate();
        return;
      }
      // Closed once the reply is out, so the reply arrives, as this case is about an editor whose
      // word that it quits reaches the server. A socket destroyed with the server's messages unread
      // is reset, and on Windows the reset can drop the reply before the server reads it. A real
      // editor's reply can be lost that way too, and the record it wrote naming itself, which the
      // other case holds, is what has it asked again then. Here the record names another editor.
      socket.send(
        JSON.stringify({
          type: 'tool_result',
          id: message['id'],
          success: false,
          closing: true,
          error: `The editor is quitting after going unused, so ${message['tool']} was not run.`,
        }),
        () => {
          socket.close();
        },
      );
    });
    await greetedBy(firstPid);
    assert.equal(existsSync(record), false, 'an editor connecting removes the record');
    assert.equal(get(await status(), 'quitUnused'), undefined, 'and nothing is said to have quit');
    await delay(600);
    assert.ok(heardFirst.includes('activity'), `calls are told of: ${heardFirst.join(', ')}`);
    // Quiet once no call comes, so an editor nobody calls does go idle.
    await delay(600);
    const told = heardFirst.length;
    await delay(1000);
    assert.equal(heardFirst.length, told, `nothing is said without calls: ${heardFirst.join(', ')}`);
    // A call that never uses the editor does not keep it open, and one that does is told of.
    await server.request('tools/call', { name: 'project_info', arguments: { projectPath: project } });
    await delay(1000);
    assert.equal(heardFirst.length, told, `a call to another tool is not told of: ${heardFirst.join(', ')}`);
    await status();
    await delay(1000);
    assert.ok(
      heardFirst.slice(told).includes('activity'),
      `an editor call is told of: ${heardFirst.slice(told).join(', ')}`,
    );
    await delay(1000);

    // The editor writes its record as it quits, and the stand-in still running is the one quitting.
    writeRecord();
    const asked = server.request('tools/call', {
      name: 'project_settings',
      arguments: { op: 'get', projectPath: project, setting: 'application/config/name', from: 'editor' },
    });
    for (let waited = 0; waited < 10_000 && answeredFirst.length === 0; waited += 100) {
      await delay(100);
    }
    const early = await Promise.race([asked.then((said) => textOf(said)), delay(0).then(() => 'unanswered')]);
    assert.deepEqual(answeredFirst, ['get_project_setting'], `the first editor was asked: ${early ?? ''}`);
    // Late enough that the server is waiting for the one quitting, which goes after the next connects.
    await delay(1500);
    const answeredSecond: string[] = [];
    await anEditor(second.pid ?? 0, (socket, message) => {
      const setting = message['tool'] === 'get_project_setting';
      if (setting) {
        answeredSecond.push(String(message['tool']));
      }
      socket.send(
        JSON.stringify({
          type: 'tool_result',
          id: message['id'],
          success: true,
          result: setting ? { value: 'Idle' } : {},
        }),
      );
    });
    await delay(500);
    quitting.kill();
    const answer = textOf(await asked) ?? '';
    assert.deepEqual(answeredSecond, ['get_project_setting'], `asked again of the next editor: ${answer}`);
    assert.match(answer, /"value": "Idle"/, `and answered from it: ${answer}`);
    assert.equal(existsSync(record), false, 'which removed the record as it connected');
  } finally {
    for (const socket of sockets) {
      socket.terminate();
    }
    await server.stop();
    quitting.kill();
    first.kill();
    second.kill();
    sweep(project);
  }
}

/**
 * The editor that quit unused is waited for only while its pid is held by the process that wrote
 * the record. A process the system gave the pid to afterwards is not waited on, so the reopen goes
 * ahead at once. With no engine there, it says so rather than that the pid is still quitting.
 */
export async function testAReopenAfterAnIdleQuitWaitsOnlyForTheEditorItself(): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-idle-pid-'));
  const spelled = project.replaceAll('\\', '/');
  writeFileSync(
    join(project, 'project.godot'),
    'config_version=5\n\n[application]\nconfig/name="Idle"\n\n[editor_plugins]\nenabled=PackedStringArray("res://addons/gdharness_editor/plugin.cfg")\n',
  );
  mkdirSync(join(project, 'addons', 'gdharness_editor'), { recursive: true });
  mkdirSync(join(project, '.godot'));
  const holder = spawnHidden(process.execPath, ['-e', 'setTimeout(() => {}, 120000)'], {
    detached: true,
    stdio: 'ignore',
  });
  const writeRecord = (closedAt: Date): void => {
    writeFileSync(
      join(project, '.godot', 'gdharness-editor-idle.json'),
      JSON.stringify({
        pid: holder.pid,
        closedAt: `${closedAt.toISOString().slice(0, 19)}Z`,
        idleMinutes: 10,
        arguments: ['--path', spelled, '--editor', '--', '--gdharness-hidden'],
        scenes: [],
      }),
    );
  };
  const server = new ServerProcess({
    env: {
      GDHARNESS_BRIDGE_PORT: String(await reservePort()),
      GDHARNESS_PROJECT: project,
      GDHARNESS_EDITOR_RESTART_TIMEOUT_MS: '5000',
      GODOT_PATH: join(project, 'no-godot.exe'),
    },
  });
  const asked = async (): Promise<{ text: string; took: number }> => {
    const began = Date.now();
    const answer = await server.request('tools/call', {
      name: 'project_settings',
      arguments: { op: 'get', projectPath: project, setting: 'application/config/name', from: 'editor' },
    });
    return { text: textOf(answer) ?? JSON.stringify(answer), took: Date.now() - began };
  };
  try {
    assert.ok(alive(holder.pid ?? 0), 'the fixture needs a live process');
    await server.initialize('regression-test');

    writeRecord(new Date(Date.now() - 3_600_000));
    const reused = await asked();
    assert.match(
      reused.text,
      /quit after going unused, and it could not be opened again: (?!pid )/,
      `a pid taken after the editor quit is not waited on: ${reused.text}`,
    );
    assert.ok(reused.took < 4000, `nor waited for at all, ${String(reused.took)} ms: ${reused.text}`);

    writeRecord(new Date(Date.now() + 3_600_000));
    const own = await asked();
    assert.match(
      own.text,
      new RegExp(`could not be opened again: pid ${String(holder.pid)} was still quitting after 5s\\.`),
      `the process that wrote the record is waited for: ${own.text}`,
    );
  } finally {
    await server.stop();
    holder.kill();
    sweep(project);
  }
}

/**
 * The record of an editor that quit unused is read whole or not at all, and the ports an editor was
 * started on are read only when both flags name one. A missing flag once read the first word of the
 * line as its port.
 */
export function testTheIdleRecordAndTheEditorsPortsAreRead(): void {
  const project = mkdtempSync(join(tmpdir(), 'gdharness-idle-record-'));
  try {
    mkdirSync(join(project, '.godot'));
    const record = join(project, '.godot', 'gdharness-editor-idle.json');
    assert.equal(idleClosed(project), null, 'no record');
    const whole = {
      pid: 4242,
      closedAt: '2026-11-10T10:00:00Z',
      idleMinutes: 10,
      arguments: ['--editor', '--lsp-port', '6005', 7],
      scenes: ['res://a.tscn', 3],
    };
    writeFileSync(record, JSON.stringify(whole));
    assert.deepEqual(
      idleClosed(project),
      { ...whole, arguments: ['--editor', '--lsp-port', '6005'], scenes: ['res://a.tscn'] },
      'a record, with the words that are not text left out',
    );
    for (const field of ['pid', 'closedAt', 'idleMinutes', 'arguments', 'scenes'] as const) {
      const { [field]: _left, ...without } = whole;
      writeFileSync(record, JSON.stringify(without));
      assert.equal(idleClosed(project), null, `a record without ${field}`);
    }
    writeFileSync(record, JSON.stringify({ ...whole, pid: '4242' }));
    assert.equal(idleClosed(project), null, 'a pid that is text');
    for (const held of ['[1]', '{unfinished', '']) {
      writeFileSync(record, held);
      assert.equal(idleClosed(project), null, `a record holding ${JSON.stringify(held)}`);
    }
    writeFileSync(record, JSON.stringify(whole));
    idleSettled(project);
    assert.equal(existsSync(record), false, 'settled, the record is gone');
    assert.equal(idleClosed(project), null, 'and read as none');
  } finally {
    rmSync(project, { recursive: true, force: true });
  }

  assert.deepEqual(portsIn(['--editor', '--lsp-port', '6005', '--dap-port', '6006']), {
    lsp: 6005,
    dap: 6006,
  });
  assert.deepEqual(
    portsIn(['--dap-port', '6006', '--lsp-port', '6005']),
    { lsp: 6005, dap: 6006 },
    'in any order',
  );
  assert.equal(portsIn(['--editor', '--dap-port', '6006']), null, 'no language server port');
  assert.equal(portsIn(['--editor', '--lsp-port', '6005']), null, 'no debug adapter port');
  assert.equal(
    portsIn(['7001', '--dap-port', '6006']),
    null,
    'the first word is no port when a flag is missing',
  );
  assert.equal(portsIn(['--lsp-port', '6005', '--dap-port']), null, 'a flag with no value after it');
  assert.equal(portsIn(['--lsp-port', '0', '--dap-port', '6006']), null, 'port 0');
  assert.equal(portsIn(['--lsp-port', 'six', '--dap-port', '6006']), null, 'a word that is no number');
  assert.equal(portsIn([]), null);
}

/**
 * A server told to go ends, with an editor still holding the bridge.
 *
 * Written to catch a hang and it found none, which is worth saying plainly: `http.Server.close`
 * calls back only once every connection has gone, and an editor on the bridge is an upgraded
 * socket, so a close that waited on it would never settle and the process would sit there
 * holding the port for good. It settles. Two abandoned servers were found holding 6505 in one
 * day and neither of them was this.
 *
 * So it stays as what it turned out to be: the thing nobody had pinned. Its stdin is closed and
 * nothing else, because that is what a harness going away looks like and it is the only shutdown
 * nobody finishes for us. Every other fixture here kills the server outright, so none of them
 * says anything about the path a real harness takes.
 */
export async function testAServerEndsWithAnEditorStillOnTheBridge(): Promise<void> {
  const port = await reservePort();
  const server = new ServerProcess({ env: { GDHARNESS_BRIDGE_PORT: String(port) } });
  let editor: WebSocket | null = null;
  try {
    await server.initialize('regression-test');

    const opened = new WebSocket(`ws://127.0.0.1:${port}/godot`);
    editor = opened;
    await new Promise<void>((settle, reject) => {
      opened.once('open', () => {
        settle();
      });
      opened.once('error', reject);
    });
    opened.send(JSON.stringify(greeting(process.cwd(), { opened_by_a_server: true })));

    let connected: unknown = false;
    for (let waited = 0; waited < 10_000 && connected !== true; waited += 100) {
      const status = await server.request('tools/call', { name: 'editor_status', arguments: {} });
      connected = get(parseTextContent(status), 'editor', 'connected');
      if (connected !== true) {
        await delay(100);
      }
    }
    assert.equal(connected, true, 'the fixture editor should be on the bridge, or this proves nothing');

    server.child.stdin?.end();

    let ended = false;
    for (let waited = 0; waited < SHUTDOWN_LIMIT_MS && !ended; waited += 250) {
      await delay(250);
      ended = server.exited;
    }
    assert.ok(ended, `the server should have ended within ${SHUTDOWN_LIMIT_MS}ms of its stdin closing`);
  } finally {
    editor?.terminate();
    await server.stop();
  }
}

/**
 * A port variable holding something that is not a port is said so, rather than fallen back on.
 *
 * Three of them now name a port outside this process, and the failure they share is the quiet
 * one: a server that used the default instead would talk to whatever holds it, or to nothing,
 * and report the editor unavailable while the value the user set sat there being ignored.
 *
 * Said as the tool's refusal, in the result and marked isError. The refusal is thrown from deep in
 * the language server path, and a throw out of the request handler reached the caller as JSON-RPC
 * internal error -32603, where a tool's own refusals do not belong.
 */
export async function testABadPortIsReported(): Promise<void> {
  const server = new ServerProcess({ env: { GDHARNESS_LSP_PORT: 'banana' } });
  try {
    await server.initialize('regression-test');
    const response = await server.request('tools/call', {
      name: 'script_diagnostics',
      arguments: { projectPath: process.cwd(), scriptPath: 'src/godot/operations/logger.gd' },
    });
    assert.equal(get(response, 'error'), undefined, `not a protocol error: ${JSON.stringify(response)}`);
    assert.equal(get(response, 'result', 'isError'), true, JSON.stringify(response));
    assert.match(
      textOf(response) ?? '',
      /GDHARNESS_LSP_PORT is "banana"/,
      'the answer should name the variable and what is wrong with it',
    );
    assert.equal(server.exited, false, 'and the server should still be serving everything else');
  } finally {
    await server.stop();
  }
}

/**
 * The port an editor is opened on is the default until somebody else has it.
 *
 * Godot serves the language server and the debug adapter on one port each for the whole machine,
 * so the second editor open binds neither and every script and debug tool behind it is answered
 * by the first editor, about another project. Keeping the default whenever it is free is what
 * leaves a machine with one editor on it exactly where it was, and an external client that was
 * pointed at 6005 by hand still looking at the right place.
 */
export async function testAnEditorPortMovesOnlyWhenItIsHeld(): Promise<void> {
  const holder = createServer();
  const held = await listenOnAReservedPort(holder);
  try {
    const moved = await freePort(held);
    assert.notEqual(moved, held, 'a port somebody is holding is not the one handed back');
    assert.ok(moved > 0 && moved <= 65535, `and what is handed back is a port: ${moved}`);
  } finally {
    await new Promise<void>((settle) => {
      holder.close(() => {
        settle();
      });
    });
  }
  assert.equal(await freePort(held), held, 'and the port asked for is kept once nobody holds it');
}

/**
 * editor_launch open refuses a project whose editor addon on disk is another release's.
 *
 * Found by a probe session: the open answered launched, the editor imported the project, and only
 * once it had connected did editor_status say this server asked it nothing but to quit.
 */
export async function testAnOpenRefusesAnotherReleasesAddon(): Promise<void> {
  const projectPath = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-other-addon-'));
  const announced = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-other-addon-runtimes-'));
  const addon = join(projectPath, 'addons', 'gdharness_editor');
  try {
    writeFileSync(
      join(projectPath, 'project.godot'),
      'config_version=5\n\n[editor_plugins]\nenabled=PackedStringArray("res://addons/gdharness_editor/plugin.cfg")\n',
    );
    mkdirSync(addon, { recursive: true });
    const mark = (version: string, digest: string): void => {
      writeFileSync(join(addon, VERSION_MARKER), `${version}\n`);
      writeFileSync(join(addon, '.gdharness-digest'), `${digest}\n`);
    };
    // An engine that is not there, so an open the check lets through ends at the engine and never
    // starts a Godot.
    const engine = join(projectPath, 'no-godot.exe');
    await withStdioServer(
      async (call) => {
        const open = async (): Promise<string> =>
          await call('editor_launch', { op: 'open', projectPath, hidden: true });

        mark('0.0.1', '0'.repeat(64));
        const older = await open();
        assert.ok(
          older.startsWith(
            `${projectPath} holds the 0.0.1 editor addon while this server ships ${SERVER_VERSION}, so an editor opened on it would be asked nothing but to quit.`,
          ),
          older,
        );
        assert.ok(
          older.includes(
            `Run  ${runLine(currentRunner(), SERVER_VERSION, `upgrade "${projectPath}"`)}  in a shell`,
          ),
          older,
        );

        mark('99.0.0', '0'.repeat(64));
        const newer = await open();
        assert.match(newer, /holds the 99\.0\.0 editor addon while this server ships /, newer);
        assert.ok(newer.includes('reconnect it in your harness so it spawns 99.0.0'), newer);
        assert.doesNotMatch(newer, /upgrade/, newer);

        mark(SERVER_VERSION, '0'.repeat(64));
        const rebuilt = await open();
        assert.match(
          rebuilt,
          /holds a different build of the editor addon from the one this \S+ server ships/,
          rebuilt,
        );

        // This server's own addon gets past the check, as far as the missing engine.
        mark(SERVER_VERSION, shippedEditorDigest());
        const own = await open();
        assert.doesNotMatch(own, /asked nothing but to quit/, own);
        assert.ok(own.includes(engine), `refused at the engine instead: ${own}`);
      },
      { GDHARNESS_RUNTIME_DIR: announced, GODOT_PATH: engine },
    );
  } finally {
    sweep(projectPath);
    sweep(announced);
  }
}

/**
 * editor_run start refuses a project whose runtime addon on disk is another release's, before it
 * ends or starts anything.
 *
 * Found by a probe session: the game started, announced after the start's wait, and every runtime
 * call was then refused, with nothing in the start's answer saying why.
 */
export async function testAStartRefusesAnotherReleasesRuntimeAddon(): Promise<void> {
  const projectPath = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-other-runtime-'));
  const announced = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-other-runtime-runtimes-'));
  const addon = join(projectPath, 'addons', 'gdharness_runtime');
  try {
    writeFileSync(
      join(projectPath, 'project.godot'),
      'config_version=5\n\n[application]\nrun/main_scene="res://main.tscn"\n',
    );
    writeFileSync(join(projectPath, 'main.tscn'), '[gd_scene format=3]\n\n[node name="Main" type="Node"]\n');
    mkdirSync(addon, { recursive: true });
    const mark = (version: string, digest: string): void => {
      writeFileSync(join(addon, VERSION_MARKER), `${version}\n`);
      writeFileSync(join(addon, '.gdharness-digest'), `${digest}\n`);
    };
    // An engine that is not there, so a start the check lets through ends at the engine.
    const engine = join(projectPath, 'no-godot.exe');
    await withStdioServer(
      async (call) => {
        const start = async (): Promise<string> =>
          await call('editor_run', { op: 'start', projectPath, headless: true });

        mark('0.0.1', '0'.repeat(64));
        const older = await start();
        assert.ok(
          older.startsWith(
            `${projectPath} holds the 0.0.1 runtime addon while this server ships ${SERVER_VERSION}, so a game started on it would be asked nothing.`,
          ),
          older,
        );
        assert.ok(
          older.includes(
            `upgrade "${projectPath}"  in a shell, which installs this server's addons, then start again`,
          ),
          older,
        );

        mark('99.0.0', '0'.repeat(64));
        const newer = await start();
        assert.ok(newer.includes('reconnect it in your harness so it spawns 99.0.0'), newer);

        // This server's own addon gets past the check, as far as the missing engine.
        mark(SERVER_VERSION, shippedRuntimeDigest());
        const own = await start();
        assert.doesNotMatch(own, /would be asked nothing/, own);
        assert.ok(own.includes(engine), `refused at the engine instead: ${own}`);
      },
      { GDHARNESS_RUNTIME_DIR: announced, GODOT_PATH: engine },
    );
  } finally {
    sweep(projectPath);
    sweep(announced);
  }
}

/**
 * editor_status says no editor can connect to a server whose project has no editor addon.
 *
 * A probe session asked editor_status on a project never set up and was told mayYetConnect true,
 * because the server was young, while editor_launch refused to open an editor there for the same
 * missing addon. The wait it invited could not end.
 */
export async function testEditorStatusOnAProjectWithNoAddonIsFinal(): Promise<void> {
  const projectPath = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-no-addon-'));
  const status = async (): Promise<unknown> => {
    const server = new ServerProcess({ env: { GDHARNESS_PROJECT: projectPath } });
    try {
      await server.initialize('regression-test');
      return parseTextContent(await server.request('tools/call', { name: 'editor_status', arguments: {} }));
    } finally {
      await server.stop();
    }
  };
  try {
    const settings = 'config_version=5\n';
    writeFileSync(join(projectPath, 'project.godot'), settings);
    const bare = await status();
    assert.equal(get(bare, 'editor', 'connected'), false, JSON.stringify(bare));
    assert.equal(
      get(bare, 'editor', 'mayYetConnect'),
      false,
      `no addon, so nothing can come: ${JSON.stringify(bare)}`,
    );
    assert.equal(
      get(bare, 'editor', 'editorCannotConnect', 'note'),
      `No editor of this project can connect: the gdharness editor addon is not installed in ${projectPath}.`,
      JSON.stringify(bare),
    );
    assert.match(
      String(asArray(get(bare, 'editor', 'editorCannotConnect', 'remedies'))[0]),
      new RegExp(`^No gdharness tool installs the addon: run {2}${runnerPrefix()} gdharness@`),
      JSON.stringify(bare),
    );

    // Installed and enabled, the same young server is waiting on an editor that could still come,
    // which is what tells the refusal above from a server that says false to everything.
    mkdirSync(join(projectPath, 'addons', 'gdharness_editor'), { recursive: true });
    writeFileSync(
      join(projectPath, 'project.godot'),
      `${settings}\n[editor_plugins]\nenabled=PackedStringArray("res://addons/gdharness_editor/plugin.cfg")\n`,
    );
    const ready = await status();
    assert.equal(
      get(ready, 'editor', 'mayYetConnect'),
      true,
      `a project an editor could connect from: ${JSON.stringify(ready)}`,
    );
    assert.equal(get(ready, 'editor', 'editorCannotConnect'), undefined, JSON.stringify(ready));
  } finally {
    sweep(projectPath);
  }
}

/**
 * `from` is offered exactly where there is an editor to ask.
 *
 * The schema says which ops take the argument and `EDITOR_ANSWERS` says which ops the editor can
 * answer, and they are written in different files. Offered where there is no editor side, a caller
 * reads the schema, asks for the editor and is refused by something they had every reason to think
 * would work. Missing where there is one, the editor's answer is unreachable and the entry is dead.
 */
export function testTheEditorIsOfferedWhereItCanAnswer(): void {
  const offered = new Set<string>();
  for (const spec of TOOL_SPECS) {
    if (spec.parameters['from'] === undefined) {
      continue;
    }
    for (const op of Object.keys(spec.operations ?? {})) {
      if (opTakes(spec, op, 'from')) {
        offered.add(`${spec.name} ${op}`);
      }
    }
  }
  const answerable = new Set(
    Object.entries(EDITOR_ANSWERS).flatMap(([tool, ops]) => Object.keys(ops).map((op) => `${tool} ${op}`)),
  );
  assert.ok(answerable.size >= 1, 'no op has an editor side, so this compared two empty sets');
  assert.deepEqual([...offered].toSorted(), [...answerable].toSorted());
}

/**
 * A read asked of the editor is refused rather than answered from disk.
 *
 * The two are not the same reading, which is the whole reason for saying which one you want: disk
 * is what the file holds, the editor is what it has been told, unsaved changes and all. Answering
 * from disk when no editor is there would be the file's answer wearing the editor's name, and the
 * caller would have nothing to tell them apart by.
 */
export async function testAReadAskedOfTheEditorIsNotAnsweredFromDisk(): Promise<void> {
  const server = new ServerProcess();
  try {
    await server.initialize('regression-test');
    const asked = await server.request('tools/call', {
      name: 'project_settings',
      arguments: { projectPath: '/p', op: 'get', setting: 'application/config/name', from: 'editor' },
    });
    const refused = textOf(asked) ?? JSON.stringify(asked);
    assert.match(refused, /^Editor not connected: no Godot editor/, `it says why it cannot: ${refused}`);
    assert.match(refused, /was asked of the editor/, `and that the editor was what was asked: ${refused}`);
    assert.match(refused, /from: "disk"/, `and what to pass to read the file instead: ${refused}`);

    // Beside it, the same question with nothing said about where: it goes to disk, gets as far as
    // the project and stops there. Without this the fixture is satisfied by a server that refuses
    // everything, which is what a broken one does.
    const unasked = await server.request('tools/call', {
      name: 'project_settings',
      arguments: { projectPath: '/p', op: 'get', setting: 'application/config/name' },
    });
    const went = textOf(unasked) ?? JSON.stringify(unasked);
    assert.match(went, /Not a Godot project: \/p/, `the default reading is disk: ${went}`);
  } finally {
    await server.stop();
  }
}

/**
 * A save asked of the editor is refused when no editor serves the project, and never handed to a
 * headless engine, whose save is the file's own. The scene's bytes stay as they were.
 */
export async function testASaveFromTheEditorIsRefusedWithNoEditor(): Promise<void> {
  const project = realpathSync.native(mkdtempSync(join(tmpdir(), 'gdharness-save-no-editor-')));
  const scene = join(project, 'card.tscn');
  const bytes = '[gd_scene format=3]\n\n[node name="Card" type="Node2D"]\n';
  writeFileSync(
    join(project, 'project.godot'),
    'config_version=5\n\n[application]\n\nconfig/name="NoEditor"\n',
  );
  writeFileSync(scene, bytes);
  const server = new ServerProcess();
  try {
    await server.initialize('regression-test');
    const asked = await server.request('tools/call', {
      name: 'scene_create',
      arguments: { projectPath: project, op: 'save', scenePath: 'card.tscn', from: 'editor' },
    });
    const refused = textOf(asked) ?? JSON.stringify(asked);
    assert.match(refused, /Editor not connected/, `it says no editor is there: ${refused}`);
    assert.match(refused, /Leave from out/, `and how to save the file instead: ${refused}`);
    assert.match(refused, /editor_launch/, `and what opens an editor: ${refused}`);
    assert.equal(readFileSync(scene, 'utf8'), bytes, 'the scene is as it was');
  } finally {
    await server.stop();
    sweep(project);
  }
}

/**
 * A hidden editor nobody calls quits once the project's idle minutes pass, and the next call that
 * needs it opens it again with the scenes it had open. Calls that never reach the editor keep it
 * open too, and so does a scene with unsaved edits. A fixture plugin marks the edited scene unsaved
 * while `dirty.flag` exists, since no tool leaves a scene unsaved.
 */
export async function testAnUnusedHiddenEditorQuitsAndOpensAgain(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('idle editor regression skipped (Godot not found)');
    return;
  }
  const project = realpathSync.native(mkdtempSync(join(tmpdir(), 'gdharness-idle-editor-')));
  const home = join(project, 'home');
  mkdirSync(home);
  writeFileSync(join(home, '.gdignore'), '');
  installAddons(project);
  mkdirSync(join(project, 'addons', 'dirty'));
  writeFileSync(
    join(project, 'addons', 'dirty', 'plugin.cfg'),
    '[plugin]\n\nname="Dirty"\ndescription=""\nauthor=""\nversion="1"\nscript="plugin.gd"\n',
  );
  writeFileSync(
    join(project, 'addons', 'dirty', 'plugin.gd'),
    [
      '@tool',
      'extends EditorPlugin',
      '',
      '',
      'func _enter_tree() -> void:',
      '\tvar look := Timer.new()',
      '\tlook.wait_time = 0.5',
      '\tlook.autostart = true',
      '\tlook.timeout.connect(_mark)',
      '\tadd_child(look)',
      '',
      '',
      'func _mark() -> void:',
      '\tif FileAccess.file_exists("res://dirty.flag") and EditorInterface.get_edited_scene_root() != null:',
      '\t\tEditorInterface.mark_scene_as_unsaved()',
      '',
    ].join('\n'),
  );
  // Three seconds, so the case waits seconds rather than the ten minutes a project gets by default.
  writeFileSync(
    join(project, 'project.godot'),
    'config_version=5\n\n[application]\n\nconfig/name="IdleEditor"\n\n[editor_plugins]\n\n' +
      'enabled=PackedStringArray("res://addons/gdharness_editor/plugin.cfg", "res://addons/dirty/plugin.cfg")\n\n' +
      '[gdharness]\n\neditor/idle_close_minutes=0.05\n',
  );
  writeFileSync(join(project, 'main.tscn'), '[gd_scene format=3]\n\n[node name="Main" type="Node2D"]\n');
  writeFileSync(join(project, 'other.tscn'), '[gd_scene format=3]\n\n[node name="Other" type="Node3D"]\n');
  const record = join(project, '.godot', 'gdharness-editor-idle.json');
  const server = new ServerProcess({
    env: {
      GODOT_PATH: godotPath,
      GDHARNESS_PROJECT: project,
      GDHARNESS_BRIDGE_PORT: String(await reservePort()),
      GDHARNESS_LSP_PORT: String(await reservePort()),
      GDHARNESS_DAP_PORT: String(await reservePort()),
      GDHARNESS_ACTIVITY_MS: '500',
      // The reopen's call waits for the editor as long as the first open is waited for below.
      GDHARNESS_EDITOR_RESTART_TIMEOUT_MS: '180000',
      HOME: home,
      USERPROFILE: home,
      APPDATA: home,
      LOCALAPPDATA: home,
      XDG_CONFIG_HOME: home,
      XDG_DATA_HOME: home,
      XDG_CACHE_HOME: home,
      GDHARNESS_RUNTIME_DIR: join(home, 'runtime'),
    },
  });
  const call = async (name: string, args: Record<string, unknown>): Promise<JsonRpcMessage> =>
    await server.request('tools/call', { name, arguments: args }, 240_000);
  const editor = async (): Promise<unknown> =>
    get(parseTextContent(await call('editor_status', {})), 'editor');
  const connectedWithScenes = async (): Promise<unknown> => {
    let status: unknown = null;
    for (let waited = 0; waited < 180_000; waited += 500) {
      status = await editor();
      if (get(status, 'connected') === true && typeof get(status, 'editedScene') === 'string') {
        return status;
      }
      await delay(500);
    }
    return assert.fail(`the hidden editor connected with its scenes: ${JSON.stringify(status)}`);
  };
  const scenes = (status: unknown): unknown[] => [get(status, 'editedScene'), get(status, 'openScenes')];
  // Nothing asked of the server, so only the editor's own clock decides.
  const untouchedFor = async (ms: number, pid: number): Promise<boolean> => {
    for (let waited = 0; waited < ms; waited += 250) {
      if (!alive(pid) || existsSync(record)) {
        return false;
      }
      await delay(250);
    }
    return true;
  };
  try {
    const imported = await runImport(godotPath, project);
    assert.ok(imported.ok, `the fixture's first import failed: ${JSON.stringify(imported)}`);
    mkdirSync(join(project, '.godot', 'editor'), { recursive: true });
    writeFileSync(
      join(project, '.godot', 'editor', 'editor_layout.cfg'),
      '[EditorNode]\n\nopen_scenes=PackedStringArray("res://main.tscn", "res://other.tscn")\n' +
        'current_scene="res://main.tscn"\n',
    );
    await server.initialize('idle-editor');
    const opened = await call('editor_launch', { op: 'open', projectPath: project, hidden: true });
    assert.notEqual(get(opened.result, 'isError'), true, textOf(opened) ?? '');
    const first = await connectedWithScenes();
    const firstPid = asNumber(get(first, 'editorPid'));
    const shown = ['res://main.tscn', ['res://main.tscn', 'res://other.tscn']];
    assert.deepEqual(scenes(first), shown, JSON.stringify(first));

    // A layout the editor wrote half a second after a change, before a switch of tabs it never
    // writes. Past the write it makes once its restored scenes are open.
    const layout = join(project, '.godot', 'editor', 'editor_layout.cfg');
    await delay(2000);
    const written = readFileSync(layout, 'utf8');
    assert.match(
      written,
      /^current_scene="res:\/\/main\.tscn"$/m,
      `the layout names the scene in front: ${written}`,
    );
    writeFileSync(layout, written.replace(/^current_scene=.*$/m, 'current_scene="res://other.tscn"'));
    await anUnusedEditorQuitsAndWritesItsRecord({ call, firstPid, record, editor });
    assert.match(
      readFileSync(layout, 'utf8'),
      /^current_scene="res:\/\/main\.tscn"$/m,
      'the editor quitting keeps the scene that was in front',
    );
    const secondPid = await aSaveFromTheEditorIsTheFirstCallAfterTheQuit({
      call,
      project,
      record,
      connectedWithScenes,
      scenes,
      shown,
      firstPid,
    });
    await anUnusedEditorQuitsAndWritesItsRecord({ call, firstPid: secondPid, record, editor });
    await theUnusedEditorOpensAgainAndAnUnsavedOneStays({
      call,
      project,
      record,
      editor,
      connectedWithScenes,
      scenes,
      untouchedFor,
      shown,
      firstPid: secondPid,
    });
  } finally {
    await call('editor_launch', { op: 'close' }).catch(() => undefined);
    await server.stop();
    for (const { pid } of await endEnginesUnder(project)) {
      console.log(`ended engine ${pid}, which was still holding the idle editor fixture`);
    }
    sweep(project);
  }
}

/** What the idle editor case hands its first stretch: the calls and the editor it opened. */
interface IdleEditorFirstStretch {
  call: (name: string, args: Record<string, unknown>) => Promise<JsonRpcMessage>;
  firstPid: number;
  record: string;
  editor: () => Promise<unknown>;
}

/** Calls that never reach the editor keep it open, and with none it writes its record and quits. */
async function anUnusedEditorQuitsAndWritesItsRecord(fixture: IdleEditorFirstStretch): Promise<void> {
  const { call, firstPid, record, editor } = fixture;
  // With no game running this call asks the editor nothing, so what keeps it open is the server's word.
  for (let waited = 0; waited < 8000; waited += 400) {
    assert.match(
      textOf(await call('runtime_inspect', { op: 'tree' })) ?? '',
      /^No game with the runtime addon/,
    );
    assert.ok(alive(firstPid) && !existsSync(record), `calls keep the editor open, at ${waited}ms`);
    await delay(400);
  }

  // No call now: the editor writes its record and quits.
  let quit = false;
  for (let waited = 0; waited < 60_000 && !quit; waited += 250) {
    quit = existsSync(record) && !alive(firstPid);
    await delay(250);
  }
  assert.ok(quit, 'the unused editor wrote its record and quit');
  const written: unknown = JSON.parse(readFileSync(record, 'utf8'));
  assert.deepEqual(
    [get(written, 'pid'), get(written, 'idleMinutes'), get(written, 'scenes')],
    [firstPid, 0.05, ['res://main.tscn', 'res://other.tscn']],
    JSON.stringify(written),
  );
  const gone = await editor();
  assert.deepEqual(
    [get(gone, 'connected'), get(gone, 'quitUnused', 'editorPid'), get(gone, 'quitUnused', 'scenes')],
    [false, firstPid, ['res://main.tscn', 'res://other.tscn']],
    JSON.stringify(gone),
  );
}

/**
 * A save of the editor's copy is the call that reopens the quit editor, and it finds the scene open
 * again as it was left. Answers the pid of the editor it opened.
 */
async function aSaveFromTheEditorIsTheFirstCallAfterTheQuit(fixture: {
  call: IdleEditorFirstStretch['call'];
  project: string;
  record: string;
  connectedWithScenes: () => Promise<unknown>;
  scenes: (status: unknown) => unknown[];
  shown: unknown[];
  firstPid: number;
}): Promise<number> {
  const { call, project, record, connectedWithScenes, scenes, shown, firstPid } = fixture;
  const saved = await call('scene_create', {
    op: 'save',
    projectPath: project,
    scenePath: 'other.tscn',
    from: 'editor',
  });
  const answer = parseTextContent(saved);
  assert.equal(get(answer, 'from'), 'editor', `the save was the editor's: ${textOf(saved)}`);
  assert.equal(get(answer, 'writtenBy'), 'the editor', `and said so: ${textOf(saved)}`);
  const again = await connectedWithScenes();
  const pid = asNumber(get(again, 'editorPid'));
  assert.notEqual(pid, firstPid, `the save opened the editor again: ${JSON.stringify(again)}`);
  assert.deepEqual(scenes(again), shown, `with the scenes it had open: ${JSON.stringify(again)}`);
  assert.equal(existsSync(record), false, 'and the record gone');
  return pid;
}

/** What the idle editor case hands its second stretch. */
interface IdleEditorSecondStretch extends IdleEditorFirstStretch {
  project: string;
  connectedWithScenes: () => Promise<unknown>;
  scenes: (status: unknown) => unknown[];
  untouchedFor: (ms: number, pid: number) => Promise<boolean>;
  shown: unknown[];
}

/** The call that needs the quit editor opens it again hidden, and an editor with unsaved edits stays open. */
async function theUnusedEditorOpensAgainAndAnUnsavedOneStays(
  fixture: IdleEditorSecondStretch,
): Promise<void> {
  const { call, project, record, editor, connectedWithScenes, scenes, untouchedFor, shown, firstPid } =
    fixture;
  const asked = await call('project_settings', {
    op: 'get',
    projectPath: project,
    setting: 'application/config/name',
    from: 'editor',
  });
  assert.match(
    textOf(asked) ?? '',
    /IdleEditor/,
    `the call that needed it opened it again: ${textOf(asked)}`,
  );
  const again = await connectedWithScenes();
  const againPid = asNumber(get(again, 'editorPid'));
  assert.notEqual(againPid, firstPid, JSON.stringify(again));
  assert.equal(get(again, 'hidden'), true, `opened hidden again: ${JSON.stringify(again)}`);
  assert.deepEqual(scenes(again), shown, `with the scenes it had open: ${JSON.stringify(again)}`);
  assert.equal(existsSync(record), false, 'and the record gone');

  writeFileSync(join(project, 'dirty.flag'), '');
  assert.ok(await untouchedFor(8000, againPid), 'an editor with unsaved edits stays open');
  const dirty = await editor();
  assert.deepEqual(
    [get(dirty, 'connected'), get(dirty, 'editorPid'), get(dirty, 'unsavedScenes')],
    [true, againPid, ['res://main.tscn']],
    `the edits that kept it: ${JSON.stringify(dirty)}`,
  );
}

/**
 * A call reaching the editor while it registers script classes waits until it has.
 *
 * The editor's progress dialog runs frames of the editor at every step of a task, and the bridge
 * handled calls in those frames. A scene_node add saved its scene there, and the save asked for
 * the script classes again inside the editor's own registration of them. The editor logged "Task
 * 'update_scripts_classes' already exists", and the two registrations walked one list, which crashed
 * the editor at its next scan. Here the scan the first saves start registers forty new classes,
 * while adds to several scenes are kept in flight, so one is waiting whenever the task runs a frame.
 */
export async function testACallWaitsOutTheEditorsProgressTask(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('editor progress task regression skipped (Godot not found)');
    return;
  }
  const project = realpathSync.native(mkdtempSync(join(tmpdir(), 'gdharness-editor-task-')));
  const home = join(project, 'home');
  mkdirSync(home);
  // Kept out of the editor's scans, which would otherwise import the editor's own settings and
  // caches as it writes them, for seconds at a time.
  writeFileSync(join(home, '.gdignore'), '');
  installAddons(project);
  writeFileSync(
    join(project, 'project.godot'),
    'config_version=5\n\n[application]\n\nconfig/name="EditorTask"\n\n[editor_plugins]\n\n' +
      'enabled=PackedStringArray("res://addons/gdharness_editor/plugin.cfg")\n',
  );
  const scenes = Array.from({ length: 6 }, (_, at) => `scene_${String(at)}.tscn`);
  for (const scene of scenes) {
    writeFileSync(join(project, scene), '[gd_scene format=3]\n\n[node name="Root" type="Node"]\n');
  }
  const server = new ServerProcess({
    env: {
      GODOT_PATH: godotPath,
      GDHARNESS_PROJECT: project,
      GDHARNESS_BRIDGE_PORT: String(await reservePort()),
      GDHARNESS_LSP_PORT: String(await reservePort()),
      GDHARNESS_DAP_PORT: String(await reservePort()),
      HOME: home,
      USERPROFILE: home,
      APPDATA: home,
      LOCALAPPDATA: home,
      XDG_CONFIG_HOME: home,
      XDG_DATA_HOME: home,
      XDG_CACHE_HOME: home,
      GDHARNESS_RUNTIME_DIR: join(home, 'runtime'),
    },
  });
  const call = async (name: string, args: Record<string, unknown>): Promise<JsonRpcMessage> =>
    await server.request('tools/call', { name, arguments: args }, 240_000);
  try {
    const imported = await runImport(godotPath, project);
    assert.ok(imported.ok, `the fixture's first import failed: ${JSON.stringify(imported)}`);
    await server.initialize('editor-task');
    const opened = await call('editor_launch', { op: 'open', projectPath: project, hidden: true });
    assert.notEqual(get(opened.result, 'isError'), true, textOf(opened) ?? '');
    let connected = false;
    for (let waited = 0; waited < 180_000 && !connected; waited += 500) {
      await delay(500);
      connected = get(parseTextContent(await call('editor_status', {})), 'editor', 'connected') === true;
    }
    assert.ok(connected, 'the hidden editor connected');
    // Started on an empty script reference cache, made for this engine: without one the editor walks
    // its file list on a thread while the scans below free it, and crashed.
    const made = join(home, 'gdharness', 'script-docs');
    assert.ok(
      existsSync(made) && readdirSync(made).some((name) => /^[0-9a-f]{16}\.res$/.test(name)),
      `the hidden editor's empty script reference cache was made: ${existsSync(made) ? readdirSync(made).join(', ') : 'no folder'}`,
    );

    const classes = 40;
    const added = await addsInFlightWhileTheEditorRegistersNewClasses({
      call,
      project,
      scenes,
      server,
      classes,
    });
    await theEditorFinishesScanningAndEachSceneKeptItsAdds({ call, project, scenes, added, classes });
  } finally {
    await call('editor_launch', { op: 'close' }).catch(() => undefined);
    await server.stop();
    for (const { pid } of await endEnginesUnder(project)) {
      console.log(`ended engine ${pid}, which was still holding the editor task fixture`);
    }
    sweep(project);
  }
}

/** What the progress task case hands the stretch that adds to scenes while the editor registers classes. */
interface EditorTaskAdds {
  call: (name: string, args: Record<string, unknown>) => Promise<JsonRpcMessage>;
  project: string;
  scenes: string[];
  classes: number;
}

/** Writes the new classes, keeps adds to every scene in flight, and returns the names each scene took. */
async function addsInFlightWhileTheEditorRegistersNewClasses(
  fixture: EditorTaskAdds & { server: ServerProcess },
): Promise<string[][]> {
  const { call, project, scenes, server, classes } = fixture;
  mkdirSync(join(project, 'many'));
  for (let at = 0; at < classes; at += 1) {
    writeFileSync(
      join(project, 'many', `many_${String(at)}.gd`),
      `class_name GdhMany${String(at)}\nextends RefCounted\n\nvar held: int = ${String(at)}\n`,
    );
  }
  // Each save has the editor scan, and the first scan finds the new classes and registers them.
  // For a fixed time, since every save asks for another scan.
  const until = Date.now() + 8000;
  const added: string[][] = scenes.map(() => []);
  const refused: string[] = [];
  await Promise.all(
    scenes.map(async (scene, which) => {
      for (let at = 0; (Date.now() < until || at < 3) && refused.length === 0; at += 1) {
        const name = `Added${String(at)}`;
        const reply = await call('scene_node', {
          projectPath: project,
          scenePath: `res://${scene}`,
          op: 'add',
          nodeType: 'Node',
          nodeName: name,
        });
        if (get(reply.result, 'isError') === true) {
          refused.push(`${scene} ${name}: ${textOf(reply) ?? ''}`);
        } else {
          added[which]?.push(name);
        }
      }
    }),
  );
  const log = readFileSync(join(project, '.godot', 'gdharness-editor.log'), 'utf8');
  assert.doesNotMatch(
    log,
    /Task '\w+' already exists|Do not use progress dialog/,
    `no call ran inside the editor's task: ${log.slice(0, 3000)}`,
  );
  const bridgeSaid = server.stderr
    .split('\n')
    .filter((line) => line.includes('GodotBridge'))
    .join('\n');
  assert.deepEqual(
    refused,
    [],
    `every add was answered. The editor's log ends: ${log.slice(-4000)}\nThe bridge said: ${bridgeSaid.slice(-4000)}`,
  );
  return added;
}

/** The editor finishes scanning, registers the new classes, and every scene holds the nodes added to it. */
async function theEditorFinishesScanningAndEachSceneKeptItsAdds(
  fixture: EditorTaskAdds & { added: string[][] },
): Promise<void> {
  const { call, project, scenes, added, classes } = fixture;
  let idle = false;
  for (let waited = 0; waited < 120_000 && !idle; waited += 500) {
    const scan = get(parseTextContent(await call('editor_status', {})), 'editor', 'scan');
    idle = get(scan, 'scanning') === false && get(scan, 'importing') === false;
    if (!idle) {
      await delay(500);
    }
  }
  assert.ok(idle, 'the editor finished scanning');
  assert.ok(
    added.every((names) => names.length >= 3),
    `each scene took its adds: ${JSON.stringify(added)}`,
  );
  const cache = readFileSync(join(project, '.godot', 'global_script_class_cache.cfg'), 'utf8');
  assert.ok(
    cache.includes(`GdhMany${String(classes - 1)}`),
    'the editor registered the new classes, which is the task the adds met',
  );
  scenes.forEach((scene, which) => {
    const saved = readFileSync(join(project, scene), 'utf8');
    for (const name of added[which] ?? []) {
      assert.ok(
        saved.includes(`[node name="${name}" type="Node" parent="."`),
        `${scene} holds ${name}: ${saved}`,
      );
    }
  });
}
