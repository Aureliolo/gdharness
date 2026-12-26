import assert from 'node:assert/strict';
import {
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
import { cachedClasses } from '../../src/class-cache.js';
import { classNotePath, readClassNote } from '../../src/class-note.js';
import type { ChildProcess } from '../../src/spawn.js';
import { spawnHidden } from '../../src/spawn.js';
import { greeting } from '../support/greeting.js';
import { asArray, get, text } from '../support/json.js';
import { isRecord, parseTextContent, textOf } from '../support/json-rpc.js';
import { withFakeLanguageServer } from '../support/regression/fake-language-server.js';
import { godotClassList } from '../support/regression/imported-files.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { delay } from '../support/regression/waiting.js';
import { reservePort, ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

export async function testTheDiagnosticsRemedyKnowsAnEditorThatWritesAShortList(): Promise<void> {
  await withFakeLanguageServer(
    (uri) => uri,
    async (lspPort) => {
      const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-short-list-'));
      const sockets: WebSocket[] = [];
      const servers: ServerProcess[] = [];
      const standIns: ChildProcess[] = [];
      const anEditorProcess = (): number => {
        const standIn = spawnHidden(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
          stdio: 'ignore',
        });
        standIns.push(standIn);
        assert.ok(typeof standIn.pid === 'number', 'the fixture needs a live process for each editor');
        return standIn.pid;
      };
      const firstEditor = anEditorProcess();
      const restartedEditor = anEditorProcess();
      const startServer = async (): Promise<{ server: ServerProcess; port: number }> => {
        const port = await reservePort();
        const server = new ServerProcess({
          env: {
            GDHARNESS_BRIDGE_PORT: String(port),
            GDHARNESS_LSP_PORT: String(lspPort),
            GODOT_PATH: join(tmpdir(), 'gdharness-no-such-godot'),
          },
        });
        servers.push(server);
        await server.initialize('regression-test');
        return { server, port };
      };
      try {
        writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
        mkdirSync(join(project, '.godot'), { recursive: true });
        writeFileSync(join(project, 'hero.gd'), 'class_name Hero\nextends Node\n');
        writeFileSync(join(project, 'missing.gd'), 'class_name Missing\nextends Node\n');
        writeFileSync(join(project, 'user.gd'), 'extends Node\n\nvar missing: Missing = Missing.new()\n');
        const cache = join(project, '.godot', 'global_script_class_cache.cfg');
        const whole =
          'list=[{\n"class": &"Hero",\n"path": "res://hero.gd"\n}, {\n"class": &"Missing",\n"path": "res://missing.gd"\n}]\n';
        writeFileSync(cache, whole);

        const holds = ['Hero'];
        const answerAsAnEditorHoldingHeroAlone = (
          tool: string,
          args: Record<string, unknown>,
        ): Record<string, unknown> => {
          if (tool === 'rescan_filesystem' && args['statusOnly'] !== true) {
            const entries = holds.map(
              (name) => `{\n"class": &"${name}",\n"path": "res://${name.toLowerCase()}.gd"\n}`,
            );
            writeFileSync(cache, `list=[${entries.join(', ')}]\n`);
          }
          return tool === 'rescan_filesystem'
            ? { ok: true, scanning: false, importing: false, pending: false }
            : { ok: true, classes: holds };
        };
        const dialIn = async (server: ServerProcess, port: number, editorPid: number): Promise<void> => {
          const socket = new WebSocket(`ws://127.0.0.1:${port}/godot`);
          sockets.push(socket);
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
            const args = isRecord(message['args']) ? message['args'] : {};
            const result = answerAsAnEditorHoldingHeroAlone(tool, args);
            socket.send(JSON.stringify({ type: 'tool_result', id: message['id'], success: true, result }));
          });
          socket.send(JSON.stringify(greeting(project, { editor_pid: editorPid })));
          let known = false;
          for (let waited = 0; waited < 10_000 && !known; waited += 100) {
            await delay(100);
            const status = parseTextContent(
              await server.request('tools/call', { name: 'editor_status', arguments: {} }),
            );
            known = get(status, 'editor', 'editorPid') === editorPid;
          }
          assert.ok(
            known,
            `the editor with pid ${editorPid} should have reached the server, or this proves nothing: ${server.stderr.slice(-2000)}`,
          );
        };
        const diagnose = async (server: ServerProcess): Promise<unknown> =>
          parseTextContent(
            await server.request('tools/call', {
              name: 'script_diagnostics',
              arguments: { projectPath: project, scriptPath: 'res://user.gd' },
            }),
          );
        const unresolved = [{ type: 'Missing', declaredIn: 'res://missing.gd', inTheClassCache: true }];
        const offersTheRescan = /editor_rescan clears it, measured against a real editor/;
        const offersTheRestart =
          /editor_rescan will not clear it here: this editor wrote the class cache from a list shorter than the file on its last scan and writes the same list on every scan, so editor_launch restart is what loads it\./;

        const first = await startServer();
        await dialIn(first.server, first.port, firstEditor);
        const before = await diagnose(first.server);
        assert.deepEqual(
          get(before, 'typesTheEditorHasNotLoaded'),
          unresolved,
          `the class is declared, cached and unresolved: ${JSON.stringify(before)}`,
        );
        assert.match(
          text(get(before, 'staleAnalysis')),
          offersTheRescan,
          `before any scan has lost anything, the rescan is the remedy: ${JSON.stringify(before)}`,
        );

        const scanned = parseTextContent(
          await first.server.request('tools/call', {
            name: 'editor_rescan',
            arguments: { projectPath: project },
          }),
        );
        assert.deepEqual(
          asArray(get(scanned, 'cacheLost') ?? []).map(String),
          ['Missing'],
          `the scan wrote the short list: ${JSON.stringify(scanned)}`,
        );
        writeFileSync(cache, whole);

        const afterLoss = await diagnose(first.server);
        assert.deepEqual(
          get(afterLoss, 'typesTheEditorHasNotLoaded'),
          unresolved,
          `still declared, cached and unresolved: ${JSON.stringify(afterLoss)}`,
        );
        assert.match(
          text(get(afterLoss, 'staleAnalysis')),
          offersTheRestart,
          `on the editor that lost it, the remedy is the restart: ${JSON.stringify(afterLoss)}`,
        );
        assert.equal(
          readClassNote(project)?.shortListEditorPid,
          firstEditor,
          `and the editor is written into the project's note: ${readFileSync(classNotePath(project), 'utf8')}`,
        );

        sockets[0]?.close();
        await first.server.stop();
        const second = await startServer();
        await dialIn(second.server, second.port, firstEditor);
        const replaced = await diagnose(second.server);
        assert.match(
          text(get(replaced, 'staleAnalysis')),
          offersTheRestart,
          `a replacement server on the same editor still says restart: ${JSON.stringify(replaced)}`,
        );

        sockets[1]?.close();
        await delay(1100);
        await dialIn(second.server, second.port, restartedEditor);
        const restarted = await diagnose(second.server);
        assert.match(
          text(get(restarted, 'staleAnalysis')),
          offersTheRescan,
          `a restarted editor is offered the rescan again: ${JSON.stringify(restarted)}`,
        );
      } finally {
        for (const socket of sockets) {
          socket.terminate();
        }
        for (const server of servers) {
          await server.stop();
        }
        for (const standIn of standIns) {
          standIn.kill();
        }
        sweep(project);
      }
    },
  );
}

