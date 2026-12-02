import assert from 'node:assert/strict';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { runImport } from '../../src/headless.js';
import { SERVER_VERSION } from '../../src/server-version.js';
import { installAddons } from '../../src/setup.js';
import type { ChildProcess } from '../../src/spawn.js';
import { spawnHidden } from '../../src/spawn.js';
import { writeWhole } from '../../src/whole-file.js';
import { greeting } from '../support/greeting.js';
import { asNumber, get, text } from '../support/json.js';
import { isRecord, parseTextContent, textOf } from '../support/json-rpc.js';
import { killTheTree } from '../support/regression/other-project-editor.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { FAKE_EDITOR_PID } from '../support/regression/playing-editor.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { delay } from '../support/regression/waiting.js';
import { reservePort, ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

/**
 * A tool the editor turns away because it is busy is asked for again until the editor takes it.
 * The wait runs from the last time the editor moved on, up to ten times the wait, and the caller is
 * told what the editor was doing when it gives up. A hidden editor registering forty new classes
 * took over thirty seconds, stepping all the while, and calls were refused at thirty.
 *
 * A save during a scan updates the file list the scan's thread is writing out, so the addon turns
 * away every call that could save until the scan is over. The fixture editor turns calls away as
 * told, which a real one does only for as long as a scan lasts. The move is the vehicle because it
 * reports what the editor answered, and the busy answer is the same for every tool.
 */
export async function testAToolWaitsOutTheEditorsScan(): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-move-busy-'));
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-move-busy-rt-'));
  writeFileSync(join(project, 'project.godot'), 'config_version=5\n\n[application]\n\nconfig/name="Busy"\n');
  writeFileSync(join(project, 'hero.tscn'), '[gd_scene format=3]\n\n[node name="Hero" type="Node2D"]\n');
  writeFileSync(
    join(project, 'stage.tscn'),
    '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="PackedScene" path="res://hero.tscn" id="1_hero"]\n\n' +
      '[node name="Stage" type="Node2D"]\n\n[node name="Hero" parent="." instance=ExtResource("1_hero")]\n',
  );
  const port = await reservePort();
  const server = new ServerProcess({
    env: {
      GDHARNESS_BRIDGE_PORT: String(port),
      GDHARNESS_PROJECT: project,
      GDHARNESS_RUNTIME_DIR: runtimeDir,
      GDHARNESS_SCAN_WAIT_MS: '1500',
    },
  });
  let busyFor = 0;
  // Busy until then however many times it is asked, with a mark that moves on each time when moving.
  let busyUntil = 0;
  let moving = false;
  let step = 0;
  const told: string[] = [];
  let editor: WebSocket | null = null;
  /** The editor's answer to files_moved, or null after it sent the busy answer itself. */
  const answerFilesMoved = (socket: WebSocket, id: unknown): Record<string, unknown> | null => {
    const busy = busyFor > 0 || Date.now() < busyUntil;
    told.push(busy ? 'busy' : 'done');
    if (!busy) {
      return { retargetedTabs: [], reloadedScenes: ['res://stage.tscn'], unsavedScenes: [] };
    }
    busyFor -= 1;
    step += moving ? 1 : 0;
    socket.send(
      JSON.stringify({
        type: 'tool_result',
        id,
        success: false,
        busy: true,
        busyWith: 'running its task "Registering global classes"',
        progress: `Registering global classes...\nGdhMany${String(step)}`,
        error: 'The editor is running its task "Registering global classes", so files_moved was not run.',
      }),
    );
    return null;
  };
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
    socket.on('message', (raw: Buffer) => {
      const message: unknown = JSON.parse(String(raw));
      if (!isRecord(message) || message['type'] !== 'tool_invoke') {
        return;
      }
      const tool = String(message['tool']);
      let result: Record<string, unknown> = {};
      if (tool === 'scan_status') {
        result = { scanning: false, importing: false, pending: false };
      } else if (tool === 'files_moved') {
        const answered = answerFilesMoved(socket, message['id']);
        if (answered === null) {
          return;
        }
        result = answered;
      }
      socket.send(JSON.stringify({ type: 'tool_result', id: message['id'], success: true, result }));
    });
    socket.send(JSON.stringify(greeting(project, { editor_pid: FAKE_EDITOR_PID })));
    let knows = false;
    for (let waited = 0; waited < 10_000 && !knows; waited += 100) {
      await delay(100);
      const status = await server.request('tools/call', { name: 'editor_status', arguments: {} });
      knows = get(parseTextContent(status), 'editor', 'connected') === true;
    }
    assert.ok(knows, 'the fixture editor should have connected, or this proves nothing');
    const move = async (from: string, to: string, progressToken?: string): Promise<unknown> =>
      parseTextContent(
        await server.request(
          'tools/call',
          {
            name: 'resource_edit',
            arguments: { op: 'move', projectPath: project, resourcePath: from, newPath: to },
            ...(progressToken === undefined ? {} : { _meta: { progressToken } }),
          },
          60_000,
        ),
      );

    busyFor = 1;
    const waited = await move('res://hero.tscn', 'res://actors/hero.tscn', 'moving');
    assert.deepEqual(
      told,
      ['busy', 'done'],
      `the editor busy once is asked again: ${JSON.stringify(waited)}`,
    );
    const heard = server.notifications
      .filter((message) => message.method === 'notifications/progress')
      .map((message) => (isRecord(message.params) ? message.params : {}))
      .filter((params) => params['progressToken'] === 'moving')
      .map((params) => text(params['message']));
    assert.deepEqual(
      heard,
      ['Waiting for the editor, which is running its task "Registering global classes".'],
      'a call waiting on the editor is told what the editor is doing',
    );
    assert.deepEqual(get(waited, 'editor', 'reloadedScenes'), ['res://stage.tscn'], JSON.stringify(waited));
    assert.equal(get(waited, 'ok'), true, JSON.stringify(waited));

    // A task that keeps stepping for twice the wait is waited for.
    told.length = 0;
    busyFor = 0;
    moving = true;
    busyUntil = Date.now() + 3000;
    const stepped = await move('res://actors/hero.tscn', 'res://hero.tscn');
    assert.equal(
      get(stepped, 'ok'),
      true,
      `a task moving on past the wait is waited for: ${JSON.stringify(stepped)}`,
    );
    assert.equal(told.at(-1), 'done', told.join(', '));

    told.length = 0;
    moving = false;
    busyUntil = 0;
    busyFor = Number.POSITIVE_INFINITY;
    const gaveUp = await move('res://hero.tscn', 'res://actors/hero.tscn');
    assert.ok(
      told.length >= 2 && told.every((one) => one === 'busy'),
      `asked until the wait ran out: ${told.join(', ')}`,
    );
    assert.match(
      text(get(gaveUp, 'note')),
      /The editor was running its task "Registering global classes" and had not moved on in 2 s, so files_moved was not run and nothing it would change was changed\. Ask again once the editor is done\./,
      JSON.stringify(gaveUp),
    );
    assert.equal(get(gaveUp, 'ok'), false, 'an editor left on the old paths is not a move that settled');
    assert.ok(
      existsSync(join(project, 'actors', 'hero.tscn')),
      'the move itself is made whatever the editor says',
    );

    // One that keeps stepping is waited for ten times the wait and no longer.
    told.length = 0;
    moving = true;
    const ceiling = Date.now();
    const tooLong = await move('res://actors/hero.tscn', 'res://hero.tscn');
    assert.match(
      text(get(tooLong, 'note')),
      /The editor was running its task "Registering global classes" for all of 15 s, so files_moved was not run/,
      JSON.stringify(tooLong),
    );
    assert.ok(
      Date.now() - ceiling >= 15_000,
      `and waited out the ten times: ${String(Date.now() - ceiling)} ms`,
    );
  } finally {
    editor?.terminate();
    await server.stop();
    sweep(project);
    sweep(runtimeDir);
  }
}

