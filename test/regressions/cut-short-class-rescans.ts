import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { readClassNote } from '../../src/class-note.js';
import { greeting } from '../support/greeting.js';
import { asArray, asNumber, get, text } from '../support/json.js';
import { isRecord, parseTextContent, textOf } from '../support/json-rpc.js';
import { reloadsNamed } from '../support/regression/reload-replies.js';
import { delay } from '../support/regression/waiting.js';
import { reservePort, ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

export async function testARescanTheEditorDidNotAnswerIsFinishedByTheNext(): Promise<void> {
  const port = await reservePort();
  const server = new ServerProcess({
    env: {
      GDHARNESS_BRIDGE_PORT: String(port),
      GODOT_PATH: join(tmpdir(), 'gdharness-no-such-godot'),
      GDHARNESS_ANSWER_WAIT_MS: '3000',
    },
  });
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-unanswered-scan-'));
  let editor: WebSocket | null = null;
  const editorPid = 424_242;
  try {
    writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
    mkdirSync(join(project, '.godot'), { recursive: true });
    mkdirSync(join(project, 'addons', 'kit', 'licences'), { recursive: true });
    writeFileSync(
      join(project, 'addons', 'kit', 'licences', 'licences.gd'),
      'class_name SharedLicences\nextends RefCounted\n',
    );
    writeFileSync(
      join(project, 'gate.gd'),
      'extends Node\n\n\nfunc _ready() -> void:\n\tprint(SharedLicences)\n',
    );

    await server.initialize('regression-test');
    const socket = new WebSocket(`ws://127.0.0.1:${port}/godot`);
    editor = socket;
    await new Promise<void>((settle, reject) => {
      socket.once('open', () => {
        settle();
      });
      socket.once('error', reject);
    });
    let holds: string[] = [];
    let imports: { classes: string[]; ms: number } | null = null;
    let importing = false;
    const held: Array<() => void> = [];
    let completed = 1;
    let startsAskedFor = 0;
    const reloadsAskedFor: string[] = [];
    const finishImport = (brought: readonly string[]): void => {
      importing = false;
      holds = [...holds, ...brought];
      for (const answerHeld of held.splice(0)) {
        answerHeld();
      }
    };
    const respondToAnotherCall = (
      tool: string,
      args: Record<string, unknown>,
      answer: (result: Record<string, unknown>) => void,
    ): (() => void) => {
      if (tool === 'rescan_filesystem' || tool === 'scan_status') {
        return () => {
          answer({ ok: true, scanning: false, importing: false, scansCompleted: completed });
        };
      }
      if (tool === 'global_classes') {
        return () => {
          answer({ ok: true, classes: holds });
        };
      }
      return () => {
        if (tool === 'reload_script') {
          reloadsAskedFor.push(...reloadsNamed(args));
        }
        answer({ ok: true, methods: [] });
      };
    };
    const respondToAScanAsked = (answer: (result: Record<string, unknown>) => void): (() => void) | null => {
      startsAskedFor += 1;
      const before = completed;
      completed += 1;
      const respond = (): void => {
        answer({
          ok: true,
          started: true,
          scanning: false,
          importing: false,
          scansCompletedBefore: before,
          scansCompleted: before + 1,
        });
      };
      const found = imports;
      imports = null;
      if (found === null) {
        return respond;
      }
      importing = true;
      held.push(respond);
      if (Number.isFinite(found.ms)) {
        setTimeout(() => {
          finishImport(found.classes);
        }, found.ms);
      }
      return null;
    };
    socket.on('message', (raw: Buffer) => {
      const message: unknown = JSON.parse(String(raw));
      if (!isRecord(message) || message['type'] !== 'tool_invoke') {
        return;
      }
      const tool = String(message['tool']);
      const args = isRecord(message['args']) ? message['args'] : {};
      const answer = (result: Record<string, unknown>): void => {
        socket.send(JSON.stringify({ type: 'tool_result', id: message['id'], success: true, result }));
      };
      let respond: () => void;
      if (tool === 'rescan_filesystem' && args['statusOnly'] !== true) {
        const scanRespond = respondToAScanAsked(answer);
        if (scanRespond === null) {
          return;
        }
        respond = scanRespond;
      } else {
        respond = respondToAnotherCall(tool, args, answer);
      }
      if (importing) {
        held.push(respond);
      } else {
        respond();
      }
    });
    socket.send(JSON.stringify(greeting(project, { editor_pid: editorPid })));
    let knows = false;
    for (let waited = 0; waited < 10_000 && !knows; waited += 100) {
      await delay(100);
      const status = await server.request('tools/call', { name: 'editor_status', arguments: {} });
      knows = text(get(parseTextContent(status), 'editor', 'projectPath')) === project;
    }
    assert.ok(knows, 'the fixture editor should have reached the server, or this proves nothing');

    const rescan = async (budget?: number): Promise<{ said: string; answer: unknown }> => {
      const response = await server.request(
        'tools/call',
        {
          name: 'editor_rescan',
          arguments: { projectPath: project, ...(budget === undefined ? {} : { timeoutMs: budget }) },
        },
        (budget ?? 30_000) + 60_000,
      );
      return { said: textOf(response) ?? JSON.stringify(response), answer: parseTextContent(response) };
    };

    imports = { classes: ['SharedLicences'], ms: Number.POSITIVE_INFINITY };
    const unanswered = await rescan(5_000);
    assert.equal(startsAskedFor, 1, `the scan was asked for: ${unanswered.said}`);
    assert.equal(
      get(unanswered.answer, 'stillWorking'),
      true,
      `an unanswered start is a busy editor: ${unanswered.said}`,
    );
    assert.equal(get(unanswered.answer, 'ok'), false, unanswered.said);
    assert.match(
      text(get(unanswered.answer, 'note')),
      /took the rescan in and did not answer it.*Scripts naming SharedLicences, which the editor could not see before this scan/,
      unanswered.said,
    );
    assert.deepEqual(
      readClassNote(project)?.unseenBeforeAnUnfinishedScan,
      { editorPid, classes: ['SharedLicences'] },
      'and what the editor could not see is noted for the next server, against this editor',
    );
    assert.deepEqual(reloadsAskedFor, [], 'nothing is reloaded while the scan is not known to be over');

    setTimeout(() => {
      finishImport(['SharedLicences']);
    }, 8_000);
    const finished = await rescan(20_000);
    assert.ok(
      asNumber(get(finished.answer, 'waitedForEditorScanMs') ?? 0) >= 6_000,
      `the import is waited out before the scan is asked for: ${finished.said}`,
    );
    assert.deepEqual(
      asArray(get(finished.answer, 'broughtIn') ?? []).map(String),
      ['SharedLicences'],
      `the class the unanswered scan brought in is counted by the next: ${finished.said}`,
    );
    assert.deepEqual(
      reloadsAskedFor,
      ['res://addons/kit/licences/licences.gd', 'res://gate.gd'],
      `and the script declaring it is reloaded, then the script naming it: ${finished.said}`,
    );
    assert.equal(get(finished.answer, 'ok'), true, finished.said);
    assert.equal(
      readClassNote(project)?.unseenBeforeAnUnfinishedScan,
      undefined,
      'and the note is taken down once the scan is seen to be over',
    );

    const again = await rescan();
    assert.deepEqual(
      reloadsAskedFor,
      ['res://addons/kit/licences/licences.gd', 'res://gate.gd'],
      `a scan bringing nothing in reloads nothing: ${again.said}`,
    );
    assert.equal(get(again.answer, 'broughtIn'), undefined, again.said);

    mkdirSync(join(project, 'addons', 'kit', 'spots'), { recursive: true });
    writeFileSync(
      join(project, 'addons', 'kit', 'spots', 'spots.gd'),
      'class_name SharedSpots\nextends RefCounted\n',
    );
    writeFileSync(
      join(project, 'board.gd'),
      'extends Node\n\n\nfunc _ready() -> void:\n\tprint(SharedSpots)\n',
    );
    imports = { classes: ['SharedSpots'], ms: 7_000 };
    const outlasted = await rescan(15_000);
    assert.equal(
      get(outlasted.answer, 'stillWorking'),
      false,
      `the wait outlasts the import: ${outlasted.said}`,
    );
    assert.deepEqual(
      asArray(get(outlasted.answer, 'broughtIn') ?? []).map(String),
      ['SharedSpots'],
      `and counts what the import brought in: ${outlasted.said}`,
    );
    assert.deepEqual(
      reloadsAskedFor,
      [
        'res://addons/kit/licences/licences.gd',
        'res://gate.gd',
        'res://addons/kit/spots/spots.gd',
        'res://board.gd',
      ],
      `and reloads the script declaring it, then the script naming it: ${outlasted.said}`,
    );
    assert.equal(get(outlasted.answer, 'ok'), true, outlasted.said);
  } finally {
    editor?.terminate();
    await server.stop();
    sweep(project);
  }
}

export async function testARepairThatCouldNotRunIsNotReported(): Promise<void> {
  const port = await reservePort();
  const server = new ServerProcess({
    env: { GDHARNESS_BRIDGE_PORT: String(port), GODOT_PATH: join(tmpdir(), 'gdharness-no-such-godot') },
  });
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-shortening-'));
  let editor: WebSocket | null = null;
  try {
    writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
    mkdirSync(join(project, '.godot'), { recursive: true });
    writeFileSync(join(project, 'hero.gd'), 'class_name Hero\nextends Node\n');
    writeFileSync(join(project, 'squire.gd'), 'class_name Squire\nextends Node\n');
    writeFileSync(
      join(project, '.godot', 'global_script_class_cache.cfg'),
      'list=[{\n"class": &"Hero",\n"path": "res://hero.gd"\n}, {\n"class": &"Squire",\n"path": "res://squire.gd"\n}]\n',
    );

    await server.initialize('regression-test');
    const socket = new WebSocket(`ws://127.0.0.1:${port}/godot`);
    editor = socket;
    await new Promise<void>((settle, reject) => {
      socket.once('open', () => {
        settle();
      });
      socket.once('error', reject);
    });

    const cache = join(project, '.godot', 'global_script_class_cache.cfg');
    let scans = 0;
    let holds = ['Hero'];
    let holdsAfterScan: string[] | null = null;
    const declaredAt: Record<string, string> = { Page: 'res://squire.gd' };
    let stillScanning = false;
    socket.on('message', (raw: Buffer) => {
      const message: unknown = JSON.parse(String(raw));
      if (!isRecord(message) || message['type'] !== 'tool_invoke') {
        return;
      }
      const tool = String(message['tool']);
      const args = isRecord(message['args']) ? message['args'] : {};
      if (tool === 'rescan_filesystem' && args['statusOnly'] !== true) {
        scans += 1;
        holds = holdsAfterScan ?? holds;
        const entries = holds.map(
          (name) =>
            `{\n"class": &"${name}",\n"path": "${declaredAt[name] ?? `res://${name.toLowerCase()}.gd`}"\n}`,
        );
        writeFileSync(cache, `list=[${entries.join(', ')}]\n`);
      }
      const result =
        tool === 'rescan_filesystem'
          ? {
              ok: true,
              scanning: stillScanning && args['statusOnly'] === true,
              importing: false,
              pending: false,
            }
          : { ok: true, classes: holds };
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

    const shortened = await server.request('tools/call', {
      name: 'editor_rescan',
      arguments: { projectPath: project },
    });
    const said = textOf(shortened) ?? JSON.stringify(shortened);
    const lost = parseTextContent(shortened);
    assert.deepEqual(asArray(get(lost, 'cacheLost') ?? []).map(String), ['Squire'], said);
    assert.equal(get(lost, 'cacheRestored'), undefined, `with no repair claimed: ${said}`);
    assert.equal(get(lost, 'ok'), false, `and the call is not a success: ${said}`);
    assert.match(text(get(lost, 'note')), /editor_launch restart/, `saying what to do: ${said}`);
    assert.equal(scans, 1, `the scan itself did happen: ${said}`);

    holds = ['Hero', 'Squire'];
    writeFileSync(
      cache,
      'list=[{\n"class": &"Hero",\n"path": "res://hero.gd"\n}, {\n"class": &"Squire",\n"path": "res://squire.gd"\n}]\n',
    );
    const kept = await server.request('tools/call', {
      name: 'editor_rescan',
      arguments: { projectPath: project },
    });
    const answer = parseTextContent(kept);
    assert.equal(get(answer, 'ok'), true, `a scan that takes nothing is clean: ${textOf(kept)}`);
    assert.equal(get(answer, 'cacheLost'), undefined, `with nothing lost: ${textOf(kept)}`);
    assert.equal(scans, 2, `and it was asked for again: ${textOf(kept)}`);

    writeFileSync(join(project, 'squire.gd'), 'class_name Page\nextends Node\n');
    holdsAfterScan = ['Hero', 'Page'];
    const renamed = await server.request('tools/call', {
      name: 'editor_rescan',
      arguments: { projectPath: project },
    });
    const afterRename = parseTextContent(renamed);
    assert.equal(scans, 3, `the scan ran: ${textOf(renamed)}`);
    assert.match(readFileSync(cache, 'utf8'), /&"Page"/, 'and wrote the renamed class');
    assert.equal(get(afterRename, 'cacheLost'), undefined, `a renamed class is not lost: ${textOf(renamed)}`);
    assert.equal(get(afterRename, 'ok'), true, `and the scan is clean: ${textOf(renamed)}`);
    assert.equal(get(afterRename, 'note'), undefined, `with nothing to tell: ${textOf(renamed)}`);

    holdsAfterScan = null;
    holds = ['Hero'];
    stillScanning = true;
    const unfinished = await server.request('tools/call', {
      name: 'editor_rescan',
      arguments: { projectPath: project, timeoutMs: 1500 },
    });
    const cut = parseTextContent(unfinished);
    assert.equal(get(cut, 'stillWorking'), true, `the scan was still going: ${textOf(unfinished)}`);
    assert.equal(get(cut, 'broughtIn'), undefined, `and brought nothing in yet: ${textOf(unfinished)}`);
  } finally {
    editor?.terminate();
    await server.stop();
    sweep(project);
  }
}
