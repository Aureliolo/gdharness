import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type DeclaredSuite, ProjectScripts } from '../../src/project-scripts.js';
import { compiledPrint, compileIsKept, keptCompileOf } from '../../src/suite-compile.js';
import { halfwayOf, PART_MARK, ranOf } from '../../src/suite-halfway.js';
import { EVERY_FILE } from '../../src/suite-input-names.js';
import { SuiteInputs } from '../../src/suite-inputs.js';
import { parseKept, withHalfway } from '../../src/suite-kept.js';
import type { KeptShare } from '../../src/suite-launch.js';
import { changedSaid, type PassesHeld, recordShare, widenedSaid } from '../../src/suite-passes.js';
import { reachedBySuite } from '../../src/suite-reached.js';
import { asArray, asObject, suitesKeptIn } from '../support/json.js';
import { caseLine, readRun } from '../support/regression/console-reports.js';
import { JUDGED_PROJECT } from '../support/regression/judged-project.js';
import { writeTree } from '../support/regression/scene-trees.js';
import { sweep } from '../support/sweep.js';

export function testTheKeptCompileCheckStopsAtTheWholeTreeAndWalksItOnce(): void {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-kept-'));
  try {
    writeTree(project, JUDGED_PROJECT);
    const scripts = new ProjectScripts(project);
    const suite = (path: string): DeclaredSuite => ({
      path,
      cases: [],
      windowed: false,
      headless: true,
      together: false,
      accessible: false,
    });
    const suites = [suite('res://tests/a_test.gd'), suite('res://tests/b_test.gd')];
    const judged = new SuiteInputs(scripts, ['1']);
    judged.printOf(['res://']);
    const before = compiledPrint(judged, project, suites);
    assert.deepEqual(before.read, ['res://'], 'a computed read makes every file an input');
    assert.equal(judged.counts.walks, 1, 'the tree judged and checked is walked once');
    assert.ok(
      !judged.counts.parsed.includes('res://tests/a_test.gd'),
      'the files after the computed read are not read for their links',
    );
    assert.ok(judged.counts.parsed.includes('res://tests/b_test.gd'), 'and the one that leads to it is');
    const after = compiledPrint(new SuiteInputs(scripts, ['1']), project, suites);
    assert.equal(after.print, before.print, 'a fresh reading prints the same');
  } finally {
    sweep(project);
  }
}

export function testARunNamesTheReadsThatKeptASuiteOnEveryFile(): void {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-widened-'));
  const reader =
    'extends Node\n\n\nfunc read(path: String) -> void:\n\tFileAccess.get_file_as_string(path)\n';
  const suite = 'extends GdUnitTestSuite\n\n\nfunc test_one() -> void:\n\tpass\n';
  const names = ['a', 'b', 'c'].map((name) => `res://tests/${name}_test.gd`);
  const handed: DeclaredSuite[] = names.map((path) => ({
    path,
    cases: ['test_one'],
    windowed: false,
    headless: true,
    together: false,
    accessible: false,
  }));
  try {
    writeTree(project, {
      'project.godot': 'config_version=5\n',
      'reader.gd': reader,
      'tests/a_test.gd': suite,
      'tests/b_test.gd': suite,
      'tests/c_test.gd': suite,
    });
    for (let at = 0; at < 6; at += 1) {
      writeTree(project, { [`more_${String(at)}.gd`]: reader });
    }
    const said = (during: readonly (readonly string[])[], passing: readonly string[] = names): string[] => {
      const reached = join(project, '.godot', 'reached.jsonl');
      writeTree(project, {
        '.godot/reached.jsonl': during
          .map((paths, at) => {
            const path = names[at];
            return `${JSON.stringify({ began: path, resident: [] })}\n${JSON.stringify({ suite: path, reached: paths })}\n`;
          })
          .join(''),
      });
      const inputs = new SuiteInputs(new ProjectScripts(project), ['1']);
      const held: PassesHeld = { kept: new Set(), changed: new Map() };
      const plan = { suites: handed.slice(0, during.length) };
      recordShare(
        join(project, '.godot', 'passed.json'),
        project,
        { plan, printed: { suites: new Map() }, reached, passing },
        inputs,
        Date.now() + 60_000,
        new Map(handed.map((one) => [one.path, one.cases])),
        new Set(names),
        new Set(names),
        held,
      );
      return widenedSaid(inputs, held.kept, true);
    };
    const read = (script: string, count: number, of: number): string =>
      `res://${script}:5: path could be any path, reached by ${String(count)} of ${String(of)} suite${of === 1 ? '' : 's'}.`;

    assert.deepEqual(said([['res://reader.gd']]), [read('reader.gd', 1, 1)], 'a read reached at run time');
    assert.deepEqual(
      said([['res://more_0.gd'], ['res://reader.gd'], ['res://reader.gd']]),
      [read('reader.gd', 2, 3), read('more_0.gd', 1, 3)],
      'one line for each read, the one behind most suites first',
    );
    assert.deepEqual(said([[], [], []]), [], 'no suite on every file says nothing');
    assert.deepEqual(said([['res://reader.gd']], []), [], 'a failed suite keeps no pass to speak of');
  } finally {
    sweep(project);
  }
}