/**
 * An answer too large for the client is written to a file and answered with where.
 *
 * Claude Code closes the connection on a message past 16 MB, which loses the call and every later
 * tool until the server is reconnected by hand. project_test answered 18 MB on one line. Whatever a
 * tool does not bound itself is bounded here. An editor answering five megabytes stands in for it.
 */
export async function testAnAnswerTooLargeToSendIsWrittenToAFile(): Promise<void> {
  const port = await reservePort();
  const server = new ServerProcess({ env: { GDHARNESS_BRIDGE_PORT: String(port) } });
  const open = mkdtempSync(join(tmpdir(), 'gdharness-large-answer-'));
  writeFileSync(join(open, 'project.godot'), 'config_version=5\n');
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
    const large = 'x'.repeat(5_000_000);
    socket.on('message', (raw: Buffer) => {
      const message: unknown = JSON.parse(String(raw));
      if (!isRecord(message) || message['type'] !== 'tool_invoke') {
        return;
      }
      const args = message['args'];
      const whole = isRecord(args) && (args['node_path'] ?? args['nodePath']) === '.';
      socket.send(
        JSON.stringify({
          type: 'tool_result',
          id: message['id'],
          success: true,
          result: { ok: true, small: whole ? 'kept' : 'small', large: whole ? large : 'short' },
        }),
      );
    });
    socket.send(JSON.stringify(greeting(open, { editor_pid: FAKE_EDITOR_PID })));
    let knows = false;
    for (let waited = 0; waited < 10_000 && !knows; waited += 100) {
      await delay(100);
      const status = parseTextContent(
        await server.request('tools/call', { name: 'editor_status', arguments: {} }),
      );
      knows =
        text(get(status, 'editor', 'projectPath')) === open && get(status, 'editor', 'connected') === true;
    }
    assert.ok(knows, 'the fixture editor should have told the server its project, or this proves nothing');

    const call = (nodePath: string) =>
      server.request('tools/call', {
        name: 'scene_node',
        arguments: { op: 'get', projectPath: open, scenePath: 'res://main.tscn', nodePath },
      });
    // Beside it, an answer of ordinary size goes as it is, so the case below is about the size.
    const ordinary = parseTextContent(await call('Ordinary'));
    assert.deepEqual(
      [get(ordinary, 'small'), get(ordinary, 'large'), get(ordinary, 'answerTooLarge')],
      ['small', 'short', undefined],
      JSON.stringify(ordinary),
    );

    const answered = await call('.');
    const sent = JSON.stringify(answered).length;
    assert.ok(sent < 100_000, `the answer sent is small: ${sent} characters`);
    const answer = parseTextContent(answered);
    assert.equal(get(answer, 'small'), 'kept', `the short fields are kept: ${JSON.stringify(answer)}`);
    assert.equal(get(answer, 'large'), undefined, 'and the long one is not');
    assert.deepEqual(get(answer, 'answerTooLarge', 'leftOut'), ['large'], JSON.stringify(answer));
    const savedAt = get(answer, 'answerTooLarge', 'savedAt');
    assert.ok(Array.isArray(savedAt) && savedAt.length === 1, JSON.stringify(answer));
    const whole: unknown = JSON.parse(readFileSync(String(savedAt[0]), 'utf8'));
    assert.deepEqual(
      [get(whole, 'small'), text(get(whole, 'large')).length],
      ['kept', large.length],
      'the file holds the whole answer',
    );
  } finally {
    editor?.terminate();
    await server.stop();
    sweep(open);
  }
}

/**
 * The editor answers for the project it has open, and a call naming another one is told so.
 *
 * An editor has one project open and no way to look in a second, so it answers about its own
 * whatever path the call names. A server with no project of its own takes whichever editor reaches
 * it, which is every server configured by port alone, and from then on a call naming another
 * project was served from the open one: the caller read their own project's name back in an answer
 * describing somebody else's scenes. The bridge already turns away an editor from elsewhere on the
 * way in. This is the same rule read from the caller's end.
 */
export async function testTheEditorAnswersOnlyForItsOwnProject(): Promise<void> {
  const port = await reservePort();
  const server = new ServerProcess({ env: { GDHARNESS_BRIDGE_PORT: String(port) } });
  // A project on disk, as the editor's own always is: a tool for it checks the project before it
  // asks the editor, and an editor cannot have open a folder holding no project.godot.
  const open = mkdtempSync(join(tmpdir(), 'gdharness-editor-has-this-'));
  writeFileSync(join(open, 'project.godot'), 'config_version=5\n');
  const elsewhere = mkdtempSync(join(tmpdir(), 'gdharness-editor-has-not-'));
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
      if (!isRecord(message) || message['type'] !== 'tool_invoke') {
        return;
      }
      asked.push(String(message['tool']));
      socket.send(
        JSON.stringify({
          type: 'tool_result',
          id: message['id'],
          success: true,
          result: { ok: true, nodes: [], answered_by: 'the fixture editor' },
        }),
      );
    });
    socket.send(JSON.stringify(greeting(open, { editor_pid: FAKE_EDITOR_PID })));

    let knows = false;
    for (let waited = 0; waited < 10_000 && !knows; waited += 100) {
      await delay(100);
      const status = await server.request('tools/call', { name: 'editor_status', arguments: {} });
      // Connected as well as named: a process that greets without a server's mark is looked up
      // before it is taken as the editor, and until then nothing is refused on its account.
      knows =
        text(get(parseTextContent(status), 'editor', 'projectPath')) === open &&
        get(parseTextContent(status), 'editor', 'connected') === true;
    }
    assert.ok(knows, 'the fixture editor should have told the server its project, or this proves nothing');

    // A call only an editor answers: scene_tree and scene_node read the other project's file without
    // one, and a scene write goes through a headless engine there.
    const other = await server.request('tools/call', {
      name: 'project_settings',
      arguments: { op: 'get', projectPath: elsewhere, setting: 'application/config/name', from: 'editor' },
    });
    const refused = textOf(other) ?? JSON.stringify(other);
    // By its process id too: a headless engine run that holds the bridge has no window to look for.
    assert.ok(
      refused.includes(`the editor on this bridge (pid ${FAKE_EDITOR_PID}) has`),
      `the refusal names the open project and what holds it: ${refused}`,
    );
    assert.match(refused, /gdharness-editor-has-not/, `and the one that was asked for: ${refused}`);
    assert.equal(
      asked.includes('get_project_setting'),
      false,
      'and the editor was never asked about a project it cannot see',
    );

    // Beside it, the project the editor does have: the same call reaches the editor and comes back
    // with the editor's own answer. Without this the fixture is satisfied by a bridge that refuses
    // everything, which is what a broken one does.
    const its = await server.request('tools/call', {
      name: 'scene_node',
      arguments: { op: 'get', projectPath: open, scenePath: 'res://main.tscn', nodePath: '.' },
    });
    assert.equal(
      text(get(parseTextContent(its), 'answered_by')),
      'the fixture editor',
      `the editor's own project is served: ${textOf(its) ?? JSON.stringify(its)}`,
    );
    assert.deepEqual(
      asked.filter((one) => one === 'get_node_properties'),
      ['get_node_properties'],
      'and the call reached the editor exactly once',
    );
  } finally {
    editor?.terminate();
    await server.stop();
    sweep(elsewhere);
    sweep(open);
  }
}

/**
 * A config naming a version this server is not is said, rather than left to be worked out.
 *
 * Four versions surround a project and three of them were reported: the addon installed in it, the
 * server answering, and the newest on npm. The fourth is the one the project's own `.mcp.json`
 * names, which is what the client fetches the next time it spawns a server, and nothing looked at
 * it. A downstream project moved a pin it kept elsewhere, ran its reconnect twice, and got the old
 * server both times. Two sessions went into working out which side was lying, and neither was.
 *
 * Silent while the two agree, because a notice that is always there is a notice nobody reads.
 */
