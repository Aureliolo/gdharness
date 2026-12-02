import assert from 'node:assert/strict';
import {
  cpSync,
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
import { dirname, join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { scriptsAutoloaded } from '../../src/autoload-failure.js';
import {
  selfTypedExports,
  selfTypedSentence,
  WALK_BEGAN,
  WALK_ENDED,
  WALK_STOPPED_SENTENCE,
  walkStoppedPartWay,
} from '../../src/engine-leaks.js';
import { howItEnded } from '../../src/engine-run.js';
import type { LogEntry } from '../../src/game-log.js';
import {
  CRASH_HEADER,
  caseLineOf,
  foldedRepeats,
  forAnswer,
  GameLog,
  suiteOpenedBy,
} from '../../src/game-log.js';
import {
  failedCases,
  finishesASuite,
  hookFailuresPrinted,
  ignoredForTheRunner,
  ignoredLeftOut,
  ignoredYetRan,
  MalformedReportError,
  orphansPrinted,
  parseJUnit,
  suitesPrinted,
} from '../../src/junit.js';
import { exportAnswer } from '../../src/server/export.js';
import {
  autoloadNotCompiledNote,
  failedVerdict,
  foldedScriptErrors,
  notRunNote,
  repeatingScriptError,
  timedOutVerdict,
} from '../../src/server/test-answer.js';
import { spawnSyncHidden } from '../../src/spawn.js';
import {
  COMPILED_SAID,
  exitNamed,
  failedOnPushErrors,
  funcOf,
  judgeCompile,
  judgeEngine,
  readExpected,
  rowsAcross,
  secondsOf,
  withNestedErrors,
} from '../../src/suite-judge.js';
import type { SuiteTimes } from '../../src/suite-plan.js';
import { gdUnitFailsOnPushErrors } from '../../src/suite-plan.js';
import { importEnd, importFault, reportsFault, silenceWhile, startsSaid } from '../../src/suite-run.js';
import { asArray, asString, get, text } from '../support/json.js';
import { parseTextContent, textOf } from '../support/json-rpc.js';
import { cannedRun, caseLine, readRun, S_TEST } from '../support/regression/console-reports.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { writeTree } from '../support/regression/scene-trees.js';
import { withStdioServer } from '../support/regression/stdio-server.js';
import { userDataLeftBy } from '../support/regression/test-command-projects.js';
import { reservePort, ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

/** A line printed without a newline, in many small reads, costs time in proportion to its length. */
export function testALongUnfinishedLineIsHeldInLinearTime(): void {
  const log = new GameLog();
  const chunk = Buffer.from('x'.repeat(4096));
  const began = performance.now();
  for (let sent = 0; sent < 2048; sent += 1) {
    log.append('stdout', chunk);
  }
  log.append('stdout', '\n');
  const took = performance.now() - began;
  assert.equal(log.all.length, 1, 'one line');
  assert.equal(log.all[0]?.text.length, 2048 * 4096, 'whole');
  assert.ok(took < 1500, `8 MB in 4 KB reads took ${Math.round(took)} ms`);
}

/** How long [run] takes, in milliseconds. */
function timedMs(run: () => void): number {
  const began = performance.now();
  run();
  return performance.now() - began;
}

/**
 * The runner's console lines are read in time in proportion to their length, and only its own
 * statistics lines count orphans.
 */
export function testConsoleLinesOfTheTestRunnerAreReadInLinearTime(): void {
  const hookLine = (blanks: number): string[] => [
    'finalize() Report:',
    `${' '.repeat(blanks)}x`,
    "Expecting: 'true' but is 'false'\tat 'before' in res://test/hooked_test.gd:5",
  ];
  assert.deepEqual(
    orphansPrinted([
      'Run Test Suite: res://test/home_test.gd',
      'the home took in 12 orphans today',
      'Statistics: 1 test cases | 0 errors | 0 failures | 0 flaky | 0 skipped | 0 orphans | PASSED',
      'Overall Summary: 1 test cases | 0 errors | 0 failures | 0 flaky | 0 skipped | 0 orphans |',
    ]),
    { total: 0, suites: [] },
    'a line the game prints with a count and the word is not the suite statistics',
  );
  const hookBase = timedMs(() => hookFailuresPrinted(hookLine(200)));
  const hooks = hookFailuresPrinted(hookLine(4000));
  assert.deepEqual(
    hooks.map((one) => [
      one.hook,
      one.path,
      one.line,
      one.message.endsWith("Expecting: 'true' but is 'false'"),
    ]),
    [['before', 'res://test/hooked_test.gd', 5, true]],
    'a hook failure is read with a padded line above it',
  );
  const hookTook = timedMs(() => hookFailuresPrinted(hookLine(4000)));
  assert.ok(
    hookTook < 40 * hookBase + 500,
    `4000 blanks took ${Math.round(hookTook)} ms against ${Math.round(hookBase)} ms`,
  );

  const statistics = (count: string): string =>
    `Statistics: ${count} test cases | 0 errors | 0 failures | 0 flaky | 0 skipped | 0 orphans | PASSED`;
  const digits = '1'.repeat(60_000);
  const orphanBase = timedMs(() =>
    orphansPrinted(['Run Test Suite: res://t/a_test.gd', `Statistics: ${'1'.repeat(200)}`]),
  );
  const orphanTook = timedMs(() =>
    orphansPrinted(['Run Test Suite: res://t/a_test.gd', `Statistics: ${digits}`]),
  );
  assert.ok(
    orphanTook < 40 * orphanBase + 500,
    `a number of 60,000 digits took ${Math.round(orphanTook)} ms in orphansPrinted`,
  );
  const countedBase = timedMs(() => finishesASuite(statistics('1'.repeat(200))));
  const countedTook = timedMs(() => finishesASuite(digits));
  assert.ok(
    countedTook < 40 * countedBase + 500,
    `a number of 60,000 digits took ${Math.round(countedTook)} ms in finishesASuite`,
  );
  assert.equal(finishesASuite(statistics('3')), true, 'and a statistics line still ends a suite');

  const same = Array.from(
    { length: 100_000 },
    (_, index) => `gdharness orphans: res://t/a_test.gd > test_${index} left 1: Node`,
  );
  const lines = [
    'Run Test Suite: res://t/a_test.gd',
    ...same,
    'Statistics: 1 test cases | 0 errors | 0 failures | 0 flaky | 0 skipped | 2 orphans |	WARNING',
  ];
  const began = performance.now();
  const named = orphansPrinted(lines);
  const namedTook = performance.now() - began;
  assert.equal(named.suites[0]?.left.length, 100_000, 'every case that left nodes is named');
  assert.ok(namedTook < 2000, `100,000 named cases took ${Math.round(namedTook)} ms`);
}

/** A report is read whole or refused, and an ignore entry or a path is read the way gdUnit4 writes it. */
export function testAReportIsReadWholeOrRefusedAndRowsAreKnown(): void {
  const suite = (name: string, body: string, attributes = ''): string =>
    `<testsuite name="${name}" package="t"${attributes}>${body}</testsuite>`;
  const failing = (name: string): string =>
    `<testcase name="${name}"><failure message="m"><![CDATA[boom]]></failure></testcase>`;
  const nested = parseJUnit(`<testsuites>${suite('outer', suite('inner', failing('x')))}</testsuites>`);
  assert.deepEqual(
    nested.suites.map((one) => [one.name, one.cases.map((entry) => entry.name)]),
    [
      ['inner', ['x']],
      ['outer', []],
    ],
    'a suite inside a suite is read with its cases',
  );
  assert.equal(nested.failures, 1, 'and its failure is counted');
  const two = parseJUnit(`${suite('a', failing('x'))}${suite('b', failing('y'))}`);
  assert.equal(two.failures, 2, 'two root suites are both read');
  assert.throws(
    () => parseJUnit(`<testsuites>${failing('lost')}</testsuites>`),
    MalformedReportError,
    'a case outside any suite is refused',
  );
  for (const attributes of [' failures="one"', ' errors="2.5"', ' time="-1.5"', ' tests="-3"', ' time=""']) {
    assert.throws(
      () => parseJUnit(suite('s', '', attributes)),
      MalformedReportError,
      `${attributes} is refused`,
    );
  }
  assert.equal(parseJUnit(suite('s', '', ' time="0.073"')).time, 0.073, 'while a fractional time is read');

  assert.deepEqual(
    [' package=""', ' package="."'].map(
      (attributes) =>
        parseJUnit(`<testsuite name="sums_test"${attributes}/>`).suites.map((one) => one.path)[0],
    ),
    ['res://sums_test.gd', 'res://sums_test.gd'],
    'a suite at the project root has its path',
  );

  const report = parseJUnit(
    `<testsuites>${suite('ledger_test', '<testcase name="test_sum"/><testcase name="test_rate:0 (1, 2)"/><testcase name="test_rate:1 (3, 4)"/>')}</testsuites>`,
  );
  const declared = [{ path: 'res://t/ledger_test.gd', cases: ['test_rate', 'test_sum'] }];
  assert.deepEqual(
    ['test_rate', 'ledger_test:test_rate'].map((entry) => ignoredYetRan(report, [entry]).length),
    [1, 1],
    'an ignore entry naming a case that ran as rows is said to have run',
  );
  assert.deepEqual(
    ignoredLeftOut(report, ['ledger_test:test_rate'], declared),
    { leftOut: [], unmatched: [] },
    'and a spelling with the suite leaves nothing out',
  );
  assert.deepEqual(
    ignoredForTheRunner(
      ['ledger_test:test_rate:1 (a:b:3 c)', 'ledger_test:test_sum:2 (3, 4)'],
      [{ path: 'res://t/ledger_test.gd', cases: ['test_rate', 'test_sum'] }],
    ),
    ['res://t/ledger_test.gd:test_rate:1', 'res://t/ledger_test.gd:test_sum:2'],
    'a row passed back with parameters holding a colon is handed to the runner',
  );

  const emoji = '\u{1F600}'.repeat(15_000);
  const [cut] = failedCases(
    parseJUnit(
      suite('s', `<testcase name="x"><failure message="m"><![CDATA[x${emoji}]]></failure></testcase>`),
    ),
  );
  assert.ok(cut?.detail?.isWellFormed(), 'a detail cut at its limit does not end on half a character');
}

/**
 * A test run's engine entries are folded and its script errors are known apart from other errors.
 *
 * A recursion without end printed one `Stack underflow` entry per frame it unwound, two hundred
 * identical entries in one answer, before the `Stack overflow` that explained them. And the verdict
 * rests on which headline an error carried: `push_error` and the engine's own checks both print
 * `ERROR`, and only `SCRIPT ERROR` says the code under test faulted.
 */
export function testEngineEntriesFoldAndScriptErrorsAreKnown(): void {
  const log = new GameLog();
  log.append(
    'transcript',
    [
      'SCRIPT ERROR: Stack overflow. Check for infinite recursion in your script.',
      '   at: depth (res://tests/overflow_test.gd:5)',
      ...Array.from({ length: 4 }, () =>
        [
          'ERROR: Stack underflow! (Engine Bug)',
          '   at: exit_function (modules/gdscript/gdscript.h:529)',
        ].join('\n'),
      ),
      'ERROR: Stack underflow! (Engine Bug)',
      '   at: exit_function (modules/gdscript/gdscript.h:530)',
      'ERROR: an error the case means to print',
      '   at: push_error (core/variant/variant_utility.cpp:1023)',
      'USER ERROR: an error from an older engine',
      'WARNING: a warning',
      'SCRIPT ERROR: Stack overflow. Check for infinite recursion in your script.',
      '   at: depth (res://tests/overflow_test.gd:5)',
      '',
    ].join('\n'),
  );
  log.finish();

  const byScript = log.all.filter((entry) => log.raisedByScript(entry)).map((entry) => entry.index);
  assert.deepEqual(byScript, [0, 9], 'the two SCRIPT ERROR entries and nothing else');

  const folded = foldedRepeats(log.all);
  assert.deepEqual(
    folded.map((entry) => [entry.index, entry.text, entry.times]),
    [
      [0, 'Stack overflow. Check for infinite recursion in your script.', 2],
      [1, 'Stack underflow! (Engine Bug)', 4],
      [5, 'Stack underflow! (Engine Bug)', undefined],
      [6, 'an error the case means to print', undefined],
      [7, 'an error from an older engine', undefined],
      [8, 'a warning', undefined],
    ],
    `one entry per distinct one, at its first index, counted when repeated: ${JSON.stringify(folded)}`,
  );
  assert.deepEqual(folded[1]?.detail, ['at: exit_function (modules/gdscript/gdscript.h:529)']);
  assert.equal('detail' in (folded[5] ?? {}), false, 'an entry with no detail carries none');
  assert.equal(log.count('error'), 9, 'the count is of every entry, folded or not');

  // A backtrace of one frame per call down to the limit is written once per run of identical frames.
  const deep = new GameLog();
  deep.append(
    'transcript',
    [
      'SCRIPT ERROR: Stack overflow. Check for infinite recursion in your script.',
      '   at: depth (res://overflow_test.gd:4)',
      '   GDScript backtrace (most recent call first):',
      ...Array.from({ length: 1014 }, (_, frame) => `       [${frame}] depth (res://overflow_test.gd:5)`),
      '       [1014] test_runs_away (res://overflow_test.gd:9)',
      '       [1015] test_runs_away (res://overflow_test.gd:9)',
      '       [1016] depth (res://overflow_test.gd:5)',
      '',
    ].join('\n'),
  );
  deep.finish();
  assert.deepEqual(forAnswer(deep.all)[0]?.detail, [
    'at: depth (res://overflow_test.gd:4)',
    'GDScript backtrace (most recent call first):',
    '[0-1013] depth (res://overflow_test.gd:5)',
    '[1014-1015] test_runs_away (res://overflow_test.gd:9)',
    '[1016] depth (res://overflow_test.gd:5)',
  ]);

  // Functions calling one another repeat a cycle of frames: the shape of game-b's overflow, an
  // eight-function cycle after the frames it started from, ending part-way round, then its caller.
  const cycle = [
    'step_one',
    'step_two',
    'step_three',
    'step_four',
    'step_five',
    'step_six',
    'step_seven',
    'step_eight',
  ];
  const mutual = new GameLog();
  mutual.append(
    'transcript',
    [
      'SCRIPT ERROR: Stack overflow. Check for infinite recursion in your script.',
      '   GDScript backtrace (most recent call first):',
      '       [0] deepest (res://core/a.gd:1)',
      ...Array.from(
        { length: 8 * 125 + 3 },
        (_, at) => `       [${at + 1}] ${cycle[at % 8] ?? ''} (res://core/x.gd:${at % 8})`,
      ),
      '       [1004] test_steps (res://tests/steps_test.gd:30)',
      '',
    ].join('\n'),
  );
  mutual.finish();
  assert.deepEqual(forAnswer(mutual.all)[0]?.detail, [
    'GDScript backtrace (most recent call first):',
    '[0] deepest (res://core/a.gd:1)',
    '[1-1000] these 8 frames, 125 times over:',
    ...cycle.map((name, at) => `  ${name} (res://core/x.gd:${at})`),
    '[1001] step_one (res://core/x.gd:0)',
    '[1002] step_two (res://core/x.gd:1)',
    '[1003] step_three (res://core/x.gd:2)',
    '[1004] test_steps (res://tests/steps_test.gd:30)',
  ]);
  // A cycle holding one frame twice in a row is the cycle, not that frame twice and the rest apart.
  const doubled = new GameLog();
  doubled.append(
    'transcript',
    [
      'SCRIPT ERROR: Stack overflow. Check for infinite recursion in your script.',
      ...Array.from(
        { length: 30 },
        (_, at) => `   [${at}] ${['x (a:1)', 'x (a:1)', 'y (a:2)'][at % 3] ?? ''}`,
      ),
      '',
    ].join('\n'),
  );
  doubled.finish();
  assert.deepEqual(forAnswer(doubled.all)[0]?.detail, [
    '[0-29] these 3 frames, 10 times over:',
    '  x (a:1)',
    '  x (a:1)',
    '  y (a:2)',
  ]);

  // The engine writes a headline and its detail down one pipe. gdUnit4 indents its progress lines on
  // stdout, and one landing after an error on stderr is a line of its own, not that error's detail.
  const piped = new GameLog();
  piped.append('stderr', 'ERROR: Stack underflow! (Engine Bug)\n');
  piped.append('stdout', '  res://tests/overflow_test.gd > test_runs_away PASSED 87ms\n');
  piped.append('stderr', '   at: exit_function (modules/gdscript/gdscript.h:529)\n');
  piped.finish();
  assert.deepEqual(
    piped.all.map((entry) => [entry.source, entry.severity, entry.text, entry.detail]),
    [
      [
        'stderr',
        'error',
        'Stack underflow! (Engine Bug)',
        ['at: exit_function (modules/gdscript/gdscript.h:529)'],
      ],
      ['stdout', 'info', '  res://tests/overflow_test.gd > test_runs_away PASSED 87ms', []],
    ],
    JSON.stringify(piped.all),
  );

  // An error message of several lines, as Godot's exporter prints it: the lines after the headline
  // are unindented, and only the `at:` line ends the message. A message not ending in a colon takes
  // no line after it, a line after the `at:` is the run's own, and stdout never continues a message.
  const multiline = new GameLog();
  for (const said of [
    'ERROR: Cannot export project with preset "Penguin" due to configuration errors:',
    'No export template found at the expected path:',
    'C:/templates/4.7.2.stable/linux_debug.x86_64',
    '',
    '   at: _fs_changed (editor/editor_node.cpp:1401)',
    'a print after it',
    'ERROR: Project export for preset "Penguin" failed.',
    'a print after a message that announced nothing more',
  ]) {
    multiline.append('stderr', `${said}\n`);
  }
  multiline.append('stdout', 'WARNING: printed by the game:\n');
  multiline.append('stdout', 'the game goes on\n');
  multiline.finish();
  assert.deepEqual(
    multiline.all.map((entry) => [entry.source, entry.severity, entry.text, entry.detail]),
    [
      [
        'stderr',
        'error',
        'Cannot export project with preset "Penguin" due to configuration errors:',
        [
          'No export template found at the expected path:',
          'C:/templates/4.7.2.stable/linux_debug.x86_64',
          'at: _fs_changed (editor/editor_node.cpp:1401)',
        ],
      ],
      ['stderr', 'info', 'a print after it', []],
      ['stderr', 'error', 'Project export for preset "Penguin" failed.', []],
      ['stderr', 'info', 'a print after a message that announced nothing more', []],
      ['stdout', 'warning', 'printed by the game:', []],
      ['stdout', 'info', 'the game goes on', []],
    ],
    JSON.stringify(multiline.all),
  );

  // Every answer listing a run's entries folds them before its limit, so the limit and the count of
  // what it left out are of distinct entries: a per-frame warning does not push the rest out. Warnings
  // rather than errors, so the export below is judged exported and answers with its entries.
  const busy = new GameLog();
  busy.append(
    'transcript',
    [
      'WARNING: the first thing printed',
      'WARNING: the second thing printed',
      ...Array.from({ length: 300 }, () => 'WARNING: a per-frame warning'),
      'WARNING: the last thing printed',
      '',
    ].join('\n'),
  );
  busy.finish();
  const newest = busy.selectFolded({ severity: 'warning', sinceLastCall: false, limit: 3 });
  assert.deepEqual(
    newest.entries.map((entry) => [entry.text, entry.times]),
    [
      ['the second thing printed', undefined],
      ['a per-frame warning', 300],
      ['the last thing printed', undefined],
    ],
    JSON.stringify(newest),
  );
  assert.equal(newest.omitted, 1, 'one distinct entry left out, not three hundred');
  const exported = parseTextContent({
    result: exportAnswer(
      { log: busy, exitCode: 0, exitSignal: null, failure: null },
      { preset: 'Linux', outputPath: 'builds/game.x86_64', debug: false },
      null,
      5,
    ),
  });
  assert.deepEqual(
    asArray(get(exported, 'entries')).map((entry) => [get(entry, 'text'), get(entry, 'times')]),
    [
      ['the first thing printed', undefined],
      ['the second thing printed', undefined],
      ['a per-frame warning', 300],
      ['the last thing printed', undefined],
    ],
    `an export's answer folds them too: ${JSON.stringify(exported)}`,
  );
  assert.equal(get(exported, 'warnings'), 303, 'and counts every one');
}

/**
 * A test run in a project with neither tests nor gdUnit4 says both, and so does one whose gdUnit4
 * predates 6.0, with the upgrade where the other has the install.
 *
 * Found by driving the tools through a model: the answer named the missing folder alone, so writing
 * tests there would have met a second refusal for the runner. The case with gdUnit4 installed and
 * the folder missing, which must not name the runner, is held by the engine-backed test run case.
 */
export async function testATestRunWithNothingToRunNamesTheRunnerToo(): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-no-runner-'));
  writeFileSync(join(project, 'project.godot'), '; Engine configuration file.\nconfig_version=5\n');
  const server = new ServerProcess({ env: { GDHARNESS_BRIDGE_PORT: String(await reservePort()) } });
  try {
    await server.initialize('regression-test');
    const answer = await server.request('tools/call', {
      name: 'project_test',
      arguments: { projectPath: project },
    });
    const said = textOf(answer) ?? '';
    assert.match(
      said,
      /^No tests ran: nothing at res:\/\/tests and res:\/\/test, and gdUnit4 is not installed in this project: no addons\/gdUnit4\/plugin\.cfg\..* Install gdUnit4 under addons\/gdUnit4, from https:\/\/github\.com\/godot-gdunit-labs\/gdUnit4\./,
      said,
    );
    const content = get(answer, 'result', 'content');
    const json: unknown = JSON.parse(String(get(asArray(content, 'content')[1], 'text')));
    assert.deepEqual(
      [get(json, 'passed'), get(json, 'tests'), get(json, 'gdUnit4Installed')],
      [false, 0, false],
      JSON.stringify(json),
    );

    // A gdUnit4 from before 6.0 has no GdUnitTestCIRunner for the shipped runner to extend.
    mkdirSync(join(project, 'addons', 'gdUnit4', 'bin'), { recursive: true });
    writeFileSync(
      join(project, 'addons', 'gdUnit4', 'plugin.cfg'),
      '[plugin]\nname="gdUnit4"\nversion="5.1.0"\n',
    );
    writeFileSync(join(project, 'addons', 'gdUnit4', 'bin', 'GdUnitCmdTool.gd'), 'extends SceneTree\n');
    const older =
      /gdUnit4 in this project is older than 6\.0, which the shipped runner needs: no addons\/gdUnit4\/src\/core\/runners\/GdUnitTestCIRunner\.gd\./;
    const nothingAndOld = await server.request('tools/call', {
      name: 'project_test',
      arguments: { projectPath: project },
    });
    const saidOld = textOf(nothingAndOld) ?? '';
    assert.match(saidOld, /^No tests ran: nothing at res:\/\/tests and res:\/\/test, and /, saidOld);
    assert.match(saidOld, older, saidOld);
    const oldJson: unknown = JSON.parse(
      String(get(asArray(get(nothingAndOld, 'result', 'content'), 'content')[1], 'text')),
    );
    assert.equal(
      get(oldJson, 'gdUnit4Installed'),
      undefined,
      `installed, though too old: ${JSON.stringify(oldJson)}`,
    );

    mkdirSync(join(project, 'test'));
    writeFileSync(join(project, 'test', 'a_test.gd'), 'extends GdUnitTestSuite\n');
    const old = await server.request('tools/call', {
      name: 'project_test',
      arguments: { projectPath: project },
    });
    const refused = textOf(old) ?? '';
    assert.match(refused, older, refused);
    assert.match(refused, /Update gdUnit4 under addons\/gdUnit4/, refused);
  } finally {
    await server.stop();
    sweep(project);
  }
}

/**
 * With GDHARNESS_SUITE_FILES_ONLY set, project_test refuses a directory, the default included, and
 * runs a named suite file or case. The refusal names the suite files under the directory, scripts
 * with no case left out. With no gdUnit4 installed, a run that gets past the refusal meets the
 * runner's instead, which is also what a directory meets with the variable unset.
 */
export async function testASuiteFilesOnlyServerRefusesADirectory(): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-files-only-'));
  writeFileSync(join(project, 'project.godot'), '; Engine configuration file.\nconfig_version=5\n');
  const suite = 'extends GdUnitTestSuite\n\n\nfunc test_one() -> void:\n\tpass\n';
  mkdirSync(join(project, 'tests', 'unit'), { recursive: true });
  writeFileSync(join(project, 'tests', 'a_test.gd'), suite);
  writeFileSync(join(project, 'tests', 'unit', 'b_test.gd'), suite);
  writeFileSync(
    join(project, 'tests', 'helper.gd'),
    'extends RefCounted\n\n\nfunc one() -> int:\n\treturn 1\n',
  );
  mkdirSync(join(project, 'tools'));
  writeFileSync(join(project, 'tools', 'helper.gd'), 'extends RefCounted\n');
  mkdirSync(join(project, 'many'));
  for (let index = 10; index < 32; index += 1) {
    writeFileSync(join(project, 'many', `s${index}_test.gd`), suite);
  }
  const filesOnly = new ServerProcess({
    env: { GDHARNESS_BRIDGE_PORT: String(await reservePort()), GDHARNESS_SUITE_FILES_ONLY: '1' },
  });
  const plain = new ServerProcess({ env: { GDHARNESS_BRIDGE_PORT: String(await reservePort()) } });
  try {
    await filesOnly.initialize('regression-test');
    await plain.initialize('regression-test');
    const said = async (server: ServerProcess, path?: unknown): Promise<string> =>
      textOf(
        await server.request('tools/call', {
          name: 'project_test',
          arguments: { projectPath: project, ...(path === undefined ? {} : { path }) },
        }),
      ) ?? '';
    const refusal =
      /^Refused a run of res:\/\/tests: GDHARNESS_SUITE_FILES_ONLY is set, so only named suite files run\. Name one of the suite files there: res:\/\/tests\/a_test\.gd, res:\/\/tests\/unit\/b_test\.gd\.$/;
    const many = Array.from({ length: 20 }, (_, at) => `res://many/s${at + 10}_test.gd`).join(', ');
    for (const [path, expected] of [
      [
        'res://tools',
        'Refused a run of res://tools: GDHARNESS_SUITE_FILES_ONLY is set, so only named suite files run. It holds no suite file.',
      ],
      [
        ['res://tools', 'res://many'],
        `Refused a run of res://tools and res://many: GDHARNESS_SUITE_FILES_ONLY is set, so only named suite files run. Name one of the suite files there: ${many} and 2 more.`,
      ],
    ] as const) {
      assert.equal(await said(filesOnly, path), expected);
    }
    const noRunner = /^gdUnit4 is not installed in this project/;
    for (const path of [undefined, 'res://tests', 'tests/', ['res://tests/a_test.gd', 'res://tests']]) {
      const refused = await said(filesOnly, path);
      assert.match(refused, refusal, `${JSON.stringify(path)}: ${refused}`);
      const ran = await said(plain, path);
      assert.match(ran, noRunner, `unset, ${JSON.stringify(path)}: ${ran}`);
    }
    for (const path of ['res://tests/a_test.gd', 'res://tests/a_test.gd:test_one']) {
      const answer = await said(filesOnly, path);
      assert.match(answer, noRunner, `${path}: ${answer}`);
    }
  } finally {
    await filesOnly.stop();
    await plain.stop();
    sweep(project);
  }
}

/**
 * Cases a run counted and never ran are put down to failFast only when failFast was set: a run
 * without it was told to leave it out, which it already had.
 */
export function testNotRunIsPutDownToFailFastOnlyWhenSet(): void {
  assert.equal(notRunNote(0, true), undefined);
  assert.match(
    notRunNote(3, true) ?? '',
    /stopped at the first failure.*3 cases never ran.*Leave failFast out/,
  );
  const without = notRunNote(1, false) ?? '';
  assert.match(
    without,
    /^1 case counted in its suite never ran.*failFast was not set, so it was not that/,
    without,
  );
  assert.doesNotMatch(without, /Leave failFast out/, without);
}

/**
 * A run gdUnit4 exits 100 for is named for what its report counts. gdUnit4 gives the one code to a
 * failed assertion and to a case a script error ended, and a run of only the second was called one
 * of failures beside failures 0. A failed before() or after() is named apart from the cases, since
 * the counts beside the verdict leave it out and a suite whose only fault was its before() was
 * called one of failures beside failures 0 too. No report reads as before.
 */
export function testAFailedRunIsNamedForWhatFailed(): void {
  const counts = (failures: number, errors: number, hookFailures = 0, hookErrors = 0) => ({
    failures,
    errors,
    hookFailures,
    hookErrors,
  });
  assert.deepEqual(
    [
      failedVerdict(counts(2, 0)),
      failedVerdict(counts(0, 1)),
      failedVerdict(counts(1, 1)),
      failedVerdict(counts(0, 0, 1, 0)),
      failedVerdict(counts(0, 0, 0, 1)),
      failedVerdict(counts(0, 1, 1, 0)),
      failedVerdict(counts(1, 1, 0, 1)),
      failedVerdict(null),
    ],
    [
      'failures',
      'errors',
      'failures and errors',
      'failed hooks',
      'failed hooks',
      'errors and failed hooks',
      'failures, errors and failed hooks',
      'failures',
    ],
  );
}

/**
 * A test run the timeout ends is called hung only when it had stopped printing.
 *
 * Hung sends a reader looking for a deadlock in the last suite named, and a run printing a passing
 * case every few milliseconds up to the kill came back as hung: sixty cases reported PASSED in the
 * entries of an answer that said it had stopped. The rule is rendered at both sides of its line
 * first, then held against real runs: a suite that prints steadily past the limit, one that goes
 * quiet in its first case, and one repeating a script error in a loop, which had printed up to the
 * kill and was told to wait longer.
 */
export async function testATestRunCutShortIsNamedForWhatItWasDoing(): Promise<void> {
  const running = timedOutVerdict(25_000, 40);
  assert.equal(running.hung, false, JSON.stringify(running));
  assert.match(
    running.verdict,
    /^timed out after 25000 ms while still running: it last printed 40 ms before/,
  );
  assert.match(running.verdict, /longer timeoutMs or a narrower path/);
  assert.equal(timedOutVerdict(25_000, 12_499).hung, false, 'just under half the timeout is still running');
  const stopped = timedOutVerdict(25_000, 12_500);
  assert.equal(stopped.hung, true, 'half the timeout silent is hung');
  assert.match(
    stopped.verdict,
    /^hung: killed after 25000 ms, having printed nothing for the last 12500 ms$/,
  );
  assert.equal(
    timedOutVerdict(600_000, 29_999).hung,
    false,
    'a long timeout waits thirty seconds of silence',
  );
  assert.equal(timedOutVerdict(600_000, 30_000).hung, true);
  // Killed before the engine printed anything, under a limit an engine may not start in, it was
  // perhaps still starting. Given thirty seconds and still saying nothing, it had stopped.
  const unstarted = timedOutVerdict(1, 3, null, false);
  assert.deepEqual(
    unstarted,
    {
      verdict:
        'timed out after 1 ms before the engine printed anything, so it may still have been starting: timeoutMs counts milliseconds, and the default is 600000',
      hung: false,
    },
    JSON.stringify(unstarted),
  );
  assert.equal(timedOutVerdict(30_000, 30_000, null, false).hung, true, 'silent at the boundary is hung');
  assert.equal(timedOutVerdict(29_999, 29_999, null, false).hung, false, 'and just under it may be starting');

  // A run repeating one script error to the kill is named for it, whatever else it printed before.
  const log = new GameLog();
  log.append('stdout', 'Run Test Suite: res://looping/looping_test.gd\n');
  const failing = (times: number, at: string): string =>
    Array.from(
      { length: times },
      () => `SCRIPT ERROR: Cannot call method 'get_class' on a null value.\n   at: ${at}\n`,
    ).join('');
  log.append('stderr', failing(99, '_fails (res://looping/looping_test.gd:6)'));
  const repeatedAt = (): ReturnType<typeof repeatingScriptError> =>
    repeatingScriptError(log.all, (entry) => log.raisedByScript(entry));
  assert.equal(repeatedAt(), null, 'ninety-nine repeats are not yet a loop');
  log.append('stderr', failing(1, '_fails (res://looping/looping_test.gd:6)'));
  assert.deepEqual(repeatedAt(), {
    text: "Cannot call method 'get_class' on a null value.",
    where: '_fails (res://looping/looping_test.gd:6)',
    times: 100,
  });
  // The kill landing partway through one more copy, which arrives without its `at` line.
  const cut = new GameLog();
  cut.append('stderr', failing(100, '_fails (res://looping/looping_test.gd:6)'));
  cut.append('stderr', "SCRIPT ERROR: Cannot call method 'get_class' on a null value.\n");
  assert.equal(cut.all.at(-1)?.detail.length, 0, 'the last copy arrives with nothing under it');
  assert.deepEqual(
    repeatingScriptError(cut.all, (entry) => cut.raisedByScript(entry)),
    {
      text: "Cannot call method 'get_class' on a null value.",
      where: '_fails (res://looping/looping_test.gd:6)',
      times: 100,
    },
  );
  const looping = timedOutVerdict(25_000, 3, repeatedAt());
  assert.equal(looping.hung, false, JSON.stringify(looping));
  assert.equal(
    looping.verdict,
    "timed out after 25000 ms repeating one script error, printed 100 times: Cannot call method 'get_class' on a null value. (_fails (res://looping/looping_test.gd:6)). A line that fails on every pass of a loop does this, and a longer timeoutMs would not end it",
  );
  log.append('stderr', failing(1, '_fails (res://looping/looping_test.gd:9)'));
  assert.equal(repeatedAt(), null, 'the same error raised somewhere else is not the loop repeating');
  log.append('stderr', failing(1, '_fails (res://looping/looping_test.gd:6)'));
  log.append('stdout', '  test_next PASSED 4ms\n');
  assert.equal(repeatedAt(), null, 'a run that printed something else after its errors had moved on');

  const godotPath = resolveGodotPath();
  const gdunit = process.env['GDUNIT4_PATH'];
  if (!godotPath || !gdunit || !existsSync(join(gdunit, 'bin', 'GdUnitCmdTool.gd'))) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH or GDUNIT4_PATH names nothing usable.');
    }
    console.log('test timeout regression skipped (Godot or gdUnit4 not found)');
    return;
  }
  const projectDir = mkdtempSync(join(tmpdir(), 'gdharness-cut-short-'));
  const began = Date.now();
  try {
    writeFileSync(
      join(projectDir, 'project.godot'),
      '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="CutShort"\n',
    );
    cpSync(gdunit, join(projectDir, 'addons', 'gdUnit4'), { recursive: true });
    mkdirSync(join(projectDir, 'steady'));
    // Four hundred cases of a twentieth of a second, twenty seconds in all, each printed as it goes.
    writeFileSync(
      join(projectDir, 'steady', 'steady_test.gd'),
      [
        'extends GdUnitTestSuite',
        ...Array.from({ length: 400 }, (_, index) =>
          [
            '',
            '',
            `func test_case_${index}() -> void:`,
            '\tawait get_tree().create_timer(0.05).timeout',
            '\tassert_bool(true).is_true()',
          ].join('\n'),
        ),
        '',
      ].join('\n'),
    );
    mkdirSync(join(projectDir, 'stuck'));
    writeFileSync(
      join(projectDir, 'stuck', 'stuck_test.gd'),
      [
        'extends GdUnitTestSuite',
        '',
        '',
        'func test_waits_on_nothing() -> void:',
        '\tawait get_tree().create_timer(600).timeout',
        '\tassert_bool(true).is_true()',
        '',
      ].join('\n'),
    );
    // A case waiting in a loop for a call that fails on every pass, which is what game-b's stepped
    // suite did against a class that had not compiled.
    mkdirSync(join(projectDir, 'quick'));
    writeFileSync(
      join(projectDir, 'quick', 'quick_test.gd'),
      'extends GdUnitTestSuite\n\n\nfunc test_passes() -> void:\n\tassert_bool(true).is_true()\n',
    );
    mkdirSync(join(projectDir, 'looping'));
    writeFileSync(
      join(projectDir, 'looping', 'looping_test.gd'),
      [
        'extends GdUnitTestSuite',
        '',
        '',
        'func _fails() -> bool:',
        '\tvar nothing: Object = null',
        '\treturn nothing.get_class() == ""',
        '',
        '',
        'func test_waits_for_a_call_that_fails() -> void:',
        '\tvar done: bool = false',
        '\twhile not done:',
        '\t\tOS.delay_msec(5)',
        '\t\tdone = _fails()',
        '\tassert_bool(done).is_true()',
        '',
      ].join('\n'),
    );
    await withStdioServer(async (_call, request) => {
      const run = async (path: string, timeoutMs = 12_000): Promise<unknown> => {
        const response = await request(
          'tools/call',
          {
            name: 'project_test',
            arguments: { projectPath: projectDir, path, timeoutMs, printed: 'passed' },
          },
          ENGINE_CALL_TIMEOUT_MS,
        );
        // The answer is a sentence and then the JSON when a report was written, or the JSON alone.
        const blocks = asArray(get(response, 'result', 'content')).map((block) => String(get(block, 'text')));
        const json = blocks.find((block) => block.trimStart().startsWith('{')) ?? '{}';
        return JSON.parse(json) as unknown;
      };
      // A run that wrote its report says how long the whole call took beside gdUnit4's own seconds.
      const quick = await run('res://quick');
      assert.equal(get(quick, 'passed'), true, JSON.stringify(quick));
      assert.equal(
        get(quick, 'engineLog'),
        undefined,
        `a run that passed names no log: ${JSON.stringify(quick)}`,
      );
      const quickTook = Number(get(quick, 'tookMs'));
      // gdUnit4 is copied in unimported, so the first run imports its pictures, which the limit
      // does not cover and importTookMs counts.
      const quickImport = Number(get(quick, 'importTookMs') ?? 0);
      assert.ok(
        quickTook > 0 &&
          quickImport >= 0 &&
          quickImport < quickTook &&
          quickTook - quickImport < 12_000 &&
          quickTook > Number(get(quick, 'time')) * 1000,
        `tookMs covers the whole call and so more than the cases' own time, and the run without its import stays under its limit: ${JSON.stringify(quick)}`,
      );
      // And says which step the time went to: the parts add up to the whole, the import step holds
      // the import, and the engine step holds the cases' own time.
      const by = (answer: unknown, step: string): number => Number(get(answer, 'tookMsBy', step));
      assert.ok(
        ['classes', 'import', 'engine'].every((step) => by(quick, step) >= 0) &&
          by(quick, 'classes') + by(quick, 'import') + by(quick, 'engine') === quickTook &&
          by(quick, 'import') >= quickImport &&
          by(quick, 'engine') > Number(get(quick, 'time')) * 1000,
        `tookMsBy splits tookMs into its steps: ${JSON.stringify(quick)}`,
      );
      // Within the engine step, what it spent before its first suite, the suites' compile part of it.
      assert.ok(
        by(quick, 'engineStart') > 0 &&
          by(quick, 'engineCompile') >= 0 &&
          by(quick, 'engineCompile') <= by(quick, 'engineStart') &&
          by(quick, 'engineStart') < by(quick, 'engine'),
        `tookMsBy names the engine's start within its step: ${JSON.stringify(quick)}`,
      );
      const steady = await run('res://steady');
      assert.equal(
        get(steady, 'hung'),
        false,
        `a run printing up to the kill is not hung: ${JSON.stringify(steady)}`,
      );
      assert.equal(get(steady, 'timedOut'), true, JSON.stringify(steady));
      assert.ok(
        Number(get(steady, 'tookMs')) >= 12_000 && by(steady, 'engine') >= 12_000,
        `a run killed at its limit took at least the limit, in its engine step: ${JSON.stringify(steady)}`,
      );
      assert.match(
        String(get(steady, 'verdict')),
        /^timed out after 12000 ms while still running/,
        JSON.stringify(steady),
      );
      // A run killed before its report asked for its lines as well: the answer without a report
      // carries them too, each holding the words asked for.
      const passedLines =
        get(steady, 'printed') === undefined ? [] : asArray(get(steady, 'printed')).map(text);
      assert.ok(
        passedLines.length > 10 && passedLines.every((line) => /passed/i.test(line)),
        `a run cut off before its report answers with the lines asked for: ${JSON.stringify(passedLines.slice(0, 3))}`,
      );
      // A limit no engine starts in kills the run before it prints a line, which is not a hang.
      const unstartedRun = await run('res://steady', 1);
      assert.deepEqual(
        [get(unstartedRun, 'timedOut'), get(unstartedRun, 'hung')],
        [true, false],
        JSON.stringify(unstartedRun),
      );
      assert.match(
        String(get(unstartedRun, 'verdict')),
        /^timed out after 1 ms before the engine printed anything, so it may still have been starting: timeoutMs counts milliseconds/,
        JSON.stringify(unstartedRun),
      );
      const stuck = await run('res://stuck');
      assert.equal(get(stuck, 'hung'), true, `a run silent at the kill is hung: ${JSON.stringify(stuck)}`);
      assert.match(
        String(get(stuck, 'verdict')),
        /^hung: killed after 12000 ms, having printed nothing/,
        JSON.stringify(stuck),
      );
      // A run that did not pass keeps its engine log, which holds what a crash printed, and names it.
      const keptLog = String(get(stuck, 'engineLog'));
      assert.ok(
        keptLog !== 'undefined' && existsSync(keptLog),
        `a run that did not pass names a log that is still there: ${JSON.stringify(stuck)}`,
      );
      rmSync(dirname(keptLog), { recursive: true, force: true });
      const loop = await run('res://looping');
      assert.equal(get(loop, 'hung'), false, JSON.stringify(loop));
      assert.equal(get(loop, 'timedOut'), true, JSON.stringify(loop));
      assert.match(
        String(get(loop, 'verdict')),
        /^timed out after 12000 ms repeating one script error, printed \d+ times: .*'get_class'.* \(_fails \(res:\/\/looping\/looping_test\.gd:6\)\)\. A line that fails on every pass of a loop does this, and a longer timeoutMs would not end it$/,
        JSON.stringify(loop),
      );
      // All the runs were killed, which is when an engine still holds its log as the removal comes.
      assert.deepEqual(
        await userDataLeftBy('CutShort', began),
        [],
        'a run cut short leaves no user data directory behind',
      );
    });
  } finally {
    sweep(projectDir);
  }
}

