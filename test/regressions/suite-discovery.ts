import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Refusal } from '../../src/errors.js';
import {
  type DeclaredSuite,
  GUESS_WINDOW_SETTING,
  NOT_SEARCHED_SETTING,
  ProjectScripts,
  windowNeedsOf,
} from '../../src/project-scripts.js';
import { dealt } from '../../src/suite-engine-plans.js';
import { uncollectedSaid } from '../../src/suite-judge.js';
import { unitsOf } from '../../src/suite-units.js';
import { scriptsWithoutCases, selectTests, suiteFilesUnder } from '../../src/test-selection.js';
import { writeTree } from '../support/regression/scene-trees.js';
import { sweep } from '../support/sweep.js';

export function testASuiteIsFoundUnderAnySpellingOfItsPath(): void {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-spelled-'));
  const cases = (...names: string[]): string =>
    names.map((name) => `\nfunc ${name}() -> void:\n\tpass\n`).join('');
  try {
    writeTree(project, {
      'project.godot': [
        'config_version=5',
        '',
        '[gdharness]',
        '',
        'tests/not_searched=PackedStringArray("tests/bench")',
        '',
      ].join('\n'),
      'tests/a_test.gd': `extends GdUnitTestSuite\n${cases('test_a', 'test_ab')}`,
      'tests/bench/b_test.gd': `extends GdUnitTestSuite\n${cases('test_bench')}`,
    });
    assert.deepEqual(new ProjectScripts(project).notSearched, ['res://tests/bench']);
    assert.deepEqual(
      new ProjectScripts(project).suitesUnder(['res://tests']).map((one) => one.path),
      ['res://tests/a_test.gd'],
      'a folder named without res:// is kept out of the search',
    );
    assert.deepEqual(suiteFilesUnder(project, ['res://tests']), [
      'res://tests/a_test.gd',
      'res://tests/bench/b_test.gd',
    ]);
    assert.deepEqual(
      suiteFilesUnder(project, ['res://tests/']),
      suiteFilesUnder(project, ['res://tests']),
      'a trailing slash names the same folder',
    );
    const spelled = process.platform === 'win32' ? 'res://Tests/A_Test.gd' : 'res://tests/a_test.gd';
    assert.deepEqual(scriptsWithoutCases(project, [spelled]), [], 'a suite with cases is not caseless');
    assert.deepEqual(selectTests(project, [spelled], ['test_a']), {
      ok: true,
      value: {
        suites: ['res://tests/a_test.gd'],
        ignore: ['res://tests/a_test.gd:test_ab'],
        selected: [{ entry: 'test_a', suite: 'res://tests/a_test.gd', test: 'test_a' }],
      },
    });
    assert.deepEqual(selectTests(project, ['res://tests'], []), {
      ok: false,
      reason: 'tests is an empty list: name a case, or leave tests out to run every one.',
    });
    assert.deepEqual(selectTests(project, ['res://tests'], ['test_a', ' ']), {
      ok: false,
      reason: 'tests[1] is not a case name: give "test_name" or "suite:test_name".',
    });
    assert.deepEqual(selectTests(project, ['res://tests/empty'], ['test_a']), {
      ok: false,
      reason:
        'No suite under res://tests/empty has a case test_a: none of them declares a func test_ at the top level.',
    });
    assert.deepEqual(selectTests(project, ['res://tests/a_test.gd'], ['test_aa']), {
      ok: false,
      reason:
        'No suite under res://tests/a_test.gd has a case test_aa. The cases there are a_test:test_a, a_test:test_ab.',
    });
    if (process.platform === 'win32') {
      assert.deepEqual(
        suiteFilesUnder(project, ['res://Tests']),
        ['res://tests/a_test.gd', 'res://tests/bench/b_test.gd'],
        'a folder in another letter case holds the suites the disk spells in its own',
      );
      assert.deepEqual(
        new ProjectScripts(project).suitesUnder(['res://Tests']).map((one) => one.path),
        ['res://tests/a_test.gd'],
        'and the folders kept out stay out',
      );
    }
  } finally {
    sweep(project);
  }
}