export async function testAConfigNamingAnotherVersionIsSaid(): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-pinned-'));
  try {
    writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
    const named = (version: string): void => {
      writeFileSync(
        join(project, '.mcp.json'),
        JSON.stringify({
          mcpServers: { gdharness: { command: 'npx', args: ['-y', `gdharness@${version}`] } },
        }),
      );
    };

    named('0.0.1');
    const stale = new ServerProcess({ env: { GDHARNESS_PROJECT: project } });
    try {
      await stale.initialize('regression-test');
      const asked = await stale.request('tools/call', { name: 'editor_status', arguments: {} });
      // In the status itself, for a caller who went looking, and in the notice, for one who did
      // not: the whole point is that nobody thought to ask, so being asked cannot be the condition.
      const reported = text(get(parseTextContent(asked), 'editor', 'configIs'));
      assert.match(
        reported,
        /gdharness@0\.0\.1/,
        `the status should name what the config asks for: ${reported}`,
      );
      assert.match(
        reported,
        new RegExp(SERVER_VERSION.replaceAll('.', '\\.')),
        `beside the one that is answering: ${reported}`,
      );
      assert.match(reported, /reconnected/, `and what closes the gap: ${reported}`);
      const said = textOf(asked) ?? '';
      assert.match(said, /config_names_another_version/, `and the notice should carry it too: ${said}`);
    } finally {
      await stale.stop();
    }

    // The pairing: a config naming this very server says nothing at all. Without it the fixture is
    // satisfied by a server that reports a disagreement whatever the file holds.
    named(SERVER_VERSION);
    const agreed = new ServerProcess({ env: { GDHARNESS_PROJECT: project } });
    try {
      await agreed.initialize('regression-test');
      const settled = await agreed.request('tools/call', { name: 'editor_status', arguments: {} });
      const quiet = textOf(settled) ?? '';
      assert.equal(
        get(parseTextContent(settled), 'editor', 'configIs'),
        undefined,
        `nothing to say when the two agree: ${quiet}`,
      );
      assert.doesNotMatch(quiet, /config_names_another_version/, `and no notice either: ${quiet}`);
      assert.equal(
        text(get(parseTextContent(settled), 'editor', 'serverVersion')),
        SERVER_VERSION,
        `and it is still the whole status answer: ${quiet}`,
      );
    } finally {
      await agreed.stop();
    }
  } finally {
    sweep(project);
  }
}

/**
 * A value outside the set its schema lists is refused rather than quietly replaced by the default.
 *
 * It is the quietest of the argument faults: the name is right and the type is right, so every
 * check before this one passes it, and then the code reads a word it does not know and takes the
 * default. `direction: "reversed"` answered with what the resource depends on, which is the
 * opposite question, and the answer said `"direction": ""` in a field nobody reads.
 */
export async function testAnUnlistedValueIsRefusedRatherThanDefaulted(): Promise<void> {
  const server = new ServerProcess();
  try {
    await server.initialize('regression-test');
    const misspelled = await server.request('tools/call', {
      name: 'project_dependencies',
      arguments: { projectPath: '/p', resourcePath: 'res://a.tscn', direction: 'reversed' },
    });
    const refused = textOf(misspelled) ?? JSON.stringify(misspelled);
    assert.match(refused, /direction as one of forward, reverse/, `the refusal lists the set: ${refused}`);
    assert.match(refused, /not "reversed"/, `and quotes what arrived: ${refused}`);

    // The spelling the schema does list is not refused at all: it reaches the project and stops
    // where every call with a project that is not there stops.
    const spelled = await server.request('tools/call', {
      name: 'project_dependencies',
      arguments: { projectPath: '/p', resourcePath: 'res://a.tscn', direction: 'reverse' },
    });
    const reached = textOf(spelled) ?? JSON.stringify(spelled);
    assert.match(reached, /Not a Godot project: \/p/, `a listed value is not refused: ${reached}`);

    // A set listed on the elements of a list is checked per element and named by where it sits. One
    // good section beside one typo is the call that would otherwise answer with the good one and
    // never mention that the other was thrown away.
    const sections = await server.request('tools/call', {
      name: 'project_info',
      arguments: { projectPath: '/p', include: ['plugins', 'plugin'] },
    });
    const named = textOf(sections) ?? JSON.stringify(sections);
    assert.match(named, /include\[1\] as one of/, `the stray element is named by position: ${named}`);
    assert.doesNotMatch(named, /include\[0\]/, `and the good one is not: ${named}`);

    // A set of one is a single value, and "one of mark" read as a list cut short.
    const single = await server.request('tools/call', {
      name: 'editor_run',
      arguments: { op: 'profile', since: 'later' },
    });
    const only = textOf(single) ?? JSON.stringify(single);
    assert.match(
      only,
      /^editor_run takes since only as mark, not "later"\./,
      `a set of one is named as such: ${only}`,
    );
  } finally {
    await server.stop();
  }
}

/**
 * A scan that has been asked for and has not started is not a scan that has finished.
 *
 * `EditorFileSystem.scan()` queues rather than runs, so for the first frames after asking, both
 * flags the engine offers are false and a poll reads the scan as over. Downstream: a rescan of a
 * 376-class project answered `ok: true` 296ms in, and the editor then wrote its own stale class
 * list over the cache that had just been corrected. The loss surfaced an hour later in a separate
 * engine as an unknown identifier in a file nobody had touched. Measured here for comparison, a
 * headless editor of 400 scripts takes 1619ms and says so honestly, which is why the fault needs
 * an editor slow enough to be answering something else and cannot be reproduced by waiting.
 *
 * So the editor says `pending` and this is the half that reads it. A fixture editor holds the scan
 * un-started for three polls with every flag the engine has reading false, which is exactly the
 * state that used to answer "finished".
 */
export async function testAScanThatHasNotStartedIsNotFinished(): Promise<void> {
  const port = await reservePort();
  const server = new ServerProcess({ env: { GDHARNESS_BRIDGE_PORT: String(port) } });
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-scanning-'));
  let editor: WebSocket | null = null;
  try {
    writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
    await server.initialize('regression-test');
    const socket = new WebSocket(`ws://127.0.0.1:${port}/godot`);
    editor = socket;
    await new Promise<void>((settle, reject) => {
      socket.once('open', () => {
        settle();
      });
      socket.once('error', reject);
    });

    let polls = 0;
    socket.on('message', (raw: Buffer) => {
      const message: unknown = JSON.parse(String(raw));
      if (!isRecord(message) || message['type'] !== 'tool_invoke') {
        return;
      }
      const tool = String(message['tool']);
      if (tool === 'rescan_filesystem') {
        polls += 1;
      }
      // Three polls of "asked for, not started", then finished. Every flag the engine itself
      // offers reads false throughout, which is what made this indistinguishable from over.
      const result =
        tool === 'rescan_filesystem'
          ? { ok: true, scanning: false, importing: false, pending: polls <= 4 }
          : { ok: true, classes: [] };
      socket.send(JSON.stringify({ type: 'tool_result', id: message['id'], success: true, result }));
    });
    socket.send(JSON.stringify(greeting(project)));

    let knows = false;
    for (let waited = 0; waited < 10_000 && !knows; waited += 100) {
      await delay(100);
      const status = await server.request('tools/call', { name: 'editor_status', arguments: {} });
      knows = text(get(parseTextContent(status), 'editor', 'projectPath')) === project;
    }
    assert.ok(knows, 'the fixture editor should have reached the server, or this proves nothing');

    const scanned = await server.request('tools/call', {
      name: 'editor_rescan',
      arguments: { projectPath: project },
    });
    const answer = parseTextContent(scanned);
    assert.equal(get(answer, 'ok'), true, `the scan settles once it has run: ${textOf(scanned)}`);
    assert.equal(get(answer, 'stillWorking'), false, `and is not left hanging: ${textOf(scanned)}`);
    assert.ok(
      asNumber(get(answer, 'waitedMs')) >= 300,
      `it waited for the scan it asked for: ${asNumber(get(answer, 'waitedMs'))}ms over ${polls} polls`,
    );
    assert.ok(polls >= 4, `which takes more than one look: ${polls} polls`);
  } finally {
    editor?.terminate();
    await server.stop();
    sweep(project);
  }
}