/**
 * A test run whose autoload did not compile is stopped and named for the script that did not.
 *
 * Reported from game-b as #1153: a parse error in a class an autoload depends on left every
 * suite running without it, a case looping on a call into it printed the same script error for
 * the whole timeout, and the answer said the run was still running and wanted a longer timeoutMs.
 * The suite here passes steadily for twenty seconds, longer than the limit, so an answer without
 * timedOut is one the stop gave. The autoload is a scene, whose script is read off it, and the
 * notes no run reaches are rendered first.
 */
export async function testATestRunWhoseAutoloadDidNotCompileStops(): Promise<void> {
  const errors = foldedScriptErrors([
    {
      path: 'res://boot/guard.gd',
      line: null,
      message: 'Compile Error: Failed to compile depended scripts.',
    },
  ]);
  const unread = autoloadNotCompiledNote({ name: 'Guard', path: 'res://boot/guard.gd' }, errors, false);
  assert.match(
    unread,
    /^No result counts: the autoload Guard \(res:\/\/boot\/guard\.gd\) did not compile\. One script failed only through it, listed under failedThroughDependency\. Every suite runs with the autoloads/,
    unread,
  );
  assert.match(unread, /The run ended before that was read, and what its suites said is set aside\./, unread);
  const two = autoloadNotCompiledNote(
    { name: 'Guard', path: 'res://boot/guard.gd' },
    foldedScriptErrors([
      {
        path: 'res://core/broken.gd',
        line: 5,
        message: 'Parse Error: Identifier "nowhere" not declared in the current scope',
      },
      { path: 'res://core/other.gd', line: 2, message: 'Parse Error: Unexpected "Indent" in class body.' },
    ]),
    true,
  );
  assert.match(
    two,
    /did not compile, and the first error the engine raised compiling was at res:\/\/core\/broken\.gd:5: Parse Error: Identifier "nowhere" not declared in the current scope\. One more error is under scriptErrors\. Every suite/,
    two,
  );

  // A script autoload by its own path and a scene by the scripts it names, with or without the star
  // that makes it a global, since the engine loads both. A scene that is not there names nothing.
  const named = mkdtempSync(join(tmpdir(), 'gdharness-autoloads-named-'));
  try {
    writeFileSync(
      join(named, 'project.godot'),
      'config_version=5\n\n[autoload]\n\nGuard="*res://boot/guard.gd"\nHud="res://ui/hud.tscn"\nGone="*res://ui/gone.tscn"\n',
    );
    mkdirSync(join(named, 'ui'));
    writeFileSync(
      join(named, 'ui', 'hud.tscn'),
      '[gd_scene load_steps=3 format=3]\n\n[ext_resource type="Script" uid="uid://b1" path="res://ui/hud.gd" id="1"]\n' +
        '[ext_resource type="Texture2D" path="res://ui/hud.png" id="2"]\n',
    );
    assert.deepEqual(
      [...scriptsAutoloaded(named)],
      [
        ['res://boot/guard.gd', 'Guard'],
        ['res://ui/hud.gd', 'Hud'],
      ],
    );
  } finally {
    sweep(named);
  }

  const godotPath = resolveGodotPath();
  const gdunit = process.env['GDUNIT4_PATH'];
  if (!godotPath || !gdunit || !existsSync(join(gdunit, 'bin', 'GdUnitCmdTool.gd'))) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH or GDUNIT4_PATH names nothing usable.');
    }
    console.log('autoload compile regression skipped (Godot or gdUnit4 not found)');
    return;
  }
  const projectDir = mkdtempSync(join(tmpdir(), 'gdharness-autoload-broken-'));
  try {
    writeFileSync(
      join(projectDir, 'project.godot'),
      '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="AutoloadBroken"\n\n' +
        '[autoload]\n\nGuard="*res://boot/guard.tscn"\n',
    );
    cpSync(gdunit, join(projectDir, 'addons', 'gdUnit4'), { recursive: true });
    mkdirSync(join(projectDir, 'core'));
    writeFileSync(
      join(projectDir, 'core', 'broken.gd'),
      'class_name Broken\nextends RefCounted\n\n\nfunc step() -> bool:\n\treturn nowhere\n',
    );
    mkdirSync(join(projectDir, 'boot'));
    writeFileSync(
      join(projectDir, 'boot', 'guard.gd'),
      'extends Node\n\nvar broken: Broken = Broken.new()\n',
    );
    writeFileSync(
      join(projectDir, 'boot', 'guard.tscn'),
      '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://boot/guard.gd" id="1"]\n\n' +
        '[node name="Guard" type="Node"]\nscript = ExtResource("1")\n',
    );
    mkdirSync(join(projectDir, 'steady'));
    writeFileSync(
      join(projectDir, 'steady', 'steady_test.gd'),
      [
        'extends GdUnitTestSuite',
        ...Array.from({ length: 400 }, (_, index) =>
          [
            '',
            '',
            `func test_case_${index}() -> void:`,
            '\tawait get_tree().create_timer(0.05).timeout',
            '\tassert_bool(true).is_true()',
          ].join('\n'),
        ),
        '',
      ].join('\n'),
    );
    await withStdioServer(async (_call, request) => {
      const ran = async (): Promise<{ answer: unknown; blocks: string[]; shown: string }> => {
        const response = await request(
          'tools/call',
          {
            name: 'project_test',
            arguments: { projectPath: projectDir, path: 'res://steady', timeoutMs: 12_000 },
          },
          ENGINE_CALL_TIMEOUT_MS,
        );
        const said = asArray(get(response, 'result', 'content')).map((block) => String(get(block, 'text')));
        return {
          answer: JSON.parse(said.find((one) => one.trimStart().startsWith('{')) ?? '{}') as unknown,
          blocks: said,
          shown: said.join('\n'),
        };
      };
      const { answer, blocks, shown } = await ran();
      assert.equal(get(answer, 'timedOut'), undefined, `stopped before its timeout: ${shown}`);
      const took = Number(get(answer, 'tookMs'));
      // The import that comes first is outside the limit, and importTookMs says how much of the
      // call it was.
      const imported = Number(get(answer, 'importTookMs') ?? 0);
      assert.ok(
        took > 0 && imported >= 0 && imported < took && took - imported < 12_000,
        `tookMs is the whole call, and without its import under the limit it stopped short of: ${shown}`,
      );
      assert.equal(get(answer, 'passed'), false, shown);
      assert.equal(
        get(answer, 'verdict'),
        'the autoload Guard (res://boot/guard.gd) did not compile, so no result counts',
        shown,
      );
      assert.deepEqual(
        asArray(get(answer, 'scriptErrors')).map((one) => [get(one, 'path'), get(one, 'line')]),
        [['res://core/broken.gd', 6]],
        shown,
      );
      assert.deepEqual(get(answer, 'failedThroughDependency'), ['res://boot/guard.gd'], shown);
      assert.match(
        blocks[0] ?? '',
        /^No result counts: the autoload Guard \(res:\/\/boot\/guard\.gd\) did not compile, and the first error the engine raised compiling was at res:\/\/core\/broken\.gd:6: .*nowhere.* The run was stopped as soon as the engine said so rather than left to its timeout\./,
        shown,
      );

      // The autoload's own script with the error, which the engine reports as a parse error rather
      // than as a compilation that failed through a dependency.
      writeFileSync(
        join(projectDir, 'boot', 'guard.gd'),
        'extends Node\n\n\nfunc greet() -> String:\n\treturn elsewhere\n',
      );
      const own = await ran();
      assert.equal(get(own.answer, 'timedOut'), undefined, `stopped before its timeout: ${own.shown}`);
      assert.equal(
        get(own.answer, 'verdict'),
        'the autoload Guard (res://boot/guard.gd) did not compile, so no result counts',
        own.shown,
      );
      assert.deepEqual(
        asArray(get(own.answer, 'scriptErrors')).map((one) => [get(one, 'path'), get(one, 'line')]),
        [['res://boot/guard.gd', 5]],
        own.shown,
      );
    });
  } finally {
    sweep(projectDir);
  }
}

