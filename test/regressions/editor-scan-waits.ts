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
import { writeWhole } from '../../src/whole-file.js';
import { greeting } from '../support/greeting.js';
import { asNumber, get, text } from '../support/json.js';
import { isRecord, parseTextContent, textOf } from '../support/json-rpc.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { FAKE_EDITOR_PID } from '../support/regression/playing-editor.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { delay } from '../support/regression/waiting.js';
import { reservePort, ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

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
  let busyUntil = 0;
  let moving = false;
  let step = 0;
  const told: string[] = [];
  let editor: WebSocket | null = null;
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

    let scanning: () => boolean = () => false;
    let finishedAt = Date.now() - 60_000;
    let answersAfterMs = 0;
    const scanAsked: { first: number | null } = { first: null };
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

    scanning = () => false;
    finishedAt = Date.now() - 60_000;
    const idle = await check();
    assert.match(idle.said, /cache read: after the scan/, `an idle editor's cache is read: ${idle.said}`);
    assert.equal(
      get(idle.answer, 'waitedForEditorScanMs'),
      undefined,
      `and an editor that is not scanning holds nothing up: ${idle.said}`,
    );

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
