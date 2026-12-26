import assert from 'node:assert/strict';
import { EXIT_LEAK, heldAtExit, walkStoppedPartWay } from '../../src/engine-leaks.js';
import { answersTo, foldedRepeats, GameLog, type LogEntry } from '../../src/game-log.js';
import {
  discoveryListing,
  finishesASuite,
  hookFailuresPrinted,
  orphansPrinted,
  rowsIgnoredIn,
  suitesPrinted,
  whyNoReport,
} from '../../src/gdunit-console.js';
import { withNestedErrors } from '../../src/run-read.js';
import { compileErrorsIn, withoutListed } from '../../src/script-origins.js';
import { repeatingScriptError } from '../../src/server/test-endings.js';
import { DISTINCT_KEPT, progressRead, TestRunTally } from '../../src/test-tally.js';
import { readRun } from '../support/regression/console-reports.js';
import { aTalliedRun } from '../support/regression/fed-runs.js';

function aTalliedRound(n: number): { stream: 'stdout' | 'stderr'; text: string }[] {
  const suite = `res://tests/s${String(n % 4)}_test.gd`;
  return [
    {
      stream: 'stdout',
      text: [
        `Run Test Suite: ${suite}`,
        `  ${suite} > test_a STARTED`,
        `  ${suite} > test_a FAILED 1ms`,
        `MARK value ${String(n)}`,
        `gdharness ignored ${suite} > test_row:${String(n)}`,
        `gdharness orphans: ${suite} > test_a left 1: Node`,
        `  s_test > finalize()  Report:`,
        `  Expecting: 'true' but is 'false'\tat 'before' in ${suite}:${String(n)}`,
        `Statistics: 1 test cases | 0 errors | 1 failures | 0 flaky | 0 skipped | 1 orphans | FAILED 10ms`,
        '',
      ].join('\n'),
    },
    {
      stream: 'stderr',
      text: [
        `SCRIPT ERROR: uncaught ${String(n % 9)}`,
        `   at: test_a (${suite}:3)`,
        'SCRIPT ERROR: looping again',
        '   at: _process (res://loop.gd:7)',
        `ERROR: Failed to compile ${String(n % 5)}`,
        `   at: GDScript::reload (res://broken_${String(n % 5)}.gd:4)`,
        `WARNING: warned ${String(n % 11)}`,
        '   at: thing (core/thing.cpp:1)',
        'While attempting to print an error, another error was printed:',
        `ERROR: nested ${String(n % 3)}`,
        '   at: print (core/print.cpp:2)',
        '',
      ].join('\n'),
    },
  ];
}

export function testATestRunsTallyUnderItsBoundsReadsAsTheWholeLog(): void {
  const printed = [
    ...Array.from({ length: 300 }, (_round, n) => aTalliedRound(n)).flat(),
    {
      stream: 'stderr' as const,
      text: 'WARNING: ObjectDB instances leaked at exit\nERROR: 2 resources still in use at exit\n',
    },
    { stream: 'stdout' as const, text: 'Overall Summary: 300 test cases | 300 orphans\n' },
    { stream: 'stderr' as const, text: 'SCRIPT ERROR: looping again\n   at: _process (res://loop.gd:7)\n' },
  ];
  const { tally, whole } = aTalliedRun(printed, 20);
  const all = whole.all;
  const said = all.filter((entry) => answersTo(entry, 'info', undefined)).map((entry) => entry.text);
  const byScript = (entry: LogEntry): boolean => whole.raisedByScript(entry);
  const uncaught = all.filter((entry) => byScript(entry));
  assert.deepEqual(
    {
      engine: tally.engine.result(),
      printed: tally.entriesWithout([], 60),
      uncaught: [
        tally.uncaught.count,
        tally.uncaught.first?.text,
        [...tally.uncaught.texts],
        tally.uncaught.folded.result(),
      ],
      compileErrors: tally.compileErrors,
      nested: tally.nested,
      leaked: [...tally.leaked],
      walk: tally.walk.result(),
      held: tally.held.result(),
      hooks: tally.hooks.result(),
      orphans: tally.orphans.result(),
      rows: tally.rowsIgnored.result(),
      suites: tally.suites.result(),
      noReport: tally.noReport.result()('res://tests'),
      discovery: tally.discovery.result(),
      repeated: repeatingScriptError(tally.repeats),
      echoed: tally.echoed?.result(),
      capped: tally.capped(),
    },
    {
      engine: foldedRepeats(all.filter((entry) => answersTo(entry, 'warning', undefined))),
      printed: foldedRepeats(all).slice(0, 60),
      uncaught: [
        uncaught.length,
        uncaught[0]?.text,
        [...new Set(uncaught.map((entry) => entry.text))],
        foldedRepeats(uncaught),
      ],
      compileErrors: compileErrorsIn(all),
      nested: withNestedErrors(readRun(''), all).errors.map((error) => error.text),
      leaked: [...new Set(all.filter((entry) => EXIT_LEAK.test(entry.text)).map((entry) => entry.text))],
      walk: walkStoppedPartWay(all.map((entry) => entry.text)),
      held: heldAtExit(all.map((entry) => entry.text)),
      hooks: hookFailuresPrinted(said),
      orphans: orphansPrinted(said),
      rows: rowsIgnoredIn(said),
      suites: suitesPrinted(said),
      noReport: whyNoReport(said, 'res://tests'),
      discovery: discoveryListing(said),
      repeated: repeatingScriptError(all, byScript),
      echoed: whole.select({ severity: 'info', sinceLastCall: false, contains: 'MARK', limit: 200 }),
      capped: [],
    },
  );
  assert.ok(repeatingScriptError(all, byScript) !== null, 'the run ends on a repeated script error');
}

