import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { docCacheCrash, placeEmptyScriptDocs, scriptDocCachePath } from '../../src/doc-cache.js';
import { GameLog } from '../../src/game-log.js';
import { spawnSyncHidden } from '../../src/spawn.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { writeTree } from '../support/regression/scene-trees.js';
import { sweep } from '../support/sweep.js';

export async function testAHiddenEditorStartsOnAnEmptyScriptReference(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('script reference cache regression skipped (Godot not found)');
    return;
  }
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-script-docs-'));
  const kept = join(root, 'kept');
  const first = join(root, 'first');
  const second = join(root, 'second');
  try {
    for (const project of [first, second]) {
      writeTree(project, { 'project.godot': 'config_version=5\n' });
    }
    assert.equal(await placeEmptyScriptDocs(godotPath, first, kept), null);
    const placed = scriptDocCachePath(first);
    const made = readdirSync(kept);
    assert.deepEqual(made.length, 1, `one cache made for the engine: ${made.join(', ')}`);
    assert.deepEqual(
      readFileSync(placed),
      readFileSync(join(kept, made[0] ?? '')),
      'and copied into the project',
    );

    writeFileSync(
      join(first, 'read.gd'),
      'extends SceneTree\n\n\nfunc _initialize() -> void:\n' +
        '\tvar cache: Resource = load("res://.godot/editor/editor_script_doc_cache.res")\n' +
        '\tprint("classes=", cache.get_meta("classes", null))\n\tquit()\n',
    );
    const read = spawnSyncHidden(godotPath, ['--headless', '--path', first, '-s', 'res://read.gd'], {
      encoding: 'utf8',
      timeout: 120_000,
    });
    assert.match(
      read.stdout,
      /^classes=\[\]$/m,
      `the engine reads it as an empty reference: ${read.stdout}${read.stderr}`,
    );

    writeFileSync(placed, 'its own');
    assert.equal(await placeEmptyScriptDocs(godotPath, first, kept), null);
    assert.equal(readFileSync(placed, 'utf8'), 'its own', "a project's own cache is left alone");

    const old = new Date(Date.now() - 3_600_000);
    utimesSync(join(kept, made[0] ?? ''), old, old);
    assert.equal(await placeEmptyScriptDocs(godotPath, second, kept), null);
    assert.equal(
      statSync(join(kept, made[0] ?? '')).mtimeMs,
      old.getTime(),
      'a second project reuses the cache made for the engine',
    );
    assert.ok(existsSync(scriptDocCachePath(second)), 'and gets it too');

    assert.equal(
      await placeEmptyScriptDocs(join(root, 'no-engine.exe'), second, kept),
      null,
      'a project holding a cache needs no engine',
    );
    rmSync(scriptDocCachePath(second));
    assert.equal(
      await placeEmptyScriptDocs(join(root, 'no-engine.exe'), second, kept),
      `the engine at ${join(root, 'no-engine.exe')} is not there`,
    );
  } finally {
    sweep(root);
  }
}

export async function testAKeptScriptReferenceOfNoBytesIsMadeAgainNotPlaced(): Promise<void> {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-script-docs-empty-'));
  const kept = join(root, 'kept');
  const project = join(root, 'project');
  const engine = join(root, 'not-an-engine');
  try {
    writeTree(project, { 'project.godot': 'config_version=5\n' });
    writeFileSync(engine, 'x');
    const { size, mtimeMs } = statSync(engine);
    const digest = createHash('sha256')
      .update(`${engine}\0${String(size)}\0${String(mtimeMs)}`)
      .digest('hex')
      .slice(0, 16);
    mkdirSync(kept, { recursive: true });
    writeFileSync(join(kept, `${digest}.res`), '');
    const answer = await placeEmptyScriptDocs(engine, project, kept);
    assert.match(
      answer ?? '',
      /did not save an empty script reference cache/,
      'it is made again, and cannot be',
    );
    assert.equal(
      existsSync(scriptDocCachePath(project)),
      false,
      'and nothing of no bytes reaches the project',
    );
  } finally {
    sweep(root);
  }
}

export function testACrashIsBlamedOnlyOnTheCacheOfTheEnginesOwnVersion(): void {
  const ran = (printed: string) => {
    const log = new GameLog();
    log.append('stdout', printed);
    log.finish();
    return { exitCode: 0xc0000005, exitSignal: null, failure: null, log };
  };
  const mine = join('cache', 'editor_doc_cache-4.7.res');
  const other = join('cache', 'editor_doc_cache-4.3.res');
  const before = new Map([
    [mine, 1],
    [other, 1],
  ]);
  const banner = 'Godot Engine v4.7.2.stable.official.abc - https://godotengine.org\n';
  assert.equal(
    docCacheCrash(
      ran(banner),
      before,
      new Map([
        [mine, 1],
        [other, 2],
      ]),
      'import',
    ),
    null,
    "another version's cache written meanwhile is not this crash's",
  );
  const own = docCacheCrash(
    ran(banner),
    before,
    new Map([
      [mine, 2],
      [other, 2],
    ]),
    'import',
  );
  assert.ok(own?.includes(`cache, ${mine}. `), `the engine's own cache is the one named: ${own}`);
}
