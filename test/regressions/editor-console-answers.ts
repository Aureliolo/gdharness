import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { alive } from '../../src/alive.js';
import { editorLogPath, writeEditorLogNote } from '../../src/editor-log.js';
import { startTimesOf } from '../../src/process-children.js';
import { bridgeKeyHeaders } from '../support/bridge-key.js';
import { greeting } from '../support/greeting.js';
import { asArray, asNumber, get, text } from '../support/json.js';
import type { JsonRpcMessage } from '../support/json-rpc.js';
import { isRecord, parseTextContent, textOf } from '../support/json-rpc.js';
import { jsonOf } from '../support/regression/other-project-editor.js';
import { standInEngine } from '../support/regression/playing-editor.js';
import { delay } from '../support/regression/waiting.js';
import { reservePort, ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

export async function testEditorOutputChecksTheProjectItIsGiven(): Promise<void> {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-output-project-'));
  const project = join(root, 'ours');
  const other = join(root, 'theirs');
  for (const directory of [project, other]) {
    mkdirSync(directory);
    writeFileSync(
      join(directory, 'project.godot'),
      'config_version=5\n\n[application]\nrun/main_scene="res://main.tscn"\n',
    );
    writeFileSync(join(directory, 'main.tscn'), '[gd_scene format=3]\n\n[node name="Main" type="Node"]\n');
  }
  const server = new ServerProcess({ env: { GODOT_PATH: standInEngine(), GDHARNESS_PROJECT: project } });
  const output = async (args: Record<string, unknown>): Promise<JsonRpcMessage> =>
    await server.request('tools/call', { name: 'editor_output', arguments: args });
  try {
    await server.initialize('regression-test');
    const started = await server.request(
      'tools/call',
      {
        name: 'editor_run',
        arguments: { op: 'start', projectPath: project, headless: true, runtimeWaitMs: 500 },
      },
      60_000,
    );
    assert.notEqual(get(started.result, 'isError'), true, `the fixture needs a run: ${textOf(started)}`);

    const unnamed = await output({});
    assert.notEqual(get(unnamed.result, 'isError'), true, `the run answers: ${textOf(unnamed)}`);
    const own = await output({ projectPath: project });
    assert.notEqual(get(own.result, 'isError'), true, `and answers to its own project: ${textOf(own)}`);
    assert.equal(get(parseTextContent(own), 'project'), project, textOf(own) ?? '');

    const refused = textOf(await output({ projectPath: other })) ?? '';
    assert.ok(
      refused.startsWith(
        `editor_output reads what this server holds, which is of ${project}, and this call names ${other}.`,
      ),
      `another project is refused, naming the run's: ${refused}`,
    );
  } finally {
    await server.stop();
    sweep(root);
  }
}

export async function testALaunchedEditorsConsoleIsReadBeforeItConnects(): Promise<void> {
  const project = mkdtempSync(join(tmpdir(), 'gdharness-console-early-'));
  const server = new ServerProcess({ env: { GODOT_PATH: standInEngine(), GDHARNESS_PROJECT: project } });
  const call = async (name: string, args: Record<string, unknown>): Promise<string> =>
    textOf(await server.request('tools/call', { name, arguments: args })) ?? '';
  try {
    mkdirSync(join(project, 'addons', 'gdharness_editor'), { recursive: true });
    writeFileSync(
      join(project, 'project.godot'),
      '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Early"\n\n' +
        '[editor_plugins]\nenabled=PackedStringArray("res://addons/gdharness_editor/plugin.cfg")\n',
    );
    await server.initialize('regression-test');

    const before = await call('editor_output', { op: 'editor' });
    assert.match(
      before,
      /^No editor is connected, and no editor gdharness opened on .+ left a console behind, so there is none to read\./,
      `nothing launched and nothing connected, and no console left on disk: ${before}`,
    );

    const opened = await call('editor_launch', { op: 'open', projectPath: project });
    const pid = asNumber(get(jsonOf(opened, 'editor_launch open'), 'pid'));
    assert.ok(pid > 0, `the fixture needs a launch with a pid: ${opened}`);

    writeFileSync(editorLogPath(project), 'Godot Engine v4.7.2.stable.official\nERROR: Parse Error: early\n');
    const early = await call('editor_output', { op: 'editor' });
    assert.ok(early.trimStart().startsWith('{'), `a console rather than a refusal: ${early}`);
    const read = jsonOf(early, 'editor_output op editor');
    assert.equal(get(read, 'editorPid'), pid, `the console is the launched editor's: ${early}`);
    assert.equal(get(read, 'counts', 'error'), 1, early);
    assert.equal(
      [get(read, 'stillConnecting'), get(read, 'exitedBeforeConnecting')].filter((flag) => flag === true)
        .length,
      1,
      `and it says the editor has not connected: ${early}`,
    );

    writeFileSync(
      editorLogPath(project),
      [
        'Godot Engine v4.7.2.stable.official',
        ...['Run', 'Ledger', 'Run'].map(
          (name) => `ERROR: Parse Error: Could not parse global class "${name}"`,
        ),
        ...['a.png', 'b.png', 'c.png'].map((file) => `imported "res://art/${file}"`),
        '',
      ].join('\n'),
    );
    const shapes = async (args: Record<string, unknown>): Promise<string[]> =>
      asArray(
        get(
          jsonOf(await call('editor_output', { op: 'editor', ...args }), 'editor_output op editor'),
          'repeated',
        ),
      ).map((group) => text(get(group, 'shape')));
    assert.equal((await shapes({})).length, 2, 'an unfiltered read carries every repeated shape');
    assert.deepEqual(
      await shapes({ contains: 'Ledger' }),
      ['Parse Error: Could not parse global class …'],
      'a read for a phrase carries the shape a line holding it belongs to',
    );
    assert.deepEqual(
      await shapes({ severity: 'error' }),
      ['Parse Error: Could not parse global class …'],
      'and a read at a severity leaves out the shapes below it',
    );
    const errorsRead = await call('editor_output', { op: 'editor', severity: 'error' });
    assert.deepEqual(
      asArray(get(jsonOf(errorsRead, 'editor_output op editor'), 'entries')).map((entry) => [
        text(get(entry, 'text')),
        get(entry, 'times'),
      ]),
      [
        ['Parse Error: Could not parse global class "Run"', 2],
        ['Parse Error: Could not parse global class "Ledger"', undefined],
      ],
      `identical console lines come back once, counted: ${errorsRead}`,
    );
  } finally {
    await server.stop();
    sweep(project);
  }
}

export async function testAGoneEditorsConsoleIsStillRead(): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-console-gone-'));
  const port = await reservePort();
  const server = new ServerProcess({
    env: { GDHARNESS_PROJECT: project, GDHARNESS_BRIDGE_PORT: String(port), GODOT_PATH: standInEngine() },
  });
  let later: ServerProcess | null = null;
  let editor: WebSocket | null = null;
  const callOn = async (on: ServerProcess, name: string, args: Record<string, unknown>): Promise<string> =>
    textOf(await on.request('tools/call', { name, arguments: args })) ?? '';
  const greet = async (pid: number): Promise<WebSocket> => {
    const socket = new WebSocket(`ws://127.0.0.1:${port}/godot`, bridgeKeyHeaders(project, port));
    await new Promise<void>((settle, reject) => {
      socket.once('open', () => {
        settle();
      });
      socket.once('error', reject);
    });
    socket.on('message', (raw: Buffer) => {
      const message: unknown = JSON.parse(String(raw));
      if (isRecord(message) && message['type'] === 'tool_invoke') {
        socket.send(JSON.stringify({ type: 'tool_result', id: message['id'], success: true, result: {} }));
        if (message['tool'] === 'quit_editor') {
          void delay(500).then(() => {
            socket.close();
          });
        }
      }
    });
    socket.send(JSON.stringify(greeting(project, { editor_pid: pid, opened_by_a_server: true })));
    let connected = false;
    for (let waited = 0; waited < 10_000 && !connected; waited += 100) {
      await delay(100);
      connected =
        get(
          parseTextContent(await server.request('tools/call', { name: 'editor_status', arguments: {} })),
          'editor',
          'connected',
        ) === true;
    }
    assert.ok(connected, 'the stand-in editor should have been greeted');
    return socket;
  };
  const consoleOf = async (on: ServerProcess): Promise<{ said: string; read: unknown }> => {
    const said = await callOn(on, 'editor_output', { op: 'editor' });
    assert.ok(said.trimStart().startsWith('{'), `a console rather than a refusal: ${said}`);
    return { said, read: jsonOf(said, 'editor_output op editor') };
  };
  try {
    mkdirSync(join(project, 'addons', 'gdharness_editor'), { recursive: true });
    writeFileSync(
      join(project, 'project.godot'),
      '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Gone"\n\n' +
        '[editor_plugins]\nenabled=PackedStringArray("res://addons/gdharness_editor/plugin.cfg")\n',
    );
    await server.initialize('regression-test');
    const opened = await callOn(server, 'editor_launch', { op: 'open', projectPath: project });
    const pid = asNumber(get(jsonOf(opened, 'editor_launch open'), 'pid'));
    assert.ok(pid > 0, `the fixture needs a launch with a pid: ${opened}`);
    for (let waited = 0; waited < 10_000 && alive(pid); waited += 100) {
      await delay(100);
    }
    assert.ok(!alive(pid), 'the stand-in engine has exited, as an editor that went has');
    writeFileSync(
      editorLogPath(project),
      'Godot Engine v4.7.2.stable.official\nbooting\nERROR: the last thing it said\n',
    );

    editor = await greet(pid);
    const connected = await consoleOf(server);
    assert.equal(get(connected.read, 'connected'), undefined, connected.said);
    assert.equal(get(connected.read, 'counts', 'error'), 1, connected.said);

    editor.close();
    editor = null;
    for (let waited = 0; waited < 10_000; waited += 100) {
      await delay(100);
      if (
        get(
          parseTextContent(await server.request('tools/call', { name: 'editor_status', arguments: {} })),
          'editor',
          'connected',
        ) === false
      ) {
        break;
      }
    }
    const crashed = await consoleOf(server);
    assert.deepEqual(
      [
        get(crashed.read, 'editorPid'),
        get(crashed.read, 'connected'),
        get(crashed.read, 'editorRunning'),
        get(crashed.read, 'exitedBeforeConnecting'),
        get(crashed.read, 'counts', 'error'),
        get(crashed.read, 'editorNote'),
      ],
      [
        pid,
        false,
        false,
        undefined,
        1,
        `Editor ${pid}, which gdharness opened on this project, is no longer running, and this server did not close it: it was closed by hand, ended from outside or crashed, and an editor that crashed has its last lines at the end of this console. The next editor gdharness opens on this project starts a new one.`,
      ],
      crashed.said,
    );

    editor = await greet(pid);
    const closing = await callOn(server, 'editor_launch', { op: 'close' });
    assert.equal(get(jsonOf(closing, 'editor_launch close'), 'closed'), true, closing);
    editor = null;
    const closed = await consoleOf(server);
    const at = text(get(closed.read, 'closedAt'));
    assert.deepEqual(
      [get(closed.read, 'editorPid'), get(closed.read, 'editorRunning'), get(closed.read, 'editorNote')],
      [
        pid,
        false,
        `Editor ${pid} was closed with editor_launch close at ${at}, and this is the console it wrote, read from ${editorLogPath(project)}. The next editor gdharness opens on this project starts a new one.`,
      ],
      closed.said,
    );
    await server.stop();

    later = new ServerProcess({ env: { GDHARNESS_PROJECT: project, GODOT_PATH: standInEngine() } });
    await later.initialize('regression-test');
    const fresh = await consoleOf(later);
    assert.deepEqual(
      [get(fresh.read, 'editorPid'), get(fresh.read, 'editorRunning'), get(fresh.read, 'counts', 'error')],
      [pid, false, 1],
      fresh.said,
    );
    assert.match(
      text(get(fresh.read, 'editorNote')),
      /is no longer running, and this server did not close it/,
      fresh.said,
    );

    const began = (await startTimesOf([process.pid])).get(process.pid);
    assert.ok(began !== undefined, 'the platform says when this process began');
    writeEditorLogNote(project, process.pid, began);
    const running = await consoleOf(later);
    assert.deepEqual(
      [get(running.read, 'editorPid'), get(running.read, 'editorRunning'), get(running.read, 'editorNote')],
      [
        process.pid,
        true,
        `Editor ${process.pid}, which gdharness opened on this project, is still running and is not connected to this server, so this console may still be growing. editor_status says whether it may yet connect.`,
      ],
      running.said,
    );
    writeEditorLogNote(project, process.pid, began - 60_000);
    const reused = await consoleOf(later);
    assert.equal(get(reused.read, 'editorRunning'), false, `a later process holding the pid: ${reused.said}`);
  } finally {
    editor?.close();
    await server.stop();
    await later?.stop();
    sweep(project);
  }
}