export function testATestRunsTallyPastItsBoundsSaysWhatItCut(): void {
  const many = DISTINCT_KEPT + 50;
  const lines = (count: number, line: (n: number) => string): string =>
    Array.from({ length: count }, (_line, n) => line(n)).join('');
  const printed = [
    {
      stream: 'stderr' as const,
      text: lines(many, (n) => `WARNING: warned ${String(n)}\n   at: thing (core/thing.cpp:1)\n`),
    },
    {
      stream: 'stderr' as const,
      text: lines(many, (n) => `SCRIPT ERROR: uncaught ${String(n)}\n   at: test_a (res://a.gd:3)\n`),
    },
    {
      stream: 'stderr' as const,
      text: lines(
        many,
        (n) => `ERROR: Failed ${String(n)}\n   at: GDScript::reload (res://b_${String(n)}.gd:4)\n`,
      ),
    },
    {
      stream: 'stderr' as const,
      text: lines(
        many,
        (n) =>
          `While attempting to print an error, another error was printed:\nERROR: nested ${String(n)}\n   at: p (c.cpp:1)\n`,
      ),
    },
    {
      stream: 'stderr' as const,
      text: lines(many, (n) => `ERROR: ${String(n)} resources still in use at exit\n   at: x (y.cpp:1)\n`),
    },
    {
      stream: 'stdout' as const,
      text: `  s_test > finalize()  Report:\n${lines(1050, (n) => `  part ${String(n)}\n`)}  Expecting: 1\tat 'before' in res://s_test.gd:5\n`,
    },
  ];
  const { tally, whole } = aTalliedRun(printed, 100);
  const all = whole.all;
  const warned = foldedRepeats(all.filter((entry) => answersTo(entry, 'warning', undefined)));
  const uncaught = foldedRepeats(all.filter((entry) => whole.raisedByScript(entry)));
  assert.deepEqual(
    {
      engine: tally.engine.result(),
      uncaught: [tally.uncaught.count, tally.uncaught.folded.result(), tally.uncaught.texts.size],
      compileErrors: tally.compileErrors,
      nested: tally.nested.length,
      leaked: tally.leaked.size,
      hook: tally.hooks.result()[0]?.message,
      errors: whole.count('error'),
      capped: tally.capped(),
    },
    {
      engine: warned.slice(-DISTINCT_KEPT),
      uncaught: [many, uncaught.slice(0, DISTINCT_KEPT), DISTINCT_KEPT],
      compileErrors: compileErrorsIn(all).slice(0, DISTINCT_KEPT),
      nested: DISTINCT_KEPT,
      leaked: DISTINCT_KEPT,
      hook: [...Array.from({ length: 1050 }, (_line, n) => `part ${String(n)}`), 'Expecting: 1'].join(' '),
      errors: all.filter((entry) => entry.severity === 'error').length,
      capped: [
        { list: 'compile errors', leftOut: 50 },
        {
          list: 'engine entries',
          leftOut: warned.slice(0, -DISTINCT_KEPT).reduce((sum, entry) => sum + (entry.times ?? 1), 0),
        },
        { list: 'leaks at exit', leftOut: 50 },
        { list: 'nested errors', leftOut: 50 },
        { list: 'repeated script errors', leftOut: 100 },
        { list: 'uncaught script errors', leftOut: 50 },
      ],
    },
  );
}

