import assert from 'node:assert/strict';
import {
  cpSync,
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
import { seedExtensionList } from '../../src/library-copies.js';
import { spawnSyncHidden } from '../../src/spawn.js';
import type { SuiteTimes } from '../../src/suite-plan.js';
import { importNeeded } from '../../src/suite-run.js';
import { asArray, asObject, get } from '../support/json.js';
import { writeImported } from '../support/regression/imported-files.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { writeTree } from '../support/regression/scene-trees.js';
import { dealingTestCommand, timesWritten } from '../support/regression/test-command-projects.js';
import { ServerProcess } from '../support/server.js';
import { leftInSlots } from '../support/slots.js';
import { sweep } from '../support/sweep.js';

/**
 * A project with no extension list, as a fresh clone has, is given one naming every manifest the
 * editor's scan would find, so the import that follows loads the extensions. One with a list keeps
 * it.
 */
export function testAFreshCloneHasItsExtensionsListed(): void {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-extensions-'));
  try {
    writeTree(project, {
      'project.godot': 'config_version=5\n',
      'addons/sandbox/sandbox.gdextension': '[configuration]\n',
      'native/b.gdextension': '[configuration]\n',
      'skipped/.gdignore': '',
      'skipped/c.gdextension': '[configuration]\n',
      '.hidden/d.gdextension': '[configuration]\n',
      'native/notes.txt': 'not a manifest\n',
    });
    const list = join(project, '.godot', 'extension_list.cfg');
    assert.deepEqual(seedExtensionList(project), [
      'res://addons/sandbox/sandbox.gdextension',
      'res://native/b.gdextension',
    ]);
    assert.equal(
      readFileSync(list, 'utf8'),
      'res://addons/sandbox/sandbox.gdextension\nres://native/b.gdextension\n',
    );
    writeFileSync(list, 'res://native/b.gdextension\n');
    assert.equal(seedExtensionList(project), null, 'a list already there is left as the editor wrote it');
    assert.equal(readFileSync(list, 'utf8'), 'res://native/b.gdextension\n');
    const bare = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-extensions-none-'));
    try {
      writeTree(bare, { 'project.godot': 'config_version=5\n' });
      assert.deepEqual(seedExtensionList(bare), []);
      assert.equal(existsSync(join(bare, '.godot', 'extension_list.cfg')), false, 'no manifest, no list');
    } finally {
      sweep(bare);
    }
  } finally {
    sweep(project);
  }
}

/**
 * A test run imports first what setup left unimported. Setup writes the class cache without an
 * import, so a project it set up has a cache and still no extension list, and the engine loads none
 * of its extensions: every suite using a class one adds failed to compile until it was imported by
 * hand. A cache lacking a class a script declares, or listing it at another path, fails the suites
 * reaching it the same way. Each is put to it alone, then the project with all three current.
 */
export function testATestRunImportsWhatSetupLeftUnimported(): void {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-import-needed-'));
  const cacheOf = (classes: Record<string, string>): string =>
    `list=[${Object.entries(classes)
      .map(
        ([name, path]) =>
          `{\n"base": &"Node",\n"class": &"${name}",\n"icon": "",\n"is_abstract": false,\n"is_tool": false,\n"language": &"GDScript",\n"path": "${path}"\n}`,
      )
      .join(', ')}]\n`;
  const cache = join(project, '.godot', 'global_script_class_cache.cfg');
  const list = join(project, '.godot', 'extension_list.cfg');
  try {
    writeTree(project, {
      'project.godot': 'config_version=5\n',
      'native/kit.gdextension': '[configuration]\n',
      'kit/thing.gd': 'class_name SharedThing\nextends Node\n',
    });
    assert.equal(
      importNeeded(project),
      'The project has never been imported, so it is imported first.',
      'no cache at all',
    );
    mkdirSync(join(project, '.godot'));
    writeFileSync(cache, cacheOf({ SharedThing: 'res://kit/thing.gd' }));
    assert.equal(
      importNeeded(project),
      "No import has listed the project's extensions, res://native/kit.gdextension, so the engine would load none of them, and the project is imported first.",
      'a cache and no extension list, as setup leaves it',
    );
    writeFileSync(list, 'res://native/kit.gdextension\n');
    assert.equal(importNeeded(project), null, 'everything current');
    writeTree(project, { 'kit/other.gd': 'class_name SharedOther\nextends Node\n' });
    assert.equal(
      importNeeded(project),
      'The class cache does not list SharedOther where the scripts declare it, so the project is imported first.',
      'a class the cache lacks',
    );
    writeFileSync(cache, cacheOf({ SharedThing: 'res://old/thing.gd', SharedOther: 'res://kit/other.gd' }));
    assert.equal(
      importNeeded(project),
      'The class cache does not list SharedThing where the scripts declare it, so the project is imported first.',
      'a class the cache has at another path',
    );
    writeFileSync(cache, cacheOf({ SharedThing: 'res://kit/thing.gd', SharedOther: 'res://kit/other.gd' }));
    assert.equal(importNeeded(project), null, 'current again');
    writeImported(project, 'cull.glsl', '#[compute]\n', { importer: 'glsl' });
    writeImported(project, 'wool.glsl', '#[compute]\n', { importer: 'glsl' });
    assert.equal(importNeeded(project), null, 'imported files as their imports left them');
    writeFileSync(join(project, 'cull.glsl'), '#[compute]\nbroken\n');
    assert.equal(
      importNeeded(project),
      'The import of res://cull.glsl is out of date, since the source changed after it was imported, so the project is imported first.',
      'a source changed after its import',
    );
    writeFileSync(join(project, 'wool.glsl'), '#[compute]\nbroken\n');
    assert.equal(
      importNeeded(project),
      'The imports of res://cull.glsl, res://wool.glsl are out of date, so the project is imported first.',
      'two sources changed after their imports',
    );
    writeImported(project, 'cull.glsl', '#[compute]\nbroken\n', { importer: 'glsl' });
    writeImported(project, 'wool.glsl', '#[compute]\nbroken\n', { importer: 'glsl' });
    assert.equal(importNeeded(project), null, 'imported again');
    rmSync(list);
    rmSync(join(project, 'native'), { recursive: true });
    assert.equal(importNeeded(project), null, 'no extension list is needed with no extension');
  } finally {
    sweep(project);
  }
}

/**
 * A parameterised case too slow for one engine is dealt out by its rows, and each row runs once.
 *
 * The games write their matrices as parameterised cases, single cases of 110 to 408 s, which no
 * number of engines brought down while each ran whole. Each row prints the engine it ran in. The
 * times are set by hand after a first run, since six rows of nothing are too quick to be dealt. And
 * a row the case gains after they were taken runs once all the same, in the engine holding the last.
 * A suite declaring GDHARNESS_TOGETHER is not dealt out at all: its cases share a setup kept in the
 * suite, which every engine holding part of it computed again, 394 s whole against 612 s dealt out.
 */
export function testAParameterisedCaseIsDealtByItsRows(): void {
  const godotPath = resolveGodotPath();
  const gdunit = process.env['GDUNIT4_PATH'];
  if (!godotPath || !gdunit || !existsSync(join(gdunit, 'bin', 'GdUnitCmdTool.gd'))) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH or GDUNIT4_PATH names nothing usable.');
    }
    console.log('row dealing regression skipped (Godot or gdUnit4 not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-rows-'));
  const slots = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-rows-slots-'));
  const matrix = (rows: number, together = false): string =>
    [
      'extends GdUnitTestSuite',
      together ? 'const GDHARNESS_TOGETHER: bool = true' : '',
      '',
      `func test_face(value: int, test_parameters := [${Array.from({ length: rows }, (_, row) => `[${String(row)}]`).join(', ')}]) -> void:`,
      '\tprint("ROW %d IN %d" % [value, OS.get_process_id()])',
      '\tassert_int(value).is_greater_equal(0)',
      '',
      '',
      'func test_plain() -> void:',
      '\tassert_bool(true).is_true()',
      '',
    ].join('\n');
  const path = 'res://tests/matrix_test.gd';
  try {
    writeTree(project, {
      'project.godot':
        '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Rows"\n',
      'tests/matrix_test.gd': matrix(6),
    });
    cpSync(gdunit, join(project, 'addons', 'gdUnit4'), { recursive: true });
    const test = dealingTestCommand(project, slots, { ...process.env, GODOT_PATH: godotPath });
    const timesFile = join(project, '.godot', 'gdharness', 'suite-times.json');
    const rowsTimed = (): number | undefined => timesWritten(timesFile)[path]?.rows?.['test_face']?.length;
    const first = test('--import', '--engines', '1');
    assert.equal(first.status, 0, first.said);
    assert.equal(rowsTimed(), 6, `each row is timed on its own: ${readFileSync(timesFile, 'utf8')}`);

    // Which engine ran each row, by the process each printed.
    const ranIn = (said: string): Map<number, number[]> => {
      const ran = new Map<number, number[]>();
      for (const [, row, pid] of said.matchAll(/^ROW (\d+) IN (\d+)\s*$/gm)) {
        ran.set(Number(row), [...(ran.get(Number(row)) ?? []), Number(pid)]);
      }
      return ran;
    };
    const slowedTimes = (rows: number): SuiteTimes => ({
      [path]: {
        seconds: 5 * rows + 1,
        cases: { test_face: 5 * rows, test_plain: 0.5 },
        rows: { test_face: Array.from({ length: rows }, () => 5) },
      },
    });
    const slowed = (rows: number): string => JSON.stringify(slowedTimes(rows));
    // Read off the dealt runs, since a run whose only suite is kept whole uses one engine anyway and
    // never says what memory held it to.
    let heldByMemory = false;
    for (const [rows, what] of [
      [6, 'the rows the times know'],
      [7, 'a row added since the times were taken'],
    ] as const) {
      writeTree(project, { 'tests/matrix_test.gd': matrix(rows) });
      writeFileSync(timesFile, slowed(6));
      const run = test('--engines', '2', '--print-output');
      assert.equal(run.status, 0, `${what}: ${run.said}`);
      const ran = ranIn(run.said);
      assert.deepEqual(
        [...ran].map(([row, pids]) => [row, pids.length]).toSorted((a, b) => (a[0] ?? 0) - (b[0] ?? 0)),
        Array.from({ length: rows }, (_, row) => [row, 1]),
        `${what}: every row once: ${run.said}`,
      );
      // Two engines need about seven gigabytes free, which the macOS runner does not have. There the
      // run is handed out a share at a time, so how many engines the rows met is the shares' to say.
      if (/^Memory had room for /m.test(run.said)) {
        console.log(`row dealing: held by memory, so the rows ran in shares (${what})`);
        heldByMemory = true;
        continue;
      }
      assert.match(
        run.said,
        /^Dealt out row by row, since it took more than an engine's share of this run \(\d+ s\) last time: res:\/\/tests\/matrix_test\.gd > test_face\.$/m,
        `${what}: ${run.said}`,
      );
      assert.equal(new Set([...ran.values()].flat()).size, 2, `${what}: over both engines: ${run.said}`);
      assert.match(
        run.said,
        /^The engines took \d+\.\d s(, \d+\.\d s)+, dealt \d+\.\d s(, \d+\.\d s)+\.$/m,
        `${what}: what each took beside what it was dealt: ${run.said}`,
      );
      assert.equal(rowsTimed(), rows, `${what}: and every row is timed afterwards`);
    }

    // Held to one processor, the run's one engine takes the suite whole, which it would have dealt
    // over the two asked for, and says it was held: the deal it compares with is cut for two.
    writeTree(project, { 'tests/matrix_test.gd': matrix(6) });
    writeFileSync(timesFile, slowed(6));
    const cored = test('--engines', '2', '--cores', '1');
    assert.equal(cored.status, 0, cored.said);
    assert.match(
      cored.said,
      /^2 test functions in 1 suite over 1 engine, of the 2 asked for, since (--cores holds it to 1 processor|the machine has \d+\.\d GB of memory free, .*)\.$/m,
      cored.said,
    );

    // The same suite and the same times, declaring its cases belong together: one engine runs every
    // row, and nothing is dealt out, so work the rows share is done once.
    writeTree(project, { 'tests/matrix_test.gd': matrix(6, true) });
    writeFileSync(timesFile, slowed(6));
    const kept = test('--engines', '2', '--print-output');
    assert.equal(kept.status, 0, kept.said);
    const keptRan = ranIn(kept.said);
    assert.deepEqual(
      [
        [...keptRan].map(([row, pids]) => [row, pids.length]).toSorted((a, b) => (a[0] ?? 0) - (b[0] ?? 0)),
        new Set([...keptRan.values()].flat()).size,
      ],
      [Array.from({ length: 6 }, (_, row) => [row, 1]), 1],
      `a suite kept together runs every row once, in one engine: ${kept.said}`,
    );
    assert.doesNotMatch(kept.said, /^Dealt out (row by row|case by case)/m, kept.said);
    // With memory for one engine, as on the macOS runner, there is no deal to keep it out of.
    if (!heldByMemory) {
      assert.match(
        kept.said,
        /^Kept whole in one engine, since it declares GDHARNESS_TOGETHER: res:\/\/tests\/matrix_test\.gd\.$/m,
        kept.said,
      );
    }

    // Saying nothing, beside two suites that make an engine's share of the run larger than its 31 s:
    // dealt whole, since the others balance it, and split it would set up once an engine. Split, its
    // rows would go to both engines, one at a time after the 20 s each of the others.
    const other = 'extends GdUnitTestSuite\n\n\nfunc test_other() -> void:\n\tpass\n';
    writeTree(project, {
      'tests/matrix_test.gd': matrix(6),
      'tests/other_a_test.gd': other,
      'tests/other_b_test.gd': other,
    });
    writeFileSync(
      timesFile,
      JSON.stringify({
        ...slowedTimes(6),
        'res://tests/other_a_test.gd': { seconds: 20, cases: { test_other: 20 } },
        'res://tests/other_b_test.gd': { seconds: 20, cases: { test_other: 20 } },
      }),
    );
    const shared = test('--engines', '2', '--print-output');
    assert.equal(shared.status, 0, shared.said);
    const sharedRan = ranIn(shared.said);
    assert.deepEqual(
      [
        [...sharedRan].map(([row, pids]) => [row, pids.length]).toSorted((a, b) => (a[0] ?? 0) - (b[0] ?? 0)),
        new Set([...sharedRan.values()].flat()).size,
      ],
      [Array.from({ length: 6 }, (_, row) => [row, 1]), 1],
      `a suite within an engine's share runs every row once, in one engine: ${shared.said}`,
    );
    // Two engines, so the rows met in one by the deal.
    assert.match(shared.said, /^4 test functions in 3 suites over 2 engines\.$/m, shared.said);
    assert.doesNotMatch(shared.said, /^(Dealt out|Kept whole)/m, shared.said);
    assert.deepEqual(leftInSlots(slots), [], 'every slot given back');
  } finally {
    sweep(project, slots);
  }
}