/**
 * A rescan waits out the editor's own scan or import rather than starting a second one over it.
 *
 * Downstream, 194 files were written and the editor had begun importing them when editor_rescan
 * asked for a scan: the editor logged "Task 'reimport' already exists" and two conditions from its
 * progress dialog, and the answer said nothing of the import in progress. The fixture editor
 * imports for a while and declines a scan asked for meanwhile, as the addon now does. Three
 * rescans: one with the editor already importing, one where it begins between the server's look
 * and its request, and one with it idle.
 */
export async function testARescanWaitsOutTheEditorsImport(): Promise<void> {
  const port = await reservePort();
  const server = new ServerProcess({ env: { GDHARNESS_BRIDGE_PORT: String(port) } });
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-importing-'));
  let editor: WebSocket | null = null;
  try {
    writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
    await server.initialize('regression-test');
    const socket = new WebSocket(`ws://127.0.0.1:${port}/godot`);
    editor = socket;
    await new Promise<void>((settle, reject) => {
      socket.once('open', () => {
        settle();
      });
      socket.once('error', reject);
    });

    let busyUntil = 0;
    let beginsOnTheNextAsk = false;
    const scans = { started: 0, askedWhileBusy: 0 };
    /** The answer to a scan asked for: refused while the editor imports, started otherwise. */
    const answerAScanAsked = (): Record<string, unknown> => {
      if (beginsOnTheNextAsk) {
        beginsOnTheNextAsk = false;
        busyUntil = Date.now() + 400;
      }
      const busy = Date.now() < busyUntil;
      if (busy) {
        scans.askedWhileBusy += 1;
      } else {
        scans.started += 1;
      }
      return { ok: true, started: !busy, scanning: false, importing: busy, pending: false };
    };
    socket.on('message', (raw: Buffer) => {
      const message: unknown = JSON.parse(String(raw));
      if (!isRecord(message) || message['type'] !== 'tool_invoke') {
        return;
      }
      const tool = String(message['tool']);
      const args = isRecord(message['args']) ? message['args'] : {};
      let result: Record<string, unknown> = { ok: true, classes: [] };
      if (tool === 'rescan_filesystem' && args['statusOnly'] !== true) {
        result = answerAScanAsked();
      } else if (tool === 'rescan_filesystem' || tool === 'scan_status') {
        result = { ok: true, scanning: false, importing: Date.now() < busyUntil, pending: false };
      }
      socket.send(JSON.stringify({ type: 'tool_result', id: message['id'], success: true, result }));
    });
    socket.send(JSON.stringify(greeting(project)));

    let knows = false;
    for (let waited = 0; waited < 10_000 && !knows; waited += 100) {
      await delay(100);
      const status = await server.request('tools/call', { name: 'editor_status', arguments: {} });
      knows = text(get(parseTextContent(status), 'editor', 'projectPath')) === project;
    }
    assert.ok(knows, 'the fixture editor should have reached the server, or this proves nothing');
    const rescan = async (): Promise<unknown> =>
      parseTextContent(
        await server.request('tools/call', { name: 'editor_rescan', arguments: { projectPath: project } }),
      );

    busyUntil = Date.now() + 800;
    const importing = await rescan();
    assert.equal(
      scans.askedWhileBusy,
      0,
      `no scan was asked for over the import: ${JSON.stringify(importing)}`,
    );
    assert.equal(scans.started, 1, `and one was once it finished: ${JSON.stringify(importing)}`);
    assert.equal(get(importing, 'ok'), true, JSON.stringify(importing));
    const waitedFor = get(importing, 'waitedForEditorScanMs');
    assert.ok(
      typeof waitedFor === 'number' && waitedFor >= 500,
      `the answer says it waited for the editor's own import: ${JSON.stringify(importing)}`,
    );

    beginsOnTheNextAsk = true;
    const raced = await rescan();
    assert.equal(
      scans.askedWhileBusy,
      1,
      `the scan asked for as the import began was declined: ${JSON.stringify(raced)}`,
    );
    assert.equal(scans.started, 2, `and asked for again once it finished: ${JSON.stringify(raced)}`);
    assert.equal(get(raced, 'ok'), true, JSON.stringify(raced));

    const idle = await rescan();
    assert.equal(scans.started, 3, `an idle editor is scanned at once: ${JSON.stringify(idle)}`);
    assert.equal(
      get(idle, 'waitedForEditorScanMs'),
      undefined,
      `with no wait to report: ${JSON.stringify(idle)}`,
    );
  } finally {
    editor?.terminate();
    await server.stop();
    sweep(project);
  }
}

/**
 * A rescan answers once the editor has settled, not on the first moment it looks idle.
 *
 * Downstream, after 698 files were rewritten, a rescan answered finished in 1.5s while the one
 * changed file was still on its old import, and the editor's own scan of it began straight after.
 * What a scan finds is imported after the scan stops reporting itself. The fixture editor scans,
 * goes quiet for a moment, then imports what it found. The rescan has to wait out the import. The
 * first ask is declined with every flag false, as the addon says when the editor's previous
 * scan is still to be joined and `scan()` did nothing.
 */
export async function testARescanWaitsForTheEditorToSettle(): Promise<void> {
  const port = await reservePort();
  const server = new ServerProcess({ env: { GDHARNESS_BRIDGE_PORT: String(port) } });
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-settling-'));
  let editor: WebSocket | null = null;
  try {
    writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
    await server.initialize('regression-test');
    const socket = new WebSocket(`ws://127.0.0.1:${port}/godot`);
    editor = socket;
    await new Promise<void>((settle, reject) => {
      socket.once('open', () => {
        settle();
      });
      socket.once('error', reject);
    });

    let asks = 0;
    // When the scan the rescan asked for started: scanning for 300ms from then, quiet for 200ms,
    // then importing what it found until 1100ms.
    const scan: { startedAt: number | null } = { startedAt: null };
    const IMPORT_ENDS_MS = 1100;
    const state = (): { scanning: boolean; importing: boolean } => {
      if (scan.startedAt === null) {
        return { scanning: false, importing: false };
      }
      const since = Date.now() - scan.startedAt;
      return { scanning: since < 300, importing: since >= 500 && since < IMPORT_ENDS_MS };
    };
    socket.on('message', (raw: Buffer) => {
      const message: unknown = JSON.parse(String(raw));
      if (!isRecord(message) || message['type'] !== 'tool_invoke') {
        return;
      }
      const tool = String(message['tool']);
      const args = isRecord(message['args']) ? message['args'] : {};
      let result: Record<string, unknown> = { ok: true, classes: [] };
      if (tool === 'rescan_filesystem' && args['statusOnly'] !== true) {
        asks += 1;
        if (asks > 1 && scan.startedAt === null) {
          scan.startedAt = Date.now();
        }
        result = { ok: true, started: scan.startedAt !== null, ...state() };
      } else if (tool === 'rescan_filesystem' || tool === 'scan_status') {
        result = { ok: true, ...state() };
      }
      socket.send(JSON.stringify({ type: 'tool_result', id: message['id'], success: true, result }));
    });
    socket.send(JSON.stringify(greeting(project)));

    let knows = false;
    for (let waited = 0; waited < 10_000 && !knows; waited += 100) {
      await delay(100);
      const status = await server.request('tools/call', { name: 'editor_status', arguments: {} });
      knows = text(get(parseTextContent(status), 'editor', 'projectPath')) === project;
    }
    assert.ok(knows, 'the fixture editor should have reached the server, or this proves nothing');

    const scanned = await server.request('tools/call', {
      name: 'editor_rescan',
      arguments: { projectPath: project },
    });
    const answeredAt = Date.now();
    const answer = parseTextContent(scanned);
    assert.equal(asks, 2, `the scan the editor did nothing with was asked for again: ${textOf(scanned)}`);
    assert.equal(get(answer, 'ok'), true, textOf(scanned) ?? '');
    assert.ok(
      scan.startedAt !== null && answeredAt >= scan.startedAt + IMPORT_ENDS_MS,
      `the rescan answered after the import of what the scan found, not before it: ${textOf(scanned)}`,
    );
  } finally {
    editor?.terminate();
    await server.stop();
    sweep(project);
  }
}

