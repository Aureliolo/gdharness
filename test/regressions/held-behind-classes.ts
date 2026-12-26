import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { greeting } from '../support/greeting.js';
import { asArray, get, text } from '../support/json.js';
import { isRecord, parseTextContent, textOf } from '../support/json-rpc.js';
import { reloadsAnswered, reloadsNamed } from '../support/regression/reload-replies.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { delay } from '../support/regression/waiting.js';
import { reservePort, ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

export async function testAScriptFailingOnAClassHeldBehindIsReloadedAfterIt(): Promise<void> {
  const port = await reservePort();
  const server = new ServerProcess({
    env: { GDHARNESS_BRIDGE_PORT: String(port), GODOT_PATH: join(tmpdir(), 'gdharness-no-such-godot') },
  });
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-held-behind-'));
  let editor: WebSocket | null = null;
  try {
    writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
    mkdirSync(join(project, '.godot'), { recursive: true });
    mkdirSync(join(project, 'kit'), { recursive: true });
    writeFileSync(
      join(project, 'kit', 'manifest.gd'),
      'class_name ToolManifest\nextends RefCounted\n\nconst REFUSED := 1\n\n\nstatic func who_of() -> int:\n\treturn 0\n',
    );
    writeFileSync(join(project, 'kit', 'menu.gd'), 'class_name ToolMenu\nextends RefCounted\n');
    writeFileSync(
      join(project, 'kit', 'loader.gd'),
      'extends Node\n\nvar menu: ToolMenu\n\n\nfunc _ready() -> void:\n\tprint(ToolManifest.REFUSED, ToolManifest.who_of())\n',
    );
    const cache = join(project, '.godot', 'global_script_class_cache.cfg');
    const entry = (name: string, path: string): string => `{\n"class": &"${name}",\n"path": "${path}"\n}`;
    writeFileSync(cache, `list=[${entry('ToolManifest', 'res://kit/manifest.gd')}]\n`);

    await server.initialize('regression-test');
    const socket = new WebSocket(`ws://127.0.0.1:${port}/godot`);
    editor = socket;
    await new Promise<void>((settle, reject) => {
      socket.once('open', () => {
        settle();
      });
      socket.once('error', reject);
    });

    let holds = ['ToolManifest'];
    let manifestBehind = true;
    let loaderBroken = false;
    let behindRefused = false;
    const reloadsAskedFor: string[] = [];
    const behindAskedOf: string[][] = [];
    const answerAReload = (scriptPath: string): Record<string, unknown> => {
      reloadsAskedFor.push(scriptPath);
      if (scriptPath === 'res://kit/manifest.gd') {
        manifestBehind = false;
        return {
          ok: true,
          script: scriptPath,
          heldBefore: [],
          methods: ['who_of'],
          heldConstantsBefore: [],
          constants: ['REFUSED'],
        };
      }
      if (manifestBehind || loaderBroken) {
        return {
          ok: true,
          script: scriptPath,
          failed: 43,
          failedAs: 'Parse error',
          restored: true,
          heldBefore: ['_ready'],
          methods: ['_ready'],
          heldConstantsBefore: [],
          constants: [],
        };
      }
      return { ok: true, script: scriptPath, heldBefore: ['_ready'], methods: ['_ready'] };
    };
    const answerACall = (tool: string, args: Record<string, unknown>): Record<string, unknown> => {
      if (tool === 'rescan_filesystem' && args['statusOnly'] !== true) {
        holds = ['ToolManifest', 'ToolMenu'];
        writeFileSync(
          cache,
          `list=[${entry('ToolManifest', 'res://kit/manifest.gd')}, ${entry('ToolMenu', 'res://kit/menu.gd')}]\n`,
        );
        return { ok: true, scanning: false, importing: false, pending: false };
      }
      if (tool === 'rescan_filesystem' || tool === 'scan_status') {
        return { ok: true, scanning: false, importing: false, pending: false };
      }
      if (tool === 'scripts_behind') {
        const asked = asArray(args['scriptPaths']).map(String);
        behindAskedOf.push(asked);
        return {
          ok: true,
          behind: manifestBehind ? asked.filter((path) => path === 'res://kit/manifest.gd') : [],
          unsavedInEditor: [],
        };
      }
      if (tool === 'reload_script') {
        return reloadsAnswered(args, reloadsNamed(args).map(answerAReload));
      }
      return { ok: true, classes: holds };
    };
    socket.on('message', (raw: Buffer) => {
      const message: unknown = JSON.parse(String(raw));
      if (!isRecord(message) || message['type'] !== 'tool_invoke') {
        return;
      }
      const tool = String(message['tool']);
      const args = isRecord(message['args']) ? message['args'] : {};
      const result = answerACall(tool, args);
      if (tool === 'scripts_behind' && behindRefused) {
        socket.send(
          JSON.stringify({
            type: 'tool_result',
            id: message['id'],
            success: false,
            error: 'a stand-in refusal',
          }),
        );
        return;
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
    const rescan = async (more: Record<string, unknown> = {}): Promise<{ said: string; answer: unknown }> => {
      const response = await server.request('tools/call', {
        name: 'editor_rescan',
        arguments: { projectPath: project, ...more },
      });
      return { said: textOf(response) ?? JSON.stringify(response), answer: parseTextContent(response) };
    };
    const manifestFirst = {
      scriptPath: 'res://kit/manifest.gd',
      reloadedFor: 'res://kit/loader.gd',
      methodsAdded: ['who_of'],
      constantsAdded: ['REFUSED'],
    };

    const scanned = await rescan();
    assert.deepEqual(
      reloadsAskedFor,
      ['res://kit/menu.gd', 'res://kit/loader.gd', 'res://kit/manifest.gd', 'res://kit/loader.gd'],
      `the new class, the loader, then the class it is compiled against, then the loader again: ${scanned.said}`,
    );
    assert.deepEqual(
      behindAskedOf,
      [['res://kit/manifest.gd', 'res://kit/menu.gd']],
      `the editor is asked about every script the loader is compiled against: ${scanned.said}`,
    );
    assert.deepEqual(get(scanned.answer, 'reloadedFirst'), [manifestFirst], scanned.said);
    assert.deepEqual(get(scanned.answer, 'dependentsReloaded'), ['res://kit/loader.gd'], scanned.said);
    assert.equal(get(scanned.answer, 'dependentsNotReloaded'), undefined, scanned.said);
    assert.equal(get(scanned.answer, 'ok'), true, scanned.said);

    loaderBroken = true;
    reloadsAskedFor.length = 0;
    const broken = await rescan({ reloadScript: 'res://kit/loader.gd' });
    assert.deepEqual(reloadsAskedFor, ['res://kit/loader.gd'], broken.said);
    assert.match(
      text(get(broken.answer, 'reloadProblem')),
      / The editor holds none of what it is compiled against, ToolManifest \(res:\/\/kit\/manifest\.gd\), ToolMenu \(res:\/\/kit\/menu\.gd\), behind their files, so no stale copy is what it fails on\.$/,
      broken.said,
    );
    assert.equal(get(broken.answer, 'reloadedFirst'), undefined, broken.said);
    assert.equal(get(broken.answer, 'ok'), false, broken.said);

    loaderBroken = false;
    manifestBehind = true;
    reloadsAskedFor.length = 0;
    const byName = await rescan({ reloadScript: 'res://kit/loader.gd' });
    assert.deepEqual(
      reloadsAskedFor,
      ['res://kit/loader.gd', 'res://kit/manifest.gd', 'res://kit/loader.gd'],
      byName.said,
    );
    assert.deepEqual(get(byName.answer, 'reloadedFirst'), [manifestFirst], byName.said);
    assert.deepEqual(
      [get(byName.answer, 'ok'), get(byName.answer, 'reloadProblem')],
      [true, undefined],
      byName.said,
    );

    loaderBroken = true;
    behindRefused = true;
    reloadsAskedFor.length = 0;
    const unasked = await rescan({ reloadScript: 'res://kit/loader.gd' });
    assert.deepEqual(reloadsAskedFor, ['res://kit/loader.gd'], unasked.said);
    assert.match(
      text(get(unasked.answer, 'reloadProblem')),
      / Whether the editor holds the scripts it is compiled against behind their files could not be checked: the editor would not say: a stand-in refusal\. If they deny a member of \w+ .*that its file declares, the editor's copy of that class is behind: reload that class first with reloadScript and then this script, the order that cleared it in the one project that has met this\.$/,
      unasked.said,
    );
    assert.equal(get(unasked.answer, 'ok'), false, unasked.said);
  } finally {
    editor?.terminate();
    await server.stop();
    sweep(project);
  }
}

export async function testARebuildSaysWhatItsOwnEngineCouldNotKnow(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('rebuild engine staleness regression skipped (Godot not found)');
    return;
  }
  const port = await reservePort();
  const server = new ServerProcess({ env: { GDHARNESS_BRIDGE_PORT: String(port), GODOT_PATH: godotPath } });
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-rebuild-stale-'));
  let editor: WebSocket | null = null;
  try {
    writeFileSync(
      join(project, 'project.godot'),
      'config_version=5\n\n[autoload]\n\nGuard="*res://boot/guard.gd"\nBroken="*res://boot/broken.gd"\n',
    );
    mkdirSync(join(project, '.godot'), { recursive: true });
    mkdirSync(join(project, 'kit'), { recursive: true });
    mkdirSync(join(project, 'boot'), { recursive: true });
    writeFileSync(join(project, 'kit', 'manifest.gd'), 'class_name ToolManifest\nextends RefCounted\n');
    writeFileSync(join(project, 'kit', 'menu.gd'), 'class_name ToolMenu\nextends RefCounted\n');
    writeFileSync(
      join(project, 'boot', 'guard.gd'),
      'extends Node\n\n\nfunc _ready() -> void:\n\tprint(ToolMenu.new())\n',
    );
    writeFileSync(
      join(project, 'boot', 'broken.gd'),
      'extends Node\n\n\nfunc _ready() -> void:\n\tprint(NoSuchThing)\n',
    );
    writeFileSync(
      join(project, '.godot', 'global_script_class_cache.cfg'),
      'list=[{\n"base": &"RefCounted",\n"class": &"ToolManifest",\n"icon": "",\n"is_abstract": false,\n"is_tool": false,\n"language": &"GDScript",\n"path": "res://kit/manifest.gd"\n}]\n',
    );
    await server.initialize('regression-test');
    const refresh = async (): Promise<{ said: string; answer: unknown }> => {
      const response = await server.request(
        'tools/call',
        { name: 'project_import', arguments: { projectPath: project, op: 'refresh_classes' } },
        180_000,
      );
      return { said: textOf(response) ?? JSON.stringify(response), answer: parseTextContent(response) };
    };

    const rebuilt = await refresh();
    assert.deepEqual(get(rebuilt.answer, 'staleInThisEngine'), ['ToolMenu'], rebuilt.said);
    const note = text(get(rebuilt.answer, 'engine_messages_after_answer_note'));
    assert.match(
      note,
      /^The engine that rebuilt the class list loaded the old one when it started, which did not hold ToolMenu, and compiled the autoloads against it after answering, so its errors naming that class are its own and not the scripts'\. A second engine started on the rebuilt list ran the autoloads and reported what is under autoloadsOnTheRebuiltList\./,
      rebuilt.said,
    );
    assert.match(note, /res:\/\/boot\/broken\.gd did not compile/, rebuilt.said);
    assert.doesNotMatch(note, /res:\/\/boot\/guard\.gd did not compile/, rebuilt.said);
    const recompiled = asArray(get(rebuilt.answer, 'autoloadsOnTheRebuiltList')).map((one) =>
      text(get(one, 'text')),
    );
    assert.ok(
      recompiled.some((line) => line.includes('NoSuchThing')),
      `the second engine still reports what is broken: ${rebuilt.said}`,
    );
    assert.ok(
      !recompiled.some((line) => line.includes('ToolMenu')),
      `and not the class it now knows: ${rebuilt.said}`,
    );

    const socket = new WebSocket(`ws://127.0.0.1:${port}/godot`);
    editor = socket;
    await new Promise<void>((settle, reject) => {
      socket.once('open', () => {
        settle();
      });
      socket.once('error', reject);
    });
    let behindRefused = false;
    let menuBehind = false;
    socket.on('message', (raw: Buffer) => {
      const message: unknown = JSON.parse(String(raw));
      if (!isRecord(message) || message['type'] !== 'tool_invoke') {
        return;
      }
      const tool = String(message['tool']);
      const args = isRecord(message['args']) ? message['args'] : {};
      if (tool === 'scripts_behind' && behindRefused) {
        socket.send(
          JSON.stringify({
            type: 'tool_result',
            id: message['id'],
            success: false,
            error: 'a stand-in refusal',
          }),
        );
        return;
      }
      const result =
        tool === 'scripts_behind'
          ? {
              ok: true,
              behind: asArray(args['scriptPaths'])
                .map(String)
                .filter(
                  (path) => path === 'res://kit/manifest.gd' || (menuBehind && path === 'res://kit/menu.gd'),
                ),
              unsavedInEditor: [],
            }
          : tool === 'global_classes'
            ? { ok: true, classes: ['ToolManifest', 'ToolMenu'] }
            : { ok: true, scanning: false, importing: false, pending: false };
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
    const withEditor = await refresh();
    assert.deepEqual(
      get(withEditor.answer, 'heldBehindInEditor'),
      [{ className: 'ToolManifest', scriptPath: 'res://kit/manifest.gd' }],
      withEditor.said,
    );
    assert.match(
      text(get(withEditor.answer, 'note')),
      /The editor holds ToolManifest compiled from a text its file no longer has.*editor_rescan with reloadScript set to res:\/\/kit\/manifest\.gd reloads it/,
      withEditor.said,
    );
    assert.equal(get(withEditor.answer, 'staleInThisEngine'), undefined, withEditor.said);

    behindRefused = true;
    const unasked = await refresh();
    assert.deepEqual(
      [get(unasked.answer, 'heldBehindInEditor'), get(unasked.answer, 'heldBehindUnchecked')],
      [undefined, 'the editor would not say: a stand-in refusal'],
      unasked.said,
    );

    behindRefused = false;
    menuBehind = true;
    const twoBehind = await refresh();
    assert.match(
      text(get(twoBehind.answer, 'note')),
      /The editor holds ToolManifest, ToolMenu compiled from texts their files no longer have.*editor_rescan with reloadScript set to \["res:\/\/kit\/manifest\.gd","res:\/\/kit\/menu\.gd"\] reloads each,/,
      twoBehind.said,
    );
  } finally {
    editor?.terminate();
    await server.stop();
    sweep(project);
  }
}
