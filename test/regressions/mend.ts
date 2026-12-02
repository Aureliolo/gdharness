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
import { endingWithRunner, heldToCores } from '../../src/engine-launch.js';
import { fileNoCaseCompare } from '../../src/file-order.js';
import { spawnSyncHidden } from '../../src/spawn.js';
import type { UidEntry } from '../../src/uid-cache.js';
import {
  encodedUidCache,
  mendBeforeStart,
  mendClassList,
  mendUidCache,
  programArgumentsOf,
  uidCacheEntries,
} from '../../src/uid-cache.js';
import { get } from '../support/json.js';
import { godotClassList } from '../support/regression/imported-files.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { commandTestEngines } from '../support/regression/run-results.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { writeTree } from '../support/regression/scene-trees.js';
import { withStdioServer } from '../support/regression/stdio-server.js';
import { commandTestProject } from '../support/regression/test-command-projects.js';
import { sweep } from '../support/sweep.js';

/**
 * A uid cache naming a file that is gone is set right before an engine starts on the project.
 *
 * A file moved with its `.uid` leaves every older cache naming the old path. An editor creates
 * autoloads from the cache before it scans, and a boot never scans, so the autoload loaded from the
 * deleted file. The entry points at the file declaring its uid now, through a `.uid`, an `.import`
 * or a scene's header, and is dropped when none does. Each id is judged by its last entry, a name by
 * its exact case, and only `res://` paths are judged. The ids here are the ones the uid texts name,
 * one of them read back from a cache Godot wrote, so the decoding is held to the engine's.
 */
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

    // A sound cache, and one not in Godot's form, are left byte for byte.
    const sound = readFileSync(cache);
    assert.deepEqual(mendUidCache(project), { moved: [], dropped: [], added: [] });
    assert.deepEqual(readFileSync(cache), sound);
    const broken = encodedUidCache(stale).subarray(0, 30);
    writeFileSync(cache, broken);
    assert.deepEqual(mendUidCache(project), { moved: [], dropped: [], added: [] });
    assert.deepEqual(readFileSync(cache), broken);

    // Every way an engine is started mends the cache of the project its --path names, relative to
    // its working directory too: a spawn, and on Windows the desktop helper, which is spawned with
    // the engine's command line in a file.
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
    // A command naming no project leaves every cache alone.
    writeFileSync(cache, encodedUidCache(stale));
    spawnSyncHidden(process.execPath, ['-e', '0'], { cwd: project });
    assert.deepEqual(readFileSync(cache), encodedUidCache(stale));
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

/**
 * An engine started under Linux's wrappers is read by its own arguments: setpriv's `--` came first,
 * and read as the engine's it hid every `--path`, so no Linux engine's caches were mended.
 */
export function testAWrappedEngineIsReadByItsOwnArguments(): void {
  const engine = ['--headless', '--path', '/p', '-s', 'r.gd', '--', '--path', '/game'];
  const ended = endingWithRunner('/g/godot', engine, 'linux', '/usr/bin/setpriv');
  const held = heldToCores(4, ended.command, ended.args, 'linux');
  assert.equal(held.command, 'taskset', 'the case starts under both wrappers');
  assert.deepEqual(programArgumentsOf(held.command, held.args), engine);
  assert.deepEqual(programArgumentsOf(ended.command, ended.args), engine);
  const pinned = heldToCores(2, '/g/godot', engine, 'linux');
  assert.deepEqual(programArgumentsOf(pinned.command, pinned.args), engine);
  assert.deepEqual(programArgumentsOf('/g/godot', engine), engine, 'an unwrapped start is its own');
  assert.deepEqual(programArgumentsOf('C:\\g\\godot.exe', ['--path', 'C:\\p', '--', 'x']), [
    '--path',
    'C:\\p',
    '--',
    'x',
  ]);
}

/**
 * A cache older than the files gains an entry for each uid they declare that it lacks (#1723). An
 * engine that does not scan knew no file for such a uid and warned at every load that named it.
 */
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
    // A digit in a uid text is its value plus 25, so uid://1 is 26n and uid://4 is 29n.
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