/**
 * A rescan answers once the scan it asked for has completed, which the editor's flags do not say.
 *
 * A threaded scan stops reporting itself when its thread finishes, and what it found is imported
 * when the thread is joined, a frame or more later and longer in an editor in the background.
 * Downstream, after 211 glTF scenes changed, a rescan answered in 1.9s and the editor then showed
 * importing, with every scene still on its old hash. The fixture editor scans, then shows idle
 * flags for longer than the settle window, then imports, and only then counts the scan completed.
 */
export async function testARescanWaitsForItsScanToComplete(): Promise<void> {
  const port = await reservePort();
  const server = new ServerProcess({ env: { GDHARNESS_BRIDGE_PORT: String(port) } });
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-completing-'));
  let editor: WebSocket | null = null;
  try {
    writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
    await server.initialize('regression-test');
    const socket = new WebSocket(`ws://127.0.0.1:${port}/godot`);
    editor = socket;
    await new Promise<void>((settle, reject) => {
      socket.once('open', () => {
        settle();
      });
      socket.once('error', reject);
    });

    // Scanning for 300ms, idle flags until 1200ms, importing until 1600ms, completed from then.
    const COMPLETED_MS = 1600;
    const scan: { startedAt: number | null } = { startedAt: null };
    const state = (): { scanning: boolean; importing: boolean; scansCompleted: number } => {
      const since = scan.startedAt === null ? -1 : Date.now() - scan.startedAt;
      return {
        scanning: since >= 0 && since < 300,
        importing: since >= 1200 && since < COMPLETED_MS,
        scansCompleted: since >= COMPLETED_MS ? 6 : 5,
      };
    };
    socket.on('message', (raw: Buffer) => {
      const message: unknown = JSON.parse(String(raw));
      if (!isRecord(message) || message['type'] !== 'tool_invoke') {
        return;
      }
      const tool = String(message['tool']);
      const args = isRecord(message['args']) ? message['args'] : {};
      let result: Record<string, unknown> = { ok: true, classes: [] };
      if (tool === 'rescan_filesystem' && args['statusOnly'] !== true) {
        scan.startedAt ??= Date.now();
        result = { ok: true, started: true, scansCompletedBefore: 5, ...state() };
      } else if (tool === 'rescan_filesystem' || tool === 'scan_status') {
        result = { ok: true, ...state() };
      }
      socket.send(JSON.stringify({ type: 'tool_result', id: message['id'], success: true, result }));
    });
    socket.send(JSON.stringify(greeting(project)));

    let knows = false;
    for (let waited = 0; waited < 10_000 && !knows; waited += 100) {
      await delay(100);
      const status = await server.request('tools/call', { name: 'editor_status', arguments: {} });
      knows = text(get(parseTextContent(status), 'editor', 'projectPath')) === project;
    }
    assert.ok(knows, 'the fixture editor should have reached the server, or this proves nothing');

    const scanned = await server.request('tools/call', {
      name: 'editor_rescan',
      arguments: { projectPath: project },
    });
    const answeredAt = Date.now();
    assert.equal(get(parseTextContent(scanned), 'ok'), true, textOf(scanned) ?? '');
    assert.ok(
      scan.startedAt !== null && answeredAt >= scan.startedAt + COMPLETED_MS,
      `the rescan answered after the editor counted its scan completed, not on idle flags: ${textOf(scanned)}`,
    );
  } finally {
    editor?.terminate();
    await server.stop();
    sweep(project);
  }
}

/**
 * An idle editor slow to say so is not a scan, and the scan a rescan starts is looked at.
 *
 * Seen on CI: a check the server had already given up on held an idle editor's main thread for close
 * to a minute, and the rescan behind it waited thirty seconds for scan_status to come back idle. That
 * was its whole budget, so the scan it then started, over in under a second, was never looked at,
 * and the answer said the editor was still scanning. The fixture editor first answers its first
 * scan_status, idle, after longer than the whole wait, and scans for a moment once asked, which
 * needs the slow answer kept off the budget. Then it answers the start of the scan after the wait
 * has run out, with the scan already over, which needs the scan looked at once however late it is.
 */
export async function testARescanCountsNoSlowAnswerAsScanning(): Promise<void> {
  const port = await reservePort();
  const server = new ServerProcess({ env: { GDHARNESS_BRIDGE_PORT: String(port) } });
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-slow-answer-'));
  let editor: WebSocket | null = null;
  try {
    writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
    await server.initialize('regression-test');
    const socket = new WebSocket(`ws://127.0.0.1:${port}/godot`);
    editor = socket;
    await new Promise<void>((settle, reject) => {
      socket.once('open', () => {
        settle();
      });
      socket.once('error', reject);
    });

    const WAIT_MS = 2000;
    const SLOW_MS = 2400;
    // Which answer is slow, armed for one rescan at a time: editor_status asks scan_status too, while
    // the fixture waits for the editor to be known.
    let slow: 'scan_status' | 'start' | null = null;
    let scanningMs = 0;
    let completed = 5;
    let scan: { at: number; forMs: number } | null = null;
    const state = (): { scanning: boolean; importing: boolean; scansCompleted: number } => {
      if (scan !== null && Date.now() - scan.at >= scan.forMs) {
        completed += 1;
        scan = null;
      }
      return { scanning: scan !== null, importing: false, scansCompleted: completed };
    };
    /** The answer to one call and how long the editor holds it back. */
    const answerAfterADelay = (
      tool: string,
      args: Record<string, unknown>,
    ): { result: Record<string, unknown>; after: number } => {
      let result: Record<string, unknown> = { ok: true, classes: [] };
      let after = 0;
      if (tool === 'rescan_filesystem' && args['statusOnly'] !== true) {
        const before = completed;
        scan = { at: Date.now(), forMs: scanningMs };
        result = { ok: true, started: true, scansCompletedBefore: before, ...state() };
        if (slow === 'start') {
          slow = null;
          after = SLOW_MS;
        }
      } else if (tool === 'rescan_filesystem' || tool === 'scan_status') {
        result = { ok: true, ...state() };
        if (tool === 'scan_status' && slow === 'scan_status') {
          slow = null;
          after = SLOW_MS;
        }
      }
      return { result, after };
    };
    socket.on('message', (raw: Buffer) => {
      const message: unknown = JSON.parse(String(raw));
      if (!isRecord(message) || message['type'] !== 'tool_invoke') {
        return;
      }
      const tool = String(message['tool']);
      const args = isRecord(message['args']) ? message['args'] : {};
      const { result, after } = answerAfterADelay(tool, args);
      setTimeout(() => {
        socket.send(JSON.stringify({ type: 'tool_result', id: message['id'], success: true, result }));
      }, after);
    });
    socket.send(JSON.stringify(greeting(project)));

    let knows = false;
    for (let waited = 0; waited < 10_000 && !knows; waited += 100) {
      await delay(100);
      const status = await server.request('tools/call', { name: 'editor_status', arguments: {} });
      knows = text(get(parseTextContent(status), 'editor', 'projectPath')) === project;
    }
    assert.ok(knows, 'the fixture editor should have reached the server, or this proves nothing');

    const rescan = async (): Promise<{ said: string; answer: unknown }> => {
      const response = await server.request('tools/call', {
        name: 'editor_rescan',
        arguments: { projectPath: project, timeoutMs: WAIT_MS },
      });
      return { said: textOf(response) ?? JSON.stringify(response), answer: parseTextContent(response) };
    };

    slow = 'scan_status';
    scanningMs = 300;
    const late = await rescan();
    assert.equal(slow, null, `the rescan asked the slow scan_status: ${late.said}`);
    assert.deepEqual(
      [
        get(late.answer, 'ok'),
        get(late.answer, 'stillWorking'),
        get(late.answer, 'waitedForEditorScanMs'),
        completed,
      ],
      [true, false, undefined, 6],
      `the scan it started is waited for to its end, and no scan was waited out before it: ${late.said}`,
    );
    assert.ok(Number(get(late.answer, 'waitedForEditorAnswerMs')) >= SLOW_MS - 100, late.said);
    assert.match(
      text(get(late.answer, 'note')),
      /^The editor took 2\.\d seconds to say it was idle, busy on the thread that answers with an earlier request, and that time was added to the wait rather than taken from it\.$/,
      late.said,
    );

    slow = 'start';
    scanningMs = 0;
    const lateStart = await rescan();
    assert.equal(slow, null, `the rescan's start was the slow answer: ${lateStart.said}`);
    assert.deepEqual(
      [
        get(lateStart.answer, 'ok'),
        get(lateStart.answer, 'stillWorking'),
        get(lateStart.answer, 'waitedForEditorAnswerMs'),
      ],
      [true, false, undefined],
      `a scan whose start answered after the wait is looked at once and found over: ${lateStart.said}`,
    );
  } finally {
    editor?.terminate();
    await server.stop();
    sweep(project);
  }
}