export async function testAClassWhoseScriptCameBackIsNotTheEditorsLoss(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('restored class regression skipped (Godot not found)');
    return;
  }

  const port = await reservePort();
  const server = new ServerProcess({ env: { GDHARNESS_BRIDGE_PORT: String(port), GODOT_PATH: godotPath } });
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-restored-'));
  let editor: WebSocket | null = null;
  try {
    writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
    mkdirSync(join(project, '.godot'), { recursive: true });
    writeFileSync(join(project, 'shop.gd'), 'class_name Shop\nextends Node\n');
    const balance = join(project, 'balance.gd');
    writeFileSync(balance, 'class_name Balance\nextends Node\n');
    const cache = join(project, '.godot', 'global_script_class_cache.cfg');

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
      const result =
        String(message['tool']) === 'rescan_filesystem'
          ? { ok: true, scanning: false, importing: false, pending: false }
          : { ok: true, classes: ['Shop'] };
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

    const refresh = async (): Promise<unknown> =>
      parseTextContent(
        await server.request(
          'tools/call',
          { name: 'project_import', arguments: { projectPath: project, op: 'refresh_classes' } },
          ENGINE_CALL_TIMEOUT_MS,
        ),
      );
    const first = await refresh();
    assert.deepEqual(
      [...(cachedClasses(project)?.keys() ?? [])].toSorted(),
      ['Balance', 'Shop'],
      JSON.stringify(first),
    );

    rmSync(balance);
    writeFileSync(cache, 'list=[{\n"class": &"Shop",\n"path": "res://shop.gd"\n}]\n');
    const hourAgo = Date.now() / 1000 - 3600;
    utimesSync(cache, hourAgo, hourAgo);
    writeFileSync(balance, 'class_name Balance\nextends Node\n');

    const second = await refresh();
    const said = JSON.stringify(second);
    assert.deepEqual(asArray(get(second, 'lostSinceLastRebuild') ?? []).map(String), ['Balance'], said);
    assert.match(
      text(get(second, 'note')),
      /Balance left the cache while its script was gone: the script is newer than the cache the editor last wrote, so it listed what was on disk then\. editor_rescan picks it up\./,
      said,
    );
    assert.doesNotMatch(text(get(second, 'note')), /editor_launch restart is what/, said);
    const kept = readClassNote(project);
    assert.ok(kept !== null, `a note is there to say so: ${said}`);
    assert.equal(kept.shortListEditorPid, undefined, said);
    assert.match(text(get(second, 'note')), /editor_rescan does, on its own/, said);
  } finally {
    editor?.close();
    await server.stop();
    sweep(project);
  }
}

