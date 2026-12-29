import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, sep } from 'node:path';
import { HALFWAY_FILE, PASSED_FILE } from '../../src/suite-kept.js';
import { readTimes } from '../../src/suite-times.js';
import { endEnginesUnder } from '../support/engines.js';
import { suitesKeptIn } from '../support/json.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { commandTestEngines } from '../support/regression/run-results.js';
import { writeTree } from '../support/regression/scene-trees.js';
import { cameTrue, sayingOf } from '../support/regression/stand-in-engines.js';
import {
  commandTestProject,
  startingTestCommand,
  timesWritten,
} from '../support/regression/test-command-projects.js';
import { delay } from '../support/regression/waiting.js';
import { sweep } from '../support/sweep.js';

const PASSING = (name: string): string =>
  `extends GdUnitTestSuite\n\nfunc test_${name}() -> void:\n\tassert_int(1).is_equal(1)\n`;

const CUT_SUITES: Record<string, string> = {
  'tests/a_test.gd': PASSING('a'),
  'tests/b_test.gd': PASSING('b'),
  'tests/c_test.gd': [
    'extends GdUnitTestSuite',
    '',
    '',
    'func test_c() -> void:',
    '\tvar until: int = Time.get_ticks_msec() + 100000',
    '\twhile not FileAccess.file_exists("res://release.txt") and Time.get_ticks_msec() < until:',
    '\t\tawait get_tree().process_frame',
    '',
  ].join('\n'),
  'tests/d_test.gd': PASSING('d'),
  'tests/fails_test.gd':
    'extends GdUnitTestSuite\n\nfunc test_fails() -> void:\n\tassert_int(1).is_equal(2)\n',
  'tests/edits_test.gd': [
    'extends GdUnitTestSuite',
    '',
    'const WORD: Resource = preload("res://data/word.tres")',
    '',
    '',
    'func test_edits() -> void:',
    '\tvar word: FileAccess = FileAccess.open("res://data/word.tres", FileAccess.WRITE)',
    '\tword.store_string(',
    '\t\t"[gd_resource type=\\"Resource\\" format=3]\\n\\n[resource]\\nresource_name = \\"changed\\"\\n"',
    '\t)',
    '\tword.close()',
    '\tassert_bool(WORD != null).is_true()',
    '',
  ].join('\n'),
};

const CUT_STATE_FILES = ['release.txt'];

async function keptAfterACut(
  fixture: { project: string; slots: string; env: NodeJS.ProcessEnv },
  suites: readonly string[],
  keptBeforeTheCut: readonly string[],
  how: 'SIGTERM' | 'SIGKILL',
  waitingMs = 0,
): Promise<{ kept: string[]; status: number | null; said: string }> {
  const { project, slots, env } = fixture;
  const keptFiles = [PASSED_FILE, HALFWAY_FILE].map((name) => join(project, '.godot', 'gdharness', name));
  const kept = (): string[] =>
    keptFiles.flatMap((file) => (existsSync(file) ? Object.keys(suitesKeptIn(file)) : []));
  for (const file of [...CUT_STATE_FILES, ...keptFiles]) {
    rmSync(file.includes(sep) ? file : join(project, file), { force: true });
  }
  const child = startingTestCommand(project, slots, env)(...suites, '--order', 'named', '--engines', '1');
  const said = sayingOf(child);
  const wanted = keptBeforeTheCut.map((path) => `res://${path}`);
  const arrived = await cameTrue(
    () => wanted.every((path) => kept().includes(path)),
    3 * ENGINE_CALL_TIMEOUT_MS,
  );
  assert.ok(
    arrived,
    `the suites that finished are kept while the run goes on: ${JSON.stringify(kept())} ${said.text()}`,
  );
  await delay(waitingMs);
  child.kill(how);
  const status = await new Promise<number | null>((done) => {
    child.once('exit', (code) => {
      done(code);
    });
  });
  const after = kept();
  writeFileSync(join(project, 'release.txt'), '');
  await endEnginesUnder(project);
  await delay(1000);
  return { kept: after, status, said: said.text() };
}