/**
 * A game is not started against a class cache the editor is about to rewrite.
 *
 * Downstream, a formatter rewrote a few scripts, the editor scanned them, and a start a few seconds
 * later booted a game that resolved no global class: 95 "Could not find type" errors, a grey window,
 * and a cache that read whole straight afterwards. Measured on 4.7.2, the editor writes the cache a
 * frame after it stops reporting the scan, so the dangerous moment is both the scan and the frame
 * after it.
 *
 * A fixture editor on the project reports a scan for a while, then says it finished just now, and
 * writes a marked cache well after that, where the editor's own write would land. The game reads
 * the cache as it boots and says whether the mark is there, so what is asserted is the thing that
 * failed downstream: the game read the cache the scan wrote, not the one before it. Then the same
 * editor long idle, which must not hold a start at all, and one that never finishes, which starts
 * with a note rather than waiting for ever.
 */
export async function testAStartWaitsOutTheEditorsScan(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('start waits out a scan regression skipped (Godot not found)');
    return;
  }
  const port = await reservePort();
  // Twice the longest scan a finite case below runs, about three seconds when every scan question is
  // answered late, so the endless case is the only one that waits it out.
  const scanWait = 6_000;
  const server = new ServerProcess({
    env: {
      GDHARNESS_BRIDGE_PORT: String(port),
      GODOT_PATH: godotPath,
      GDHARNESS_SCAN_WAIT_MS: String(scanWait),
    },
  });
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-scan-start-'));
  const cache = join(project, '.godot', 'global_script_class_cache.cfg');
  const EMPTY = 'list=Array[Dictionary]([])\n';
  const WRITTEN_AFTER_THE_SCAN = '; written after the scan\nlist=Array[Dictionary]([])\n';
  let editor: WebSocket | null = null;
  try {
    writeFileSync(
      join(project, 'project.godot'),
      '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="ScanStart"\n' +
        'run/main_scene="res://main.tscn"\n',
    );
    writeFileSync(
      join(project, 'main.gd'),
      'extends Node\n\n\nfunc _ready() -> void:\n' +
        '\tvar cache: String = FileAccess.get_file_as_string("res://.godot/global_script_class_cache.cfg")\n' +
        '\tpush_warning("cache read: %s" % ("after the scan" if cache.contains("written after the scan") else "before it"))\n',
    );
    writeFileSync(
      join(project, 'main.tscn'),
      '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n' +
        '[node name="Main" type="Node"]\nscript = ExtResource("1")\n',
    );
    mkdirSync(join(project, '.godot'), { recursive: true });
    // The cache from before any scan here, dated a minute back: rewriting it just before a check
    // would make it newer than the scan the check is told about, which is the editor's own write
    // and not the file it replaces.
    // The editor saves the cache to a file beside it and renames that over it, so the server never
    // reads one half written. Bun's writeFileSync writes over the old text and cuts it to length
    // after: a server reading in between, just after the file's time moved, read the new start and
    // the old classes behind it, so a class the write dropped read as still held.
    const editorSaves = (content: string): void => {
      assert.ok(writeWhole(cache, content), 'the fixture editor should have written the class cache');
    };
    const cacheBeforeTheScan = (): void => {
      writeFileSync(cache, EMPTY);
      const aMinuteAgo = new Date(Date.now() - 60_000);
      utimesSync(cache, aMinuteAgo, aMinuteAgo);
    };
    cacheBeforeTheScan();
    await server.initialize('regression-test');
    const socket = new WebSocket(`ws://127.0.0.1:${port}/godot`);
    editor = socket;
    await new Promise<void>((settle, reject) => {
      socket.once('open', () => {
        settle();
      });
      socket.once('error', reject);
    });

    // What the fixture editor says about its scan, set by each case below, and how long it takes to
    // say it: an answer read the moment it is written, a moment after it was asked for.
    let scanning: () => boolean = () => false;
    let finishedAt = Date.now() - 60_000;
    let answersAfterMs = 0;
    // When the server first asked about the scan in the call under way, which is on its own clock
    // rather than this one's: a request takes a while to reach it, a loaded machine a while longer.
    const scanAsked: { first: number | null } = { first: null };
    // A scan lasting this long from that first question, or null for one set on this clock. The end
    // of a scan and the editor's write after it are both placed from the question: with the end
    // placed from here before the request went, the write landed later than the end by as long as
    // the request took to arrive, and once that passed half a second the write fell outside the
    // two seconds the server waits for one after a scan. The server stopped at that deadline, 2505ms
    // in on a loaded runner, and compared against the cache the editor was about to replace.
    let scanLastsMs: number | null = null;
    const scanFor = (ms: number): void => {
      scanAsked.first = null;
      scanLastsMs = ms;
      scanning = () => Date.now() < finishedAt;
    };
    socket.on('message', (raw: Buffer) => {
      const message: unknown = JSON.parse(String(raw));
      if (!isRecord(message) || message['type'] !== 'tool_invoke') {
        return;
      }
      const isScanStatus = String(message['tool']) === 'scan_status';
      if (isScanStatus && scanAsked.first === null) {
        scanAsked.first = Date.now();
        if (scanLastsMs !== null) {
          finishedAt = scanAsked.first + scanLastsMs;
          scanLastsMs = null;
        }
      }
      const reply = (): void => {
        const result = isScanStatus
          ? {
              ok: true,
              scanning: scanning(),
              importing: false,
              pending: false,
              sinceScanFinishedMs: Date.now() - finishedAt,
            }
          : { ok: true, classes: [] };
        socket.send(JSON.stringify({ type: 'tool_result', id: message['id'], success: true, result }));
      };
      if (isScanStatus && answersAfterMs > 0) {
        setTimeout(reply, answersAfterMs);
      } else {
        reply();
      }
    });
    socket.send(JSON.stringify(greeting(project)));
    let knows = false;
    for (let waited = 0; waited < 10_000 && !knows; waited += 100) {
      await delay(100);
      const status = await server.request('tools/call', { name: 'editor_status', arguments: {} });
      knows = text(get(parseTextContent(status), 'editor', 'projectPath')) === project;
    }
    assert.ok(knows, 'the fixture editor should have reached the server, or this proves nothing');

    // The editor's write, [param afterMs] after the server's first question about the scan in the
    // call made next. Timed from here instead, a request slow to arrive had the server wait correctly
    // up to the write and still report less than the step asked for: 1336ms against 1400, twice in a
    // day on a loaded machine.
    const editorWritesAfter = (afterMs: number, content: string): Promise<void> => {
      scanAsked.first = null;
      return (async (): Promise<void> => {
        let asked = scanAsked.first;
        while (asked === null) {
          await delay(10);
          asked = scanAsked.first;
        }
        await delay(Math.max(0, asked + afterMs - Date.now()));
        editorSaves(content);
      })();
    };

    const check = async (): Promise<{ answer: unknown; said: string }> => {
      const response = await server.request(
        'tools/call',
        { name: 'editor_run', arguments: { projectPath: project, op: 'check' } },
        ENGINE_CALL_TIMEOUT_MS,
      );
      return { answer: parseTextContent(response), said: textOf(response) ?? '' };
    };

    // A scan for a second, then over, and the cache written a second and a half after that: later
    // than a headless game takes to reach _ready, so a start that did not wait reads the old file.
    scanFor(1_000);
    const writing = editorWritesAfter(2_500, WRITTEN_AFTER_THE_SCAN);
    const waited = await check();
    await writing;
    assert.match(
      waited.said,
      /cache read: after the scan/,
      `the game should read the cache the scan wrote, not the one before it: ${waited.said}`,
    );
    const waitedMs = get(waited.answer, 'waitedForEditorScanMs');
    assert.ok(
      typeof waitedMs === 'number' && waitedMs >= 2_000,
      `and the answer should say it waited: ${waited.said}`,
    );
    assert.equal(
      get(waited.answer, 'scanNote'),
      undefined,
      `a scan that finished needs no note: ${waited.said}`,
    );

    // A scan that ended a moment before the start was asked for, so the start never sees it
    // running, with the write still to come. Only the time since it finished says to wait.
    cacheBeforeTheScan();
    scanning = () => false;
    finishedAt = Date.now() - 200;
    const late = delay(1_300).then(() => {
      editorSaves(WRITTEN_AFTER_THE_SCAN);
    });
    const unseen = await check();
    await late;
    assert.match(
      unseen.said,
      /cache read: after the scan/,
      `a scan that has just finished is waited for too, write and all: ${unseen.said}`,
    );

    // Long idle: the cache written well after the last scan, so nothing to wait for.
    scanning = () => false;
    finishedAt = Date.now() - 60_000;
    const idle = await check();
    assert.match(idle.said, /cache read: after the scan/, `an idle editor's cache is read: ${idle.said}`);
    assert.equal(
      get(idle.answer, 'waitedForEditorScanMs'),
      undefined,
      `and an editor that is not scanning holds nothing up: ${idle.said}`,
    );

    // A class cache rebuilt during a scan, which the editor's own write would land over a moment
    // later with whatever list it holds. The rebuild waits for that write and goes after
    // it, so the file left behind is the rebuild's.
    cacheBeforeTheScan();
    scanFor(1_000);
    const editorWrites = editorWritesAfter(2_500, WRITTEN_AFTER_THE_SCAN);
    const rebuilt = await server.request(
      'tools/call',
      { name: 'project_import', arguments: { projectPath: project, op: 'refresh_classes' } },
      ENGINE_CALL_TIMEOUT_MS,
    );
    await editorWrites;
    assert.doesNotMatch(
      readFileSync(cache, 'utf8'),
      /written after the scan/,
      `a rebuild should come after the editor's write rather than under it: ${textOf(rebuilt)}`,
    );
    const rebuildWaited = get(parseTextContent(rebuilt), 'waitedForEditorScanMs');
    assert.ok(
      typeof rebuildWaited === 'number' && rebuildWaited >= 2_000,
      `and say it waited: ${textOf(rebuilt)}`,
    );

    // Any other engine started on the project, which resolves the same classes as it boots.
    cacheBeforeTheScan();
    scanFor(1_000);
    const listWrite = editorWritesAfter(1_500, WRITTEN_AFTER_THE_SCAN);
    const listed = await server.request(
      'tools/call',
      { name: 'project_export', arguments: { projectPath: project, op: 'list' } },
      ENGINE_CALL_TIMEOUT_MS,
    );
    await listWrite;
    const listWaited = get(parseTextContent(listed), 'waitedForEditorScanMs');
    assert.ok(
      typeof listWaited === 'number' && listWaited >= 1_400,
      `a headless operation waits for the scan and its write as well: ${textOf(listed)}`,
    );

    // A class the last rebuild listed and the editor's write leaves out. The rebuild compares the
    // cache with what it wrote last time to say the editor dropped something, and that reading has
    // to be of the cache the editor wrote, so it is taken after the wait rather than before it.
    const keeper = join(project, 'keeper.gd');
    writeFileSync(keeper, 'class_name Keeper\nextends Node\n');
    const twoMinutesAgo = new Date(Date.now() - 120_000);
    utimesSync(keeper, twoMinutesAgo, twoMinutesAgo);
    cacheBeforeTheScan();
    scanning = () => false;
    finishedAt = Date.now() - 60_000;
    await server.request(
      'tools/call',
      { name: 'project_import', arguments: { projectPath: project, op: 'refresh_classes' } },
      ENGINE_CALL_TIMEOUT_MS,
    );
    // With the editor slow to answer, as a loaded machine makes it: a second and a half for each
    // question. The end of the scan was placed from when the question went, so a second and a half
    // too early, and the cache the rebuild above had just written landed after that estimate and
    // passed for the editor's write. The loss below was then compared against the file the editor
    // was about to replace, and went unreported.
    scanFor(1_000);
    answersAfterMs = 1_500;
    const dropping = editorWritesAfter(2_500, EMPTY);
    const afterTheDrop = await server.request(
      'tools/call',
      { name: 'project_import', arguments: { projectPath: project, op: 'refresh_classes' } },
      ENGINE_CALL_TIMEOUT_MS,
    );
    await dropping;
    answersAfterMs = 0;
    assert.deepEqual(
      get(parseTextContent(afterTheDrop), 'lostSinceLastRebuild'),
      ['Keeper'],
      `a class the editor's write dropped during the wait is named as dropped: ${textOf(afterTheDrop)}`,
    );
    rmSync(keeper);
    scanning = () => false;
    finishedAt = Date.now() - 60_000;
    await server.request(
      'tools/call',
      { name: 'project_import', arguments: { projectPath: project, op: 'refresh_classes' } },
      ENGINE_CALL_TIMEOUT_MS,
    );

    // The import pass, an engine of its own that writes the class cache as well.
    cacheBeforeTheScan();
    const importScanEnds = Date.now() + 1_000;
    scanning = () => Date.now() < importScanEnds;
    finishedAt = importScanEnds;
    const importWrite = editorWritesAfter(1_500, WRITTEN_AFTER_THE_SCAN);
    const imported = await server.request(
      'tools/call',
      { name: 'project_import', arguments: { projectPath: project, op: 'refresh_uids' } },
      ENGINE_CALL_TIMEOUT_MS,
    );
    await importWrite;
    const importWaited = get(parseTextContent(imported), 'waitedForEditorScanMs');
    assert.ok(
      typeof importWaited === 'number' && importWaited >= 1_400,
      `the import pass waits for the scan and its write: ${textOf(imported)}`,
    );

    // A gdUnit4 run, whose engine starts on the cache its class rebuild left, and whose answer is
    // built apart from the rebuild's, so the wait has to be carried across.
    const gdunit = process.env['GDUNIT4_PATH'];
    if (gdunit && existsSync(join(gdunit, 'bin', 'GdUnitCmdTool.gd'))) {
      cpSync(gdunit, join(project, 'addons', 'gdUnit4'), { recursive: true });
      mkdirSync(join(project, 'test'));
      writeFileSync(
        join(project, 'test', 'sums_test.gd'),
        'extends GdUnitTestSuite\n\n\nfunc test_two_and_two() -> void:\n\tassert_int(2 + 2).is_equal(4)\n',
      );
      cacheBeforeTheScan();
      const testScanEnds = Date.now() + 1_000;
      scanning = () => Date.now() < testScanEnds;
      finishedAt = testScanEnds;
      const testWrite = editorWritesAfter(1_500, WRITTEN_AFTER_THE_SCAN);
      const tested = await server.request(
        'tools/call',
        { name: 'project_test', arguments: { projectPath: project } },
        ENGINE_CALL_TIMEOUT_MS,
      );
      await testWrite;
      const testWaited = get(parseTextContent(tested), 'waitedForEditorScanMs');
      assert.ok(
        typeof testWaited === 'number' && testWaited >= 1_400,
        `a test run says it waited for the scan: ${textOf(tested)}`,
      );
      assert.equal(get(parseTextContent(tested), 'passed'), true, `and then ran: ${textOf(tested)}`);
      rmSync(join(project, 'addons'), { recursive: true, force: true });
      rmSync(join(project, 'test'), { recursive: true, force: true });
      scanning = () => false;
      finishedAt = Date.now() - 60_000;
      await server.request(
        'tools/call',
        { name: 'project_import', arguments: { projectPath: project, op: 'refresh_classes' } },
        ENGINE_CALL_TIMEOUT_MS,
      );
    } else {
      console.log('the test run case of the scan regression skipped (GDUNIT4_PATH not set)');
    }

    // A scan that does not end: started anyway, and said. A headless operation waits beside the
    // game, in the same wait, because its note names another engine and another log.
    cacheBeforeTheScan();
    scanning = () => true;
    const [endless, operation] = await Promise.all([
      check(),
      server.request(
        'tools/call',
        {
          name: 'project_settings',
          arguments: { projectPath: project, op: 'get', setting: 'application/config/name' },
        },
        ENGINE_CALL_TIMEOUT_MS,
      ),
    ]);
    assert.ok(
      asNumber(get(endless.answer, 'waitedForEditorScanMs')) >= scanWait,
      `a scan that does not end is waited for as long as the budget: ${endless.said}`,
    );
    assert.match(
      text(get(endless.answer, 'scanNote')),
      /still scanning the project after 6 seconds, so this game started during the scan/,
      `and the start says it went ahead during it: ${endless.said}`,
    );
    assert.match(endless.said, /cache read: before it/, `the game still booted: ${endless.said}`);
    assert.match(
      text(get(parseTextContent(operation), 'scanNote')),
      /still scanning the project after 6 seconds, so the engine answering this started during the scan.*If engine_messages shows/,
      `an operation says it went ahead too, and where its own complaints are: ${textOf(operation)}`,
    );
  } finally {
    editor?.terminate();
    await server.stop();
    sweep(project);
  }
}

