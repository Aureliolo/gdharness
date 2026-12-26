import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { throughHelper } from '../../src/desktop.js';
import { fileNoCaseCompare } from '../../src/file-order.js';
import { spawnSyncHidden } from '../../src/spawn.js';
import type { UidEntry } from '../../src/uid-cache.js';
import {
  encodedUidCache,
  forgetUidsRead,
  mendBeforeStart,
  mendUidCache,
  uidCacheEntries,
} from '../../src/uid-cache.js';
import { get } from '../support/json.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { writeTree } from '../support/regression/scene-trees.js';
import { withStdioServer } from '../support/regression/stdio-server.js';
import { delay } from '../support/regression/waiting.js';

export function testAUidCacheNamingAFileGoneIsMended(): void {
  const project = mkdtempSync(join(tmpdir(), 'gdharness-uid-cache-'));
  try {
    writeTree(project, {
      'project.godot': 'config_version=5\n',
      'kept.gd': 'extends Node\n',
      'Loader.gd': 'extends Node\n',
      'deep/there.gd': 'extends Node\n',
      'gdharness/loader.gd': 'extends Node\n',
      'gdharness/loader.gd.uid': 'uid://bil88s3xjahd0\n',
      'art/icon.png': '',
      'art/icon.png.import': '[remap]\n\nimporter="texture"\ntype="CompressedTexture2D"\nuid="uid://5"\n',
      'levels/first.tscn':
        '[gd_scene load_steps=2 format=3 uid="uid://h"]\n\n[node name="First" type="Node"]\n',
      'ignored/.gdignore': '',
      'ignored/copy.gd.uid': 'uid://i\n',
    });
    mkdirSync(join(project, '.godot'));
    const cache = join(project, '.godot', 'uid_cache.bin');
    const stale: UidEntry[] = [
      [1n, 'res://kept.gd'],
      [2n, 'res://boot/gone.gd'],
      [3n, 'res://loader.gd'],
      [2972703169784048779n, 'res://boot/loader.gd'],
      [5n, 'res://deep/old.gd'],
      [6n, 'user://elsewhere.cfg'],
      [5n, 'res://deep/there.gd'],
      [30n, 'res://icon.png'],
      [7n, 'res://first.tscn'],
      [8n, 'res://copy.gd'],
      [0xffff_ffff_ffff_fff0n, 'res://deep/gone_too.gd'],
    ];
    const kept: UidEntry[] = [
      [1n, 'res://kept.gd'],
      [2972703169784048779n, 'res://gdharness/loader.gd'],
      [5n, 'res://deep/there.gd'],
      [6n, 'user://elsewhere.cfg'],
      [30n, 'res://art/icon.png'],
      [7n, 'res://levels/first.tscn'],
    ];
    writeFileSync(cache, encodedUidCache(stale));
    assert.deepEqual(
      mendUidCache(project),
      {
        moved: [
          [2972703169784048779n, 'res://boot/loader.gd', 'res://gdharness/loader.gd'],
          [30n, 'res://icon.png', 'res://art/icon.png'],
          [7n, 'res://first.tscn', 'res://levels/first.tscn'],
        ],
        dropped: [
          [2n, 'res://boot/gone.gd'],
          [3n, 'res://loader.gd'],
          [8n, 'res://copy.gd'],
          [0xffff_ffff_ffff_fff0n, 'res://deep/gone_too.gd'],
        ],
        added: [],
      },
      'each entry naming a file gone moves to the file declaring its uid, outside a .gdignore, or goes',
    );
    assert.deepEqual(
      readFileSync(cache),
      encodedUidCache(kept),
      'the cache keeps the rest, in the order they stood',
    );
    assert.deepEqual(readdirSync(join(project, '.godot')), ['uid_cache.bin'], 'nothing is left beside it');

    const sound = readFileSync(cache);
    assert.deepEqual(mendUidCache(project), { moved: [], dropped: [], added: [] });
    assert.deepEqual(readFileSync(cache), sound);
    const broken = encodedUidCache(stale).subarray(0, 30);
    writeFileSync(cache, broken);
    assert.deepEqual(mendUidCache(project), { moved: [], dropped: [], added: [] });
    assert.deepEqual(readFileSync(cache), broken);

    const starts: [string, () => void][] = [
      ['a spawn', () => spawnSyncHidden(process.execPath, ['-e', '0', '--path', project])],
      [
        'a spawn in the project',
        () => spawnSyncHidden(process.execPath, ['-e', '0', '--path', '.'], { cwd: project }),
      ],
      [
        'the desktop helper',
        () =>
          throughHelper({ directory: project }, 'godot.exe', ['--headless', '--path', project], {
            spec: join(project, 'spec'),
            pid: join(project, 'pid'),
            error: join(project, 'error'),
            stop: join(project, 'stop'),
            step: join(project, 'step'),
            exit: join(project, 'exit'),
          }),
      ],
    ];
    for (const [how, start] of starts) {
      writeFileSync(cache, encodedUidCache(stale));
      start();
      assert.deepEqual(readFileSync(cache), encodedUidCache(kept), `${how} mends the cache first`);
    }
    writeFileSync(cache, encodedUidCache(stale));
    spawnSyncHidden(process.execPath, ['-e', '0'], { cwd: project });
    assert.deepEqual(readFileSync(cache), encodedUidCache(stale));
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

export function testAUidCacheGainsTheUidsOfFilesItPredates(): void {
  const project = mkdtempSync(join(tmpdir(), 'gdharness-uid-added-'));
  try {
    writeTree(project, {
      'project.godot': 'config_version=5\n',
      'old.gd': 'extends Node\n',
      'old.gd.uid': 'uid://1\n',
      'new/part.tscn': '[gd_scene format=3 uid="uid://2"]\n\n[node name="Part" type="Node"]\n',
      'new/script.gd': 'extends Node\n',
      'new/script.gd.uid': 'uid://3\n',
      'new/data.tres': '[gd_resource type="Resource" format=3 uid="uid://4"]\n',
      'new/user.tscn':
        '[gd_scene format=3]\n\n[ext_resource type="PackedScene" uid="uid://2" path="res://new/part.tscn" id="1"]\n',
    });
    const entries: UidEntry[] = [[26n, 'res://old.gd']];
    const cache = join(project, '.godot', 'uid_cache.bin');
    mkdirSync(join(project, '.godot'));
    writeFileSync(cache, encodedUidCache(entries));
    assert.deepEqual(mendUidCache(project), {
      moved: [],
      dropped: [],
      added: [
        [27n, 'res://new/part.tscn'],
        [28n, 'res://new/script.gd'],
        [29n, 'res://new/data.tres'],
      ],
    });
    assert.deepEqual(
      readFileSync(cache),
      encodedUidCache([
        ...entries,
        [27n, 'res://new/part.tscn'],
        [28n, 'res://new/script.gd'],
        [29n, 'res://new/data.tres'],
      ]),
      'the entries it had stand first, and the new ones follow',
    );
    assert.deepEqual(mendUidCache(project), { moved: [], dropped: [], added: [] }, 'a second mend is done');

    const fresh = mkdtempSync(join(tmpdir(), 'gdharness-uid-added-none-'));
    try {
      writeTree(fresh, {
        'project.godot': 'config_version=5\n',
        'a.gd': 'extends Node\n',
        'a.gd.uid': 'uid://1\n',
      });
      mendUidCache(fresh);
      assert.equal(
        existsSync(join(fresh, '.godot', 'uid_cache.bin')),
        false,
        'no cache is made where none stood',
      );
    } finally {
      rmSync(fresh, { recursive: true, force: true });
    }
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

export function testASidecarWithNoFileDeclaresNoUid(): void {
  const project = mkdtempSync(join(tmpdir(), 'gdharness-uid-orphan-'));
  try {
    writeTree(project, {
      'project.godot': 'config_version=5\n',
      'gone.gd.uid': 'uid://1\n',
      'old.png.import': '[remap]\n\nuid="uid://2"\n',
      'a_stale/s.gd.uid': 'uid://3\n',
      'm_new/s.gd': 'extends Node\n',
      'm_new/s.gd.uid': 'uid://3\n',
      'first/twin.gd': 'extends Node\n',
      'first/twin.gd.uid': 'uid://4\n',
      'second/twin.gd': 'extends Node\n',
      'second/twin.gd.uid': 'uid://4\n',
      'beside/kept.gd': 'extends Node\n',
      'beside/kept.gd.uid': 'uid://5\n',
    });
    mkdirSync(join(project, '.godot'));
    const cache = join(project, '.godot', 'uid_cache.bin');
    const entries: UidEntry[] = [
      [26n, 'res://gone.gd'],
      [27n, 'res://old.png'],
      [28n, 'res://z_old/s.gd'],
      [29n, 'res://elsewhere/twin.gd'],
      [30n, 'res://beside/kept.gd'],
    ];
    writeFileSync(cache, encodedUidCache(entries));
    assert.deepEqual(
      mendUidCache(project),
      {
        moved: [
          [28n, 'res://z_old/s.gd', 'res://m_new/s.gd'],
          [29n, 'res://elsewhere/twin.gd', 'res://second/twin.gd'],
        ],
        dropped: [
          [26n, 'res://gone.gd'],
          [27n, 'res://old.png'],
        ],
        added: [],
      },
      'only a sidecar beside its file declares, and of two files claiming one uid the later scanned wins',
    );
    assert.deepEqual(
      readFileSync(cache),
      encodedUidCache([
        [28n, 'res://m_new/s.gd'],
        [29n, 'res://second/twin.gd'],
        [30n, 'res://beside/kept.gd'],
      ]),
    );
    assert.deepEqual(
      mendUidCache(project),
      { moved: [], dropped: [], added: [] },
      'a second mend finds nothing to do',
    );

    const said: string[] = [];
    const write = process.stderr.write.bind(process.stderr);
    writeFileSync(cache, encodedUidCache(entries));
    process.stderr.write = (line: string): boolean => {
      said.push(line);
      return true;
    };
    try {
      mendBeforeStart(['--path', project], undefined);
    } finally {
      process.stderr.write = write;
    }
    const where = join(project, '.godot', 'uid_cache.bin');
    assert.deepEqual(said, [
      `uid cache: moved what names a file gone in ${where}: res://z_old/s.gd to res://m_new/s.gd, res://elsewhere/twin.gd to res://second/twin.gd\n`,
      `uid cache: dropped what names a file gone from ${where}: res://gone.gd, res://old.png\n`,
    ]);

    const stale = encodedUidCache(entries);
    writeFileSync(cache, stale);
    mkdirSync(`${cache}.${String(process.pid)}.mending`);
    const failed: string[] = [];
    process.stderr.write = (line: string): boolean => {
      failed.push(line);
      return true;
    };
    try {
      mendBeforeStart(['--path', project], undefined);
    } finally {
      process.stderr.write = write;
    }
    assert.equal(failed.length, 1, failed.join(''));
    assert.ok(
      failed[0]?.startsWith(`uid cache: could not rewrite ${where}, which names files gone: `),
      failed.join(''),
    );
    assert.ok(failed[0]?.endsWith('\n'));
    assert.deepEqual(readFileSync(cache), stale, 'and the cache is left as it was');
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

export function testTwinUidsSettleAsTheEditorScans(): void {
  const scene = (uid: string): string => `[gd_scene format=3 uid="${uid}"]\n\n[node name="X" type="Node"]\n`;
  const tree = {
    'project.godot': 'config_version=5\n',
    'apple/c.gd': 'extends Node\n',
    'apple/c.gd.uid': 'uid://1\n',
    'Banana/c.gd': 'extends Node\n',
    'Banana/c.gd.uid': 'uid://1\n',
    'v9/n.gd': 'extends Node\n',
    'v9/n.gd.uid': 'uid://2\n',
    'v10/n.gd': 'extends Node\n',
    'v10/n.gd.uid': 'uid://2\n',
    '_u/u.gd': 'extends Node\n',
    '_u/u.gd.uid': 'uid://3\n',
    'Z/u.gd': 'extends Node\n',
    'Z/u.gd.uid': 'uid://3\n',
    'a.gd': 'extends Node\n',
    'a.gd.uid': 'uid://4\n',
    'y/a.gd': 'extends Node\n',
    'y/a.gd.uid': 'uid://4\n',
    'k/x.gd': 'extends Node\n',
    'k/x.gd.uid': 'uid://5\n',
    'k/x.gd.tscn': scene('uid://5'),
  };
  const ids = [26n, 27n, 28n, 29n, 30n];
  const settled = (project: string): Map<bigint, string> =>
    new Map(
      (uidCacheEntries(readFileSync(join(project, '.godot', 'uid_cache.bin'))) ?? []).filter(([id]) =>
        ids.includes(id),
      ),
    );
  const projectWith = (prefix: string, cached: readonly UidEntry[]): string => {
    const project = mkdtempSync(join(realpathSync(tmpdir()), prefix));
    writeTree(project, tree);
    mkdirSync(join(project, '.godot'));
    writeFileSync(join(project, '.godot', 'uid_cache.bin'), encodedUidCache(cached));
    return project;
  };
  const mended = projectWith(
    'gdharness-uid-twins-',
    ids.map((id): UidEntry => [id, `res://gone/${String(id)}.gd`]),
  );
  const scanned = projectWith('gdharness-uid-twins-scanned-', [
    [26n, 'res://apple/c.gd'],
    [27n, 'res://v9/n.gd'],
    [28n, 'res://_u/u.gd'],
    [29n, 'res://y/a.gd'],
    [30n, 'res://k/x.gd'],
  ]);
  try {
    mendUidCache(mended);
    const expected = new Map<bigint, string>([
      [26n, 'res://Banana/c.gd'],
      [27n, 'res://v10/n.gd'],
      [28n, 'res://Z/u.gd'],
      [29n, 'res://a.gd'],
      [30n, 'res://k/x.gd.tscn'],
    ]);
    assert.deepEqual(settled(mended), expected, 'each twin settles on the file the scan meets later');

    const nested = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-uid-nested-'));
    try {
      writeTree(nested, {
        'project.godot': 'config_version=5\n',
        'a/x.gd': 'extends Node\n',
        'a/x.gd.uid': 'uid://6\n',
        'A2/x.gd': 'extends Node\n',
        'A2/x.gd.uid': 'uid://6\n',
        'demo/project.godot': 'config_version=5\n',
        'demo/y.gd': 'extends Node\n',
        'demo/y.gd.uid': 'uid://7\n',
      });
      mkdirSync(join(nested, '.godot'));
      writeFileSync(
        join(nested, '.godot', 'uid_cache.bin'),
        encodedUidCache([
          [31n, 'res://gone/6.gd'],
          [32n, 'res://gone/7.gd'],
        ]),
      );
      mendUidCache(nested);
      assert.deepEqual(
        uidCacheEntries(readFileSync(join(nested, '.godot', 'uid_cache.bin'))),
        [[31n, 'res://A2/x.gd']],
        'the later folder wins a twin, and a nested project declares nothing',
      );
    } finally {
      rmSync(nested, { recursive: true, force: true });
    }

    const godotPath = resolveGodotPath();
    if (!godotPath) {
      if (process.env['GDHARNESS_REQUIRE_GODOT']) {
        throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
      }
      console.log('twin uid regression: the editor half skipped (Godot not found)');
      return;
    }
    const run = spawnSyncHidden(godotPath, ['--headless', '--path', scanned, '--import'], {
      encoding: 'utf8',
      timeout: ENGINE_CALL_TIMEOUT_MS,
    });
    assert.equal(run.status, 0, `the project should import: ${run.stdout}\n${run.stderr}`);

    const names = [
      '_a',
      '.b',
      'a10',
      'a9',
      'A2',
      'a01',
      'a1',
      'b',
      'é',
      'É',
      'ß',
      '..x',
      'a_b',
      'a-b',
      '__z',
      'Z',
      'x.gd',
      'x.gd.tscn',
      'x.gd.uid',
      'v007',
      'v7a',
      '_.c',
      '9',
      'Ab',
      'aB',
      'ab',
    ];
    writeFileSync(
      join(scanned, 'order.gd'),
      `extends SceneTree\n\n\nfunc _init() -> void:\n\tvar names: Array = ${JSON.stringify(names)}\n\tnames.sort_custom(func(a: String, b: String) -> bool: return a.filenocasecmp_to(b) < 0)\n\tprint("ORDER=" + "|".join(PackedStringArray(names)))\n\tquit()\n`,
    );
    const sorting = spawnSyncHidden(
      godotPath,
      ['--headless', '--path', scanned, '--script', 'res://order.gd'],
      {
        encoding: 'utf8',
        timeout: ENGINE_CALL_TIMEOUT_MS,
      },
    );
    const engineOrder = /ORDER=(.+)/.exec(sorting.stdout)?.[1]?.trim();
    assert.ok(engineOrder, `the engine should print its order:\n${sorting.stdout}\n${sorting.stderr}`);
    const ported = names.toSorted(fileNoCaseCompare);
    const sorted = engineOrder.split('|');
    assert.equal(sorted.length, names.length, engineOrder);
    for (const [index, name] of sorted.entries()) {
      const tied = fileNoCaseCompare(name, ported[index] ?? '') === 0;
      assert.ok(tied, `the port sorts as the engine: ${engineOrder} against ${ported.join('|')}`);
    }
    assert.deepEqual(
      settled(scanned),
      expected,
      `the editor's own scan keeps the same files:\n${run.stderr}`,
    );
  } finally {
    rmSync(mended, { recursive: true, force: true });
    rmSync(scanned, { recursive: true, force: true });
  }
}

export async function testAMovedAutoloadBootsFromWhereItIs(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('moved autoload regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(tmpdir(), 'gdharness-moved-autoload-'));
  const settings = (autoload: string): string =>
    'config_version=5\n\n[application]\nconfig/name="MovedAutoload"\nrun/main_scene="res://main.tscn"\n\n' +
    `[autoload]\nBoot="*${autoload}"\n`;
  try {
    writeTree(project, {
      'project.godot': settings('res://boot/loader.gd'),
      'main.tscn': '[gd_scene format=3]\n\n[node name="Main" type="Node"]\n',
      'boot/loader.gd':
        'extends Node\n\n\nfunc _ready() -> void:\n\tprint("loader at ", get_script().resource_path)\n',
    });
    const imported = spawnSyncHidden(godotPath, ['--headless', '--path', project, '--import'], {
      encoding: 'utf8',
      timeout: ENGINE_CALL_TIMEOUT_MS,
    });
    assert.equal(imported.status, 0, `the import should finish: ${imported.stderr}`);
    const uid = readFileSync(join(project, 'boot', 'loader.gd.uid'), 'utf8').trim();
    assert.match(uid, /^uid:\/\/\w+$/, 'the import gives the script a uid');
    const cached = (uidCacheEntries(readFileSync(join(project, '.godot', 'uid_cache.bin'))) ?? []).map(
      ([, path]) => path,
    );
    assert.ok(
      cached.includes('res://boot/loader.gd'),
      `the cache names the script where it was: ${cached.join(', ')}`,
    );

    writeTree(project, {
      'project.godot': settings(uid),
      'gdharness/loader.gd': readFileSync(join(project, 'boot', 'loader.gd'), 'utf8'),
      'gdharness/loader.gd.uid': `${uid}\n`,
    });
    rmSync(join(project, 'boot'), { recursive: true });

    await withStdioServer(
      async (call) => {
        const said = await call('editor_run', { projectPath: project, op: 'check' }, ENGINE_CALL_TIMEOUT_MS);
        const check: unknown = JSON.parse(said);
        assert.equal(get(check, 'errors'), 0, `the moved autoload loads without an error: ${said}`);
        assert.equal(get(check, 'booted'), true, said);
        assert.match(said, /loader at res:\/\/gdharness\/loader\.gd/, 'and runs from where it is now');
      },
      { GODOT_PATH: godotPath },
    );
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

export async function testAUidReadEarlierIsReadAgainOnceItsFileChanges(): Promise<void> {
  const project = mkdtempSync(join(tmpdir(), 'gdharness-uid-reread-'));
  try {
    writeTree(project, {
      'project.godot': 'config_version=5\n',
      'one.gd': 'extends Node\n',
      'one.gd.uid': 'uid://b\n',
      '.godot/uid_cache.bin': '',
    });
    const cache = join(project, '.godot', 'uid_cache.bin');
    const added = (): readonly UidEntry[] => {
      writeFileSync(cache, encodedUidCache([]));
      return mendUidCache(project).added;
    };
    await delay(2_100);
    assert.deepEqual(added(), [[1n, 'res://one.gd']]);
    assert.deepEqual(added(), [[1n, 'res://one.gd']], 'an unchanged file declares the same');
    writeFileSync(join(project, 'one.gd.uid'), 'uid://c\n');
    assert.deepEqual(added(), [[2n, 'res://one.gd']], 'a changed file declares what it holds now');
    rmSync(join(project, 'one.gd'));
    assert.deepEqual(added(), [], 'a sidecar left by a file gone declares nothing');
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

export async function testAUidFileReadByAnEarlierProcessIsNotOpenedAgain(): Promise<void> {
  const project = mkdtempSync(join(tmpdir(), 'gdharness-uid-kept-'));
  try {
    writeTree(project, {
      'project.godot': 'config_version=5\n',
      'a.gd': 'extends Node\n',
      'a.gd.uid': 'uid://b\n',
    });
    mkdirSync(join(project, '.godot'));
    const laterProcess = (): readonly UidEntry[] => {
      writeFileSync(join(project, '.godot', 'uid_cache.bin'), encodedUidCache([]));
      forgetUidsRead();
      return mendUidCache(project).added;
    };
    // A file changed within the last two seconds is read again and not kept.
    await delay(2100);
    assert.deepEqual(laterProcess(), [[1n, 'res://a.gd']]);
    const kept = join(project, '.godot', 'gdharness', 'uids-read.json');
    writeFileSync(kept, readFileSync(kept, 'utf8').replace('uid://b', 'uid://d'));
    assert.deepEqual(
      laterProcess(),
      [[3n, 'res://a.gd']],
      'what was kept answers, so the file is not opened',
    );
    writeFileSync(join(project, 'a.gd.uid'), 'uid://e\n');
    assert.deepEqual(laterProcess(), [[4n, 'res://a.gd']], 'a file rewritten since is read');
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}
