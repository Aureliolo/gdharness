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
import { idleClosed, idleSettled, portsIn, usesTheEditorOf } from '../../src/idle-close.js';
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
import { ENGINE_CALL_TIMEOUT_MS, runnerPrefix } from '../support/regression/played-games.js';
import { standInEngine } from '../support/regression/playing-editor.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { writeTree } from '../support/regression/scene-trees.js';
import { withStdioServer } from '../support/regression/stdio-server.js';
import { delay } from '../support/regression/waiting.js';
import { listenOnAReservedPort, reservePort, ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

const SHUTDOWN_LIMIT_MS = 15_000;

export async function testAnEditorAServerOpenedIsStartedAgain(): Promise<void> {
  for (const opened of [true, false]) {
    await restartAnEditorOpenedByAServerOrNot(opened);
  }
}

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

async function assertAHiddenRestartOfAnEditorOpenedByHandIsRefused(
  server: ServerProcess,
  asked: readonly string[],
): Promise<void> {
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

interface RestartOfAStandIn {
  readonly answer: string;
  readonly asked: readonly string[];
  readonly status: Record<string, unknown>;
}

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

export async function testAnEditorWithNoWindowIsNotRestartedIntoOne(): Promise<void> {
  const { answer, asked, status } = await restartAStandIn({ hidden: true }, {});
  assert.match(answer, /runs headless or hidden and was not opened by this server/, answer);
  assert.match(answer, /would put one on the desktop/, answer);
  assert.match(answer, /editor_launch close/, 'the steps that work are named');
  assert.match(answer, /editor_launch open with hidden: true/, answer);
  assert.equal(asked.includes('restart_editor'), false, 'and the editor was asked nothing');
  assert.equal(status['connected'], true, 'and it is left connected');
}

export async function testAHiddenRestartOfAnEditorWithNoWindowIsRefusedTruly(): Promise<void> {
  const { answer, asked } = await restartAStandIn({ hidden: true }, { hidden: true });
  assert.match(answer, /restarts itself with a window, so it cannot come back hidden/, answer);
  assert.doesNotMatch(answer, /as it was|opened by hand/, 'a window is not how it was');
  assert.equal(asked.includes('restart_editor'), false, 'and the editor was asked nothing');
}

export async function testAnEditorWithNoWindowRestartsWhenAWindowIsAskedFor(): Promise<void> {
  const { asked, answer } = await restartAStandIn({ hidden: true }, { hidden: false });
  assert.ok(asked.includes('restart_editor'), `the editor is asked to restart itself: ${answer}`);
}

export async function testAnEditorOpenedByHandWithAWindowRestartsAsItWas(): Promise<void> {
  const plain = await restartAStandIn({ hidden: false }, {});
  assert.ok(plain.asked.includes('restart_editor'), `asked to restart itself: ${plain.answer}`);
  const wanting = await restartAStandIn({ hidden: false }, { hidden: true });
  assert.match(wanting.answer, /opened by hand, and restarts itself as it was/, wanting.answer);
  assert.equal(wanting.asked.includes('restart_editor'), false);
}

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

export async function testAnEditorStartedByAHiddenEditorIsHiddenToo(): Promise<void> {
  const { answer, asked } = await restartAStandIn({ hidden: true, started_by_an_editor: true }, {});
  assert.match(answer, /runs headless or hidden and was not opened by this server/, answer);
  assert.equal(asked.includes('restart_editor'), false, 'and the editor was asked nothing');
}

export async function testARestartFollowsTheHiddenEditorStatusReports(): Promise<void> {
  for (const hidden of [true, false]) {
    const { status, asked } = await restartAStandIn({ hidden }, {});
    assert.equal(status['hidden'], hidden, JSON.stringify(status));
    assert.equal(asked.includes('restart_editor'), !hidden, `hidden ${String(hidden)}`);
  }
}

export async function testAnEditorThatNeverSaidItHasNoWindowIsNotRestarted(): Promise<void> {
  const unsaid = await restartAStandIn({ hidden: undefined }, {});
  assert.match(unsaid.answer, /did not say whether it has a window/, unsaid.answer);
  assert.equal(unsaid.asked.includes('restart_editor'), false, 'it was asked nothing');
  const accepted = await restartAStandIn({ hidden: undefined }, { hidden: false });
  assert.ok(accepted.asked.includes('restart_editor'), 'and hidden: false accepts a window');
}

export function testTheLaunchDescriptionSaysWhatARestartOfAnotherEditorDoes(): void {
  assert.match(
    toolSpec('editor_launch')?.answer ?? '',
    /One opened by hand restarts itself and comes back with a window, so one with no window is refused unless hidden: false accepts one\./,
  );
}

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

export async function testAStatusDuringArrivalIsOfOneMoment(): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-status-arrival-'));
  writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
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
  const watchdog = setTimeout(() => {
    console.error(
      `testAStatusDuringArrivalIsOfOneMoment is still running. Its phases:\n${phases.join('\n')}\nThe shim was called as:\n${shimCalls()}\n${server.stderr.slice(-4000)}`,
    );
  }, 120_000);
  watchdog.unref();
  try {
    await server.initialize('regression-test');
    mark('initialised');
    const arrival: StatusArrival = { project, port, held, server, lspPort, dapPort, mark, marked, shimCalls };
    for (; attempts < (held === null ? 20 : 1) && met === 0; attempts += 1) {
      if (await attemptAStatusDuringArrival(arrival, attempts)) {
        met += 1;
      }
    }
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

function callsOfThePsShim(held: string | null): string {
  const calls = held === null ? '' : join(held, 'calls');
  return calls !== '' && existsSync(calls) ? readFileSync(calls, 'utf8') : '(none)';
}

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

async function waitForTheFirstReadToBeHeld(held: string): Promise<boolean> {
  const first = join(held, 'first');
  for (let waited = 0; !existsSync(first) && waited < 10_000; waited += 10) {
    await delay(10);
  }
  return existsSync(first);
}

async function waitForTheEditorToReadAsGone(server: ServerProcess): Promise<void> {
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

  const silentPort = await reservePort();
  const silentServer = new ServerProcess({
    env: {
      GDHARNESS_BRIDGE_PORT: String(silentPort),
      GODOT_PATH: join(tmpdir(), 'gdharness-no-such-engine'),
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

export async function testARestartWaitsForTheOldEditorToGo(): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-slow-exit-'));
  writeFileSync(
    join(project, 'project.godot'),
    '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="SlowExit"\n',
  );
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
    assert.deepEqual(hidden.start, { hidden: true, silent: true, until: null, draws: false });
    assert.equal(hidden.projectPath, project);
  } finally {
    sweep(project);
  }
}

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
    const modified = await call({ op: 'modify', properties: {} });
    assert.match(modified, /"ok": true/, modified);
    const refused = await call({ op: 'modify', properties: { nonesuch: 1 } });
    assert.match(
      refused,
      /^The editor answered resource_edit modify with an error: Theme has no property nonesuch/,
      refused,
    );
  });
}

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

export async function testAnEditorCloseWaitsForItToGo(): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-close-'));
  const spelled = project.replaceAll('\\', '/');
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
    assert.equal(get(closed.after, 'connected'), false, JSON.stringify(closed.after));
    assert.equal(get(closed.after, 'mayYetConnect'), false, JSON.stringify(closed.after));
    assert.equal(get(closed.after, 'closedHere', 'editorPid'), leaving, JSON.stringify(closed.after));
    assert.equal(get(refused.after, 'closedHere'), undefined, JSON.stringify(refused.after));
    assert.deepEqual(
      get(answered, 'savedScenes'),
      ['res://main.tscn', 'res://level.tscn'],
      `the close names the scenes it saved: ${closed.answer}`,
    );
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

export async function testACallMetByAnEditorQuittingUnusedIsAskedAgain(): Promise<void> {
  await aCallMetByAnEditorQuitting(false);
}

export async function testACallAnEditorQuittingUnusedLeftUnansweredIsAskedAgain(): Promise<void> {
  await aCallMetByAnEditorQuitting(true);
}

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
    const firstPid = (dropsItsReply ? quitting.pid : first.pid) ?? 0;
    const heardFirst = await anEditor(firstPid, (socket, message) => {
      if (message['tool'] !== 'get_project_setting') {
        socket.send(JSON.stringify({ type: 'tool_result', id: message['id'], success: true, result: {} }));
        return;
      }
      answeredFirst.push(message['tool']);
      if (dropsItsReply) {
        socket.terminate();
        return;
      }
      // A socket destroyed with unread messages is reset, and on Windows the reset can drop the reply.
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
    await delay(600);
    const told = heardFirst.length;
    await delay(1000);
    assert.equal(heardFirst.length, told, `nothing is said without calls: ${heardFirst.join(', ')}`);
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
  assert.ok(answerable.size > 0, 'no op has an editor side, so this compared two empty sets');
  assert.deepEqual([...offered].toSorted(), [...answerable].toSorted());
}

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

interface IdleEditorFirstStretch {
  call: (name: string, args: Record<string, unknown>) => Promise<JsonRpcMessage>;
  firstPid: number;
  record: string;
  editor: () => Promise<unknown>;
}

async function anUnusedEditorQuitsAndWritesItsRecord(fixture: IdleEditorFirstStretch): Promise<void> {
  const { call, firstPid, record, editor } = fixture;
  for (let waited = 0; waited < 8000; waited += 400) {
    assert.match(
      textOf(await call('runtime_inspect', { op: 'tree' })) ?? '',
      /^No game with the runtime addon/,
    );
    assert.ok(alive(firstPid) && !existsSync(record), `calls keep the editor open, at ${waited}ms`);
    await delay(400);
  }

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

interface IdleEditorSecondStretch extends IdleEditorFirstStretch {
  project: string;
  connectedWithScenes: () => Promise<unknown>;
  scenes: (status: unknown) => unknown[];
  untouchedFor: (ms: number, pid: number) => Promise<boolean>;
  shown: unknown[];
}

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

interface EditorTaskAdds {
  call: (name: string, args: Record<string, unknown>) => Promise<JsonRpcMessage>;
  project: string;
  scenes: string[];
  classes: number;
}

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
  for (const [which, scene] of scenes.entries()) {
    const saved = readFileSync(join(project, scene), 'utf8');
    for (const name of added[which] ?? []) {
      assert.ok(
        saved.includes(`[node name="${name}" type="Node" parent="."`),
        `${scene} holds ${name}: ${saved}`,
      );
    }
  }
}

export function testOnlyACallOnTheEditorsProjectKeepsItOpen(): void {
  const own = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-own-'));
  const other = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-other-'));
  try {
    assert.equal(usesTheEditorOf('editor_status', own, own), true, 'its own project');
    assert.equal(
      usesTheEditorOf('runtime_inspect', `${own}/`, own),
      true,
      'its own project, spelt otherwise',
    );
    assert.equal(usesTheEditorOf('runtime_inspect', other, own), false, 'another folder');
    assert.equal(usesTheEditorOf('editor_run', null, own), true, 'a call naming no project');
    assert.equal(usesTheEditorOf('project_info', own, own), false, 'a tool that never asks the editor');
  } finally {
    sweep(own);
    sweep(other);
  }
}

export function testAHeadlessHiddenEditorRefusesACaptureNamingTheCall(): void {
  const addon = readFileSync(
    join(
      import.meta.dirname,
      '..',
      '..',
      'src',
      'godot',
      'addons',
      'gdharness_editor',
      'tools',
      'view_tools.gd',
    ),
    'utf8',
  );
  assert.match(addon, /editor_launch open with hidden: true and draws: true/);
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-draws-'));
  try {
    writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
    assert.throws(() => editorOpenOptionsOf(['open', '--draws'], project), /--draws is for a hidden editor/);
    assert.equal(editorOpenOptionsOf(['open', '--hidden', '--draws'], project).start.draws, true);
  } finally {
    sweep(project);
  }
}
