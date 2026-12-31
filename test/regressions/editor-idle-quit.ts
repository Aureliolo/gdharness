import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { alive } from '../../src/alive.js';
import { runImport } from '../../src/headless.js';
import { idleClosed, idleSettled, portsIn, usesTheEditorOf } from '../../src/idle-close.js';
import { installAddons } from '../../src/setup.js';
import { spawnHidden } from '../../src/spawn.js';
import { bridgeKeyHeaders } from '../support/bridge-key.js';
import { endEnginesUnder } from '../support/engines.js';
import { greeting } from '../support/greeting.js';
import { asNumber, assertHolds, get } from '../support/json.js';
import type { JsonRpcMessage } from '../support/json-rpc.js';
import { isRecord, parseTextContent, textOf } from '../support/json-rpc.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { delay } from '../support/regression/waiting.js';
import { reservePort, ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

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
    const socket = new WebSocket(`ws://127.0.0.1:${port}/godot`, bridgeKeyHeaders(project, port));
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
    assertHolds(answer, { value: 'Idle' }, `and answered from it: ${answer}`);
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
  for (let waited = 0; waited < 6000; waited += 400) {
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
  assert.ok(await untouchedFor(6000, againPid), 'an editor with unsaved edits stays open');
  const dirty = await editor();
  assert.deepEqual(
    [get(dirty, 'connected'), get(dirty, 'editorPid'), get(dirty, 'unsavedScenes')],
    [true, againPid, ['res://main.tscn']],
    `the edits that kept it: ${JSON.stringify(dirty)}`,
  );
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