export function testAnUnreportedRunsEntriesAreCountedOverEveryLine(): void {
  const printed = [
    'Godot Engine v4.7.2.stable.official - https://godotengine.org',
    'Script errors were detected during test discovery!',
    '  Parse Error: Identifier "nope" not declared in the current scope.',
    '   at res://test/broken_test.gd:4',
    ...Array.from({ length: 24_000 }, (_line, n) => `frame ${String(n % 7)}`),
    'SCRIPT ERROR: Parse Error: Identifier "nope" not declared in the current scope.',
    '   at: GDScript::reload (res://test/broken_test.gd:4)',
  ].join('\n');
  const { tally, whole } = aTalliedRun([{ stream: 'stdout', text: `${printed}\n` }], 1000);
  const errors = tally.discovery.result()?.errors ?? [];
  assert.equal(errors.length, 1, 'the run lists one script it could not load');
  const mains = foldedRepeats(withoutListed(whole.all, errors)).slice(0, 60);
  assert.deepEqual(tally.entriesWithout(errors, 60), mains);
  assert.deepEqual(
    mains.filter((entry) => entry.text.startsWith('frame ')).map((entry) => [entry.text, entry.times]),
    Array.from({ length: 7 }, (_text, n) => [`frame ${String(n)}`, n < 24_000 % 7 ? 3429 : 3428]),
    'each counted over every line',
  );
  assert.deepEqual(tally.capped(), [], 'and nothing is cut');
}

export function testATestRunsProgressCountsTheSuitesItsLogLetGo(): void {
  const tally = new TestRunTally({
    autoloaded: new Map(),
    verbose: false,
    echo: undefined,
    shown: (entry) => entry,
    uncaught: () => false,
  });
  const bounded = new GameLog({
    most: 10,
    retired: (entry, byScript) => {
      tally.take(entry, byScript);
    },
  });
  const whole = new GameLog();
  const aSuite = (n: number): string => {
    const failing = n % 3 === 0;
    return [
      `Run Test Suite: res://tests/s${String(n)}_test.gd`,
      ...Array.from({ length: 15 }, (_line, at) => `print ${String(n)} ${String(at)}`),
      `Statistics: 1 test cases | 0 errors | ${failing ? 1 : 0} failures | 0 flaky | 0 skipped | 0 orphans | ${failing ? 'FAILED' : 'PASSED'} 1ms`,
      '',
    ].join('\n');
  };
  let read = 0;
  let wholeRead = 0;
  const looks: unknown[] = [];
  const expected: unknown[] = [];
  for (let n = 0; n < 12; n += 1) {
    const chunks = [
      aSuite(n),
      ...(n % 4 === 1 ? [`Run Test Suite: res://tests/x${String(n)}_test.gd\nquiet\n`] : []),
    ];
    for (const chunk of chunks) {
      bounded.append('stdout', chunk);
      whole.append('stdout', chunk);
    }
    const looked = progressRead(bounded, tally, read);
    read = looked.read;
    looks.push({ suites: looked.suites, finishedOne: looked.finishedOne });
    const entries = whole.all;
    expected.push({
      suites: suitesPrinted(entries.map((entry) => entry.text)),
      finishedOne: entries.slice(wholeRead).some((entry) => finishesASuite(entry.text)),
    });
    wholeRead = entries.length;
    const again = progressRead(bounded, tally, read);
    read = again.read;
    looks.push({ finishedOne: again.finishedOne });
    expected.push({ finishedOne: false });
  }
  assert.ok(bounded.retiredCount > 150, `the log let suites go: ${String(bounded.retiredCount)}`);
  assert.deepEqual(looks, expected);
}

export function testAnAutoloadThatDidNotCompileIsFoundAfterTheLogLetItGo(): void {
  const tally = new TestRunTally({
    autoloaded: new Map([['res://guard.gd', 'Guard']]),
    verbose: false,
    echo: undefined,
    shown: (entry) => entry,
    uncaught: () => false,
  });
  const bounded = new GameLog({
    most: 5,
    retired: (entry, byScript) => {
      tally.take(entry, byScript);
    },
  });
  bounded.append(
    'stderr',
    'ERROR: Failed to load script "res://guard.gd" with error "Parse error".\n   at: load (modules/gdscript/gdscript.cpp:1)\n',
  );
  bounded.append('stdout', Array.from({ length: 60 }, (_line, n) => `after ${String(n)}\n`).join(''));
  assert.ok(
    !bounded.heldFrom(0).entries.some((entry) => entry.text.startsWith('Failed to load')),
    'the log let the line go',
  );
  assert.deepEqual(tally.notCompiled, { name: 'Guard', path: 'res://guard.gd' });
}