/**
 * A test run's engine flags are judged before anything starts: an engine flag off the list, and a
 * movie, which a test run being headless can never write, are refused with no engine or gdUnit4 to
 * hand, so a wrong call costs no class rebuild.
 */
export async function testATestRunsFlagsAreJudgedFirst(): Promise<void> {
  const projectPath = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-test-run-flags-'));
  const movies = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-test-run-movie-'));
  try {
    writeFileSync(join(projectPath, 'project.godot'), 'config_version=5\n');
    mkdirSync(join(projectPath, 'test'));
    await withStdioServer(
      async (call) => {
        const offList = await call('project_test', { projectPath, engineArgs: ['--script', 'res://x.gd'] });
        assert.match(offList, /--script is not one of the engine flags engineArgs takes/, offList);
        const movie = await call('project_test', {
          projectPath,
          engineArgs: ['--write-movie', join(movies, 'suite.avi')],
        });
        assert.match(movie, /--write-movie needs a run that draws, and this one is headless/, movie);
        const quiet = await call('project_test', { projectPath, engineArgs: ['--quiet'] });
        assert.match(quiet, /--quiet stops the engine printing the lines this run is judged by/, quiet);
        // And past those, the same call reaches the check that comes next, so the refusals above
        // were the flags' and not a project that could not be tested at all.
        const verbose = await call('project_test', { projectPath, engineArgs: ['--verbose'] });
        assert.match(verbose, /gdUnit4 is not installed in this project/, verbose);
      },
      { GODOT_PATH: join(tmpdir(), 'gdharness-no-such-godot') },
    );
  } finally {
    sweep(projectPath);
    sweep(movies);
  }
}

/**
 * A test run can be handed engine flags, and an ignore entry that left nothing out says so.
 *
 * Issue #1065: a gdUnit4 run ended with the engine's "ObjectDB instances were leaked at exit (run
 * with `--verbose` for details)", project_test refused engineArgs, and the leak took a bisection by
 * hand to find. The same report: `ignore` given test function names ran nine cases of nine, since
 * gdUnit4 leaves a case out only as suite_name:test_name. The form the answer gives back is then
 * used, so the remedy is shown to work rather than read. A probe then named one failing row of a
 * parameterised case as it was reported: every row of the case was left out, none was listed, and
 * the entry was answered as matching nothing.
 */
export async function testATestRunNamesItsLeaksAndItsUnusedIgnores(): Promise<void> {
  const godotPath = resolveGodotPath();
  const gdunit = process.env['GDUNIT4_PATH'];
  if (!godotPath || !gdunit || !existsSync(join(gdunit, 'bin', 'GdUnitCmdTool.gd'))) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH or GDUNIT4_PATH names nothing usable.');
    }
    console.log('test run flags regression skipped (Godot or gdUnit4 not found)');
    return;
  }
  const projectDir = mkdtempSync(join(tmpdir(), 'gdharness-test-flags-'));
  try {
    writeFileSync(
      join(projectDir, 'project.godot'),
      '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="TestFlags"\n',
    );
    cpSync(gdunit, join(projectDir, 'addons', 'gdUnit4'), { recursive: true });
    mkdirSync(join(projectDir, 'leaky'));
    writeFileSync(
      join(projectDir, 'leaky', 'leaky_test.gd'),
      [
        'extends GdUnitTestSuite',
        '',
        '',
        'func test_keeps_one() -> void:',
        '\tvar kept: Object = Object.new()',
        '\tassert_object(kept).is_not_null()',
        '',
        '',
        'func test_other() -> void:',
        '\tassert_bool(true).is_true()',
        '',
      ].join('\n'),
    );
    mkdirSync(join(projectDir, 'rows'));
    writeFileSync(
      join(projectDir, 'rows', 'rows_test.gd'),
      [
        'extends GdUnitTestSuite',
        '',
        '',
        'func test_rows(value: int, test_parameters := [[1], [2], [3]]) -> void:',
        '\tassert_int(value).is_less(3)',
        '',
      ].join('\n'),
    );
    await withStdioServer(async (_call, request) => {
      const run = async (asked: Record<string, unknown>): Promise<unknown> => {
        const response = await request(
          'tools/call',
          { name: 'project_test', arguments: { projectPath: projectDir, path: 'res://leaky', ...asked } },
          ENGINE_CALL_TIMEOUT_MS,
        );
        const blocks = asArray(get(response, 'result', 'content')).map((block) => String(get(block, 'text')));
        return JSON.parse(blocks.find((one) => one.trimStart().startsWith('{')) ?? '{}') as unknown;
      };
      const printed = (answer: unknown): string =>
        asArray(get(answer, 'engineEntries'))
          .map((entry) => text(get(entry, 'text')))
          .join('\n');

      const plain = await run({});
      assert.equal(get(plain, 'tests'), 2, JSON.stringify(plain));
      assert.match(
        printed(plain),
        /ObjectDB instances? (?:was|were) leaked/,
        `the leak is reported: ${JSON.stringify(plain)}`,
      );
      assert.doesNotMatch(printed(plain), /Leaked instance:/, 'and not named without verbose');

      const verbose = await run({ engineArgs: ['--verbose'] });
      assert.equal(get(verbose, 'tests'), 2, JSON.stringify(verbose));
      assert.match(
        printed(verbose),
        /Leaked instance: Object/,
        `verbose names the instance: ${printed(verbose)}`,
      );
      assert.match(
        text(get(verbose, 'note')),
        /What the engine still held as it exited fails the run, as gdharness test judges it\. The engine named them: objects left alive: [^;.]*\b1 Object\b/,
        `and the note counts it by class: ${JSON.stringify(verbose)}`,
      );
      assert.doesNotMatch(
        text(get(plain, 'note')),
        /The engine named them/,
        'which a quiet engine never does',
      );

      const refused = await run({ engineArgs: ['--script', 'res://leaky/leaky_test.gd'] });
      assert.equal(get(refused, 'tests'), undefined, 'a flag off the list starts nothing');

      const bare = await run({ ignore: ['test_other'] });
      assert.equal(get(bare, 'tests'), 2, `a bare test name leaves nothing out: ${JSON.stringify(bare)}`);
      const notApplied = asArray(get(bare, 'ignoreNotApplied'));
      assert.equal(notApplied.length, 1, JSON.stringify(bare));
      assert.equal(get(notApplied[0], 'entry'), 'test_other');
      const form = text(get(notApplied[0], 'ran'));
      assert.match(form, /:test_other$/, form);
      assert.match(
        text(get(bare, 'note')),
        /gdUnit4 leaves a case out only as suite_name:test_name/,
        JSON.stringify(bare),
      );

      const formed = await run({ ignore: [form] });
      assert.equal(
        get(formed, 'tests'),
        1,
        `the form given back leaves the case out: ${JSON.stringify(formed)}`,
      );
      assert.equal(get(formed, 'ignoreNotApplied'), undefined, JSON.stringify(formed));
      assert.deepEqual(get(formed, 'ignored'), [form], `and the answer names it: ${JSON.stringify(formed)}`);
      assert.equal(get(bare, 'ignored'), undefined, 'a list that left nothing out names nothing');
      assert.equal(get(bare, 'ignoreUnmatched'), undefined, 'and a bare case name is answered once');

      const misspelt = form.replace(/test_other$/, 'test_othr');
      const typo = await run({ ignore: [misspelt] });
      assert.equal(get(typo, 'tests'), 2, JSON.stringify(typo));
      assert.deepEqual(get(typo, 'ignoreUnmatched'), [misspelt], JSON.stringify(typo));
      assert.match(
        text(get(typo, 'note')),
        new RegExp(`${misspelt} names no suite, case or row under the paths run, so it left nothing out\\.`),
        JSON.stringify(typo),
      );

      // One row of a parameterised case, named as its failure was reported. gdUnit4 reads
      // suite:case:row as the case, so the entry left every row out and said it had matched nothing.
      const rows = await run({ path: 'res://rows' });
      const failedRow = text(get(asArray(get(rows, 'failed'))[0], 'name'));
      assert.match(failedRow, /^test_rows:2\b/, JSON.stringify(rows));
      const oneRow = await run({ path: 'res://rows', ignore: [`rows_test:${failedRow}`] });
      assert.deepEqual(
        [get(oneRow, 'passed'), get(oneRow, 'tests'), get(oneRow, 'ignored'), get(oneRow, 'ignoreUnmatched')],
        [true, 2, ['rows_test:test_rows:2'], undefined],
        `the row alone is left out and named: ${JSON.stringify(oneRow)}`,
      );
      const noRow = await run({ path: 'res://rows', ignore: ['rows_test:test_rows:5'] });
      assert.deepEqual(
        [get(noRow, 'tests'), get(noRow, 'ignored'), get(noRow, 'ignoreUnmatched')],
        [3, undefined, ['rows_test:test_rows:5']],
        `a row the case does not have leaves nothing out and says so: ${JSON.stringify(noRow)}`,
      );

      // What the engine still holds at exit fails the run as it fails gdharness test's, read off the
      // engine's streams: the log file it writes stops taking lines before the engine reports them.
      assert.deepEqual(
        [get(plain, 'passed'), text(get(plain, 'verdict'))],
        [false, 'the engine exited holding what it should have freed'],
        JSON.stringify(plain),
      );
      assert.ok(
        asArray(get(plain, 'leakedAtExit')).some((line) =>
          /ObjectDB instances? (?:was|were) leaked/.test(text(line)),
        ),
        `the lines are named: ${JSON.stringify(plain)}`,
      );
      assert.match(
        text(get(plain, 'note')),
        /What the engine still held as it exited fails the run, as gdharness test judges it\. engineArgs \["--verbose"\] has the engine name what it held\./,
      );
      assert.doesNotMatch(
        text(get(plain, 'note')),
        /Godot never frees/,
        'with no such script, none is named',
      );
      const kept = await run({ ignore: [form.replace(/test_other$/, 'test_keeps_one')] });
      assert.deepEqual(
        [get(kept, 'tests'), get(kept, 'passed'), get(kept, 'leakedAtExit')],
        [1, true, undefined],
        `without the case keeping an object the run passes: ${JSON.stringify(kept)}`,
      );

      // A script exporting an array of its own class is one Godot never frees, so a suite freeing
      // everything it makes still ends the run this way, and the note names the script.
      mkdirSync(join(projectDir, 'cycled'));
      writeFileSync(
        join(projectDir, 'cycled', 'cycled.gd'),
        'class_name Cycled\nextends Resource\n\n@export var parts: Array[Cycled] = []\n',
      );
      writeFileSync(
        join(projectDir, 'cycled', 'cycled_test.gd'),
        'extends GdUnitTestSuite\n\n\nfunc test_makes_one() -> void:\n\tassert_int(Cycled.new().parts.size()).is_equal(0)\n',
      );
      const cycled = await run({ path: 'res://cycled' });
      assert.deepEqual([get(cycled, 'tests'), get(cycled, 'passed')], [1, false], JSON.stringify(cycled));
      assert.match(
        text(get(cycled, 'note')),
        /Godot never frees a script exporting an array or dictionary typed with its own class once a run has loaded it, and reports it as leaked at exit: res:\/\/cycled\/cycled\.gd \(Cycled\.parts\) does, so a run loading it ends with this report whatever else it frees\. Typed with a class it extends instead, as Array\[Resource\], it is freed\./,
        JSON.stringify(cycled),
      );
    });
  } finally {
    sweep(projectDir);
  }
}