export function testAFolderReadOfTheCacheKeepsPassesAndSaysWhatChangedOtherwise(): void {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-cache-read-'));
  const suites = ['a', 'b'].map((name) => `res://tests/${name}_test.gd`);
  const suite = 'extends GdUnitTestSuite\n\n\nfunc test_one() -> void:\n\tpass\n';
  const passedFile = join(project, '.godot', 'gdharness', 'passed.json');
  const reached = join(project, '.godot', 'gdharness', 'reached.jsonl');
  try {
    writeTree(project, {
      'project.godot': 'config_version=5\n',
      'reader.gd':
        'extends Node\n\nconst CACHE := "res://.godot"\n\n\nfunc read(name: String) -> void:\n\tFileAccess.get_file_as_bytes(CACHE.path_join(name))\n',
      'loose.gd':
        'extends Node\n\n\nfunc read(path: String) -> void:\n\tFileAccess.get_file_as_bytes(path)\n',
      'tests/a_test.gd': suite,
      'tests/b_test.gd': suite,
      '.godot/imported/icon.ctex': 'icon\n',
      '.godot/gdharness/reached.jsonl': '',
    });
    const began = Date.now() + 60_000;
    const changedNow = (files: Record<string, string>): void => {
      writeTree(project, files);
      for (const file of Object.keys(files)) {
        utimesSync(join(project, file), new Date(began + 1000), new Date(began + 1000));
      }
    };
    const run = (script: string, passing: readonly string[] = suites): PassesHeld => {
      changedNow({
        '.godot/gdharness/reached.jsonl': suites
          .flatMap((path) => [
            JSON.stringify({ began: path, resident: [] }),
            JSON.stringify({ suite: path, reached: path === suites[0] ? [script] : [] }),
          ])
          .join('\n'),
      });
      const held: PassesHeld = { kept: new Set(), changed: new Map() };
      recordShare(
        passedFile,
        project,
        {
          plan: {
            suites: suites.map((path) => ({
              path,
              cases: ['test_one'],
              windowed: false,
              headless: true,
              together: false,
              accessible: false,
            })),
          },
          printed: { suites: new Map() },
          reached,
          passing,
        },
        new SuiteInputs(new ProjectScripts(project), ['1']),
        began,
        new Map(suites.map((path) => [path, ['test_one']])),
        new Set(suites),
        new Set(suites),
        held,
      );
      return held;
    };

    changedNow({ '.godot/gdharness-bridge.json': '{}\n' });
    const clean = run('res://reader.gd');
    assert.deepEqual([...clean.kept], suites, 'what gdharness writes as it runs costs no suite its pass');
    assert.deepEqual(changedSaid(clean, true), []);

    changedNow({ '.godot/imported/icon.ctex': 'other\n' });
    const imported = run('res://reader.gd');
    assert.deepEqual([...imported.kept], [suites[1]], 'an imported file changed as the suite reading it ran');
    assert.deepEqual(changedSaid(imported, true), [
      'res://.godot/imported/icon.ctex, under res://.godot/ that res://reader.gd:7 reads: 1 of 2 suites that passed.',
    ]);
    assert.deepEqual(changedSaid(imported, false), [], 'a run that keeps nothing for itself says nothing');

    changedNow({ 'notes.txt': 'edited\n' });
    assert.deepEqual(changedSaid(run('res://loose.gd'), true), [
      'res://notes.txt, under res:// that res://loose.gd:5 reads: 1 of 2 suites that passed.',
    ]);
    assert.deepEqual(changedSaid(run('res://loose.gd', []), true), [], 'a failed suite had no pass to lose');

    changedNow({ 'reader.gd': 'extends Node\n' });
    assert.deepEqual(changedSaid(run('res://reader.gd'), true), [
      'res://reader.gd: 1 of 2 suites that passed.',
    ]);
  } finally {
    sweep(project);
  }
}

