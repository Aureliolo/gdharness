import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { scriptsAutoloaded } from '../../src/autoload-failure.js';
import { foldedRepeats, forAnswer, GameLog } from '../../src/game-log.js';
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
import { asArray, get, text } from '../support/json.js';
import { parseTextContent, textOf } from '../support/json-rpc.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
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
 * A second test run over files nothing has touched starts no class cache engine, and a run after a
 * script gained or changed a class_name rebuilds and sees it. The skipped rebuild says so in
 * classes.rebuildSkipped.
 */
export async function testASecondTestRunOverUnchangedScriptsSkipsTheClassRebuild(): Promise<void> {
  const godotPath = resolveGodotPath();
  const gdunit = process.env['GDUNIT4_PATH'];
  if (!godotPath || !gdunit || !existsSync(join(gdunit, 'bin', 'GdUnitCmdTool.gd'))) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH or GDUNIT4_PATH names nothing usable.');
    }
    console.log('class rebuild skip regression skipped (Godot or gdUnit4 not found)');
    return;
  }
  const projectDir = mkdtempSync(join(tmpdir(), 'gdharness-class-skip-'));
  try {
    writeFileSync(
      join(projectDir, 'project.godot'),
      '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="ClassSkip"\n',
    );
    cpSync(gdunit, join(projectDir, 'addons', 'gdUnit4'), { recursive: true });
    mkdirSync(join(projectDir, 'suites'));
    const suite = (name: string): string =>
      `extends GdUnitTestSuite\n\n\nfunc test_uses_the_class() -> void:\n\tassert_int(${name}.new().value()).is_equal(7)\n`;
    const declare = (name: string): string =>
      `class_name ${name}\nextends RefCounted\n\n\nfunc value() -> int:\n\treturn 7\n`;
    const suitePath = join(projectDir, 'suites', 'uses_test.gd');
    const helperPath = join(projectDir, 'helper.gd');
    writeFileSync(helperPath, declare('SkipHelper'));
    writeFileSync(suitePath, suite('SkipHelper'));
    await withStdioServer(async (_call, request) => {
      const run = async (): Promise<unknown> => {
        const response = await request(
          'tools/call',
          { name: 'project_test', arguments: { projectPath: projectDir, path: 'res://suites' } },
          ENGINE_CALL_TIMEOUT_MS,
        );
        const blocks = asArray(get(response, 'result', 'content')).map((block) => String(get(block, 'text')));
        return JSON.parse(blocks.find((block) => block.trimStart().startsWith('{')) ?? '{}') as unknown;
      };
      const skipped = (answer: unknown): unknown => get(answer, 'classes', 'rebuildSkipped');
      const first = await run();
      assert.equal(get(first, 'passed'), true, JSON.stringify(first));
      assert.equal(skipped(first), undefined, `the first run rebuilds: ${JSON.stringify(first)}`);
      const second = await run();
      assert.equal(get(second, 'passed'), true, JSON.stringify(second));
      assert.equal(skipped(second), true, `nothing changed, so no rebuild: ${JSON.stringify(second)}`);
      // A class_name changed in an existing script, and the suite using the new name.
      writeFileSync(helperPath, declare('SkipRenamed'));
      writeFileSync(suitePath, suite('SkipRenamed'));
      const renamed = await run();
      assert.equal(get(renamed, 'passed'), true, JSON.stringify(renamed));
      assert.equal(skipped(renamed), undefined, `a changed script rebuilds: ${JSON.stringify(renamed)}`);
      // A new script with a class_name, used by the suite.
      writeFileSync(join(projectDir, 'another.gd'), declare('SkipAnother'));
      writeFileSync(suitePath, suite('SkipAnother'));
      const added = await run();
      assert.equal(get(added, 'passed'), true, JSON.stringify(added));
      assert.equal(skipped(added), undefined, `a new script rebuilds: ${JSON.stringify(added)}`);
    });
  } finally {
    sweep(projectDir);
  }
}