/**
 * A case a suite inherits is left out of that suite alone. gdUnit4 matches a leave-out against the
 * script declaring a case, so a game's shell suite extending a kit's base suites, dealt out case by
 * case once it passed 10 s, ran every inherited case in each engine it was dealt to, and the run
 * failed on cases nobody asked for while every case passed. The same match left a case of
 * `res://tests/shell_test.gd` out of `res://tests/more/tests/shell_test.gd` too. gdUnit4's reports
 * added an inherited case to no suite, so project_test counted none, and an inherited parameterised
 * case ran as a suite of the base's own, outside the suites inheriting it. And project_test read a
 * suite's cases from its own file, so it refused a suite inheriting all of them as having none and
 * could not be asked for an inherited case.
 */
export async function testAnInheritedCaseIsLeftOutOfItsOwnSuiteOnly(): Promise<void> {
  const godotPath = resolveGodotPath();
  const gdunit = process.env['GDUNIT4_PATH'];
  if (!godotPath || !gdunit || !existsSync(join(gdunit, 'bin', 'GdUnitCmdTool.gd'))) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH or GDUNIT4_PATH names nothing usable.');
    }
    console.log('inherited case regression skipped (Godot or gdUnit4 not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-inherited-'));
  const slots = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-inherited-slots-'));
  const cases = (...names: string[]): string[] =>
    names.flatMap((name) => [
      '',
      '',
      `func ${name}() -> void:`,
      `\tprint("CASE %s:${name} IN %d" % [get_script().resource_path, OS.get_process_id()])`,
      '\tassert_bool(true).is_true()',
    ]);
  const suite = (extendsAs: string, ...names: string[]): string =>
    [`extends ${extendsAs}`, ...cases(...names), ''].join('\n');
  const shell = 'res://tests/shell_test.gd';
  const sibling = 'res://tests/sibling_test.gd';
  const nested = 'res://tests/more/tests/shell_test.gd';
  const server = new ServerProcess({ env: { GODOT_PATH: godotPath } });
  try {
    writeTree(project, {
      'project.godot':
        '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Inherited"\n',
      'addons/kit/tests/kit_base_suite.gd': [
        'class_name SharedBaseSuite',
        'extends GdUnitTestSuite',
        ...cases('test_base_a', 'test_base_b'),
        '',
        '',
        'func test_base_rows(row: int, test_parameters := [[1], [2]]) -> void:',
        '\tprint("CASE %s:test_base_rows/%d IN %d" % [get_script().resource_path, row, OS.get_process_id()])',
        '\tassert_int(row).is_greater(0)',
        '',
      ].join('\n'),
      'addons/kit/tests/kit_shell_suite.gd': [
        'class_name SharedShellSuite',
        'extends SharedBaseSuite',
        ...cases('test_shell_a'),
        '',
      ].join('\n'),
      'tests/shell_test.gd': suite('SharedShellSuite', 'test_own_a', 'test_own_b', 'test_own_c'),
      'tests/sibling_test.gd': suite('SharedShellSuite', 'test_sibling'),
      'tests/more/tests/shell_test.gd': suite('GdUnitTestSuite', 'test_own_a', 'test_own_b'),
      'tests/bare_test.gd': suite('SharedShellSuite'),
    });
    cpSync(gdunit, join(project, 'addons', 'gdUnit4'), { recursive: true });
    const test = dealingTestCommand(project, slots, { ...process.env, GODOT_PATH: godotPath });
    // Every case of every suite, a parameterised one a row, each as the suite running it says.
    const inherited = ['test_base_a', 'test_base_b', 'test_base_rows/1', 'test_base_rows/2', 'test_shell_a'];
    const expected = [
      ...[...inherited, 'test_own_a', 'test_own_b', 'test_own_c'].map((name) => `${shell}:${name}`),
      ...[...inherited, 'test_sibling'].map((name) => `${sibling}:${name}`),
      ...['test_own_a', 'test_own_b'].map((name) => `${nested}:${name}`),
      ...inherited.map((name) => `res://tests/bare_test.gd:${name}`),
    ].toSorted();
    const ranOf = (said: string): string[] =>
      [...said.matchAll(/^CASE (\S+) IN \d+\s*$/gm)].map((found) => found[1] ?? '').toSorted();
    const first = test('--import', '--engines', '1', '--print-output');
    assert.equal(first.status, 0, first.said);
    assert.deepEqual(ranOf(first.said), expected, `one engine runs every case once: ${first.said}`);

    // The shell suite slow enough to be dealt out case by case, and the rest quick enough to go whole.
    const timesFile = join(project, '.godot', 'gdharness', 'suite-times.json');
    const times = timesWritten(timesFile);
    writeFileSync(
      timesFile,
      JSON.stringify({
        ...times,
        [shell]: {
          seconds: 36,
          cases: Object.fromEntries(
            [
              'test_base_a',
              'test_base_b',
              'test_base_rows',
              'test_shell_a',
              'test_own_a',
              'test_own_b',
              'test_own_c',
            ].map((name) => [name, 5]),
          ),
        },
      }),
    );
    const split = test('--engines', '2', '--print-output');
    assert.equal(split.status, 0, `every case passed, and none ran unasked: ${split.said}`);
    assert.deepEqual(
      ranOf(split.said),
      expected,
      `two engines run every case once between them: ${split.said}`,
    );
    assert.match(
      split.said,
      /^Dealt out case by case, since it took more than an engine's share of this run \(\d+ s\) last time: res:\/\/tests\/shell_test\.gd\.$/m,
      split.said,
    );
    // Two engines need about seven gigabytes free, which the macOS runner does not have, and there
    // the run is handed out a share at a time, so how many engines the cases met is the shares' to say.
    if (/^Memory had room for /m.test(split.said)) {
      console.log('inherited cases: held by memory, so the shell suite ran in shares');
    } else {
      const pids = new Set(
        [...split.said.matchAll(/^CASE res:\/\/tests\/shell_test\.gd:\S+ IN (\d+)\s*$/gm)].map(
          (found) => found[1],
        ),
      );
      assert.equal(pids.size, 2, `the shell suite's cases ran over both engines: ${split.said}`);
    }

    // project_test reads a suite's cases as the run does: one inheriting all of them is a suite,
    // and an inherited case can be asked for by name.
    await server.initialize('regression-test');
    const call = async (args: Record<string, unknown>): Promise<unknown> => {
      const response = await server.request(
        'tools/call',
        { name: 'project_test', arguments: { projectPath: project, ...args } },
        ENGINE_CALL_TIMEOUT_MS * 3,
      );
      const content = asArray(get(response, 'result', 'content')).map((block) => String(get(block, 'text')));
      return JSON.parse(content.find((part) => part.trimStart().startsWith('{')) ?? '{}') as unknown;
    };
    // Counted from gdUnit4's report, which filed an inherited case under its base and so left it out.
    const whole = await call({ path: shell });
    assert.equal(get(whole, 'passed'), true, JSON.stringify(whole));
    assert.equal(get(whole, 'tests'), 8, `every case the suite runs is counted: ${JSON.stringify(whole)}`);
    const bare = await call({ path: 'res://tests/bare_test.gd' });
    assert.equal(get(bare, 'passed'), true, `a suite inheriting every case is run: ${JSON.stringify(bare)}`);
    assert.equal(get(bare, 'tests'), 5, JSON.stringify(bare));
    const one = await call({ path: shell, tests: ['shell_test:test_base_b'] });
    assert.equal(
      get(one, 'passed'),
      true,
      `an inherited case asked for by name runs: ${JSON.stringify(one)}`,
    );
    assert.equal(get(one, 'tests'), 1, `and it alone: ${JSON.stringify(one)}`);
    assert.deepEqual(leftInSlots(slots), [], 'every slot given back');
  } finally {
    await server.stop();
    sweep(project, slots);
  }
}