export function testASuiteStillRunningKeepsTheCasesItsEngineRecorded(): void {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-halfway-'));
  const path = 'res://tests/a_test.gd';
  const passedFile = join(project, '.godot', 'gdharness', 'passed.json');
  const reached = join(project, '.godot', 'gdharness', 'reached.jsonl');
  const suite = {
    path,
    cases: ['test_a', 'test_b'],
    windowed: false,
    headless: true,
    together: false,
    accessible: false,
  };
  const handed = { suites: [suite], expected: { errors: {}, warnings: {} } };
  const ran = (name: string, verdict = 'PASSED'): string[] => [
    caseLine(path, name, 'STARTED'),
    caseLine(path, name, verdict, '5ms'),
  ];
  const mark = `${PART_MARK}${path}`;
  const found = (lines: readonly string[]) =>
    halfwayOf(readRun([`Run Test Suite: ${path}`, ...lines, ''].join('\n')), handed);
  try {
    assert.equal(found(ran('test_a')), null, 'no record, so nothing is covered');
    const covered = found([...ran('test_a'), mark, ...ran('test_b')]);
    assert.ok(covered);
    assert.deepEqual(
      covered.ran.map(({ name }) => name),
      ['test_a'],
      'a case that ended after the record is not covered',
    );
    assert.equal(covered.passing, true);
    const rows = found([...ran('test_b:0 (1)'), ...ran('test_b:1 (2)'), mark]);
    assert.deepEqual(
      rows?.ran.map(({ func, row }) => [func, row]),
      [
        ['test_b', 0],
        ['test_b', 1],
      ],
    );
    const every = found([...ran('test_a'), ...ran('test_b:0 (1)'), ...ran('test_b:1 (2)'), mark]);
    assert.deepEqual(
      every?.ran.map(({ func, row }) => [func, row]),
      [
        ['test_a', null],
        ['test_b', 0],
      ],
      'the last row stays open while after() is to come',
    );
    const waiting = found([
      ...ran('test_a'),
      ...ran('test_b:0 (1)'),
      mark,
      caseLine(path, 'test_b:1 (2)', 'STARTED'),
    ]);
    assert.equal(waiting?.ran.length, 2, 'a row that is running holds the suite open by itself');
    assert.deepEqual(
      ranOf(suite, [
        { func: 'test_a', row: 0 },
        { func: 'test_a', row: 1 },
        { func: 'test_b', row: 0 },
      ]),
      { ...suite, rows: { test_b: { only: [0] } } },
      'a parameterised case is whole once a later case has run',
    );
    assert.equal(found([...ran('test_a', 'SKIPPED'), mark])?.passing, false);
    assert.equal(found([...ran('test_a', 'FAILED'), mark])?.passing, false);
    assert.equal(found([...ran('test_a'), mark, 'ERROR: raised'])?.passing, false);

    writeTree(project, {
      'project.godot': 'config_version=5\n',
      'word.tres': '[gd_resource type="Resource" format=3]\n',
      'tests/a_test.gd': 'extends GdUnitTestSuite\n',
      '.godot/gdharness/reached.jsonl': `${JSON.stringify({ began: path, resident: [] })}\n${JSON.stringify({ part: path, reached: ['res://word.tres'] })}\n`,
    });
    assert.equal(reachedBySuite(reached).size, 0, 'a suite that never ended has reached nothing whole');
    const halfway = reachedBySuite(reached, true);
    assert.deepEqual(halfway.get(path)?.during, ['res://word.tres']);

    const record = (cases: readonly string[], passing: readonly string[]): void => {
      const share: KeptShare = {
        plan: {
          suites: [
            passing.length > 0
              ? ranOf(
                  suite,
                  cases.map((func) => ({ func, row: null })),
                )
              : suite,
          ],
        },
        printed: {
          suites: new Map([
            [
              path,
              {
                path,
                cases: cases.map((name) => ({
                  name,
                  func: name,
                  row: null,
                  verdict: 'PASSED',
                  seconds: 0,
                  message: null,
                })),
                closed: null,
                printedClosing: false,
                setUp: null,
              },
            ],
          ]),
        },
        reached,
        passing,
        halfway,
      };
      recordShare(
        passedFile,
        project,
        share,
        new SuiteInputs(new ProjectScripts(project), ['1']),
        Date.now() + 60_000,
        new Map([[path, suite.cases]]),
        new Set([path]),
        new Set([path]),
        { kept: new Set(), changed: new Map() },
      );
    };
    const casesKept = (): unknown[] =>
      asArray(asObject(suitesKeptIn(passedFile)[path], path)['shares']).map(
        (share) => asObject(share, path)['cases'],
      );

    record(['test_a'], [path]);
    assert.deepEqual(casesKept(), [['test_a']], 'only the case that finished is kept');
    const [halfwayEntry] = Object.values(parseKept(JSON.parse(readFileSync(passedFile, 'utf8'))));
    assert.ok(halfwayEntry);
    const [share] = halfwayEntry.shares;
    assert.ok(share);
    const now = (): string => share.print;
    const rest = { passes: [], shares: [{ ...share, cases: ['test_b'] }] };
    assert.deepEqual(withHalfway(undefined, halfwayEntry, suite.cases, now), halfwayEntry);
    assert.equal(
      withHalfway(undefined, halfwayEntry, suite.cases, () => 'changed'),
      undefined,
      'a case whose inputs changed is not taken over',
    );
    assert.equal(
      withHalfway(rest, halfwayEntry, suite.cases, now),
      rest,
      'a case kept half way never passes its suite whole',
    );
    record(['test_a'], []);
    assert.equal(suitesKeptIn(passedFile)[path], undefined, 'a later failure takes what was kept');
  } finally {
    sweep(project);
  }
}