export async function testACutRunKeepsTheSuitesThatFinishedBeforeTheCut(): Promise<void> {
  const engines = commandTestEngines();
  if (engines === null) {
    return;
  }
  const { project, slots, checkouts, env, test } = commandTestProject(engines.godotPath, engines.gdunit);
  try {
    writeTree(project, {
      ...CUT_SUITES,
      'data/word.tres': '[gd_resource type="Resource" format=3]\n\n[resource]\nresource_name = "one"\n',
    });
    const primed = test('tests/a_test.gd', '--import');
    assert.equal(primed.status, 0, primed.said);
    const fixture = { project, slots, env };
    const four = ['tests/a_test.gd', 'tests/b_test.gd', 'tests/c_test.gd', 'tests/d_test.gd'];
    for (const how of ['SIGTERM', 'SIGKILL'] as const) {
      const cut = await keptAfterACut(fixture, four, four.slice(0, 2), how);
      assert.deepEqual(
        cut.kept.toSorted(),
        ['res://tests/a_test.gd', 'res://tests/b_test.gd'],
        `the two suites that finished are kept and the one running is not (${how}): ${cut.said}`,
      );
      if (how === 'SIGTERM' && process.platform !== 'win32') {
        assert.equal(cut.status, 130, `a signal still ends the run with 130: ${cut.said}`);
      }
      const next = test(...four, '--order', 'named', '--engines', '1', '--changed-only');
      assert.equal(next.status, 0, next.said);
      assert.match(
        next.said,
        /^Passed: 2 cases in 2 suites across 1 engine, /m,
        `only what was left runs (${how}): ${next.said}`,
      );
    }

    const failed = await keptAfterACut(
      fixture,
      ['tests/fails_test.gd', 'tests/a_test.gd', 'tests/c_test.gd', 'tests/d_test.gd'],
      ['tests/a_test.gd'],
      'SIGTERM',
    );
    assert.deepEqual(failed.kept, ['res://tests/a_test.gd'], `a failed suite is not kept: ${failed.said}`);

    const edited = await keptAfterACut(
      fixture,
      ['tests/edits_test.gd', 'tests/a_test.gd', 'tests/c_test.gd', 'tests/d_test.gd'],
      ['tests/a_test.gd'],
      'SIGTERM',
    );
    assert.deepEqual(
      edited.kept,
      ['res://tests/a_test.gd'],
      `a suite whose input changed during the run is not kept: ${edited.said}`,
    );
  } finally {
    await endEnginesUnder(project);
    sweep(project, slots, checkouts);
  }
}

const WAITS = [
  '\tvar until: int = Time.get_ticks_msec() + 100000',
  '\twhile OS.has_environment("HOLD_THE_CASE") and Time.get_ticks_msec() < until:',
  '\t\tawait get_tree().process_frame',
];

const cutSuite = (first: string): string =>
  [
    'extends GdUnitTestSuite',
    '',
    '',
    'func test_a() -> void:',
    first,
    '',
    '',
    'func test_b() -> void:',
    '\tassert_int(1).is_equal(1)',
    '',
    '',
    'func test_c() -> void:',
    ...WAITS,
    '',
  ].join('\n');

const HALFWAY_SUITES: Record<string, string> = {
  'tests/a_test.gd': PASSING('a'),
  'tests/three_test.gd': cutSuite('\tassert_int(1).is_equal(1)'),
  'tests/rows_test.gd': [
    'extends GdUnitTestSuite',
    '',
    '',
    'func test_rows(value: int, _test_parameters := [[1], [2], [3]]) -> void:',
    '\tif value == 3:',
    ...WAITS.map((line) => `\t${line}`),
    '',
  ].join('\n'),
  'tests/later_test.gd': [
    'extends GdUnitTestSuite',
    '',
    '',
    'func test_rows(value: int, _test_parameters := [[1], [2]]) -> void:',
    '\tassert_int(value).is_greater(0)',
    '',
    '',
    'func test_waits() -> void:',
    ...WAITS,
    '',
  ].join('\n'),
  'tests/fails_test.gd': cutSuite('\tassert_int(1).is_equal(2)'),
  'tests/errors_test.gd': cutSuite('\tpush_error("raised before the cut")'),
  'tests/orphans_test.gd': cutSuite('\tvar _left: Node = Node.new()'),
  'tests/loads_test.gd': cutSuite('\tassert_object(load("res://data/%s.tres" % "word")).is_not_null()'),
};