export function testAnInnerClassBaseIsFollowedToTheInnerClass(): void {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-inner-base-'));
  const cases = (...names: string[]): string =>
    names.map((name) => `\nfunc ${name}() -> void:\n\tpass\n`).join('');
  try {
    writeTree(project, {
      'project.godot': 'config_version=5\n',
      'tests/inner_base.gd': `class_name Outer\nextends RefCounted\n\nclass InnerSuite extends GdUnitTestSuite:\n\tfunc test_from_inner() -> void:\n\t\tpass\n\nclass Deeper extends InnerSuite:\n\tpass\n`,
      'tests/inner_test.gd': `extends Outer.InnerSuite\n${cases('test_mine')}`,
      'tests/holder.gd': `class_name SuiteHolder\nextends GdUnitTestSuite\n\nclass Helper extends RefCounted:\n\tpass\n${cases('test_holder')}`,
      'tests/helper_child.gd': `extends SuiteHolder.Helper\n${cases('test_not_run')}`,
      'tests/missing_test.gd': `extends Outer.NoSuchClass\n${cases('test_lost')}`,
    });
    const scripts = new ProjectScripts(project);
    assert.deepEqual(
      scripts.suitesUnder(['res://tests']).map((one) => [one.path, one.cases]),
      [
        ['res://tests/holder.gd', ['test_holder']],
        ['res://tests/inner_test.gd', ['test_from_inner', 'test_mine']],
      ],
      'the inner suite is the base, with its cases, and an inner helper of a suite class is not',
    );
    assert.deepEqual(
      scripts.uncollectedUnder(['res://tests']),
      [
        { path: 'res://tests/helper_child.gd', cases: ['test_not_run'] },
        { path: 'res://tests/missing_test.gd', cases: ['test_lost'] },
      ],
      'and a script whose base is no suite is named as one gdUnit4 never runs',
    );
  } finally {
    sweep(project);
  }
}

