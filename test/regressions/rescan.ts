import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { runImport } from '../../src/headless.js';
import { installAddons } from '../../src/setup.js';
import type { ChildProcess } from '../../src/spawn.js';
import { spawnHidden } from '../../src/spawn.js';
import { greeting } from '../support/greeting.js';
import { asNumber, get, text } from '../support/json.js';
import { isRecord, parseTextContent, textOf } from '../support/json-rpc.js';
import { killTheTree } from '../support/regression/other-project-editor.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { delay } from '../support/regression/waiting.js';
import { reservePort, ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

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