const WORD = (name: string): string =>
  `[gd_resource type="Resource" format=3]\n\n[resource]\nresource_name = "${name}"\n`;

export async function testACutRunKeepsTheCasesThatFinishedBeforeTheCut(): Promise<void> {
  const engines = commandTestEngines();
  if (engines === null) {
    return;
  }
  const { project, slots, checkouts, env, test } = commandTestProject(engines.godotPath, engines.gdunit);
  try {
    writeTree(project, { ...HALFWAY_SUITES, 'data/word.tres': WORD('one') });
    const primed = test('tests/a_test.gd', '--import');
    assert.equal(primed.status, 0, primed.said);
    const fixture = { project, slots, env: { ...env, HOLD_THE_CASE: '1' } };
    const after = (suite: string): { status: number | null; said: string } =>
      test(suite, '--order', 'named', '--engines', '1', '--changed-only');

    for (const suite of ['tests/three_test.gd', 'tests/rows_test.gd', 'tests/later_test.gd']) {
      await keptAfterACut(fixture, [suite], [suite], 'SIGKILL');
      const next = after(suite);
      assert.equal(next.status, 0, next.said);
      assert.match(next.said, /^Passed: 1 case in 1 suite /m, `only the case cut runs: ${next.said}`);
      const last = after(suite);
      assert.match(last.said, /^1 suite passed on everything /m, `then the suite is whole: ${last.said}`);
    }

    for (const suite of ['tests/fails_test.gd', 'tests/errors_test.gd', 'tests/orphans_test.gd']) {
      // Longer than the engine leaves between two records of a running suite.
      const cut = await keptAfterACut(
        fixture,
        ['tests/a_test.gd', suite],
        ['tests/a_test.gd'],
        'SIGKILL',
        6000,
      );
      assert.deepEqual(cut.kept, ['res://tests/a_test.gd'], `nothing of ${suite} is kept: ${cut.said}`);
    }

    await keptAfterACut(fixture, ['tests/loads_test.gd'], ['tests/loads_test.gd'], 'SIGKILL');
    writeTree(project, { 'data/word.tres': WORD('two') });
    const loaded = after('tests/loads_test.gd');
    assert.equal(loaded.status, 0, loaded.said);
    assert.match(
      loaded.said,
      /^Passed: 3 cases in 1 suite /m,
      `a case that loaded a changed file runs again: ${loaded.said}`,
    );
  } finally {
    await endEnginesUnder(project);
    sweep(project, slots, checkouts);
  }
}

const GUESSED_SECONDS = 100;