export function testARunNamesAtMostFiveReadsThatKeptSuitesOnEveryFile(): void {
  const reads = Array.from({ length: 7 }, (_, at) => ({
    path: `res://r${String(at)}.gd`,
    suites: 1,
    line: 2,
    argument: 'path',
  }));
  const inputs = { widenedReads: () => reads };
  const said = widenedSaid(inputs, new Set(['res://tests/a_test.gd']), true);
  assert.equal(said.length, 6);
  assert.equal(said.at(-1), 'and 2 more.');
}

export function testAKeptCompileCheckOfAnUnchangedProjectParsesNoFile(): void {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-kept-again-'));
  try {
    writeTree(project, JUDGED_PROJECT);
    const scripts = new ProjectScripts(project);
    const suite = (path: string): DeclaredSuite => ({
      path,
      cases: [],
      windowed: false,
      headless: true,
      together: false,
      accessible: false,
    });
    const suites = [suite('res://tests/a_test.gd'), suite('res://tests/b_test.gd')];
    mkdirSync(join(project, '.godot', 'gdharness'), { recursive: true });
    const file = join(project, '.godot', 'gdharness', 'compiled-together.json');
    const check = (): { kept: boolean; parsed: string[] } => {
      const inputs = new SuiteInputs(scripts, ['1']);
      return { kept: compileIsKept(file, inputs, project, suites), parsed: inputs.counts.parsed };
    };
    assert.equal(check().kept, false, 'no record, so it compiles');
    writeFileSync(file, JSON.stringify({ print: 'x' }));
    assert.equal(check().kept, false, 'a record without its roots and inputs compiles once');
    const written = compiledPrint(new SuiteInputs(scripts, ['1']), project, suites);
    writeFileSync(file, JSON.stringify(keptCompileOf(written)));
    const again = check();
    assert.equal(again.kept, true, 'the same files are kept');
    assert.deepEqual(again.parsed, [], 'and no file is parsed for its links to say so');
    writeFileSync(
      join(project, 'tests/a_test.gd'),
      'extends GdUnitTestSuite\n\nfunc test_a() -> void:\n\tpass\n',
    );
    assert.equal(check().kept, false, 'a changed script in the closure compiles again');
    const rewritten = compiledPrint(new SuiteInputs(scripts, ['1']), project, suites);
    writeFileSync(file, JSON.stringify(keptCompileOf(rewritten)));
    assert.equal(check().kept, true, 'kept again once recorded');
    const narrow = [suite('res://tests/a_test.gd')];
    const fewer = new SuiteInputs(scripts, ['1']);
    assert.equal(compileIsKept(file, fewer, project, narrow), true, 'a check of more suites covers fewer');
    assert.deepEqual(fewer.counts.parsed, [], 'and no file is parsed to say so');
    const record = compiledPrint(new SuiteInputs(scripts, ['1']), project, narrow);
    assert.ok(!record.read.includes(EVERY_FILE), 'a closure of named files');
    writeFileSync(file, JSON.stringify(keptCompileOf(record)));
    assert.equal(compileIsKept(file, new SuiteInputs(scripts, ['1']), project, narrow), true);
    assert.equal(check().kept, false, 'a check of fewer suites does not cover more');
    writeFileSync(join(project, 'extra.gd'), 'class_name Extra\nextends RefCounted\n');
    writeFileSync(
      join(project, '.godot', 'global_script_class_cache.cfg'),
      'list=[{\n"base": &"RefCounted",\n"class": &"Extra",\n"icon": "",\n"is_abstract": false,\n"is_tool": false,\n"language": &"GDScript",\n"path": "res://extra.gd"\n}]\n',
    );
    assert.equal(
      compileIsKept(file, new SuiteInputs(scripts, ['1']), project, narrow),
      false,
      'a new class script compiles again',
    );
  } finally {
    sweep(project);
  }
}