/**
 * A rescan asked for the moment an opening editor reaches the bridge finds nothing missing.
 *
 * Downstream, a rescan right after editor_launch open on a project of six hundred classes answered
 * ok false, named every class as brought in, reloaded nearly every script, and sent the caller to
 * restart the editor for fifteen @tool scripts, while the editor's own log held no error. The
 * reading of what the editor holds was taken before the rescan waited out the editor's first scan,
 * and an editor still scanning has not read its files in yet. Reproduced here with fifteen hundred
 * chained classes and the editor's file system cache deleted, which keeps that first scan going
 * after the addon has connected. At three hundred classes with the cache in place the scan was
 * over first and nothing showed.
 *
 * Whether the scan is still going when the rescan arrives is a race between the scan and the
 * addon connecting, and a fast Windows runner finished fifteen hundred first. A project that
 * loses the race has not reached the state this is about, so a bigger one is made and asked again.
 * A broken rescan still fails on whichever attempt reaches it.
 */
export async function testARescanAsTheEditorOpensFindsNothingMissing(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('rescan as the editor opens regression skipped (Godot not found)');
    return;
  }
  const sizes = [1500, 4000, 10_000];
  const missed: string[] = [];
  for (const count of sizes) {
    const answer = await rescanAsTheEditorOpens(godotPath, count);
    if (asNumber(get(answer, 'waitedForEditorScanMs') ?? 0) === 0) {
      missed.push(`${String(count)} classes: ${JSON.stringify(answer)}`);
      continue;
    }
    if (missed.length > 0) {
      console.log(
        `rescan as the editor opens: the scan outlasted the connection at ${String(count)} classes`,
      );
    }
    assert.equal(get(answer, 'ok'), true, JSON.stringify(answer));
    assert.equal(
      get(answer, 'broughtIn'),
      undefined,
      `nothing was missing to bring in: ${JSON.stringify(answer)}`,
    );
    assert.equal(get(answer, 'dependentsNotReloaded'), undefined, JSON.stringify(answer));
    return;
  }
  assert.fail(
    `the rescan never arrived during the editor's first scan, so this proved nothing:\n${missed.join('\n')}`,
  );
}