export function testASuiteAskingForTheAccessibilityTreeGetsAWindowWithItOn(): void {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-tree-'));
  const cases = (...names: string[]): string =>
    names.map((name) => `\nfunc ${name}() -> void:\n\tpass\n`).join('');
  try {
    writeTree(project, {
      'project.godot': 'config_version=5\n',
      'addons/gdUnit4/src/GdUnitTestSuite.gd': 'class_name GdUnitTestSuite\nextends Node\n',
      'shared.gd': 'class_name Shared\nextends RefCounted\nconst TREE: bool = true\n',
      'tests/tree_test.gd': `extends GdUnitTestSuite\nconst GDHARNESS_ACCESSIBILITY: bool = true\n${cases('test_t')}`,
      'tests/tree_child_test.gd': `extends "res://tests/tree_test.gd"\n${cases('test_c')}`,
      'tests/shared_test.gd': `extends GdUnitTestSuite\nconst GDHARNESS_ACCESSIBILITY: bool = Shared.TREE\n${cases('test_s')}`,
      'tests/off_test.gd': `extends "res://tests/tree_test.gd"\nconst GDHARNESS_ACCESSIBILITY := false\n${cases('test_o')}`,
      'tests/plain_test.gd': `extends GdUnitTestSuite\n${cases('test_p', 'test_q')}`,
    });
    const scripts = new ProjectScripts(project);
    const found = scripts.suitesUnder(['res://tests']);
    assert.deepEqual(
      found.map((suite) => [suite.path, suite.windowed, suite.accessible, suite.headless]),
      [
        ['res://tests/off_test.gd', false, false, false],
        ['res://tests/plain_test.gd', false, false, false],
        ['res://tests/shared_test.gd', true, true, false],
        ['res://tests/tree_child_test.gd', true, true, false],
        ['res://tests/tree_test.gd', true, true, false],
      ],
      'the tree asked for by the suite, by a base and by a class constant, and given a window; the nearest false turns it off',
    );
    assert.deepEqual(windowNeedsOf(scripts, ['res://tests']).accessible, [
      'res://tests/shared_test.gd',
      'res://tests/tree_child_test.gd',
      'res://tests/tree_test.gd',
    ]);
    const declared = new Map(found.map((suite) => [suite.path, suite.cases]));
    const plans = dealt(unitsOf(found, {}), declared, 4);
    assert.deepEqual(
      plans.map((plan) => [
        plan.windowed,
        plan.accessible,
        plan.suites.map((suite) => suite.path).toSorted(),
      ]),
      [
        [
          true,
          true,
          ['res://tests/shared_test.gd', 'res://tests/tree_child_test.gd', 'res://tests/tree_test.gd'],
        ],
        ...plans
          .filter((plan) => !plan.windowed)
          .map((plan) => [false, false, plan.suites.map((suite) => suite.path).toSorted()]),
      ],
      'only the windowed engine starts with the tree on',
    );
    assert.ok(
      plans.some((plan) => !plan.windowed),
      'and the other suites go to a headless one',
    );

    writeTree(project, {
      'tests/both_test.gd': `extends GdUnitTestSuite\nconst GDHARNESS_ACCESSIBILITY: bool = true\nconst GDHARNESS_NEEDS_WINDOW: bool = false\n${cases('test_b')}`,
    });
    assert.throws(
      () => new ProjectScripts(project).suite('res://tests/both_test.gd'),
      (error: unknown) =>
        error instanceof Refusal &&
        error.message ===
          'res://tests/both_test.gd declares GDHARNESS_ACCESSIBILITY true and GDHARNESS_NEEDS_WINDOW false. Godot builds the accessibility tree only with a window. Remove GDHARNESS_NEEDS_WINDOW, since GDHARNESS_ACCESSIBILITY already gives the suite one.',
    );
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

export function testASearchFindsEverySuiteAndNamesTheScriptsThatAreNone(): void {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-suites-'));
  const cases = (...names: string[]): string =>
    names.map((name) => `\nfunc ${name}() -> void:\n\tpass\n`).join('');
  try {
    writeTree(project, {
      'project.godot': 'config_version=5\n',
      'addons/gdUnit4/src/GdUnitTestSuite.gd': 'class_name GdUnitTestSuite\nextends Node\n',
      'tests/a_test.gd': `extends GdUnitTestSuite\n${cases('test_b', 'test_a', 'helper', 'testing_helper')}`,
      'tests/base_suite.gd': `class_name BaseSuite\nextends GdUnitTestSuite\n${cases('test_inherited')}`,
      'tests/child_test.gd': `extends BaseSuite\n${cases('test_own')}`,
      'tests/deep/path_test.gd': `extends "../base_suite.gd"\n${cases('test_by_path')}`,
      'tests/res_test.gd': `extends "res://tests/base_suite.gd"\n${cases()}`,
      'tests/helper.gd': `extends Node\n${cases('test_not_a_suite')}`,
      'tests/typo_test.gd': `extends GdUnitTestSuit\n${cases('test_t', 'helper', 'test_s')}`,
      'tests/deep/stray.gd': `extends RefCounted\n${cases('test_deep')}`,
      'tests/deep/quiet.gd': `extends RefCounted\n${cases('helper')}`,
      'tests/empty_test.gd': 'extends GdUnitTestSuite\n',
      'tests/window_test.gd': `extends GdUnitTestSuite\nconst GDHARNESS_NEEDS_WINDOW: bool = true\n${cases('test_w')}`,
      'tests/scene_test.gd': `extends GdUnitTestSuite\n\nfunc test_s() -> void:\n\tvar r := scene_runner("res://x.tscn")\n`,
      'tests/said_test.gd': `extends GdUnitTestSuite\n# scene_runner( in a comment\n${cases('test_q')}`,
      'tests/stood_test.gd': `extends GdUnitTestSuite\nconst GDHARNESS_NEEDS_WINDOW: bool = false\n\nfunc test_up() -> void:\n\tvar r := scene_runner("res://x.tscn")\n`,
      'tests/stood_child_test.gd': `extends "res://tests/stood_test.gd"\n\nfunc test_child() -> void:\n\tvar r := scene_runner("res://x.tscn")\n`,
      'tests/scene_child_test.gd': `extends "res://tests/scene_test.gd"\nconst GDHARNESS_NEEDS_WINDOW := false\n${cases('test_c')}`,
      'tests/quiet_test.gd': `extends GdUnitTestSuite\nconst GDHARNESS_NEEDS_WINDOW: bool = false\n${cases('test_h')}`,
      'tests/kept_test.gd': `extends GdUnitTestSuite\nconst GDHARNESS_TOGETHER: bool = true\n${cases('test_k')}`,
      'tests/kept_child_test.gd': `extends "res://tests/kept_test.gd"\n${cases('test_kc')}`,
      'tests/parted_test.gd': `extends "res://tests/kept_test.gd"\nconst GDHARNESS_TOGETHER := false\n${cases('test_p')}`,
      'other/outside_test.gd': `extends GdUnitTestSuite\n${cases('test_elsewhere')}`,
    });
    const scripts = new ProjectScripts(project);
    const found = scripts.suitesUnder(['res://tests']);
    assert.deepEqual(
      found.map((suite) => [suite.path, suite.cases, suite.windowed, suite.headless, suite.together]),
      [
        ['res://tests/a_test.gd', ['test_a', 'test_b'], false, false, false],
        ['res://tests/base_suite.gd', ['test_inherited'], false, false, false],
        ['res://tests/child_test.gd', ['test_inherited', 'test_own'], false, false, false],
        ['res://tests/deep/path_test.gd', ['test_by_path', 'test_inherited'], false, false, false],
        ['res://tests/kept_child_test.gd', ['test_k', 'test_kc'], false, false, true],
        ['res://tests/kept_test.gd', ['test_k'], false, false, true],
        ['res://tests/parted_test.gd', ['test_k', 'test_p'], false, false, false],
        ['res://tests/quiet_test.gd', ['test_h'], false, true, false],
        ['res://tests/res_test.gd', ['test_inherited'], false, false, false],
        ['res://tests/said_test.gd', ['test_q'], false, false, false],
        ['res://tests/scene_child_test.gd', ['test_c', 'test_s'], false, true, false],
        ['res://tests/scene_test.gd', ['test_s'], true, false, false],
        ['res://tests/stood_child_test.gd', ['test_child', 'test_up'], false, true, false],
        ['res://tests/stood_test.gd', ['test_up'], false, true, false],
        ['res://tests/window_test.gd', ['test_w'], true, false, false],
      ],
      'every suite under the root, its cases own and inherited, which need a window, which say they run headless and which keep their cases together',
    );
    const noSuite = [
      { path: 'res://tests/deep/stray.gd', cases: ['test_deep'] },
      { path: 'res://tests/helper.gd', cases: ['test_not_a_suite'] },
      { path: 'res://tests/typo_test.gd', cases: ['test_s', 'test_t'] },
    ];
    assert.deepEqual(
      scripts.uncollectedUnder(['res://tests']),
      noSuite,
      'every script with cases and no suite',
    );
    assert.deepEqual(scripts.uncollectedUnder(['res://other']), [], 'and only under the roots searched');
    assert.deepEqual(
      uncollectedSaid(noSuite.slice(1)),
      [
        'res://tests/helper.gd declares test_not_a_suite and does not extend GdUnitTestSuite, directly or through what it extends, so gdUnit4 never runs it: extend GdUnitTestSuite, or take the test_ prefix off a function that is no case',
        'res://tests/typo_test.gd declares test_s, test_t and does not extend GdUnitTestSuite, directly or through what it extends, so gdUnit4 never runs them: extend GdUnitTestSuite, or take the test_ prefix off functions that are no case',
      ],
      'one sentence a script, for one case and for two',
    );
    assert.deepEqual(scripts.searchedAsTold(['res://tests', 'res://other/']), [
      'res://tests',
      'res://other/',
    ]);

    writeTree(project, {
      'project.godot': [
        'config_version=5',
        '',
        '[gdharness]',
        '',
        `${NOT_SEARCHED_SETTING.slice('gdharness/'.length)}=PackedStringArray("res://tests/deep/", "res://other")`,
        `${GUESS_WINDOW_SETTING.slice('gdharness/'.length)}=false`,
        '',
      ].join('\n'),
    });
    const told = new ProjectScripts(project);
    const paths = (suites: DeclaredSuite[]): string[] => suites.map((one) => one.path);
    const under = paths(told.suitesUnder(['res://tests']));
    assert.deepEqual(
      under,
      paths(found).filter((path) => path !== 'res://tests/deep/path_test.gd'),
      'a search leaves the folders the project names out',
    );
    assert.deepEqual(paths(told.suitesUnder(['res://tests/deep'])), ['res://tests/deep/path_test.gd']);
    assert.deepEqual(
      told.uncollectedUnder(['res://tests']),
      noSuite.slice(1),
      'a folder left out of the search is left out of this too',
    );
    assert.deepEqual(
      told.uncollectedUnder(['res://tests/deep']),
      noSuite.slice(0, 1),
      'unless it is searched',
    );
    assert.deepEqual(paths(told.suitesUnder(['res://other/'])), ['res://other/outside_test.gd']);
    assert.deepEqual(
      told
        .suitesUnder(['res://tests'])
        .map((one) => [one.path, one.windowed])
        .filter(([, windowed]) => windowed),
      [['res://tests/window_test.gd', true]],
      'with the guess off, only a suite saying so needs a window',
    );
    assert.deepEqual(
      told.searchedAsTold(['res://tests/', 'res://tests/a_test.gd', 'res://tests/deep', 'res://other']),
      [...under, 'res://tests/deep', 'res://other'],
      'a directory holding a folder left out is handed as its suites, and one named inside it as it is',
    );
  } finally {
    sweep(project);
  }
}