/**
 * The orphan nodes a case or a suite's hooks leave are named, with the case. gdUnit4 names them only
 * where a case calls collect_orphan_node_details(), so a run said "exited 101" and nothing else, and
 * a game found Sandbox nodes held through a static only by printing Node.print_orphan_nodes() at the
 * end of the case. And the suite was recorded as passed, so the next run skipping what passed
 * skipped it and passed.
 */
export async function testAnOrphanIsNamedWithTheCaseThatLeftIt(): Promise<void> {
  const godotPath = resolveGodotPath();
  const gdunit = process.env['GDUNIT4_PATH'];
  if (!godotPath || !gdunit || !existsSync(join(gdunit, 'bin', 'GdUnitCmdTool.gd'))) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH or GDUNIT4_PATH names nothing usable.');
    }
    console.log('orphan naming regression skipped (Godot or gdUnit4 not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-orphans-'));
  const slots = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-orphans-slots-'));
  const server = new ServerProcess({ env: { GODOT_PATH: godotPath } });
  try {
    writeTree(project, {
      'project.godot':
        '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Orphans"\n',
      'tests/sandbox.gd': 'extends Node\n\nstatic var kept: Array[Node] = []\n',
      'tests/leak_test.gd': [
        'extends GdUnitTestSuite',
        '',
        'const Sandbox = preload("res://tests/sandbox.gd")',
        '',
        '',
        'func before() -> void:',
        '\tvar setUp := Node2D.new()',
        '\tsetUp.name = "SetUp"',
        '\tSandbox.kept.append(setUp)',
        '',
        '',
        'func after() -> void:',
        '\tvar tearDown := Node3D.new()',
        '\ttearDown.name = "TearDown"',
        '\tSandbox.kept.append(tearDown)',
        '',
        '',
        'func test_leaks() -> void:',
        '\tvar held: Node = Sandbox.new()',
        '\theld.name = "Sandbox"',
        '\tSandbox.kept.append(held)',
        '\tSandbox.kept.append(Timer.new())',
        '\tassert_int(1).is_equal(1)',
        '',
        '',
        'func test_many() -> void:',
        '\tfor at: int in 10:',
        '\t\tvar each := Node.new()',
        '\t\teach.name = "Each%d" % at',
        '\t\tSandbox.kept.append(each)',
        '\tassert_int(1).is_equal(1)',
        '',
        '',
        'func test_clean() -> void:',
        '\tauto_free(Node.new())',
        '\tassert_int(2).is_equal(2)',
        '',
      ].join('\n'),
      'tests/clean_test.gd':
        'extends GdUnitTestSuite\n\n\nfunc test_fine() -> void:\n\tassert_int(1).is_equal(1)\n',
    });
    cpSync(gdunit, join(project, 'addons', 'gdUnit4'), { recursive: true });
    const ran = spawnSyncHidden(
      process.execPath,
      ['build/cli.js', 'test', project, '--slots', slots, '--import'],
      {
        encoding: 'utf8',
        env: { ...process.env, GODOT_PATH: godotPath },
        timeout: 4 * ENGINE_CALL_TIMEOUT_MS,
      },
    );
    const said = `${ran.stdout}${ran.stderr}`;
    assert.equal(ran.status, 1, said);
    const free = 'Free each one, or make it with auto_free(), which frees it once the case is over.';
    const freeHooked = 'Free each one, or make it with auto_free(), which frees it once the suite is over.';
    const named = said.split(/\r?\n/).filter((line) => line.includes('which gdUnit4 counts as orphans'));
    assert.deepEqual(
      named.map((line) => line.trim()),
      [
        `res://tests/leak_test.gd > test_leaks left 2 nodes neither freed nor in the tree, which gdUnit4 counts as orphans: Node "Sandbox" of res://tests/sandbox.gd, Timer. ${free}`,
        `res://tests/leak_test.gd > test_many left 10 nodes neither freed nor in the tree, which gdUnit4 counts as orphans: ${Array.from({ length: 8 }, (_, at) => `Node "Each${String(at)}"`).join(', ')}, and 2 more. ${free}`,
        `res://tests/leak_test.gd's before() left 1 node neither freed nor in the tree, which gdUnit4 counts as orphans: Node2D "SetUp". ${freeHooked}`,
        `res://tests/leak_test.gd's after() left 1 node neither freed nor in the tree, which gdUnit4 counts as orphans: Node3D "TearDown". ${freeHooked}`,
      ],
      said,
    );
    assert.doesNotMatch(said, /exited 101/, `the code says nothing the lines do not: ${said}`);
    // The suite that left them is not one that passed, and the clean one beside it is when it had an
    // engine of its own. A machine with room for one engine runs both together, and the nodes the
    // leaking suite keeps are then leaked at that engine's exit, which names no suite, so neither
    // is kept.
    const passed = asObject(
      JSON.parse(readFileSync(join(project, '.godot', 'gdharness', 'suite-passed.json'), 'utf8')),
      'suite-passed.json',
    );
    const together = /^Failed: .* across 1 engine, /m.test(said);
    assert.deepEqual(
      Object.keys(passed).toSorted(),
      together ? [] : ['res://tests/clean_test.gd'],
      `${together ? 'both in one engine' : 'an engine each'}: ${JSON.stringify(passed)}\n${said}`,
    );

    await server.initialize('regression-test');
    const response = await server.request(
      'tools/call',
      { name: 'project_test', arguments: { projectPath: project, path: 'res://tests/leak_test.gd' } },
      ENGINE_CALL_TIMEOUT_MS * 3,
    );
    const content = asArray(get(response, 'result', 'content')).map((block) => String(get(block, 'text')));
    const answer = JSON.parse(content.find((part) => part.trimStart().startsWith('{')) ?? '{}') as unknown;
    const warning = asArray(get(answer, 'warnings')).find((entry) => get(entry, 'kind') === 'orphans');
    assert.deepEqual(
      get(warning, 'left'),
      [
        { case: 'test_leaks', count: 2, nodes: 'Node "Sandbox" of res://tests/sandbox.gd, Timer' },
        {
          case: 'test_many',
          count: 10,
          nodes: `${Array.from({ length: 8 }, (_, at) => `Node "Each${String(at)}"`).join(', ')}, and 2 more`,
        },
        { case: 'before', count: 1, nodes: 'Node2D "SetUp"' },
        { case: 'after', count: 1, nodes: 'Node3D "TearDown"' },
      ],
      JSON.stringify(answer),
    );
    assert.match(
      String(get(warning, 'message')),
      /^res:\/\/tests\/leak_test\.gd > test_leaks left 2 nodes /,
      JSON.stringify(warning),
    );
  } finally {
    await server.stop();
    sweep(project, slots);
  }
}