export async function testAShortenedCacheIsRebuilt(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('cache rebuild regression skipped (Godot not found)');
    return;
  }

  const port = await reservePort();
  const server = new ServerProcess({ env: { GDHARNESS_BRIDGE_PORT: String(port), GODOT_PATH: godotPath } });
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-rebuilt-'));
  let editor: WebSocket | null = null;
  try {
    writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
    mkdirSync(join(project, '.godot'), { recursive: true });
    writeFileSync(join(project, 'hero.gd'), 'class_name Hero\nextends Node\n');
    writeFileSync(join(project, 'squire.gd'), 'class_name Squire\nextends Node\n');
    const cache = join(project, '.godot', 'global_script_class_cache.cfg');
    const heroOnly = godotClassList([['Hero', 'Node', 'res://hero.gd']]);
    writeFileSync(
      cache,
      godotClassList([
        ['Hero', 'Node', 'res://hero.gd'],
        ['Squire', 'Node', 'res://squire.gd'],
      ]),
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

    socket.on('message', (raw: Buffer) => {
      const message: unknown = JSON.parse(String(raw));
      if (!isRecord(message) || message['type'] !== 'tool_invoke') {
        return;
      }
      const tool = String(message['tool']);
      const args = isRecord(message['args']) ? message['args'] : {};
      if (tool === 'rescan_filesystem' && args['statusOnly'] !== true) {
        writeFileSync(cache, heroOnly);
      }
      const result =
        tool === 'rescan_filesystem'
          ? { ok: true, scanning: false, importing: false, pending: false }
          : { ok: true, classes: ['Hero'] };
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

    const refresh = async (): Promise<unknown> =>
      parseTextContent(
        await server.request(
          'tools/call',
          { name: 'project_import', arguments: { projectPath: project, op: 'refresh_classes' } },
          ENGINE_CALL_TIMEOUT_MS,
        ),
      );
    const first = await refresh();
    assert.deepEqual(
      asArray(get(first, 'unseenByEditor') ?? []).map((one) => get(one, 'className')),
      ['Squire'],
      `the editor is not holding Squire: ${JSON.stringify(first)}`,
    );
    assert.equal(
      get(first, 'lostSinceLastRebuild'),
      undefined,
      `and nothing has been lost yet: ${JSON.stringify(first)}`,
    );
    assert.match(text(get(first, 'note')), /editor_rescan does, on its own/, JSON.stringify(first));

    writeFileSync(cache, heroOnly);
    const second = await refresh();
    assert.deepEqual(
      asArray(get(second, 'added') ?? []).map(String),
      ['Squire'],
      `the rebuild puts the class back: ${JSON.stringify(second)}`,
    );
    assert.deepEqual(
      asArray(get(second, 'lostSinceLastRebuild') ?? []).map(String),
      ['Squire'],
      `and says it had been there after the last rebuild: ${JSON.stringify(second)}`,
    );
    assert.match(
      text(get(second, 'note')),
      /^The cache held Squire after the last rebuild and not when this one began, so the editor holding this project wrote it without it in between: it holds a list shorter than the files and writes that list on every save and scan, and each rebuild puts it back\. editor_launch restart is what ends it\. The cache on disk is right now/,
      `naming the editor as the writer, ahead of what it cannot see: ${JSON.stringify(second)}`,
    );
    assert.match(
      text(get(second, 'note')),
      /editor_rescan will not reach it either on this editor/,
      `and the remedy for what it cannot see is the restart from here on: ${JSON.stringify(second)}`,
    );

    const scanned = await server.request('tools/call', {
      name: 'editor_rescan',
      arguments: { projectPath: project },
    });
    const answer = parseTextContent(scanned);
    const said = textOf(scanned) ?? JSON.stringify(scanned);
    assert.deepEqual(asArray(get(answer, 'cacheLost') ?? []).map(String), ['Squire'], said);
    assert.deepEqual(asArray(get(answer, 'cacheRestored') ?? []).map(String), ['Squire'], said);
    assert.ok(readFileSync(cache, 'utf8').includes('Squire'), `and the file holds it again: ${said}`);
    assert.match(text(get(answer, 'note')), /editor_launch restart/, said);

    const rebuilt = parseTextContent(
      await server.request(
        'tools/call',
        { name: 'project_import', arguments: { projectPath: project, op: 'refresh_classes' } },
        ENGINE_CALL_TIMEOUT_MS,
      ),
    );
    assert.deepEqual(
      asArray(get(rebuilt, 'unseenByEditor') ?? []).map((one) => get(one, 'className')),
      ['Squire'],
      `the editor still cannot see the class the file has: ${JSON.stringify(rebuilt)}`,
    );
    assert.match(
      text(get(rebuilt, 'note')),
      /editor_rescan will not reach it either on this editor, whose last scan wrote the cache from a list shorter than the file and would again\. editor_launch restart is what loads them\./,
      `and the note does not send the caller back to the scan: ${JSON.stringify(rebuilt)}`,
    );
  } finally {
    editor?.terminate();
    await server.stop();
    sweep(project);
  }
}