export async function testACutRunKeepsTheTimesOfTheSharesThatEnded(): Promise<void> {
  const engines = commandTestEngines();
  if (engines === null) {
    return;
  }
  const { project, slots, checkouts, env, test } = commandTestProject(engines.godotPath, engines.gdunit);
  try {
    writeTree(project, {
      ...CUT_SUITES,
      // Past eight times the run's limit, which is as long as a busy machine can stretch it.
      'tests/c_test.gd': (CUT_SUITES['tests/c_test.gd'] ?? '').replace('100000', '300000'),
    });
    const primed = test('tests/a_test.gd', '--import');
    assert.equal(primed.status, 0, primed.said);
    const four = ['a', 'b', 'c', 'd'].map((name) => `tests/${name}_test.gd`);
    const file = join(project, 'times.json');
    const guessed = Object.fromEntries(
      four.map((path) => [`res://${path}`, { seconds: GUESSED_SECONDS, cases: {} }]),
    );
    const measured = (): string[] =>
      Object.entries(readTimes(file))
        .filter(([, time]) => time.seconds < GUESSED_SECONDS)
        .map(([path]) => path)
        .toSorted();
    const ended = ['res://tests/a_test.gd', 'res://tests/b_test.gd', 'res://tests/d_test.gd'];
    const started = (...more: string[]): ReturnType<ReturnType<typeof startingTestCommand>> => {
      rmSync(join(project, 'release.txt'), { force: true });
      writeFileSync(file, JSON.stringify(guessed));
      return startingTestCommand(project, slots, env)(...four, '--engines', '2', '--times', file, ...more);
    };
    const exited = async (child: ReturnType<typeof started>): Promise<void> => {
      await new Promise((done) => {
        child.once('exit', done);
      });
    };

    const killed = started();
    const said = sayingOf(killed);
    const arrived = await cameTrue(() => measured().length === 3, 2 * ENGINE_CALL_TIMEOUT_MS);
    assert.ok(
      arrived,
      `each share's times are written as it ends: ${JSON.stringify(measured())} ${said.text()}`,
    );
    killed.kill('SIGKILL');
    await exited(killed);
    writeFileSync(join(project, 'release.txt'), '');
    await endEnginesUnder(project);
    assert.deepEqual(measured(), ended, `the killed run keeps them: ${said.text()}`);
    assert.equal(timesWritten(file)['res://tests/c_test.gd']?.seconds, GUESSED_SECONDS);

    const limited = started('--deadline', '15');
    const told = sayingOf(limited);
    await exited(limited);
    assert.match(told.text(), /ran past the 15 s deadline/, told.text());
    assert.deepEqual(measured(), ended, `a run its own limit ended keeps them: ${told.text()}`);
  } finally {
    await endEnginesUnder(project);
    sweep(project, slots, checkouts);
  }
}

async function keepsTheTimesOfTheSuitesThatClosed(
  end: (run: ReturnType<ReturnType<typeof startingTestCommand>>, measured: () => string[]) => Promise<void>,
  ...more: string[]
): Promise<void> {
  const engines = commandTestEngines();
  if (engines === null) {
    return;
  }
  const { project, slots, checkouts, env, test } = commandTestProject(engines.godotPath, engines.gdunit);
  try {
    writeTree(project, {
      ...CUT_SUITES,
      // Past eight times the run's limit, which is as long as a busy machine can stretch it.
      'tests/c_test.gd': (CUT_SUITES['tests/c_test.gd'] ?? '').replace('100000', '300000'),
    });
    const primed = test('tests/a_test.gd', '--import');
    assert.equal(primed.status, 0, primed.said);
    const file = join(project, 'times.json');
    const measured = (): string[] => Object.keys(readTimes(file)).toSorted();
    const four = ['a', 'b', 'd', 'c'].map((name) => `tests/${name}_test.gd`);
    const run = startingTestCommand(project, slots, env);
    const child = run(...four, '--order', 'named', '--engines', '1', '--times', file, ...more);
    const said = sayingOf(child);
    await end(child, measured);
    assert.deepEqual(
      measured(),
      ['res://tests/a_test.gd', 'res://tests/b_test.gd', 'res://tests/d_test.gd'],
      `the closed suites are timed and the hung one is not: ${said.text()}`,
    );
    assert.ok(
      Object.values(timesWritten(file)).every(
        (time) => time.seconds > 0 && Object.keys(time.cases).length === 1,
      ),
      readFileSync(file, 'utf8'),
    );
  } finally {
    writeFileSync(join(project, 'release.txt'), '');
    await endEnginesUnder(project);
    sweep(project, slots, checkouts);
  }
}

export async function testAKilledRunKeepsTheTimesOfTheSuitesThatClosed(): Promise<void> {
  await keepsTheTimesOfTheSuitesThatClosed(async (run, measured) => {
    const arrived = await cameTrue(() => measured().length === 3, 2 * ENGINE_CALL_TIMEOUT_MS);
    assert.ok(arrived, `a suite's times are written as it closes: ${JSON.stringify(measured())}`);
    run.kill('SIGKILL');
    await new Promise((done) => {
      run.once('exit', done);
    });
  });
}

export async function testARunEndedByItsLimitKeepsTheTimesOfTheSuitesThatClosed(): Promise<void> {
  await keepsTheTimesOfTheSuitesThatClosed(
    async (run) => {
      await new Promise((done) => {
        run.once('exit', done);
      });
    },
    '--deadline',
    '15',
  );
}