/**
 * Each case begins on an engine frame after the one the case before it ended on, rows of a
 * parameterised case included. gdUnit4 ends a case with a deferred call, so a suite ran inside one
 * flush of deferred calls: a guard counting work per frame saw thirty-two cases' work in one frame
 * and warned on a later case than the one doing it.
 */
export function testEachCaseBeginsOnAFrameOfItsOwn(): void {
  const godotPath = resolveGodotPath();
  const gdunit = process.env['GDUNIT4_PATH'];
  if (!godotPath || !gdunit || !existsSync(join(gdunit, 'bin', 'GdUnitCmdTool.gd'))) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH or GDUNIT4_PATH names nothing usable.');
    }
    console.log('case frame regression skipped (Godot or gdUnit4 not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-case-frames-'));
  const slots = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-case-frames-slots-'));
  const aCase = (name: string): string[] => [
    `func ${name} -> void:`,
    '\tassert_int(began).override_failure_message("began on frame %d, the frame the case before ended on" % began).is_greater(ended)',
    '',
    '',
  ];
  try {
    writeTree(project, {
      'project.godot':
        '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="CaseFrames"\n',
      'tests/frames_test.gd': [
        'extends GdUnitTestSuite',
        '',
        'static var ended: int = -1',
        'var began: int = -1',
        '',
        '',
        'func before_test() -> void:',
        '\tbegan = Engine.get_process_frames()',
        '',
        '',
        'func after_test() -> void:',
        '\tended = Engine.get_process_frames()',
        '',
        '',
        ...aCase('test_first()'),
        ...aCase('test_second()'),
        ...aCase('test_rows(row: int, test_parameters: Array = [[1], [2], [3]])'),
        ...aCase('test_last()'),
      ].join('\n'),
    });
    cpSync(gdunit, join(project, 'addons', 'gdUnit4'), { recursive: true });
    const ran = spawnSyncHidden(
      process.execPath,
      ['build/cli.js', 'test', project, '--slots', slots, '--import'],
      {
        encoding: 'utf8',
        env: { ...process.env, GODOT_PATH: godotPath },
        timeout: 4 * ENGINE_CALL_TIMEOUT_MS,
      },
    );
    const said = `${ran.stdout}${ran.stderr}`;
    assert.equal(ran.status, 0, said);
    assert.match(said, /Passed: 6 cases in 1 suite/, said);
  } finally {
    sweep(project, slots);
  }
}