/**
 * The runner gdharness ships runs the suites a file lists, in its order, from outside the project.
 *
 * The games each carried this runner in their own tree, because gdUnit4 takes one `-a` a suite and a
 * few hundred suites outgrow Windows' command line. It is started with `-s` and its own absolute path,
 * which the engine reports with forward slashes, so finding its options after that path is what
 * this case reaches first: started with the native spelling, a runner comparing the two as written
 * hands gdUnit4 no options and it prints its help. The skipping file leaves one case out, the
 * expected errors a suite declares are written where asked, and each report is written only when not
 * turned off.
 */
export function testTheShippedRunnerRunsAFileOfSuites(): void {
  const godotPath = resolveGodotPath();
  const gdunit = process.env['GDUNIT4_PATH'];
  if (!godotPath || !gdunit || !existsSync(join(gdunit, 'bin', 'GdUnitCmdTool.gd'))) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH or GDUNIT4_PATH names nothing usable.');
    }
    console.log('shipped runner regression skipped (Godot or gdUnit4 not found)');
    return;
  }
  const projectDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-listed-'));
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-listed-files-'));
  const suite = (cases: readonly string[], extra = ''): string =>
    [
      'extends GdUnitTestSuite',
      '',
      extra,
      ...cases.flatMap((name) => ['', `func ${name}() -> void:`, '\tassert_bool(true).is_true()', '']),
    ].join('\n');
  try {
    // An autoload loading a computed path as it is made, which the record sees only if it starts
    // before the autoloads load.
    writeTree(projectDir, {
      'project.godot':
        '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Listed"\n\n' +
        '[autoload]\n\nEarly="*res://early.gd"\n',
      'early.gd': 'extends Node\n\nvar held: Resource = load("res://data/" + "early.tres")\n',
      'data/early.tres': '[gd_resource type="Resource" format=3]\n\n[resource]\n',
      'data/word.tres': '[gd_resource type="Resource" format=3]\n\n[resource]\n',
    });
    cpSync(gdunit, join(projectDir, 'addons', 'gdUnit4'), { recursive: true });
    mkdirSync(join(projectDir, 'tests'));
    // Each suite loads the same resource and lets it go, so the cache holds it for neither.
    const looksUp =
      'func before() -> void:\n\tvar word: Resource = load("res://data/" + "word.tres")\n\tif word == null:\n\t\tpush_error("no word")\n';
    writeFileSync(join(projectDir, 'tests', 'a_test.gd'), suite(['test_one', 'test_two'], looksUp));
    writeFileSync(
      join(projectDir, 'tests', 'b_test.gd'),
      suite(
        ['test_three'],
        'const GDHARNESS_EXPECTED_ERRORS: Dictionary = {"test_three": ["the store is closed"]}\n' +
          `const GDHARNESS_EXPECTED_WARNINGS: Dictionary = {"test_three": ["the till is open"]}\n\n${looksUp}`,
      ),
    );
    writeFileSync(join(projectDir, 'tests', 'c_test.gd'), suite(['test_never']));
    // A class of the game's that no suite reaches and that does not compile.
    writeFileSync(
      join(projectDir, 'wreck.gd'),
      'class_name Wreck\nextends RefCounted\n\n\nfunc sink() -> void:\n\tnowhere_at_all()\n',
    );
    const imported = spawnSyncHidden(godotPath, ['--headless', '--path', projectDir, '--import'], {
      encoding: 'utf8',
      timeout: ENGINE_CALL_TIMEOUT_MS,
    });
    assert.equal(imported.status, 0, `${imported.stdout}${imported.stderr}`);
    const suites = join(scratch, 'suites.txt');
    const skipping = join(scratch, 'skipping.txt');
    const expected = join(scratch, 'expected.json');
    writeFileSync(suites, '\nres://tests/b_test.gd\n\n  res://tests/a_test.gd  \n');
    writeFileSync(skipping, 'a_test:test_two\n');
    const runner = join(process.cwd(), 'src', 'godot', 'tests', 'listed.gd');
    // Inside the project and named from res://, as project_test names them: gdUnit4 reads a path
    // starting with a slash as one under res://, so an absolute path on Linux or macOS is not one.
    const reportsAt = (name: string): string => join(projectDir, '.godot', 'reports', name);
    const run = (reports: string, extra: readonly string[]): { said: string; status: number | null } => {
      const ran = spawnSyncHidden(
        godotPath,
        [
          '--headless',
          '--audio-driver',
          'Dummy',
          '--path',
          projectDir,
          '-s',
          runner,
          '--ignoreHeadlessMode',
          '-c',
          '-rd',
          `res://.godot/reports/${reports}`,
          '-rc',
          '1',
          '--',
          '--suites-in',
          suites,
          '--skipping-in',
          skipping,
          ...extra,
        ],
        { encoding: 'utf8', timeout: ENGINE_CALL_TIMEOUT_MS },
      );
      return {
        said: stripVTControlCharacters(`${ran.stdout}${ran.stderr}`),
        status: ran.status,
      };
    };

    const first = run('quiet', ['--html-report-off', '--junit-report-off', '--expected-out', expected]);
    assert.equal(first.status, 0, first.said);
    const opened = [...first.said.matchAll(/Run Test Suite: (res:\/\/\S+\.gd)/g)].map((match) => match[1]);
    assert.deepEqual(
      opened,
      ['res://tests/b_test.gd', 'res://tests/a_test.gd'],
      `the listed suites in the file's order, and no other: ${first.said}`,
    );
    assert.match(
      first.said,
      /Executed test cases\s*:\s*\(2\//,
      `test_two left out by the skipping file: ${first.said}`,
    );
    assert.doesNotMatch(
      first.said,
      /wreck\.gd/,
      `a class no suite reaches is not compiled unasked: ${first.said}`,
    );
    assert.ok(existsSync(expected), 'the expected errors are written where asked');
    assert.deepEqual(
      JSON.parse(readFileSync(expected, 'utf8')) as unknown,
      {
        errors: { 'res://tests/b_test.gd': { test_three: ['the store is closed'] } },
        warnings: { 'res://tests/b_test.gd': { test_three: ['the till is open'] } },
      },
      'the expected errors and warnings as the suite declares them',
    );
    const written = (reports: string): { junit: boolean; html: boolean } => {
      const files = existsSync(reports) ? readdirSync(reports, { recursive: true }).map(String) : [];
      return {
        junit: files.some((entry) => entry.endsWith('results.xml')),
        html: files.some((entry) => entry.endsWith('index.html')),
      };
    };
    assert.deepEqual(
      written(reportsAt('quiet')),
      { junit: false, html: false },
      'neither report with both turned off',
    );

    // As project_test runs it.
    const second = run('junit-only', ['--html-report-off']);
    assert.equal(second.status, 0, second.said);
    assert.deepEqual(
      written(reportsAt('junit-only')),
      { junit: true, html: false },
      `the JUnit report alone with the HTML one off: ${second.said}`,
    );

    const third = run('kept', []);
    assert.equal(third.status, 0, third.said);
    assert.deepEqual(
      written(reportsAt('kept')),
      { junit: true, html: true },
      `both reports when left on: ${third.said}`,
    );

    // As gdharness test runs a suite engine: its own suites compiled together, recording what it
    // loads, and no class of the game that no suite reaches, so the broken one is not compiled here.
    const reached = join(scratch, 'reached.jsonl');
    const together = run('together', [
      '--html-report-off',
      '--junit-report-off',
      '--compile-together',
      '--reached-out',
      reached,
    ]);
    assert.equal(together.status, 0, together.said);
    assert.doesNotMatch(
      together.said,
      /res:\/\/wreck\.gd/,
      `no unreached class is compiled: ${together.said}`,
    );
    assert.match(together.said, /Executed test cases\s*:\s*\(2\//, `the listed suites run: ${together.said}`);
    const lines = readFileSync(reached, 'utf8')
      .trim()
      .split('\n')
      .map((line) => {
        const entry: unknown = JSON.parse(line);
        const named = (key: string): string | undefined => {
          const value = get(entry, key);
          return value === undefined ? undefined : asString(value, `${key} in ${line}`);
        };
        const paths = (key: string): string[] =>
          asArray(get(entry, key) ?? [], `${key} in ${line}`).map((path) =>
            asString(path, `${key} in ${line}`),
          );
        return {
          autoloads: get(entry, 'autoloads') === true,
          began: named('began'),
          suite: named('suite'),
          resident: paths('resident'),
          reached: paths('reached'),
        };
      });
    assert.deepEqual(
      lines.map((line) => (line.autoloads ? 'autoloads' : (line.began ?? line.suite))),
      [
        'autoloads',
        'res://tests/b_test.gd',
        'res://tests/b_test.gd',
        'res://tests/a_test.gd',
        'res://tests/a_test.gd',
      ],
      `a line once the autoloads are loaded, then one as each suite begins and ends: ${JSON.stringify(lines)}`,
    );
    const autoloads = lines[0]?.reached ?? [];
    for (const path of ['res://early.gd', 'res://data/early.tres']) {
      assert.ok(autoloads.includes(path), `${path} is on the autoloads' line: ${autoloads.join(', ')}`);
    }
    for (const at of [1, 3]) {
      const resident = lines[at]?.resident ?? [];
      assert.ok(
        resident.includes('res://data/early.tres'),
        `what the autoload holds is resident as ${lines[at]?.began ?? ''} begins: ${resident.join(', ')}`,
      );
      assert.ok(
        !resident.includes('res://data/word.tres'),
        `what an earlier suite let go is not: ${resident.join(', ')}`,
      );
    }
    for (const at of [2, 4]) {
      assert.ok(
        (lines[at]?.reached ?? []).includes('res://data/word.tres'),
        `${lines[at]?.suite ?? ''} loading what the suite before it let go is recorded on its own line: ${JSON.stringify(lines[at])}`,
      );
    }
    assert.ok(
      lines.every((line) => !line.reached.includes('res://wreck.gd')),
      `nothing loaded the unreached class: ${JSON.stringify(lines)}`,
    );

    // As gdharness test checks every script: every class of the game compiled with the suites, so
    // the broken one is named although no suite reaches it, and no suite runs.
    const compiled = run('compiled', ['--compile-only']);
    assert.match(compiled.said, /res:\/\/wreck\.gd/, `the broken class is named: ${compiled.said}`);
    assert.match(compiled.said, new RegExp(`^${COMPILED_SAID}$`, 'm'), compiled.said);
    assert.doesNotMatch(compiled.said, /Run Test Suite/, `and no suite runs: ${compiled.said}`);
    for (const healthy of [first, second, third, together]) {
      assert.doesNotMatch(healthy.said, /gdharness test: gdUnit4/, 'the checks say nothing on this gdUnit4');
    }

    // The checks on the gdUnit4 installed, each met by a copy changed the way a release could change
    // it. The run goes on and passes as gdUnit4 judges it, so the line is what fails it.
    const changed = (file: string, from: string, to: string): (() => void) => {
      const path = join(projectDir, 'addons', 'gdUnit4', 'src', 'core', ...file.split('/'));
      const source = readFileSync(path, 'utf8');
      assert.ok(source.includes(from), `${file} still reads ${from}`);
      writeFileSync(path, source.replace(from, to));
      return () => {
        writeFileSync(path, source);
      };
    };
    const announcedLate = changed(
      'runners/GdUnitTestSessionRunner.gd',
      '\t\t\tGdUnitSignals.instance().gdunit_event.emit(GdUnitSessionStart.new())\n\t\t\t# process next test suite\n\t\t\tset_process(false)\n\t\t\tvar result := await _hooks.execute_startup(_test_session)\n',
      '\t\t\tset_process(false)\n\t\t\tvar result := await _hooks.execute_startup(_test_session)\n\t\t\tGdUnitSignals.instance().gdunit_event.emit(GdUnitSessionStart.new())\n',
    );
    const late = run('late', ['--html-report-off', '--junit-report-off']);
    announcedLate();
    assert.match(
      late.said,
      /gdharness test: gdUnit4 \S+ handed its session hooks the session before announcing it/,
      late.said,
    );
    assert.match(late.said, /Executed test cases\s*:\s*\(2\//, `the suites still ran: ${late.said}`);

    const consoleElsewhere = changed(
      'runners/GdUnitTestCIRunner.gd',
      '_console_reporter.test_session = _test_session',
      '_console_reporter.test_session = GdUnitTestSession.new(_test_session._test_cases, _test_session.report_path)',
    );
    const elsewhere = run('elsewhere', ['--html-report-off', '--junit-report-off']);
    consoleElsewhere();
    assert.match(
      elsewhere.said,
      /gdharness test: gdUnit4 \S+ ran 2 cases without looking one up in the runner's indexed session/,
      elsewhere.said,
    );

    // A gdUnit4 whose session finds its cases by id itself, as one with test_count() does, keeps its
    // own session, and the checks pass it rather than failing every run on it.
    const selfIndexed = changed(
      'runners/GdUnitTestSession.gd',
      '## Finds a test case by its unique identifier.',
      'func test_count() -> int:\n\treturn _test_cases.size()\n\n\n## Finds a test case by its unique identifier.',
    );
    const indexing = run('indexing', ['--html-report-off', '--junit-report-off']);
    selfIndexed();
    assert.match(indexing.said, /Executed test cases\s*:\s*\(2\//, `the suites ran: ${indexing.said}`);
    assert.doesNotMatch(indexing.said, /gdharness test: gdUnit4/, indexing.said);

    const noJunitHook = changed(
      'hooks/GdUnitTestSessionHookService.gd',
      'service.register(GdUnitXMLReporterTestSessionHook.new())',
      'pass',
    );
    const unhooked = run('unhooked', ['--html-report-off', '--junit-report-off']);
    noJunitHook();
    assert.match(
      unhooked.said,
      /gdharness test: gdUnit4 \S+ registers no session hook res:\/\/addons\/gdUnit4\/src\/core\/hooks\/GdUnitXMLReporterTestSessionHook\.gd/,
      unhooked.said,
    );
    assert.doesNotMatch(
      unhooked.said,
      /GdUnitHtmlReporterTestSessionHook/,
      'the hook it found is turned off',
    );
  } finally {
    sweep(projectDir, scratch);
  }
}

/**
 * What an engine spends outside its cases is read off the runner's timing lines: its start until
 * gdUnit4 opened the session, and each suite's load and `before()`, so no case's figure holds them.
 * A suite whose cases never began has no line and so no set-up.
 */
export function testAnEngineRunsStartAndSetUpAreReadApart(): void {
  const other = 'res://tests/other_test.gd';
  const printed = readRun(
    [
      'Godot Engine v4.7.2.stable.official - https://godotengine.org',
      'gdharness timing: started 2310 ms, compiled together 450 ms',
      `Run Test Suite: ${S_TEST}`,
      `gdharness timing: ${S_TEST} loaded 120 ms, before 340 ms`,
      caseLine(S_TEST, 'test_a', 'STARTED'),
      caseLine(S_TEST, 'test_a', 'PASSED', '8ms'),
      `Statistics: 1 test cases | 0 errors | 0 failures | 0 flaky | 0 skipped | 0 orphans | PASSED 400ms`,
      `Run Test Suite: ${other}`,
      `Statistics: 0 test cases | 0 errors | 0 failures | 0 flaky | 0 skipped | 0 orphans | PASSED 5ms`,
    ].join('\r\n'),
  );
  assert.deepEqual(printed.started, { seconds: 2.31, compiledSeconds: 0.45 }, 'the engine start');
  assert.deepEqual(
    [...printed.suites.values()].map((suite) => [suite.path, suite.setUp]),
    [
      [S_TEST, { loadSeconds: 0.12, beforeSeconds: 0.34 }],
      [other, null],
    ],
    'each suite set up',
  );
  assert.deepEqual(
    printed.suites.get(S_TEST)?.cases.map((ran) => ran.seconds),
    [0.008],
    'the case keeps its own time',
  );
  assert.deepEqual(printed.errors, [], 'a timing line is no error');
  assert.equal(readRun(cannedRun([])).started, null, 'a run that printed no start has none');
  assert.equal(
    startsSaid([{ seconds: 2.31, compiledSeconds: 0.45 }]),
    'Before its first suite the engine spent 2.3 s starting, 0.5 s of it compiling the suites together.',
  );
  assert.equal(
    startsSaid([
      { seconds: 2.31, compiledSeconds: 0.45 },
      { seconds: 3.04, compiledSeconds: 1.2 },
    ]),
    'Before their first suite the engines spent 2.3 s, 3.0 s starting, 0.5 s, 1.2 s of it compiling the suites together.',
  );
}

/**
 * An engine's console is read case by case, every error credited to what was running.
 *
 * The shapes are gdUnit4's own, captured from a real run: a parameterised row prints as
 * `test_p:0 (1)`, times run past a minute as `1min 2s 30ms`, and both streams arrive in one file in
 * the order printed. What a case leaves for a later frame prints after its verdict, so that counts
 * as the case's own until the next case starts, and once the last one is done as `after`'s.
 */
export function testAnEngineRunIsReadCaseByCase(): void {
  const printed = readRun(
    [
      'ERROR: printed before any suite',
      '   at: somewhere (core/a.cpp:1)',
      `Run Test Suite: ${S_TEST}`,
      'ERROR: said in before',
      '   at: push_error (core/variant/variant_utility.cpp:1023)',
      caseLine(S_TEST, 'test_a', 'STARTED'),
      'ERROR: the store is closed',
      'WARNING: Detected 1 possible orphan nodes.',
      '    No orphan details available.',
      'WARNING: the store is low',
      caseLine(S_TEST, 'test_a', 'PASSED', '74ms'),
      '',
      caseLine(S_TEST, 'test_b', 'STARTED'),
      caseLine(S_TEST, 'test_b', 'FAILED', '17ms'),
      '  Report:',
      "  Expecting: 2 but was 1\tat 'test_b' in res://tests/s_test.gd:13",
      '',
      'ERROR: left for a later frame',
      caseLine(S_TEST, 'test_p:0 (1)', 'STARTED'),
      'USER ERROR: row said',
      caseLine(S_TEST, 'test_p:0 (1)', 'PASSED', '33ms'),
      caseLine(S_TEST, 'test_p:1 (2)', 'STARTED'),
      'SCRIPT ERROR: row said',
      caseLine(S_TEST, 'test_p:1 (2)', 'FAILED (retry 2)', '1s 21ms'),
      'ERROR: said in after',
      'WARNING: Detected 2 orphan nodes.',
      'Statistics: 4 test cases | 0 errors | 1 failures | 0 flaky | 0 skipped | 0 orphans | FAILED 1min 2s 30ms',
      'Executed test cases : (4/4)',
    ].join('\n'),
  );
  const suite = printed.suites.get(S_TEST);
  assert.ok(suite !== undefined, 'the suite opened');
  assert.deepEqual(
    suite.cases.map((ran) => [ran.name, ran.func, ran.verdict, ran.seconds]),
    [
      ['test_a', 'test_a', 'PASSED', 0.074],
      ['test_b', 'test_b', 'FAILED', 0.017],
      ['test_p:0 (1)', 'test_p', 'PASSED', 0.033],
      ['test_p:1 (2)', 'test_p', 'FAILED', 1.021],
    ],
    'every finished case, its function and its time',
  );
  const closed = suite.closed;
  assert.ok(closed !== null, 'the statistics line closes the suite');
  assert.equal(closed.verdict, 'FAILED', 'with its verdict');
  assert.ok(Math.abs(closed.seconds - 62.03) < 1e-9, `a time past a minute: ${String(closed.seconds)}`);
  assert.deepEqual(
    [...printed.errors]
      .toSorted((a, b) => a.at - b.at)
      .map((error) => [error.text, error.suite, error.during]),
    [
      ['printed before any suite', null, null],
      ['said in before', S_TEST, 'before'],
      ['the store is closed', S_TEST, 'test_a'],
      ['the store is low', S_TEST, 'test_a'],
      ['left for a later frame', S_TEST, 'test_b'],
      ['row said', S_TEST, 'test_p:0 (1)'],
      ['row said', S_TEST, 'test_p:1 (2)'],
      ['said in after', S_TEST, 'after'],
    ],
    "each error credited to what was running as it printed, and gdUnit4's own orphan report left to the orphan count",
  );
  assert.equal(printed.executed, 4, 'the summary count');
  assert.equal(printed.stoppedIn, null, 'a closed run stopped in nothing');
  assert.equal(secondsOf('1h 0min 3s 5ms'), 3603.005, 'hours as well');
  assert.equal(funcOf('test_p:12 (a, b)'), 'test_p', 'a row is its function');

  const cut = readRun([`Run Test Suite: ${S_TEST}`, caseLine(S_TEST, 'test_a', 'STARTED')].join('\n'));
  assert.equal(cut.stoppedIn, `${S_TEST} > test_a`, 'a run cut short names the case it was in');
  assert.equal(cut.suites.get(S_TEST)?.closed, null, 'and its suite never closed');
  assert.equal(
    readRun([`Run Test Suite: ${S_TEST}`, 'ERROR: x'].join('\n')).stoppedIn,
    `${S_TEST}, in before`,
    'or the hook',
  );
}

/**
 * An engine may be silent for as long as what it is running last took, four times over, and no
 * longer than the floor for anything that took less.
 *
 * The limit was four times the slowest suite dealt to the engine, so a suite taking 350 s let every
 * suite beside it hang for 1,400 s: a game's focus walk looping without end in another suite ran for
 * twenty minutes before it was ended. Read from the log, a case is held to its own time.
 */
export function testAnEngineMayBeSilentAsLongAsWhatItRuns(): void {
  const OTHER = 'res://tests/other_test.gd';
  const times: SuiteTimes = {
    [S_TEST]: { seconds: 360, cases: { test_slow: 350, test_p: 6 }, rows: { test_p: [1, 5] } },
    [OTHER]: { seconds: 2, cases: { test_quick: 1 } },
  };
  const runningAfter = (...lines: string[]): ReturnType<typeof readRun>['running'] =>
    readRun(lines.join('\n')).running;
  const opened = (suite: string): string => `Run Test Suite: ${suite}`;
  const closed =
    'Statistics: | 1 tests cases | 0 error | 0 failed | 0 flaky | 0 skipped | 0 orphans | PASSED 2s 0ms';

  const inSlow = runningAfter(opened(S_TEST), caseLine(S_TEST, 'test_slow', 'STARTED'));
  assert.deepEqual(inSlow, { suite: S_TEST, during: 'test_slow' }, 'the case running is read');
  assert.equal(silenceWhile(inSlow, times, 300), 1400, 'a long case has four times its own time');

  const inQuick = runningAfter(
    opened(S_TEST),
    caseLine(S_TEST, 'test_slow', 'STARTED'),
    caseLine(S_TEST, 'test_slow', 'PASSED', '350s 0ms'),
    closed,
    opened(OTHER),
    caseLine(OTHER, 'test_quick', 'STARTED'),
  );
  assert.deepEqual(inQuick, { suite: OTHER, during: 'test_quick' }, 'the next suite in the same engine');
  assert.equal(silenceWhile(inQuick, times, 300), 300, 'and a quick case beside it has the floor');
  assert.equal(silenceWhile(inQuick, times, 0.5), 4, 'which is the least it has');

  const inRow = runningAfter(opened(S_TEST), caseLine(S_TEST, 'test_p:1 (2)', 'STARTED'));
  assert.equal(silenceWhile(inRow, times, 1), 20, "a row has its own row's time");
  assert.equal(
    silenceWhile({ suite: S_TEST, during: 'test_p:7 (8)' }, times, 1),
    24,
    'and a row not timed its case whole',
  );

  const inBefore = runningAfter(opened(S_TEST));
  assert.deepEqual(inBefore, { suite: S_TEST, during: 'before' }, 'a suite in its first hook');
  assert.equal(silenceWhile(inBefore, times, 1), 16, 'has what the suite spent outside its cases');
  const between = runningAfter(
    opened(S_TEST),
    caseLine(S_TEST, 'test_slow', 'STARTED'),
    caseLine(S_TEST, 'test_slow', 'PASSED', '350s 0ms'),
  );
  assert.deepEqual(between, { suite: S_TEST, during: null }, 'between its cases');
  assert.equal(silenceWhile(between, times, 1), 16, 'too');

  assert.equal(runningAfter(opened(S_TEST), closed), null, 'outside every suite');
  assert.equal(silenceWhile(null, times, 300), 300, 'is the floor');
  assert.equal(
    silenceWhile({ suite: 'res://tests/new_test.gd', during: 'test_new' }, times, 300),
    300,
    'as is a suite never timed',
  );
  assert.equal(
    silenceWhile({ suite: OTHER, during: 'test_added' }, times, 300),
    300,
    'and a case never timed',
  );
}

/**
 * An engine's run is judged on everything it printed, not its exit code.
 *
 * Each condition has passed a run another one let through: gdUnit4 exits 0 having run nothing, a
 * suite that does not load is reported by none of its cases, a case printing an engine error passes,
 * and a declared error that stopped printing means the case no longer reaches what it tests.
 */
/** An export annotation whose arguments hold a call or a bracket in a string is still an export. */
export function testAnExportAnnotationHoldingACallIsFound(): void {
  const found = selfTypedExports([
    [
      'res://custom.gd',
      'class_name Item\nextends Resource\n@export_custom(PROPERTY_HINT_NONE, str(1)) var parts: Array[Item]\n',
    ],
    [
      'res://deep.gd',
      'class_name Item\nextends Resource\n@export_custom(PROPERTY_HINT_NONE, str(abs(1))) @export_range(0, 1) var parts: Array[Item]\n',
    ],
    [
      'res://string.gd',
      'class_name Item\nextends Resource\n@export_custom(PROPERTY_HINT_NONE, ")") var parts: Array[Item]\n',
    ],
    ['res://empty.gd', ''],
    [
      'res://quiet.gd',
      'class_name Item\nextends Resource\n@export_custom(PROPERTY_HINT_NONE, str(1)) var parts: Array[Resource]\n',
    ],
  ]);
  assert.deepEqual(
    found.map((one) => `${one.script}:${one.property}`),
    ['res://custom.gd:parts', 'res://deep.gd:parts', 'res://string.gd:parts'],
  );
}

/**
 * The scripts Godot never frees once loaded: an exported array or dictionary typed with the script's
 * own class, the annotation on its own line or the variable's. A headless write of such a resource
 * answered that the engine's report of a leak at exit came from the project's autoloads, and a test
 * run loading one fails with nothing naming why. The found shapes leak when tried against the
 * engine, and a group heading, an unexported variable and one typed with a base class do not. The
 * rest are text that only looks like a declaration.
 */
export function testTheScriptsGodotNeverFreesAreFound(): void {
  const found = selfTypedExports([
    ['res://item.gd', 'class_name Item\nextends Resource\n\n@export var parts: Array[Item] = []\n'],
    ['res://node.gd', 'class_name Kin\nextends Node\n\n@export\nvar kids: Array[Kin] = []\n'],
    [
      'res://stash.gd',
      'class_name Stash\nextends Resource\n\n@export_storage var held: Dictionary[String, Stash] = {}\n',
    ],
    [
      'res://quiet.gd',
      [
        'class_name Quiet',
        'extends Resource',
        '',
        '@export_group("Parts")',
        'var grouped: Array[Quiet] = []',
        'var local: Array[Quiet] = []',
        '@export var others: Array[Resource] = []',
        '@export var longer: Array[QuietPart] = []',
        '# @export var commented: Array[Quiet] = []',
        '@export var named: String = "@export var quoted: Array[Quiet]"',
        '',
      ].join('\n'),
    ],
    ['res://nameless.gd', 'extends Resource\n\n@export var parts: Array[Resource] = []\n'],
  ]);
  assert.deepEqual(
    found,
    [
      { script: 'res://item.gd', className: 'Item', property: 'parts' },
      { script: 'res://node.gd', className: 'Kin', property: 'kids' },
      { script: 'res://stash.gd', className: 'Stash', property: 'held' },
    ],
    'each exported variable typed with its own class, and nothing else',
  );
  assert.equal(selfTypedSentence([]), undefined, 'none is said as nothing');
  assert.match(
    selfTypedSentence(found) ?? '',
    /: res:\/\/item\.gd \(Item\.parts\), res:\/\/node\.gd \(Kin\.kids\) and res:\/\/stash\.gd \(Stash\.held\) do, so a run loading one ends with this report whatever else it frees\. Typed with a class it extends instead, as Array\[Resource\], each is freed\.$/,
    'several are listed and the sentence follows them',
  );
}

export function testGdUnitFailingOnPushErrorsIsSaid(): void {
  const clean = { code: 0, signal: null, ended: null };
  const printed = readRun(
    cannedRun([
      caseLine(S_TEST, 'test_pushed', 'STARTED'),
      'ERROR: pushed on purpose',
      caseLine(S_TEST, 'test_pushed', 'FAILED', '3ms'),
      caseLine(S_TEST, 'test_faulted', 'STARTED'),
      'SCRIPT ERROR: a script fault',
      caseLine(S_TEST, 'test_faulted', 'FAILED', '3ms'),
      caseLine(S_TEST, 'test_taken', 'STARTED'),
      'ERROR: taken by an assert',
      caseLine(S_TEST, 'test_taken', 'PASSED', '3ms'),
      caseLine(S_TEST, 'test_warned', 'STARTED'),
      'WARNING: warned on purpose',
      caseLine(S_TEST, 'test_warned', 'FAILED', '3ms'),
    ]),
  );
  assert.deepEqual(
    failedOnPushErrors(printed),
    [`${S_TEST} > test_pushed`, `${S_TEST} > test_warned`],
    'the failed cases that printed an error or a warning, a script fault and a passing case aside',
  );
  const handed = {
    suites: [{ path: S_TEST, cases: ['test_pushed', 'test_faulted', 'test_taken', 'test_warned'] }],
    expected: {
      errors: {
        [S_TEST]: {
          test_pushed: ['pushed on purpose'],
          test_faulted: ['a script fault'],
          test_taken: ['taken by an assert'],
        },
      },
      warnings: { [S_TEST]: { test_warned: ['warned on purpose'] } },
    },
  };
  const said = `The project turns on gdUnit4's report/godot/push_error, so gdUnit4 fails a case on every error and warning the engine prints while it runs, declared or not, which failed these cases: ${S_TEST} > test_pushed, ${S_TEST} > test_warned. A case that prints one on purpose does it inside assert_error(...).is_push_error(...) or is_push_warning(...), which gdUnit4 passes, and declares it for gdharness all the same.`;
  assert.deepEqual(judgeEngine(printed, { ...handed, failsOnPushErrors: true }, clean).notes, [said]);
  assert.deepEqual(judgeEngine(printed, handed, clean).notes, [], 'said only where the setting is on');

  const project = mkdtempSync(join(tmpdir(), 'gdharness-push-errors-'));
  try {
    const reads = (section: string): boolean => {
      writeFileSync(join(project, 'project.godot'), `config_version=5\n\n${section}`);
      return gdUnitFailsOnPushErrors(project);
    };
    assert.deepEqual(
      [
        reads('[gdunit4]\n\nreport/godot/push_error=true\n'),
        reads('[gdunit4]\n\nreport/godot/push_error=false\n'),
        reads('[gdunit4]\n\nreport/godot/script_error=true\n'),
        reads(''),
      ],
      [true, false, false, false],
      'on only when the project sets it, as gdUnit4 leaves it off',
    );
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

export function testAnEngineRunIsJudgedOnEverythingItPrinted(): void {
  const clean = { code: 0, signal: null, ended: null };
  const handed = (
    cases: readonly string[],
    expected: Record<string, readonly string[]> = {},
    warned: Record<string, readonly string[]> = {},
  ) => ({
    suites: [{ path: S_TEST, cases }],
    expected: { errors: { [S_TEST]: expected }, warnings: { [S_TEST]: warned } },
  });
  const rows = (printedPerRow: readonly number[]): string =>
    cannedRun([
      caseLine(S_TEST, 'test_a', 'STARTED'),
      caseLine(S_TEST, 'test_a', 'PASSED', '5ms'),
      ...printedPerRow.flatMap((times, row) => [
        caseLine(S_TEST, `test_p:${String(row)} (${String(row + 1)})`, 'STARTED'),
        ...Array.from({ length: times }, () => 'ERROR: row said'),
        caseLine(S_TEST, `test_p:${String(row)} (${String(row + 1)})`, 'PASSED', '3ms'),
      ]),
    ]);
  const declaredRows = handed(['test_a', 'test_p'], { test_p: ['row said'] });

  // An engine that printed nothing says so, and one that died on a Windows exception says how much
  // memory was free as it ended, which tells a machine that ran out from a fault in the engine.
  const mute = judgeEngine(readRun('\n\n'), handed(['test_a']), clean).faults;
  assert.deepEqual(
    mute,
    ['the engine printed nothing at all', 'the run wrote no JUnit report', `${S_TEST} never started`],
    'a silent engine says so, and that no summary came and no suite started',
  );
  const crashed = judgeEngine(readRun(rows([1, 1, 1])), declaredRows, {
    code: 0xc0000005,
    signal: null,
    ended: null,
    freeBytes: 2.5 * 1024 ** 3,
  }).faults;
  assert.deepEqual(
    crashed,
    ['the engine exited 0xC0000005 (STATUS_ACCESS_VIOLATION), with 2.5 GB of memory free as it ended'],
    crashed.join('\n'),
  );

  const passing = judgeEngine(readRun(rows([1, 1, 1])), declaredRows, clean);
  assert.deepEqual(passing.faults, [], 'a declared error once a row passes');
  assert.equal(passing.passed, true);
  assert.deepEqual(passing.passedSuites, [S_TEST], 'and the suite passed whole');
  assert.deepEqual(passing.shown, [], 'a passing run shows nothing');

  // Under the function, which is what the constant is keyed by, and not the row that printed it.
  const declareIt = `. If the suite prints it on purpose, list its text under "test_p" in the suite's GDHARNESS_EXPECTED_ERRORS`;
  const twice = judgeEngine(readRun(rows([1, 2, 1])), declaredRows, clean);
  assert.deepEqual(
    twice.faults,
    [`an engine error in ${S_TEST} > test_p:1 (2): row said${declareIt}`],
    'a row printing it once more than declared',
  );
  assert.deepEqual(twice.passedSuites, [], 'fails its suite');
  assert.match(twice.shown.join('\n'), /^ERROR: row said$/m, 'and shows the line');

  const silent = judgeEngine(readRun(rows([1, 0, 1])), declaredRows, clean);
  assert.deepEqual(
    silent.faults,
    [`${S_TEST} > test_p:1 (2) declares the error "row said", which it never printed`],
    'a row that stopped printing what it declares',
  );

  const undeclared = judgeEngine(readRun(rows([1])), handed(['test_a', 'test_p']), clean);
  assert.deepEqual(
    undeclared.faults,
    [`an engine error in ${S_TEST} > test_p:0 (1): row said${declareIt}`],
    'an error nothing declared fails a passing case',
  );

  // A windowed engine on a Windows runner without a Vulkan surface: Godot probes the driver, says
  // so in two errors and a fallback, and runs its cases on the next one.
  const probed = (fallback: boolean, after: readonly string[] = []): string =>
    rows([1]).replace(
      'https://godotengine.org',
      [
        'https://godotengine.org',
        'ERROR: Required Vulkan instance extension VK_KHR_surface not found.',
        '   at: _initialize_instance_extensions (drivers/vulkan/rendering_context_driver_vulkan.cpp:494)',
        'ERROR: Condition "err != OK" is true. Returning: err',
        '   at: initialize (drivers/vulkan/rendering_context_driver_vulkan.cpp:915)',
        ...(fallback
          ? [
              'WARNING: Your video card drivers seem not to support Vulkan, switching to Direct3D 12.',
              '     at: DisplayServerWindows (platform/windows/display_server_windows.cpp:7000)',
            ]
          : []),
        ...after,
      ].join('\n'),
    );
  assert.deepEqual(
    judgeEngine(readRun(probed(true)), declaredRows, clean).faults,
    [],
    'a driver the engine probed and gave up on',
  );
  assert.deepEqual(
    judgeEngine(readRun(probed(false)), declaredRows, clean).faults,
    [
      'an engine error outside every suite: Required Vulkan instance extension VK_KHR_surface not found.',
      'an engine error outside every suite: Condition "err != OK" is true. Returning: err',
    ],
    'the same errors with no fallback after them',
  );
  assert.deepEqual(
    judgeEngine(readRun(probed(true, ['ERROR: an autoload said this'])), declaredRows, clean).faults,
    ['an engine error outside every suite: an autoload said this'],
    "and an error after the fallback is the project's",
  );
  const lateNotice = rows([1]).replace(
    'ERROR: row said',
    'ERROR: row said\nWARNING: Your video card drivers seem not to support Vulkan, switching to Direct3D 12.',
  );
  assert.deepEqual(
    judgeEngine(readRun(lateNotice), handed(['test_a', 'test_p']), clean).faults,
    [`an engine error in ${S_TEST} > test_p:0 (1): row said${declareIt}`],
    'a notice printed once the suites run excuses nothing',
  );

  // A warning a case prints is judged as an error is, against its own declarations: Godot answers
  // some refused changes with nothing else, and the run that printed this one passed while the root
  // went on embedding windows for every later suite.
  const refused =
    'Can\'t change "gui_embed_subwindows" while a child window is displayed. Consider hiding all child windows before changing this value.';
  const warnedRun = (body: readonly string[]): string =>
    cannedRun([caseLine(S_TEST, 'test_a', 'STARTED'), ...body, caseLine(S_TEST, 'test_a', 'PASSED', '5ms')]);
  const refusedLines = [
    `WARNING: ${refused}`,
    '   at: set_embedding_subwindows (scene/main/viewport.cpp:4331)',
    '   GDScript backtrace (most recent call first):',
    `       [0] after_test (${S_TEST}:24)`,
  ];
  const warnAdvice = `If the suite prints it on purpose, list its text under "test_a" in the suite's GDHARNESS_EXPECTED_WARNINGS`;
  const warnIt = `. ${warnAdvice}`;
  const warnedUndeclared = judgeEngine(readRun(warnedRun(refusedLines)), handed(['test_a']), clean);
  assert.deepEqual(
    warnedUndeclared.faults,
    [`an engine warning in ${S_TEST} > test_a: ${refused} ${warnAdvice}`],
    'a warning nothing declared fails a passing case',
  );
  assert.deepEqual(warnedUndeclared.passedSuites, [], 'and its suite');
  assert.match(warnedUndeclared.shown.join('\n'), /^WARNING: Can't change "gui_embed_subwindows"/m, 'shown');
  assert.match(warnedUndeclared.shown.join('\n'), /at: set_embedding_subwindows/, 'with where it came from');
  assert.deepEqual(
    judgeEngine(readRun(warnedRun(refusedLines)), handed(['test_a'], {}, { test_a: [refused] }), clean)
      .faults,
    [],
    'a declared warning',
  );
  assert.deepEqual(
    judgeEngine(readRun(warnedRun(refusedLines)), handed(['test_a'], { test_a: [refused] }), clean).faults,
    [
      `an engine warning in ${S_TEST} > test_a: ${refused} ${warnAdvice}`,
      `${S_TEST} > test_a declares the error "${refused}", which it never printed`,
    ],
    'a warning declared as an error is neither',
  );
  assert.deepEqual(
    judgeEngine(readRun(warnedRun([])), handed(['test_a'], {}, { test_a: ['the till is open'] }), clean)
      .faults,
    [`${S_TEST} > test_a declares the warning "the till is open", which it never printed`],
    'a declared warning the case stopped printing',
  );
  assert.deepEqual(
    judgeEngine(readRun(warnedRun(['USER WARNING: pushed from the case'])), handed(['test_a']), clean).faults,
    [`an engine warning in ${S_TEST} > test_a: pushed from the case${warnIt}`],
    'a warning a script pushes',
  );
  // Outside every suite a warning is the project's, from an autoload or a session hook, unless the
  // engine's platform layer or a driver raised it, which is the machine: a macOS runner's virtual
  // GPU warns as the display server starts.
  const machineWarned = [
    'WARNING: Virtual Machine detected, switching to ANGLE.',
    '     at: DisplayServerMacOS (platform/macos/display_server_macos.mm:3837)',
    'WARNING: a driver said this',
    '     at: initialize (drivers/vulkan/rendering_context_driver_vulkan.cpp:915)',
  ];
  const engineOwn = warnedRun([]).replace(
    'https://godotengine.org',
    [
      'https://godotengine.org',
      ...machineWarned,
      'WARNING: an autoload said this as it started',
      '     at: _ready (scene/main/node.cpp:300)',
    ].join('\n'),
  );
  const outside = judgeEngine(
    readRun(`${engineOwn}\r\nUSER WARNING: and a session hook this as it ended`),
    handed(['test_a']),
    clean,
  );
  assert.deepEqual(
    outside.faults,
    [
      'an engine warning outside every suite: an autoload said this as it started',
      'an engine warning outside every suite: and a session hook this as it ended',
    ],
    'warnings outside every suite',
  );
  assert.deepEqual(outside.passedSuites, [S_TEST], 'charged to no suite');
  const machineInACase = judgeEngine(
    readRun(warnedRun(machineWarned.slice(0, 2))),
    handed(['test_a']),
    clean,
  );
  assert.deepEqual(
    machineInACase.faults,
    [`an engine warning in ${S_TEST} > test_a: Virtual Machine detected, switching to ANGLE. ${warnAdvice}`],
    "a case's own warning is judged wherever the engine raised it",
  );
  // The import engine opens no suite, so everything it warns is outside one.
  const imported = (lines: readonly string[]): string =>
    ['Godot Engine v4.7.2.stable.official.ed1daf0bf - https://godotengine.org', ...lines].join('\n');
  assert.equal(importFault(readRun(imported(['[ 100% ] first_scan_filesystem']))), null, 'a clean import');
  assert.equal(importEnd({ code: 0, signal: null, ended: null }), null, 'an import engine that exited 0');
  assert.equal(
    importEnd({ code: null, signal: 'SIGKILL', ended: null }),
    'the engine was ended by SIGKILL',
    'one ended by a signal has no exit code, and did not exit 0',
  );
  assert.equal(importEnd({ code: null, signal: null, ended: null }), 'the engine was ended by a signal');
  assert.equal(importEnd({ code: 101, signal: null, ended: null }), `the engine exited ${exitNamed(101)}`);
  assert.equal(
    importEnd({ code: 0, signal: null, ended: 'it printed nothing for 300 s' }),
    'it printed nothing for 300 s',
  );
  assert.equal(
    importFault(readRun(imported(['WARNING: res://dot.svg: the image is larger than it can import']))),
    'it printed an engine warning, the first warning "res://dot.svg: the image is larger than it can import"',
    'an import that only warned',
  );
  assert.equal(
    importFault(readRun(imported(['WARNING: first', 'ERROR: second', 'ERROR: third']))),
    'it printed 2 engine errors and an engine warning, the first warning "first"',
    'both, counted apart',
  );
  // The reports are turned off by marking their hooks, and only a file in the reports folder shows
  // that gdUnit4 stopped reading the mark.
  const reports = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-reports-'));
  try {
    assert.equal(reportsFault(join(reports, 'none')), null, 'a folder never made');
    mkdirSync(join(reports, 'report_1'), { recursive: true });
    assert.equal(reportsFault(reports), null, 'a folder made with nothing in it');
    writeTree(reports, { 'report_1/index.html': '<html/>', 'report_1/results.xml': '<x/>' });
    const turnedOff = `a report the runner had turned off, so the gdUnit4 installed no longer honours a session hook marked off. Report it to gdharness with gdUnit4's version`;
    assert.equal(
      reportsFault(reports),
      `gdUnit4 wrote 2 files into ${reports} (report_1/index.html, report_1/results.xml), ${turnedOff}`,
      'a report written',
    );
    writeTree(reports, { 'report_1/css/a.css': '', 'report_1/css/b.css': '' });
    assert.equal(
      reportsFault(reports),
      `gdUnit4 wrote 4 files into ${reports} (report_1/css/a.css, report_1/css/b.css, report_1/index.html and 1 more), ${turnedOff}`,
      'the first few of many',
    );
  } finally {
    sweep(reports);
  }
  // Credited as an error is: one printed after a case's verdict is that case's while another follows.
  const afterVerdict = cannedRun([
    caseLine(S_TEST, 'test_a', 'STARTED'),
    caseLine(S_TEST, 'test_a', 'PASSED', '5ms'),
    'WARNING: left for a later frame',
    caseLine(S_TEST, 'test_b', 'STARTED'),
    caseLine(S_TEST, 'test_b', 'PASSED', '5ms'),
  ]);
  assert.deepEqual(
    judgeEngine(
      readRun(afterVerdict),
      handed(['test_a', 'test_b'], {}, { test_a: ['left for a later frame'] }),
      clean,
    ).faults,
    [],
    'a warning a case left for a later frame',
  );

  assert.deepEqual(
    judgeEngine(readRun(rows([1])), declaredRows, { code: 0xc0000005, signal: null, ended: null }).faults,
    ['the engine exited 0xC0000005 (STATUS_ACCESS_VIOLATION)'],
    "Windows' status by name",
  );
  assert.equal(exitNamed(-1073741819), '0xC0000005 (STATUS_ACCESS_VIOLATION)', 'signed as well');
  assert.deepEqual(
    judgeEngine(readRun(rows([1])), declaredRows, { code: 100, signal: null, ended: null }).faults,
    ["the engine exited 100 (gdUnit4's code for a case that failed or errored)"],
    "gdUnit4's own code by its meaning, so it does not read as a crash",
  );
  assert.equal(exitNamed(101), "101 (gdUnit4's code for orphan nodes left behind)", 'orphans');
  assert.equal(
    exitNamed(5),
    "5 (a code neither Godot nor gdUnit4 ends with, so most likely a quit(5) in the project's code the engine ran)",
    'a small code nothing of ours ends with is the project asking for it',
  );
  assert.equal(exitNamed(1), '1', "the engine's own failure stays a number");
  assert.equal(exitNamed(255), '255', 'and so does its failure at start');
  assert.equal(exitNamed(70000), '70000', 'a code nothing names stays a number');
  assert.equal(
    judgeEngine(readRun(rows([1])), declaredRows, { code: 0xc000012d, signal: null, ended: null }).starved,
    true,
    'the commit limit is the machine running out',
  );
  const starved = judgeEngine(
    readRun(`${rows([1])}\nERROR: Parameter "mem" is null.\n   at: alloc_static (core/os/memory.cpp:75)`),
    declaredRows,
    clean,
  );
  assert.equal(starved.starved, true, "the allocator's null is too");
  assert.ok(starved.faults.includes('the engine ran out of memory'), starved.faults.join('\n'));
  const sandboxStarved = (printed: string): readonly string[] => readRun(`${rows([1])}\n${printed}`).starved;
  const sandboxLine = 'ERROR: Sandbox construction exception: std::bad_alloc';
  assert.equal(
    sandboxStarved(`${sandboxLine}\n   at: load (src/sandbox.cpp:1039)`).length,
    1,
    'godot-sandbox failing to allocate, LF',
  );
  assert.equal(
    sandboxStarved(
      `${sandboxLine.replace('std::bad_alloc', 'bad allocation')}\r\n   at: load (src\\sandbox.cpp:1039)\r\n`,
    ).length,
    1,
    "MSVC's wording, CRLF and backslashes",
  );
  assert.equal(
    sandboxStarved(`${sandboxLine}\r\n   at: load (src/sandbox.cpp:1039)`).length,
    1,
    'std::bad_alloc, CRLF',
  );
  assert.deepEqual(
    sandboxStarved(`${sandboxLine}\n   at: push_error (core/variant/variant_utility.cpp:1118)`),
    [],
    "another file's location",
  );
  assert.deepEqual(sandboxStarved('caught std::bad_alloc'), [], 'the words alone');
  assert.deepEqual(
    sandboxStarved('ERROR: Sandbox construction exception: invalid ELF\n   at: load (src/sandbox.cpp:1039)'),
    [],
    'an exception that is not an allocation',
  );

  const leaked = judgeEngine(
    readRun(
      `${rows([1])}\nWARNING: ObjectDB instances leaked at exit (run with --verbose for details).\nERROR: 2 resources still in use at exit (run with --verbose for details).`,
    ),
    declaredRows,
    clean,
  );
  assert.deepEqual(
    leaked.faults,
    [
      'the engine exited holding what it should have freed: WARNING: ObjectDB instances leaked at exit (run with --verbose for details).',
      'the engine exited holding what it should have freed: ERROR: 2 resources still in use at exit (run with --verbose for details).',
    ],
    'leaks at exit, each once and not again as an engine error',
  );
  // As the engine words them now, one instance in the singular. A RID made through a server and
  // never freed is reported by the server alone, with no object counted beside it.
  for (const said of [
    'WARNING: 2 ObjectDB instances were leaked at exit (run with `--verbose` for details).',
    'ERROR: 1 resources still in use at exit (run with --verbose for details).',
    'WARNING: 1 RID of type "CanvasItem" was leaked.',
    'WARNING: 3 RIDs of type "CanvasItem" were leaked.',
  ]) {
    assert.deepEqual(
      judgeEngine(readRun(`${rows([1])}\n${said}`), declaredRows, clean).faults,
      [`the engine exited holding what it should have freed: ${said}`],
      said,
    );
  }
  const cycled = [{ script: 'res://cycled.gd', className: 'Cycled', property: 'parts' }];
  const leakedCycled = judgeEngine(
    readRun(
      `${rows([1])}\nWARNING: ObjectDB instances leaked at exit (run with --verbose for details).\nERROR: 2 resources still in use at exit (run with --verbose for details).`,
    ),
    { ...declaredRows, selfTyped: cycled },
    clean,
  );
  assert.deepEqual(
    leakedCycled.faults,
    [
      'the engine exited holding what it should have freed: WARNING: ObjectDB instances leaked at exit (run with --verbose for details).',
      'the engine exited holding what it should have freed: ERROR: 2 resources still in use at exit (run with --verbose for details). Godot never frees a script exporting an array or dictionary typed with its own class once a run has loaded it, and reports it as leaked at exit: res://cycled.gd (Cycled.parts) does, so a run loading it ends with this report whatever else it frees. Typed with a class it extends instead, as Array[Resource], it is freed.',
    ],
    'a script the engine never frees is named once, after the last of the lines it can account for',
  );
  assert.deepEqual(
    judgeEngine(readRun(rows([1])), { ...declaredRows, selfTyped: cycled }, clean).faults,
    [],
    'and a run that reported nothing held at exit says nothing of it',
  );
  // A verbose engine names what it held: objects counted by class, most first, and the resources
  // still in use with the project's own before its addons', eight named and the rest counted.
  const addonScripts = Array.from({ length: 8 }, (_, at) => `res://addons/kit/part_${String(at)}.gd`);
  const REFCOUNTED_SAID =
    'A RefCounted alive at exit is held by a cycle of references (two holding each other, or one holding a lambda that captures it) or by an Object never freed, rather than by a node left out of the tree. A WeakRef on one side of the cycle, or clearing the reference once done, frees it.';
  const verboseLeak = [
    rows([1]),
    'WARNING: 4 ObjectDB instances were leaked at exit (run with `--verbose` for details).',
    'Leaked instance: GDScript:9223372121294505547 - Reference count: 3',
    'Leaked instance: RefCounted:9223372050695979775 - Reference count: 1',
    'Leaked instance: RefCounted:9223372050695979776 - Reference count: 2',
    'Leaked instance: RefCounted:9223372050695979777 - Reference count: 1',
    'Hint: Leaked instances typically happen when nodes are removed from the scene tree.',
    ...addonScripts.slice(0, 4).map((path) => `Resource still in use: ${path} (GDScript)`),
    'Resource still in use: res://game/guide.gd (GDScript)',
    ...addonScripts.slice(4).map((path) => `Resource still in use: ${path} (GDScript)`),
    'Resource still in use: res://game/book.gd (GDScript)',
    'ERROR: 10 resources still in use at exit.',
  ].join('\n');
  assert.deepEqual(
    judgeEngine(readRun(verboseLeak), declaredRows, clean).faults,
    [
      'the engine exited holding what it should have freed: WARNING: 4 ObjectDB instances were leaked at exit.',
      `the engine exited holding what it should have freed: ERROR: 10 resources still in use at exit. The engine named them: objects left alive: 3 RefCounted, 1 GDScript; resources still in use: res://game/guide.gd, res://game/book.gd, ${addonScripts.slice(0, 6).join(', ')}, and 2 more. ${REFCOUNTED_SAID}`,
    ],
    'a verbose run names what was held after the last count',
  );
  // The one RefCounted a threaded load still running at quit leaves is no fault, alone or named.
  for (const said of [
    'WARNING: 1 ObjectDB instance was leaked at exit (run with `--verbose` for details).',
    'WARNING: 1 ObjectDB instance was leaked at exit (run with `--verbose` for details).\nLeaked instance: RefCounted:1 - Reference count: 1',
  ]) {
    assert.deepEqual(judgeEngine(readRun(`${rows([1])}\n${said}`), declaredRows, clean).faults, [], said);
  }
  assert.deepEqual(
    judgeEngine(
      readRun(
        `${rows([1])}\nWARNING: 1 ObjectDB instance was leaked at exit.\nERROR: 1 resources still in use at exit.`,
      ),
      declaredRows,
      clean,
    ).faults,
    ['the engine exited holding what it should have freed: ERROR: 1 resources still in use at exit.'],
    'and what else the engine held still fails',
  );
  assert.deepEqual(
    judgeEngine(
      readRun(
        `${rows([1])}\nWARNING: 1 ObjectDB instance was leaked at exit (run with \`--verbose\` for details).\nLeaked instance: Node:1 - Reference count: 0`,
      ),
      declaredRows,
      clean,
    ).faults,
    [
      'the engine exited holding what it should have freed: WARNING: 1 ObjectDB instance was leaked at exit. The engine named them: objects left alive: 1 Node.',
    ],
    'and says what holds a RefCounted only when one was left',
  );

  // Below 4.8 the runner's markers say whether the engine's shutdown cleared every script. One that
  // stopped part way reports what it never reached, so its leaks are noted and not counted. A walk
  // that went whole, or a run without the markers, as on 4.8, counts them.
  const leakLines =
    'WARNING: 1331 ObjectDB instances were leaked at exit (run with `--verbose` for details).\nERROR: 391 resources still in use at exit (run with --verbose for details).';
  const stopped = judgeEngine(readRun(`${rows([1])}\n${WALK_BEGAN}\n${leakLines}`), declaredRows, clean);
  assert.deepEqual(
    [stopped.passed, stopped.faults, stopped.notes],
    [
      true,
      [],
      [
        `${WALK_STOPPED_SENTENCE} It said: WARNING: 1331 ObjectDB instances were leaked at exit (run with \`--verbose\` for details). ERROR: 391 resources still in use at exit (run with --verbose for details).`,
      ],
    ],
    'a walk that stopped part way notes its leaks',
  );
  assert.match(WALK_STOPPED_SENTENCE, /godot#117991, fixed in 4\.8 by godot#120976/);
  for (const [said, around] of [
    ['a walk that cleared every script', `${WALK_BEGAN}\n${leakLines}\n${WALK_ENDED}`],
    ['a run without the markers', leakLines],
    ['the oldest marker alone', `${leakLines}\n${WALK_ENDED}`],
  ] as const) {
    const judged = judgeEngine(readRun(`${rows([1])}\n${around}`), declaredRows, clean);
    assert.deepEqual(
      [judged.passed, judged.faults.length, judged.notes],
      [false, 2, []],
      `${said} counts its leaks: ${judged.faults.join('\n')}`,
    );
  }
  assert.deepEqual(
    judgeEngine(readRun(`${rows([1])}\n${WALK_BEGAN}`), declaredRows, clean).notes,
    [],
    'and a stopped walk with nothing reported notes nothing',
  );
  assert.deepEqual(
    [
      walkStoppedPartWay([WALK_BEGAN]),
      walkStoppedPartWay([WALK_BEGAN, WALK_ENDED]),
      walkStoppedPartWay([WALK_ENDED, WALK_BEGAN]),
      walkStoppedPartWay([]),
    ],
    [true, false, false, false],
  );

  const shortOfCases = judgeEngine(readRun(rows([1])), handed(['test_a', 'test_c'], {}), clean);
  assert.deepEqual(
    shortOfCases.faults,
    [
      `${S_TEST} closed without running test_c`,
      `${S_TEST} ran test_p, which gdharness did not read as cases of it to run here, so its plan of the cases was wrong`,
      `an engine error in ${S_TEST} > test_p:0 (1): row said${declareIt}`,
    ],
    'a case planned and never run, and one run unplanned',
  );

  const elsewhere = judgeEngine(
    readRun(rows([1])),
    {
      suites: [...declaredRows.suites, { path: 'res://tests/other_test.gd', cases: ['test_x'] }],
      expected: declaredRows.expected,
    },
    clean,
  );
  assert.deepEqual(
    elsewhere.faults,
    ['res://tests/other_test.gd never started'],
    'a suite handed over and never opened',
  );
  assert.deepEqual(elsewhere.passedSuites, [S_TEST], 'the other one still passed');

  const hooked = judgeEngine(
    readRun(
      cannedRun(
        [caseLine(S_TEST, 'test_a', 'STARTED'), caseLine(S_TEST, 'test_a', 'PASSED', '5ms')],
        'FAILED',
      ),
    ),
    handed(['test_a']),
    clean,
  );
  assert.deepEqual(
    hooked.faults,
    [`${S_TEST} reported FAILED with every case passing, so a hook failed`],
    'a failing before or after',
  );

  const failing = judgeEngine(
    readRun(
      cannedRun(
        [
          caseLine(S_TEST, 'test_a', 'STARTED'),
          caseLine(S_TEST, 'test_a', 'FAILED', '5ms'),
          '  Report:',
          '  Expecting: 2 but was 1',
          '',
          'an unrelated line',
        ],
        'FAILED',
      ),
    ),
    handed(['test_a']),
    { code: 100, signal: null, ended: null },
  );
  assert.deepEqual(
    failing.faults,
    [`${S_TEST} > test_a failed: FAILED: ${S_TEST}:1`],
    "gdUnit4's 100 beside a failed case adds nothing to the case's own failure",
  );

  // No suite opened, as an engine handed none prints: one that opened a suite it was not handed
  // is a fault of its own.
  const nothing = judgeEngine(
    readRun(
      [
        'Godot Engine v4.7.2.stable.official - https://godotengine.org',
        'Executed test suites: (0/0)',
        'Executed test cases : (0/0)',
        ' Exit code: 0',
      ].join('\r\n'),
      [parseJUnit('<testsuites></testsuites>')],
    ),
    { suites: [], expected: { errors: {}, warnings: {} } },
    clean,
  );
  assert.deepEqual(nothing.faults, ['the run executed no test case at all, whatever it exited with']);

  const unloadable = judgeEngine(
    readRun(
      [
        'Script errors were detected during test discovery!',
        '  Parse Error: Unexpected "}".',
        '  at res://tests/bad_test.gd:3',
        'Executed test cases : (0/0)',
      ].join('\n'),
      [parseJUnit('<testsuites></testsuites>')],
    ),
    { suites: [], expected: { errors: {}, warnings: {} } },
    { code: 105, signal: null, ended: null },
  );
  assert.deepEqual(unloadable.faults, [
    "the engine exited 105 (gdUnit4's code for scripts that did not compile)",
    'gdUnit4 could not load res://tests/bad_test.gd:3: Parse Error: Unexpected "}"., so it ran nothing',
    'the run executed no test case at all, whatever it exited with',
  ]);

  const ended = judgeEngine(
    readRun([`Run Test Suite: ${S_TEST}`, caseLine(S_TEST, 'test_a', 'STARTED')].join('\n')),
    handed(['test_a']),
    { code: 1, signal: null, ended: 'the engine printed nothing for 300 s, so it was ended' },
  );
  assert.deepEqual(ended.faults, [
    'the engine printed nothing for 300 s, so it was ended',
    'the run wrote no JUnit report',
    `${S_TEST} never finished`,
  ]);
  assert.match(ended.shown.join('\n'), /test_a STARTED$/, 'a run cut short shows how it ended');
}

/**
 * A crash is read from the report Godot's crash handler printed rather than from the exit code: a
 * windowed engine on Windows that crashed this way exited 5, and the run was said to have called
 * quit(5). A crash inside the engine's report on its call queue overflowing is named as the
 * overflow, from the frames of the build that has them or from the line only that report prints.
 */
/**
 * The judge names what went wrong where no reading of the handed suites reaches it: a suite the
 * engine ran unasked, a row tried again, a case the engine ended in, a line of a size that stalled
 * the reader, and a project error quoting the engine's leak report.
 */
export function testAJudgedRunNamesWhatNoHandedSuiteShows(): void {
  const clean = { code: 0, signal: null, ended: null };
  const header = 'Godot Engine v4.7.2.stable.official - https://godotengine.org';
  const handed = (cases: readonly string[], expected: Record<string, readonly string[]> = {}) => ({
    suites: [{ path: S_TEST, cases }],
    expected: { errors: { [S_TEST]: expected }, warnings: {} },
  });

  const other = 'res://tests/other_test.gd';
  const closed = (verdict: string): string =>
    `Statistics: 1 test cases | 0 errors | 0 failures | 0 flaky | 0 skipped | 0 orphans | ${verdict} 5ms`;
  const unasked = [
    header,
    `Run Test Suite: ${S_TEST}`,
    caseLine(S_TEST, 'test_a', 'STARTED'),
    caseLine(S_TEST, 'test_a', 'PASSED', '5ms'),
    closed('PASSED'),
    `Run Test Suite: ${other}`,
    caseLine(other, 'test_b', 'STARTED'),
    caseLine(other, 'test_b', 'FAILED', '5ms'),
    closed('FAILED'),
    '',
    'Executed test suites: (2/2)',
    'Executed test cases : (2/2)',
    ' Exit code: 100',
  ].join('\r\n');
  const ranUnasked = judgeEngine(readRun(unasked), handed(['test_a']), { ...clean, code: 100 });
  assert.deepEqual(
    ranUnasked.faults,
    [`${other} ran here, which gdharness did not hand this engine, so its plan of the suites was wrong`],
    'a suite nothing handed the engine fails the run it ran in',
  );
  assert.equal(ranUnasked.passed, false);
  assert.deepEqual(ranUnasked.passedSuites, [S_TEST], 'and the suite that was handed still passed');

  const row = 'test_p:0 (1)';
  const retried = readRun(
    cannedRun([
      caseLine(S_TEST, row, 'STARTED'),
      caseLine(S_TEST, row, 'FAILED (retry 1)', '3ms'),
      caseLine(S_TEST, row, 'STARTED'),
      caseLine(S_TEST, row, 'PASSED', '3ms'),
    ]),
  );
  assert.deepEqual(
    retried.suites.get(S_TEST)?.cases.map((ran) => [ran.row, ran.verdict]),
    [
      [0, 'FAILED'],
      [0, 'PASSED'],
    ],
    'both tries of the row are read',
  );
  const dealtRows = [{ path: S_TEST, cases: ['test_p'], rows: { test_p: { only: [0] } } }];
  assert.deepEqual(
    rowsAcross([{ handed: dealtRows, printed: retried }]),
    [],
    'a row one engine tried twice ran in one engine',
  );
  assert.deepEqual(
    rowsAcross([
      { handed: dealtRows, printed: retried },
      { handed: dealtRows, printed: retried },
    ]).map((fault) => fault.fault),
    [`${S_TEST} > test_p ran row 0 in more than one engine`],
    'and a row two engines ran is still said',
  );

  const endedIn = (...printed: string[]): string =>
    [header, `Run Test Suite: ${S_TEST}`, caseLine(S_TEST, 'test_a', 'STARTED'), ...printed].join('\r\n');
  const killed = { code: null, signal: 'SIGSEGV', ended: null };
  const ended = [
    'the engine was ended by SIGSEGV',
    'the run wrote no JUnit report',
    `${S_TEST} never finished`,
  ];
  assert.deepEqual(
    judgeEngine(
      readRun(endedIn('ERROR: the store is closed')),
      handed(['test_a'], { test_a: ['the store is closed', 'said later'] }),
      killed,
    ).faults,
    ended,
    'a case the engine ended in printed what it declares, and owes nothing it had yet to print',
  );
  assert.deepEqual(
    judgeEngine(readRun(endedIn('ERROR: nobody declared this')), handed(['test_a']), killed).faults,
    [
      ...ended,
      `an engine error in ${S_TEST} > test_a: nobody declared this. If the suite prints it on purpose, list its text under "test_a" in the suite's GDHARNESS_EXPECTED_ERRORS`,
    ],
    'and an error it does not declare is still said',
  );

  const long = (line: string): { printed: ReturnType<typeof readRun>; ms: number } => {
    const began = performance.now();
    const printed = readRun(
      cannedRun([caseLine(S_TEST, 'test_a', 'STARTED'), line, caseLine(S_TEST, 'test_a', 'PASSED', '5ms')]),
    );
    return { printed, ms: performance.now() - began };
  };
  // Seconds where each took the better part of a minute, and far inside them on any machine.
  // Blanks with a letter after them: the pattern that stalled tried every blank as the text's end.
  const spaced = `said${' '.repeat(200_000)}x`;
  const blanks = long(`ERROR: ${spaced}   `);
  assert.deepEqual(
    blanks.printed.errors.map((error) => [error.text === spaced, error.text.length, error.during]),
    [[true, spaced.length, 'test_a']],
    'an error is read whole, without the blanks after it',
  );
  assert.ok(blanks.ms < 5000, `a line of 200,000 blanks is read in ${blanks.ms.toFixed(0)} ms`);
  const warned = long(`WARNING: ${spaced}   `);
  assert.deepEqual(
    warned.printed.errors.map((error) => [error.text === spaced, error.warning]),
    [[true, true]],
    'and a warning as an error is',
  );
  assert.ok(warned.ms < 5000, `a warning of 200,000 blanks is read in ${warned.ms.toFixed(0)} ms`);
  const paths = long(`${'res://a.gd > '.repeat(20_000)}x`);
  assert.deepEqual(
    paths.printed.suites.get(S_TEST)?.cases.map((ran) => ran.name),
    ['test_a'],
    'a line naming a script many times and closing on no verdict is no case',
  );
  assert.ok(paths.ms < 5000, `a line naming a script 20,000 times is read in ${paths.ms.toFixed(0)} ms`);
  assert.deepEqual(
    readRun(
      cannedRun([
        caseLine(S_TEST, 'test PASSED once', 'STARTED'),
        `  ${S_TEST} > test PASSED once FAILED (retry 2) 1min 2s 3ms   `,
      ]),
    )
      .suites.get(S_TEST)
      ?.cases.map((ran) => [ran.name, ran.verdict, ran.seconds]),
    [['test PASSED once', 'FAILED', 62.003]],
    'a case line is read from its end, so a name holding a verdict is the name',
  );

  const quoting = 'the editor said: 2 resources still in use at exit';
  const leak = 'ERROR: 2 resources still in use at exit (run with --verbose for details).';
  const quoted = (after: readonly string[]): string =>
    [
      cannedRun([
        caseLine(S_TEST, 'test_a', 'STARTED'),
        `ERROR: ${quoting}`,
        caseLine(S_TEST, 'test_a', 'PASSED', '5ms'),
      ]),
      ...after,
    ].join('\r\n');
  assert.deepEqual(
    judgeEngine(readRun(quoted([])), handed(['test_a'], { test_a: [quoting] }), clean).faults,
    [],
    "a project's error quoting the engine's report is the error its case declares",
  );
  const leaked = judgeEngine(readRun(quoted([leak])), handed(['test_a'], { test_a: [quoting] }), clean);
  assert.deepEqual(
    leaked.faults.map((fault) => fault.slice(0, 60 + leak.length)),
    [`the engine exited holding what it should have freed: ${leak}`.slice(0, 60 + leak.length)],
    "and the engine's own line is still what it held",
  );
}

export function testACrashIsReadFromTheCrashHandlersReport(): void {
  const handed = {
    suites: [{ path: S_TEST, cases: ['test_a', 'test_b'] }],
    expected: { errors: {}, warnings: {} },
  };
  const report = (build: string, frames: readonly string[]): string[] => [
    '================================================================',
    'CrashHandlerException: Program crashed with signal 11',
    `Engine version: Godot Engine v4.7.2.stable.official (${build})`,
    'Dumping the backtrace. Please include this when reporting the bug on: https://github.com/godotengine/godot/issues',
    'Load address: 7ff557fc0000',
    '[1] 7ff69c094d61 (main+40d4d61) - no debug info in PE/COFF executable',
    ...frames.map(
      (frame, at) => `[${String(at + 2)}] 7ff69baeb734 (${frame}) - no debug info in PE/COFF executable`,
    ),
    '-- END OF C++ BACKTRACE --',
    '================================================================',
  ];
  // Cut off in its second case, as a crash leaves it: no suite statistics and no summary.
  const ran = (...after: string[]): string =>
    [
      'Godot Engine v4.7.2.stable.official - https://godotengine.org',
      `\u001b[38;2;0;206;209mRun Test Suite: \u001b[0m\u001b[38;2;250;235;215m${S_TEST}\u001b[0m`,
      caseLine(S_TEST, 'test_a', 'STARTED'),
      caseLine(S_TEST, 'test_a', 'PASSED', '5ms'),
      caseLine(S_TEST, 'test_b', 'STARTED'),
      ...after,
    ].join('\r\n');
  const exited5 = { code: 5, signal: null, ended: null, freeBytes: 2.5 * 1024 ** 3 };
  const during = `while ${S_TEST} > test_b ran`;
  const overflow = `the engine's call queue overflowed ${during}: something queued deferred calls without end within one frame, most often a layout that changes the size it is laid out from in a deferred handler, so the frame never ends`;

  const official = 'ed1daf0bf001b61586d9930840f2f1394092c079';
  const queueFrames = ['main+3b2b734', 'main+3e0f4aa', 'main+3e1082a', 'main+3e0e831'];
  const inTheReport = judgeEngine(readRun(ran(...report(official, queueFrames))), handed, exited5).faults;
  assert.ok(
    inTheReport.includes(
      `the engine crashed ${during}, its crash handler reporting signal 11, with 2.5 GB of memory free as it ended`,
    ),
    inTheReport.join('\n'),
  );
  // The report is the crash, whatever code reached the judge: one cut to its low byte can read 0.
  const exited0 = { code: 0, signal: null, ended: null };
  const reportedBesideZero = judgeEngine(readRun(ran(...report(official, queueFrames))), handed, exited0);
  assert.ok(
    reportedBesideZero.faults.includes(`the engine crashed ${during}, its crash handler reporting signal 11`),
    reportedBesideZero.faults.join('\n'),
  );
  assert.deepEqual(
    judgeCompile(readRun([COMPILED_SAID, ...report(official, queueFrames)].join('\r\n')), exited0),
    ['the engine crashed, its crash handler reporting signal 11'],
    'and a compile check that crashed after compiling is no clean one',
  );
  assert.ok(
    inTheReport.includes(`${overflow}, and the engine crashed reporting the overflow`),
    inTheReport.join('\n'),
  );
  assert.ok(!inTheReport.some((fault) => fault.includes('quit(5)')), inTheReport.join('\n'));
  // Windows' handler for an exception names no signal.
  const unsignalled = report(official, []).map((line) =>
    line.replace('Program crashed with signal 11', 'Program crashed'),
  );
  const exception = judgeEngine(readRun(ran(...unsignalled)), handed, exited5).faults;
  assert.deepEqual(
    exception.filter((fault) => fault.startsWith('the engine')),
    [`the engine crashed ${during}, with 2.5 GB of memory free as it ended`],
    exception.join('\n'),
  );

  // The same frames under another build are other code, so only the crash is said.
  const elsewhere = judgeEngine(readRun(ran(...report('0'.repeat(40), queueFrames))), handed, exited5).faults;
  assert.ok(
    elsewhere.some((fault) => fault.startsWith(`the engine crashed ${during}`)),
    elsewhere.join('\n'),
  );
  assert.ok(!elsewhere.some((fault) => fault.includes('call queue')), elsewhere.join('\n'));
  // And one of the two frames alone is a crash somewhere else in the build.
  const oneFrame = judgeEngine(readRun(ran(...report(official, ['main+3e0f4aa']))), handed, exited5).faults;
  assert.ok(!oneFrame.some((fault) => fault.includes('call queue')), oneFrame.join('\n'));

  // A queue of callables the report does not crash on overflows for ever, printing the line only
  // that report prints, until the engine is ended for it.
  const silence = 'the engine printed nothing for 60 s';
  const endless = judgeEngine(readRun(ran('Object was deleted while awaiting a callback.')), handed, {
    code: null,
    signal: null,
    ended: silence,
  }).faults;
  assert.ok(endless.includes(silence), endless.join('\n'));
  assert.ok(endless.includes(overflow), endless.join('\n'));
}

/**
 * A row gdUnit4 skips because its data does not fit the case fails the run. gdUnit4 prints the row
 * passed and then a report saying it was skipped, and a run with other cases passing beside it was
 * called passed. The lines are gdUnit4's own, captured from a real run of rows a function returned.
 */
export function testARowSkippedForItsDataIsNoPass(): void {
  const clean = { code: 0, signal: null, ended: null };
  const handed = {
    suites: [{ path: S_TEST, cases: ['test_a', 'test_p'] }],
    expected: { errors: {}, warnings: {} },
  };
  const row = (index: number, value: number, skipped: boolean): string[] => [
    caseLine(S_TEST, `test_p:${String(index)} (${String(value)})`, 'STARTED'),
    caseLine(S_TEST, `test_p:${String(index)} (${String(value)})`, 'PASSED', '0ms'),
    ...(skipped
      ? [
          '  \u001b[38;2;0;206;209m\u001b[1m\u001b[4mReport:\u001b[0m',
          '  \u001b[38;2;128;128;128m\u001b[38;2;255;69;0mThis test is skipped!\u001b[0m',
          "  Reason: '\u001b[38;2;30;144;255m",
          `The test data set at index (${String(index)}) does not match the expected test parameters:`,
          '\ttest function: \u001b[38;2;255;250;250mfunc test...(a: int,b: int)\u001b[0m\u001b[38;2;30;144;255m',
          `\ttest input values: \u001b[38;2;255;250;250m[${String(value)}]\u001b[0m\u001b[38;2;30;144;255m`,
          "\u001b[0m'",
          '\u001b[0m\u001b[38;2;128;128;128m\u001b[0m',
        ]
      : []),
  ];
  const run = (skipped: boolean): string =>
    cannedRun([
      caseLine(S_TEST, 'test_a', 'STARTED'),
      caseLine(S_TEST, 'test_a', 'PASSED', '5ms'),
      ...row(0, 1, skipped),
      ...row(1, 3, skipped),
    ]);
  const fitting = judgeEngine(readRun(run(false)), handed, clean);
  assert.deepEqual([fitting.faults, fitting.passedSuites], [[], [S_TEST]], 'rows that ran pass');
  const reason = (index: number, value: number): string =>
    `The test data set at index (${String(index)}) does not match the expected test parameters:\n\ttest function: func test...(a: int,b: int)\n\ttest input values: [${String(value)}]`;
  assert.deepEqual(
    readRun(run(true)).mismatched,
    [
      { suite: S_TEST, name: 'test_p:0 (1)', reason: reason(0, 1) },
      { suite: S_TEST, name: 'test_p:1 (3)', reason: reason(1, 3) },
    ],
    'each skipped row with the reason gdUnit4 gave',
  );
  const skipped = judgeEngine(readRun(run(true)), handed, clean);
  assert.deepEqual(
    skipped.faults,
    [
      `${S_TEST} > test_p:0 (1) never ran: gdUnit4 skipped it, saying "${reason(0, 1)}"`,
      `${S_TEST} > test_p:1 (3) never ran: gdUnit4 skipped it, saying "${reason(1, 3)}"`,
    ],
    'rows skipped beside a case that passed',
  );
  assert.deepEqual(skipped.passedSuites, [], 'and the suite did not pass');

  // A case gdUnit4 cannot run as declared is printed the same way with its reason on one line, and
  // a case skipped with do_skip prints its own reason there, which is no pass either.
  const declaredRun = (skipReason: string): string =>
    cannedRun([
      caseLine(S_TEST, 'test_a', 'STARTED'),
      caseLine(S_TEST, 'test_a', 'PASSED', '0ms'),
      '  \u001b[38;2;0;206;209m\u001b[1m\u001b[4mReport:\u001b[0m',
      '  \u001b[38;2;128;128;128m\u001b[38;2;255;69;0mThis test is skipped!\u001b[0m',
      `  Reason: '\u001b[38;2;30;144;255m${skipReason}\u001b[0m'`,
      '\u001b[0m\u001b[38;2;128;128;128m\u001b[0m',
      caseLine(S_TEST, 'test_p', 'STARTED'),
      caseLine(S_TEST, 'test_p', 'PASSED', '5ms'),
    ]);
  const typo = `Unknown test case argument's ["value"] found.`;
  const unrunnable = judgeEngine(readRun(declaredRun(typo)), handed, clean);
  assert.deepEqual(
    [unrunnable.faults, unrunnable.passedSuites],
    [[`${S_TEST} > test_a never ran: gdUnit4 skipped it, saying "${typo}"`], []],
    'a case gdUnit4 cannot run as declared',
  );
  const onPurpose = judgeEngine(readRun(declaredRun('not yet')), handed, clean);
  assert.deepEqual(
    [onPurpose.faults, onPurpose.passedSuites],
    [[`${S_TEST} > test_a never ran: gdUnit4 skipped it, saying "not yet"`], []],
    'a case skipped with do_skip',
  );

  // The reason belongs to the case it is printed under. After the suite's statistics line no case is
  // open, so the same lines are no one's skip, and the line is read as the stray it is.
  const afterClose = readRun(
    [
      `Run Test Suite: ${S_TEST}`,
      caseLine(S_TEST, 'test_a', 'STARTED'),
      caseLine(S_TEST, 'test_a', 'PASSED', '0ms'),
      'Statistics: 1 test cases | 0 errors | 0 failures | 0 flaky | 0 skipped | 0 orphans | PASSED 1ms',
      `  Reason: '${typo}'`,
      "  The test data set at index (0) does not match the expected test parameters: a, b\n'",
      'ERROR: said after the close',
    ].join('\n'),
  );
  assert.deepEqual(
    [afterClose.unrunnable, afterClose.mismatched, afterClose.errors.map((error) => error.suite)],
    [[], [], [null]],
    'a skip reason printed after the suite closed',
  );
}

/**
 * The console lines of gdUnit4 and the engine's crash handler are known once, and every reader of
 * one answers alike: the judge, the progress reader and the game log.
 */
export function testEveryReaderOfTheConsoleKnowsALineAlike(): void {
  const clean = { code: 0, signal: null, ended: null };
  const lines: readonly [string, string, string | null][] = [
    ['  res://tests/s_test.gd > test_a FAILED 5ms', 'test_a', 'FAILED'],
    ['  res://tests/s_test.gd > test_a:1 (x, y) FAILED (retry 2) 1min 2s 30ms', 'test_a:1 (x, y)', 'FAILED'],
    ['  res://tests/s_test.gd > test_a FLAKY (2 retries) 9ms', 'test_a', 'FLAKY'],
    ['  res://tests/s_test.gd > test_a WARNING 5ms', 'test_a', 'WARNING'],
    ['  res://tests/s_test.gd > test_a ERROR 5ms', 'test_a', null],
    ['  res://tests/S_Test.cs > test_a FAILED 5ms', 'test_a', null],
  ];
  for (const [line, name, verdict] of lines) {
    const read = caseLineOf(line);
    assert.deepEqual(
      [read?.name, read?.verdict ?? null],
      verdict === null ? [undefined, null] : [name, verdict],
      `the case line ${line}`,
    );
    const progress = suitesPrinted([
      `Run Test Suite: ${S_TEST}`,
      line,
      'Statistics: 1 test cases | 0 errors | 1 failures | 0 flaky | 0 skipped | 0 orphans | FAILED 5ms',
    ]).finished[0]?.failed;
    assert.deepEqual(
      progress,
      verdict === 'FAILED' ? [name] : [],
      `the progress reader reads ${line} as the shared reader does`,
    );
    const log = new GameLog();
    log.append('stderr', `ERROR: bad\n${line}\n`);
    assert.deepEqual(
      log.all[0]?.detail ?? [],
      verdict === null ? [line.trim()] : [],
      `the game log takes ${line} as detail of the error above it only when it is no case line`,
    );
  }

  const coloured = '\u001b[38;2;0;206;209mRun Test Suite: \u001b[0mres://my tests/ticket_test.gd';
  assert.equal(
    suiteOpenedBy(coloured),
    null,
    'a line holding the colour codes is not stripped by the reader',
  );
  assert.deepEqual(
    [
      suiteOpenedBy('Run Test Suite: res://my tests/ticket_test.gd'),
      suiteOpenedBy('Run Test Suite: res://a.cs'),
    ],
    ['res://my tests/ticket_test.gd', null],
    'a suite path holding a space, and a script that is no GDScript',
  );
  assert.deepEqual(
    [...readRun(`${coloured}\n`).suites.keys()],
    ['res://my tests/ticket_test.gd'],
    'the judge opens the suite of a line the progress reader opens',
  );
  assert.deepEqual(
    suitesPrinted([
      'prefix Run Test Suite: res://a_test.gd',
      'Statistics: 0 test cases | 0 errors | 0 failures',
    ]).finished.map((suite) => suite.path),
    ['res://a_test.gd'],
    'and the progress reader opens the suite of a line after other text, which the judge does too',
  );
  assert.deepEqual([...readRun('x Run Test Suite: res://a_test.gd\n').suites.keys()], ['res://a_test.gd']);

  const handed = { suites: [{ path: S_TEST, cases: ['test_a'] }], expected: { errors: {}, warnings: {} } };
  for (const header of [
    'CrashHandlerException: Program crashed with signal 11',
    'handle_crash: Program crashed with signal 11',
  ]) {
    const crashed = judgeEngine(readRun(`${header}\nbacktrace\n`), handed, clean).faults[0];
    assert.equal(
      crashed,
      'the engine crashed, its crash handler reporting signal 11',
      `the judge knows ${header}`,
    );
    const log = new GameLog();
    log.append('stderr', `${header}\n  frame 1\n`);
    assert.deepEqual(
      [log.all.length, log.all[0]?.severity, log.all[0]?.detail],
      [1, 'error', ['frame 1']],
      `the game log knows ${header}`,
    );
  }
  assert.ok(CRASH_HEADER.test('handle_crash: Program crashed'), 'a handler naming no signal');
  assert.ok(!CRASH_HEADER.test('segfault_handler: Program crashed'), 'and no other handler');
  const other = new GameLog();
  other.append('stderr', 'segfault_handler: Program crashed with signal 11\n');
  assert.equal(other.count('error'), 0, 'the game log and the judge agree on a handler neither knows');
  assert.ok(
    !judgeEngine(readRun('segfault_handler: Program crashed with signal 11\n'), handed, clean).faults.some(
      (fault) => fault.includes('crash handler'),
    ),
  );
}

/**
 * A Windows exit status is named once. The judge names it in hex with its name, and a sentence about
 * an engine that ended with it says what it means, whichever side of the pair knew it first.
 */
export function testAWindowsExitStatusIsNamedTheSameEverywhere(): void {
  const statuses: readonly [number, string, string][] = [
    [0xc0000005, 'STATUS_ACCESS_VIOLATION', 'a crash on an access violation'],
    [0xc00000fd, 'STATUS_STACK_OVERFLOW', 'a crash on a stack overflow'],
    [0xc0000374, 'STATUS_HEAP_CORRUPTION', 'a crash on a corrupted heap'],
    [0xc0000017, 'STATUS_NO_MEMORY', 'a crash with no memory left'],
    [0xc0000142, 'STATUS_DLL_INIT_FAILED', 'a start that failed in a library it needs'],
    [
      0xc06d007e,
      'a module that could not be found (VcppException)',
      'a start that failed on a missing module',
    ],
  ];
  for (const [code, name, meaning] of statuses) {
    const hex = `0x${code.toString(16).toUpperCase()}`;
    assert.equal(exitNamed(code), `${hex} (${name})`, `the judge names ${hex}`);
    assert.equal(exitNamed(code | 0), `${hex} (${name})`, `and ${hex} signed`);
    assert.equal(
      howItEnded({ exitCode: code, exitSignal: null, failure: null }),
      `exit code ${hex}, ${meaning}`,
      `a sentence about the run names ${hex}`,
    );
  }
  assert.equal(exitNamed(0xc0000123), '3221225763', 'a status neither names is left as a number');
  assert.equal(
    howItEnded({ exitCode: 0xc0000123, exitSignal: null, failure: null }),
    'exit code 0xC0000123, a Windows error status',
  );
}

/**
 * How an engine's end is told: by the signal that ended it, by what stopped it, by the orphans the
 * runner named and by the version it printed, in the run and in the compile check alike.
 */
export function testAnEnginesEndIsJudgedByItsSignalItsOrphansAndItsVersion(): void {
  const handed = {
    suites: [{ path: S_TEST, cases: ['test_a'] }],
    expected: { errors: {}, warnings: {} },
  };
  const passing = [caseLine(S_TEST, 'test_a', 'STARTED'), caseLine(S_TEST, 'test_a', 'PASSED', '5ms')];
  const printed = readRun(cannedRun(passing, 'PASSED', 1));
  const judged = (end: Partial<{ code: number | null; signal: string | null; ended: string | null }>) =>
    judgeEngine(printed, handed, { code: null, signal: null, ended: null, ...end });
  assert.deepEqual(judged({ signal: 'SIGSEGV' }).faults, ['the engine was ended by SIGSEGV']);
  assert.deepEqual(judged({}).faults, ['the engine was ended by a signal'], 'a signal that is not named');
  assert.deepEqual(
    judgeEngine(printed, handed, { code: null, signal: 'SIGSEGV', ended: null, freeBytes: 2.5 * 1024 ** 3 })
      .faults,
    ['the engine was ended by SIGSEGV, with 2.5 GB of memory free as it ended'],
  );
  assert.deepEqual(
    judged({ signal: 'SIGKILL', ended: 'it printed nothing for 30 s, so it was ended' }).faults,
    ['it printed nothing for 30 s, so it was ended'],
    'what gdharness ended it for is said instead of the signal that followed',
  );
  assert.deepEqual(judged({ code: 0 }).faults, [], 'an engine that exited 0 after passing');

  const orphan =
    'gdharness orphans: res://tests/s_test.gd > test_a left 2: Timer, Node "Board" of res://board.gd';
  const leaking = readRun(cannedRun([...passing, orphan], 'PASSED', 1));
  const left = judgeEngine(leaking, handed, { code: 101, signal: null, ended: null });
  assert.deepEqual(
    [left.faults, left.passedSuites, left.passed],
    [
      [
        `${S_TEST} > test_a left 2 nodes neither freed nor in the tree, which gdUnit4 counts as orphans: Timer, Node "Board" of res://board.gd. Free each one, or make it with auto_free(), which frees it once the case is over.`,
      ],
      [],
      false,
    ],
    'the orphans the runner named explain gdUnit4 ending on 101, so the exit adds no fault',
  );
  assert.deepEqual(
    judged({ code: 101 }).faults,
    ["the engine exited 101 (gdUnit4's code for orphan nodes left behind)"],
    'a 101 with no orphan named is a fault of its own',
  );
  assert.deepEqual(
    judged({ code: 100 }).faults,
    ["the engine exited 100 (gdUnit4's code for a case that failed or errored)"],
    'and so is a 100 with no case failed',
  );

  const version = (said: string | null) =>
    judgeEngine(
      readRun(
        said === null
          ? cannedRun(passing, 'PASSED', 1).split('\r\n').slice(1).join('\r\n')
          : cannedRun(passing, 'PASSED', 1).replace('v4.7.2.stable.official', `v${said}`),
      ),
      { ...handed, godotVersion: '4.7.2' },
      { code: 0, signal: null, ended: null },
    ).faults;
  assert.deepEqual(version('4.7.2.stable.official'), [], 'a build of the version asked for');
  assert.deepEqual(version('4.6.1.stable.official'), [
    'the engine that ran is Godot 4.6.1.stable.official, not the 4.7.2 --godot-version asks for',
  ]);
  assert.deepEqual(version(null), [
    'the engine printed no version as it started, so it cannot be told to be Godot 4.7.2',
  ]);

  const compiled = (lines: readonly string[]) => readRun(`${lines.join('\n')}\n`);
  const compiledOk = [COMPILED_SAID];
  const none = { code: 0, signal: null, ended: null };
  assert.deepEqual(judgeCompile(compiled(compiledOk), none), [], 'a clean compile');
  assert.deepEqual(judgeCompile(compiled(compiledOk), { code: null, signal: 'SIGKILL', ended: null }), [
    'the engine was ended by SIGKILL',
  ]);
  assert.deepEqual(judgeCompile(compiled(compiledOk), { code: null, signal: null, ended: null }), [
    'the engine was ended by a signal',
  ]);
  assert.deepEqual(judgeCompile(compiled(compiledOk), { code: 0xc0000005, signal: null, ended: null }), [
    'the engine exited 0xC0000005 (STATUS_ACCESS_VIOLATION)',
  ]);
  assert.deepEqual(
    judgeCompile(compiled(compiledOk), { code: 3, signal: null, ended: 'it ran past its limit' }),
    ['it ran past its limit'],
    'what ended it is said instead of its code',
  );
  assert.deepEqual(
    judgeCompile(compiled(['CrashHandlerException: Program crashed with signal 11', COMPILED_SAID]), none),
    ['the engine crashed, its crash handler reporting signal 11'],
    'a crash report beside an exit of 0',
  );
  assert.deepEqual(judgeCompile(compiled([]), none), ['it never said it had compiled them']);
  assert.deepEqual(judgeCompile(compiled([...compiledOk, 'ERROR: boom']), none), ['an engine error: boom']);
  assert.deepEqual(
    judgeCompile(compiled([...compiledOk, 'WARNING: 4 ObjectDB instances were leaked at exit.']), none),
    [
      'the engine exited holding what it should have freed: WARNING: 4 ObjectDB instances were leaked at exit.',
    ],
    'what the engine held at exit',
  );
}

/**
 * The errors Godot raised while printing another reach the verdict from the log of the streams, and
 * the errors a suite declares are read from the file the runner wrote.
 */
export function testNestedErrorsAndDeclaredErrorsAreRead(): void {
  const entry = (severity: LogEntry['severity'], said: string, index: number): LogEntry => ({
    index,
    severity,
    source: 'stderr',
    text: said,
    detail: [],
  });
  const nested = 'While attempting to print an error, another error was printed:';
  const printed = readRun(
    cannedRun(
      [caseLine(S_TEST, 'test_a', 'STARTED'), caseLine(S_TEST, 'test_a', 'PASSED', '5ms')],
      'PASSED',
      1,
    ),
  );
  assert.equal(withNestedErrors(printed, []), printed, 'a log with none leaves the run as it was');
  assert.equal(
    withNestedErrors(printed, [entry('info', nested, 0), entry('info', 'Stack overflow', 1)]),
    printed,
    'a pair whose second entry is no error',
  );
  const joined = withNestedErrors(printed, [
    entry('info', nested, 0),
    entry('error', 'Stack overflow', 1),
    entry('info', 'something else', 2),
    entry('error', 'not nested', 3),
    entry('info', ` ${nested} `, 4),
    entry('error', 'Second overflow', 5),
  ]);
  assert.deepEqual(
    joined.errors.map((error) => [error.text, error.suite, error.during, error.warning, error.at]),
    [
      ['Stack overflow', null, null, false, printed.lines.length],
      ['Second overflow', null, null, false, printed.lines.length],
    ],
    'each pair adds one error that belongs to no suite',
  );
  const verdict = judgeEngine(
    joined,
    { suites: [{ path: S_TEST, cases: ['test_a'] }], expected: { errors: {}, warnings: {} } },
    { code: 0, signal: null, ended: null },
  );
  assert.deepEqual(
    [verdict.faults, verdict.unattributed],
    [
      [
        'an engine error outside every suite: Stack overflow',
        'an engine error outside every suite: Second overflow',
      ],
      true,
    ],
    'and fails the run',
  );

  const directory = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-expected-'));
  try {
    const written = (name: string, body: string): string => {
      const file = join(directory, name);
      writeFileSync(file, body);
      return file;
    };
    assert.deepEqual(
      readExpected(
        written(
          'good.json',
          JSON.stringify({
            errors: { [S_TEST]: { test_a: ['one', 'two'], test_b: ['x'] } },
            warnings: { [S_TEST]: { test_a: ['careful'] }, 'res://other.gd': {} },
          }),
        ),
      ),
      {
        errors: { [S_TEST]: { test_a: ['one', 'two'], test_b: ['x'] } },
        warnings: { [S_TEST]: { test_a: ['careful'] }, 'res://other.gd': {} },
      },
      'the errors and warnings each suite declares, by function',
    );
    assert.deepEqual(
      readExpected(
        written(
          'odd.json',
          JSON.stringify({
            errors: { [S_TEST]: { test_a: 'not a list', test_b: [1, 2], test_c: ['kept'] }, 'res://x.gd': 5 },
            warnings: [],
          }),
        ),
      ),
      { errors: { [S_TEST]: { test_c: ['kept'] }, 'res://x.gd': {} }, warnings: {} },
      'a part that is not the shape the runner writes declares nothing',
    );
    const nothing = { errors: {}, warnings: {} };
    assert.deepEqual(readExpected(written('broken.json', '{"errors": ')), nothing, 'a file cut short');
    assert.deepEqual(readExpected(written('array.json', '[1]')), nothing, 'a file that is no object');
    assert.deepEqual(readExpected(join(directory, 'missing.json')), nothing, 'no file');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}