/** One editor opening on [param count] chained classes, and the rescan asked as it connects. */
async function rescanAsTheEditorOpens(godotPath: string, count: number): Promise<unknown> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-cold-rescan-'));
  const home = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-cold-rescan-home-'));
  writeFileSync(
    join(project, 'project.godot'),
    'config_version=5\n\n[application]\n\nconfig/name="Cold"\n\n' +
      '[editor_plugins]\n\nenabled=PackedStringArray("res://addons/gdharness_editor/plugin.cfg")\n',
  );
  installAddons(project);
  mkdirSync(join(project, 'classes'));
  for (let index = 0; index < count; index += 1) {
    writeFileSync(
      join(project, 'classes', `c${index}.gd`),
      `class_name C${index}\nextends ${index === 0 ? 'RefCounted' : `C${index - 1}`}\n`,
    );
  }
  // A @tool script naming one of them, which is what the restart advice was given for.
  writeFileSync(join(project, 'tooled.gd'), '@tool\nextends Node\n\nvar held: C1 = null\n');
  const own = { APPDATA: home, LOCALAPPDATA: home, XDG_CONFIG_HOME: home, XDG_DATA_HOME: home };
  const bridgePort = await reservePort();
  const server = new ServerProcess({
    env: {
      GODOT_PATH: godotPath,
      GDHARNESS_PROJECT: project,
      GDHARNESS_BRIDGE_PORT: String(bridgePort),
      GDHARNESS_LSP_PORT: String(await reservePort()),
      GDHARNESS_RUNTIME_DIR: join(home, 'runtime'),
    },
  });
  let editor: ChildProcess | null = null;
  const printed: string[] = [];
  try {
    const imported = await runImport(godotPath, project);
    assert.ok(imported.ok, `the fixture's first import failed: ${JSON.stringify(imported)}`);
    rmSync(join(project, '.godot', 'editor'), { recursive: true, force: true });
    await server.initialize('cold-rescan');
    editor = spawnHidden(godotPath, ['--editor', '--headless', '--path', project], {
      env: { ...process.env, ...own, GDHARNESS_BRIDGE_PORT: String(bridgePort) },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    editor.stdout?.on('data', (chunk: Buffer) => printed.push(String(chunk)));
    editor.stderr?.on('data', (chunk: Buffer) => printed.push(String(chunk)));
    let answer: unknown = null;
    const deadline = Date.now() + 120_000;
    while (Date.now() < deadline) {
      const asked = await server.request(
        'tools/call',
        { name: 'editor_rescan', arguments: { projectPath: project, timeoutMs: 120_000 } },
        240_000,
      );
      const said = textOf(asked) ?? '';
      if (!said.startsWith('Editor not connected')) {
        answer = parseTextContent(asked);
        break;
      }
      await delay(50);
    }
    assert.ok(answer !== null, `the editor never reached the bridge:\n${printed.join('').slice(-3000)}`);
    return answer;
  } finally {
    if (editor?.exitCode === null && editor.pid !== undefined) {
      const child = editor;
      const exited = new Promise<void>((done) => {
        child.once('exit', () => {
          done();
        });
      });
      child.kill();
      if (!(await Promise.race([exited.then(() => true), delay(10_000).then(() => false)]))) {
        await killTheTree(child.pid ?? 0);
      }
    }
    await server.stop();
    sweep(project);
    rmSync(home, { recursive: true, force: true });
  }
}