/**
 * A start sets right the uid cache of the project its own `--path` names, and a `--path` after the
 * bare `--` that begins the game's arguments is the game's and touches nothing.
 */
export function testAStartMendsOnlyTheProjectItsOwnArgumentsName(): void {
  const project = mkdtempSync(join(tmpdir(), 'gdharness-uid-path-'));
  try {
    writeTree(project, { 'project.godot': 'config_version=5\n' });
    mkdirSync(join(project, '.godot'));
    const cache = join(project, '.godot', 'uid_cache.bin');
    const stale = encodedUidCache([[7n, 'res://moved_away.gd']]);
    writeFileSync(cache, stale);
    const started = (...args: string[]): void => {
      spawnSyncHidden(process.execPath, ['-e', '0', ...args], { encoding: 'utf8', timeout: 60000 });
    };
    started('--', '--path', project);
    assert.deepEqual(readFileSync(cache), stale, 'a --path after the bare -- is left alone');
    started('--path', project);
    assert.deepEqual(readFileSync(cache), encodedUidCache([]), 'one before it is mended, so the case ran');
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

/** What [param run] writes on stderr, a call at a time. */
function stderrOf(run: () => void): string[] {
  const said: string[] = [];
  const write = process.stderr.write.bind(process.stderr);
  process.stderr.write = (line: string): boolean => {
    said.push(line);
    return true;
  };
  try {
    run();
  } finally {
    process.stderr.write = write;
  }
  return said;
}

/** A scratch project holding [param list] as its class list, and the path of that list. */
function projectWithClassList(prefix: string, files: Record<string, string>, list: string | null): string {
  const project = mkdtempSync(join(tmpdir(), prefix));
  writeTree(project, { 'project.godot': 'config_version=5\n', ...files });
  mkdirSync(join(project, '.godot'));
  if (list !== null) {
    writeFileSync(join(project, '.godot', 'global_script_class_cache.cfg'), list);
  }
  return project;
}

/**
 * A class list entry whose script is gone is dropped before an engine starts, and the run says which.
 *
 * A list copied from another checkout names scripts this one lacks, and compiling every script
 * together then failed on `Could not find script for class`. The others stay in the order they stood,
 * and the file is written as Godot writes it, so the engine and the editor read it unchanged.
 */
export function testAClassListEntryWhoseFileIsGoneIsDropped(): void {
  const project = projectWithClassList(
    'gdharness-class-list-',
    { 'game/kept.gd': 'class_name Kept\nextends Node\n', 'game/also.gd': 'class_name Also\nextends Node\n' },
    godotClassList([
      ['Kept', 'Node', 'res://game/kept.gd'],
      ['Recording', 'Node', 'res://game/recording.gd'],
      ['Also', 'Node', 'res://game/also.gd'],
    ]),
  );
  try {
    const list = join(project, '.godot', 'global_script_class_cache.cfg');
    const said = stderrOf(() => {
      mendBeforeStart(['--path', project], undefined);
    });
    assert.equal(
      readFileSync(list, 'utf8'),
      godotClassList([
        ['Kept', 'Node', 'res://game/kept.gd'],
        ['Also', 'Node', 'res://game/also.gd'],
      ]),
    );
    assert.deepEqual(said, [
      `class list: dropped what names a file gone from ${list}: Recording at res://game/recording.gd\n`,
    ]);
    assert.deepEqual(readdirSync(join(project, '.godot')), ['global_script_class_cache.cfg']);
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

/**
 * A class list with nothing gone is left byte for byte and nothing is said, and so is one not in
 * Godot's form. An entry whose file is there stays even when the file declares another class, because
 * the engine resolves the name to that file and loads a script typed with it without complaint.
 */
export function testASoundClassListIsLeftByteForByte(): void {
  const sound = godotClassList([
    ['Kept', 'Node', 'res://game/kept.gd'],
    ['Renamed', 'Node', 'res://game/kept.gd'],
  ]);
  const project = projectWithClassList(
    'gdharness-class-sound-',
    { 'game/kept.gd': 'class_name Kept\n' },
    sound,
  );
  try {
    const list = join(project, '.godot', 'global_script_class_cache.cfg');
    const said = stderrOf(() => {
      mendBeforeStart(['--path', project], undefined);
    });
    assert.deepEqual(said, []);
    assert.equal(readFileSync(list, 'utf8'), sound);
    assert.deepEqual(mendClassList(project), []);

    const foreign = `; edited by hand\n${godotClassList([['Gone', 'Node', 'res://game/gone.gd']])}`;
    writeFileSync(list, foreign);
    const refused = stderrOf(() => {
      mendBeforeStart(['--path', project], undefined);
    });
    assert.deepEqual(
      refused,
      [
        `class list: could not rewrite ${list}, which names files gone: it is not in the form Godot writes, so it is left as it is\n`,
      ],
      'a list not in Godot form is not rewritten, and the start says why',
    );
    assert.equal(readFileSync(list, 'utf8'), foreign);
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

/** Every entry gone leaves `list=[]`, which Godot writes for no classes, and an empty list is left. */
export function testAClassListWithEveryFileGoneOrNoEntriesIsMended(): void {
  const project = projectWithClassList(
    'gdharness-class-all-',
    {},
    godotClassList([
      ['One', 'Node', 'res://one.gd'],
      ['Two', 'RefCounted', 'res://deep/two.gd'],
    ]),
  );
  try {
    const list = join(project, '.godot', 'global_script_class_cache.cfg');
    assert.deepEqual(mendClassList(project), [
      ['One', 'res://one.gd'],
      ['Two', 'res://deep/two.gd'],
    ]);
    assert.equal(readFileSync(list, 'utf8'), 'list=[]\n');
    assert.deepEqual(mendClassList(project), [], 'a second mend finds nothing');
    assert.equal(readFileSync(list, 'utf8'), 'list=[]\n');
    const said = stderrOf(() => {
      mendBeforeStart(['--path', project], undefined);
    });
    assert.deepEqual(said, []);
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

/**
 * A list that cannot be rewritten, as when a running editor holds it on Windows, is left as it was
 * and the reason is said. A directory where the new list is written cannot be written over on any
 * platform.
 */
export function testAClassListThatCannotBeRewrittenIsLeftAndSaid(): void {
  const listed = godotClassList([['Gone', 'Node', 'res://gone.gd']]);
  const project = projectWithClassList('gdharness-class-held-', {}, listed);
  try {
    const list = join(project, '.godot', 'global_script_class_cache.cfg');
    mkdirSync(`${list}.${String(process.pid)}.mending`);
    const said = stderrOf(() => {
      mendBeforeStart(['--path', project], undefined);
    });
    assert.equal(readFileSync(list, 'utf8'), listed);
    assert.equal(said.length, 1, said.join(''));
    assert.match(said[0] ?? '', /^class list: could not rewrite .*, which names files gone: .+\n$/);
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

/** No list is made where there is none, and a project the arguments do not name is not touched. */
export function testAStartMendsNoClassListWhereThereIsNoneOrNoProjectIsNamed(): void {
  const listed = godotClassList([['Gone', 'Node', 'res://gone.gd']]);
  const without = projectWithClassList('gdharness-class-none-', {}, null);
  const named = projectWithClassList('gdharness-class-path-', {}, listed);
  try {
    const said = stderrOf(() => {
      mendBeforeStart(['--path', without], undefined);
    });
    assert.deepEqual(said, []);
    assert.deepEqual(readdirSync(join(without, '.godot')), [], 'nothing is created');
    assert.deepEqual(mendClassList(without), []);

    const list = join(named, '.godot', 'global_script_class_cache.cfg');
    const started = (...args: string[]): void => {
      spawnSyncHidden(process.execPath, ['-e', '0', ...args], { encoding: 'utf8', timeout: 60000 });
    };
    started('--', '--path', named);
    assert.equal(readFileSync(list, 'utf8'), listed, "a --path after the bare -- is the game's");
    spawnSyncHidden(process.execPath, ['-e', '0'], { cwd: named });
    assert.equal(readFileSync(list, 'utf8'), listed, 'a command naming no project leaves it alone');
    started('--path', named);
    assert.equal(readFileSync(list, 'utf8'), 'list=[]\n', 'one before it is mended, so the case ran');
  } finally {
    rmSync(without, { recursive: true, force: true });
    rmSync(named, { recursive: true, force: true });
  }
}

/**
 * The engine compiling every script together passes on a list copied from a checkout with a script
 * this one lacks, and the classes that remain still resolve. An entry whose file is there but
 * declares another class is kept, and the engine loads a script typed with it.
 */
export function testAnEngineReadsAClassListMendedOfAGoneScript(): void {
  const engines = commandTestEngines();
  if (engines === null) {
    return;
  }
  const { project, slots, checkouts, test } = commandTestProject(engines.godotPath, engines.gdunit);
  try {
    writeTree(project, {
      'game/kept.gd': 'class_name KeptThing\nextends Node\n',
      'game/uses.gd': 'class_name UsesThing\nextends Node\n\nvar kept: KeptThing = null\n',
    });
    const first = test('tests/ok_test.gd');
    assert.equal(first.status, 0, first.said);
    const list = join(project, '.godot', 'global_script_class_cache.cfg');
    const written = readFileSync(list, 'utf8');
    assert.match(written, /"class": &"KeptThing"/, written);
    assert.ok(written.startsWith('list=[') && written.endsWith(']\n'), written);
    const copied = written.replace(
      'list=[',
      `list=[${godotClassList([
        ['Recording', 'Node', 'res://game/recording.gd'],
        ['Renamed', 'Node', 'res://game/kept.gd'],
      ]).slice('list=['.length, -2)}, `,
    );
    writeFileSync(list, copied);
    writeTree(project, { 'game/typed.gd': 'extends Node\n\nvar other: Renamed = null\n' });
    const second = test('tests/ok_test.gd');
    assert.equal(second.status, 0, second.said);
    assert.match(
      second.said,
      /^class list: dropped what names a file gone from .*: Recording at res:\/\/game\/recording\.gd$/m,
      second.said,
    );
    assert.doesNotMatch(second.said, /Could not find script|compiling every script together/, second.said);
    const mended = readFileSync(list, 'utf8');
    assert.doesNotMatch(mended, /Recording/, mended);
    assert.match(mended, /"class": &"KeptThing"[\s\S]*"class": &"UsesThing"/, mended);
    assert.match(mended, /"class": &"Renamed"/, 'an entry whose file is there stays');
  } finally {
    sweep(project, slots, checkouts);
  }
}

/**
 * A `.uid` or `.import` whose file is gone declares no uid, and what a mend did is said on stderr.
 *
 * The editor leaves a sidecar behind when a file is deleted outside it. Read as the file's own
 * declaration, it moved an entry from a gone path to the same gone path on every start, and where
 * the real file sat in a folder walked later, the orphan won and the entry named a path with nothing
 * there.
 */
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
    // A digit in a uid text is its value plus 25, so uid://1 is 26n and uid://5 is 30n.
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

    // A directory where the new cache is written cannot be written over, on every platform. The
    // cache is then left as it was and the reason is said.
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

/**
 * Of two files claiming one uid, the mend keeps the one the editor's scan keeps, on every platform.
 *
 * The walk took the order the file system lists a folder in, which is sorted on Windows and is not
 * on Linux. The editor sorts each folder's subfolders and files without case and with numbers read
 * as numbers, takes the subfolders first, and the later file it meets wins. Each pair below is
 * ordered one way by that rule and the other way by a plain sort.
 */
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
  // A digit in a uid text is its value plus 25, so uid://1 is 26n and uid://5 is 30n.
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
  // The editor's copy names the twin the scan meets first, so the mend that runs before every
  // engine start finds nothing gone and the scan alone moves each entry.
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

    // The scan orders a folder by the file a sidecar stands for, and never enters a nested project.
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

    // Names that part every step of the comparison, sorted by the engine and by the port.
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

/**
 * An autoload named by its uid boots from where its script now is after the script moves.
 *
 * Reported by a downstream game: the script and its `.uid` moved to another folder, and the boot
 * check failed loading the old path, because the engine resolved the uid from the cache the import
 * had written. An autoload named by its path never asks the cache, so only the uid form shows it.
 */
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
