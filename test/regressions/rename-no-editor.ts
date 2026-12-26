import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runImport } from '../../src/headless.js';
import { spawnSyncHidden } from '../../src/spawn.js';
import { asArray, get, text } from '../support/json.js';
import type { JsonRpcMessage } from '../support/json-rpc.js';
import { parseTextContent, textOf } from '../support/json-rpc.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { reservePort, ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

export async function testARenameWithNoEditorLeavesTheCacheAndTheScriptsRight(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('rename without an editor regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-rename-engine-'));
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-rename-engine-rt-'));
  const lspPort = await reservePort();
  writeFileSync(
    join(project, 'project.godot'),
    'config_version=5\n\n[application]\n\nconfig/name="Rename"\n',
  );
  writeFileSync(
    join(project, 'told.gd'),
    'class_name Told\nextends Node\n\nconst HELPER := preload("helper.gd")\n\n\nfunc _ready() -> void:\n\tpass\n\n\nfunc say(times: int) -> String:\n\treturn "x".repeat(times)\n',
  );
  writeFileSync(join(project, 'helper.gd'), 'extends RefCounted\n');
  writeFileSync(
    join(project, 'loud.gd'),
    'class_name Loud\nextends Told\n\n\nfunc shout() -> String:\n\treturn say(2) + Told.new().say(1)\n',
  );
  writeFileSync(
    join(project, 'user.gd'),
    'extends Node\n\nconst SCRIPT := preload("res://told.gd")\n\nvar typed: Told = SCRIPT.new()\n',
  );
  const server = new ServerProcess({
    env: {
      GODOT_PATH: godotPath,
      GDHARNESS_PROJECT: project,
      GDHARNESS_BRIDGE_PORT: String(await reservePort()),
      GDHARNESS_LSP_PORT: String(lspPort),
      GDHARNESS_RUNTIME_DIR: runtimeDir,
      GDHARNESS_LSP_INITIALIZE_TIMEOUT_MS: '2000',
    },
  });
  const rename = async (args: Record<string, unknown>): Promise<JsonRpcMessage> =>
    await server.request(
      'tools/call',
      { name: 'script_edit', arguments: { op: 'rename', projectPath: project, ...args } },
      240_000,
    );
  try {
    const imported = await runImport(godotPath, project);
    assert.ok(imported.ok, `the fixture's first import failed: ${JSON.stringify(imported)}`);
    const uid = readFileSync(join(project, 'told.gd.uid'), 'utf8');
    await server.initialize('rename-engine');

    for (const [moving, said] of [
      [{}, 'Told is already called Told, so there is nothing to rename.'],
      [
        { newScriptPath: 'res://words/told.gd' },
        'Told is already called Told, so there is nothing to rename. resource_edit move moves the script alone, with every path in the project naming it.',
      ],
    ] as const) {
      assert.equal(
        textOf(await rename({ scriptPath: 'res://told.gd', symbol: 'Told', newName: 'Told', ...moving })),
        said,
      );
    }

    const renamed = parseTextContent(
      await rename({
        scriptPath: 'res://told.gd',
        symbol: 'Told',
        newName: 'Phrasing',
        newScriptPath: 'res://words/phrasing.gd',
      }),
    );
    assert.equal(get(renamed, 'ok'), true, `the rename did not settle: ${JSON.stringify(renamed)}`);
    assert.equal(get(renamed, 'written'), true);
    assert.equal(get(renamed, 'note'), undefined, 'a rename that settled has nothing to explain');
    assert.deepEqual(get(renamed, 'compiled', 'failed'), [], JSON.stringify(get(renamed, 'compiled')));
    assert.deepEqual(
      asArray(get(renamed, 'compiled', 'checked'))
        .map((one) => text(one))
        .toSorted(),
      ['res://loud.gd', 'res://user.gd', 'res://words/phrasing.gd'],
      'the moved script, its subclass and its user, each by name',
    );
    assert.equal(get(renamed, 'uidTable'), 'rebuilt by an import pass');
    assert.deepEqual(
      ['added', 'removed', 'changed'].map((key) => get(renamed, 'classCache', key)),
      [['Phrasing'], ['Told'], ['Loud']],
      `the subclass changes with the base it names: ${JSON.stringify(get(renamed, 'classCache'))}`,
    );
    assert.ok(!existsSync(join(project, 'told.gd')) && !existsSync(join(project, 'told.gd.uid')));
    assert.equal(
      readFileSync(join(project, 'words', 'phrasing.gd.uid'), 'utf8'),
      uid,
      'the UID moved with it',
    );
    const cache = readFileSync(join(project, '.godot', 'global_script_class_cache.cfg'), 'utf8');
    assert.match(cache, /"class": &"Phrasing",[\s\S]*?"path": "res:\/\/words\/phrasing\.gd"/);
    assert.doesNotMatch(cache, /&"Told"/, 'the old name is gone from the cache');
    assert.match(
      readFileSync(join(project, 'loud.gd'), 'utf8'),
      /extends Phrasing\n[\s\S]*Phrasing\.new\(\)/,
    );
    assert.match(readFileSync(join(project, 'user.gd'), 'utf8'), /preload\("res:\/\/words\/phrasing\.gd"\)/);
    assert.match(
      readFileSync(join(project, 'words', 'phrasing.gd'), 'utf8'),
      /preload\("\.\.\/helper\.gd"\)/,
    );
    writeFileSync(
      join(project, 'probe.gd'),
      `extends SceneTree\n\n\nfunc _init() -> void:\n\tprint("UID PATH ", ResourceUID.get_id_path(ResourceUID.text_to_id("${uid.trim()}")))\n\tquit()\n`,
    );
    const probed = spawnSyncHidden(
      godotPath,
      ['--headless', '--path', project, '--script', 'res://probe.gd'],
      {
        encoding: 'utf8',
        timeout: 120_000,
      },
    );
    assert.match(probed.stdout, /UID PATH res:\/\/words\/phrasing\.gd/, `${probed.stdout}\n${probed.stderr}`);
    rmSync(join(project, 'probe.gd'));

    writeFileSync(
      join(project, 'broken.gd'),
      'extends Node\n\nvar held: Loud\n\n\nfunc f() -> void:\n\tnot_declared()\n',
    );
    const inPlace = parseTextContent(
      await rename({ scriptPath: 'res://loud.gd', symbol: 'Loud', newName: 'Shouter' }),
    );
    assert.equal(get(inPlace, 'ok'), false, JSON.stringify(inPlace));
    assert.equal(get(inPlace, 'written'), true);
    assert.match(
      text(get(inPlace, 'note')),
      /^The rename was written: every file under changed now reads as shown there and is left that way\. ok is false for what came after the write/,
      'a false ok beside the changed files says they were still written',
    );
    assert.match(readFileSync(join(project, 'loud.gd'), 'utf8'), /^class_name Shouter$/m);
    assert.deepEqual(
      get(inPlace, 'compiled', 'failed'),
      ['res://broken.gd'],
      JSON.stringify(get(inPlace, 'compiled')),
    );
    assert.deepEqual(
      get(inPlace, 'compiled', 'scripts'),
      [
        {
          path: 'res://broken.gd',
          errors: [{ line: 7, message: 'Parse Error: Function "not_declared()" not found in base self.' }],
        },
      ],
      `with the reason it did not compile: ${JSON.stringify(get(inPlace, 'compiled'))}`,
    );
    const recached = readFileSync(join(project, '.godot', 'global_script_class_cache.cfg'), 'utf8');
    assert.match(recached, /"class": &"Shouter",[\s\S]*?"path": "res:\/\/loud\.gd"/);
    assert.doesNotMatch(recached, /&"Loud"/);
    rmSync(join(project, 'broken.gd'));

    const said = async (args: Record<string, unknown>): Promise<string> =>
      textOf(await rename({ scriptPath: 'res://words/phrasing.gd', ...args })) ?? '';
    const native = await said({ symbol: 'Phrasing', newName: 'Node' });
    assert.match(native, /Node is a native class/, native);
    const virtual = await said({ symbol: '_ready', newName: 'begin' });
    assert.match(virtual, /_ready is declared by the engine's Node/, virtual);
    const member = await said({ symbol: 'say', newName: 'utter' });
    assert.match(
      member,
      /Renaming a member needs the editor's language server[\s\S]*Godot LSP is unavailable on port/,
      member,
    );
    assert.match(readFileSync(join(project, 'loud.gd'), 'utf8'), /say\(2\)/, 'and nothing was written');

    // Its sockets are destroyed before it closes, since a close waits for every connection and the
    // client keeps its own.
    const held = new Set<Socket>();
    const silent = createServer((socket) => {
      held.add(socket);
    });
    await once(silent.listen(lspPort, '127.0.0.1'), 'listening');
    try {
      const busy = await said({ symbol: 'say', newName: 'utter' });
      assert.match(
        busy,
        /^The editor's language server took the initialize request for say and had not answered it after 2s, so nothing was renamed\./,
        busy,
      );
      assert.doesNotMatch(
        busy,
        /editor_launch|needs the editor's language server/,
        'it is not sent to open an editor',
      );
    } finally {
      for (const socket of held) {
        socket.destroy();
      }
      await new Promise<void>((closed) => {
        silent.close(() => {
          closed();
        });
      });
    }
    assert.match(readFileSync(join(project, 'loud.gd'), 'utf8'), /say\(2\)/, 'and nothing was written');
  } finally {
    await server.stop();
    sweep(project);
    rmSync(runtimeDir, { recursive: true, force: true });
  }
}
