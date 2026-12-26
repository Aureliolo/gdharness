import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Expected } from '../../../src/declared-errors.js';
import { CONTROL_SEQUENCE, caseLineOf, GameLog } from '../../../src/game-log.js';
import { parseJUnit, type TestReport } from '../../../src/junit.js';
import { funcOf } from '../../../src/run-printed.js';
import { readEngineLog as readEngineLogOf } from '../../../src/run-read.js';
import { testReported } from '../../../src/server/test-reported.js';
import { GodotServer } from '../../../src/server.js';
import { judgeEngine } from '../../../src/suite-judge.js';
import { TestRunTally } from '../../../src/test-tally.js';
import { asArray, get } from '../json.js';
import { isRecord } from '../json-rpc.js';
import { caseLine, readRun, reportsFromConsole } from './console-reports.js';

export function readEngineLog(
  path: string,
  nested: Parameters<typeof readEngineLogOf>[1],
  expected: Expected,
  chunkBytes?: number,
  reports?: readonly TestReport[],
): ReturnType<typeof readEngineLogOf> {
  return readEngineLogOf(
    path,
    nested,
    expected,
    chunkBytes,
    reports ?? (existsSync(path) ? reportsFromConsole(readFileSync(path, 'utf8')) : undefined),
  );
}

export interface FedCase {
  readonly name: string;
  readonly printed: readonly string[];
  readonly failure?: string;
  readonly skipped?: string;
}

export interface FedSuite {
  readonly path: string;
  readonly cases: readonly FedCase[];
  readonly closed: 'PASSED' | 'FAILED' | 'NEVER' | 'UNCLOSED';
}

export const FED_A = 'res://test/a_test.gd';

export function fedCase(path: string, name: string, verdict = 'PASSED', failure?: string): FedCase {
  return {
    name,
    printed: [caseLine(path, name, verdict, '12ms')],
    ...(failure === undefined ? {} : { failure }),
  };
}

interface FedRunAsked {
  readonly ignored?: readonly string[];
  readonly rowsIgnored?: readonly string[];
  readonly selected?: ReadonlyArray<{ readonly suite: string; readonly test: string }>;
  readonly handed?: readonly string[];
  readonly selectionIgnore?: readonly string[];
  readonly declared?: Expected;
  readonly logged?: boolean;
  readonly reported?: boolean;
}

function loggedFrom(printed: string): GameLog {
  const log = new GameLog();
  log.append('stdout', `${printed}\n`);
  return log;
}

export function fedRunAnswered(
  suites: readonly FedSuite[],
  exitCode = 0,
  asked: FedRunAsked = {},
): { answer: Record<string, unknown>; faults: readonly string[] } {
  const project = mkdtempSync(join(tmpdir(), 'gdharness-fed-run-'));
  try {
    writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
    const failing = (one: FedCase): boolean =>
      one.failure !== undefined ||
      one.printed.some((line) =>
        /^(?:FAILED|ERROR|ABORTED)/.test(caseLineOf(line.replaceAll(CONTROL_SEQUENCE, ''))?.verdict ?? ''),
      );
    const ran = suites.filter((suite) => suite.closed !== 'NEVER');
    const total = ran.reduce((sum, suite) => sum + suite.cases.length, 0);
    const declared = suites.map((suite) => ({
      path: suite.path,
      cases: [...new Set(suite.cases.map((one) => funcOf(one.name)))],
    }));
    const engineText = [
      'Godot Engine v4.7.2.stable.official - https://godotengine.org',
      ...(asked.rowsIgnored ?? []).map((row) => `gdharness ignored ${row}`),
      ...ran.flatMap((suite) => [
        `Run Test Suite: ${suite.path}`,
        ...suite.cases.flatMap((one) => [caseLine(suite.path, one.name, 'STARTED'), ...one.printed]),
        ...(suite.closed === 'UNCLOSED'
          ? []
          : [
              `Statistics: ${String(suite.cases.length)} test cases | 0 errors | 0 failures | 0 flaky | 0 skipped | 0 orphans | ${suite.closed} 40ms`,
              '',
            ]),
      ]),
      `Overall Summary: ${String(total)} test cases | 0 errors | 0 failures | 0 flaky | 0 skipped | 0 orphans |`,
      `Executed test suites: (${String(ran.length)}/${String(ran.length)})`,
      `Executed test cases : (${String(total)}/${String(total)})`,
      'Total execution time: 1s 0ms',
    ].join('\n');
    const xml = `<?xml version="1.0" encoding="UTF-8" ?><testsuites id="x" name="report_1" tests="1" failures="0" skipped="0" flaky="0" time="0">${ran
      .filter((suite) => suite.closed !== 'UNCLOSED')
      .map((suite) => {
        const name = suite.path.replace(/^.*\//, '').replace(/\.gd$/, '');
        const cases = suite.cases
          .map(
            (one) =>
              `<testcase name="${one.name}" classname="${name}" time="0.012">${
                !failing(one)
                  ? ''
                  : `<failure message="FAILED: ${suite.path}:5" type="FAILURE">${one.failure ?? 'Failed'}</failure>`
              }${
                one.skipped === undefined
                  ? ''
                  : `<skipped message="SKIPPED: ${suite.path}:5"><![CDATA[
This test is skipped!
  Reason: '${one.skipped}'
]]></skipped>`
              }</testcase>`,
          )
          .join('');
        const failures = suite.cases.filter(failing).length;
        return `<testsuite id="0" name="${name}" package="${suite.path.replace(/^res:\/\//, '').replace(/\/[^/]*$/, '')}" tests="${String(suite.cases.length)}" failures="${String(failures)}" errors="0" skipped="0" flaky="0" time="0.04">${cases}</testsuite>`;
      })
      .join('')}</testsuites>`;
    const reports = [parseJUnit(xml)];
    const { tally } = aTalliedRun([{ stream: 'stdout' as const, text: `${engineText}\n` }], 1000);
    const engineLog = join(project, 'engine.log');
    writeFileSync(engineLog, engineText);
    const word = ({ 0: 'passed', 100: 'failures' } as Record<number, string>)[exitCode] ?? 'other';
    const selected = asked.selected;
    const input = {
      args: {
        ...(asked.ignored === undefined ? {} : { ignore: asked.ignored }),
        ...(selected === undefined
          ? {}
          : { tests: selected.map((one) => `${one.suite.replace(/^.*\/|\.gd$/g, '')}:${one.test}`) }),
      },
      project: { value: { path: project } },
      asked: suites.map((suite) => suite.path),
      missing: [],
      missingNote: undefined,
      scripts: {
        suite: (path: string) => declared.filter((one) => one.path === path),
        suitesUnder: () => [],
      },
      selection: {
        value:
          selected === undefined
            ? null
            : {
                suites: [...new Set(selected.map((one) => one.suite))],
                selected,
                ignore: asked.selectionIgnore ?? [],
              },
      },
      notSuites: [],
      flags: { value: [] },
      declaredUnder: asked.ignored === undefined ? [] : declared,
      ignored: asked.ignored ?? [],
      engineEntries: [],
      engine: { note: null },
      run: {
        exitSignal: null,
        log: asked.logged === true ? loggedFrom(engineText) : new GameLog(),
        exitCode,
      },
      tally,
      report: parseJUnit(xml),
      casePrinted: readEngineLog(engineLog, [], asked.declared ?? NONE_EXPECTED, undefined, reports),
      uncaught: null,
      exitCode,
      verdict: word,
      ranAs: word,
      nothingRan: null,
      timedOut: false,
      capped: null,
      hung: false,
      silentForMs: 0,
      savesNote: undefined,
      scanned: {},
      windowSaid: {},
      printedLines: {},
      tookMs: 0,
      tookMsBy: {},
      classes: { payload: {} },
    };
    const server: unknown = Object.create(GodotServer.prototype);
    const response: unknown = Reflect.apply(testReported, undefined, [server, input]);
    const answer: unknown = JSON.parse(String(get(asArray(get(response, 'content'))[0], 'text')));
    assert.ok(isRecord(answer), 'the answer is an object');
    const handed = {
      suites: declared.filter((suite) => asked.handed?.includes(suite.path) ?? true),
      expected: asked.declared ?? NONE_EXPECTED,
    };
    return {
      answer,
      faults: judgeEngine(readRun(engineText, reports), handed, { code: exitCode, signal: null, ended: null })
        .faults,
    };
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

export const FED_B = 'res://test/b_test.gd';

export const NONE_EXPECTED = { errors: {}, warnings: {} };

export function aTalliedRun(
  printed: readonly { readonly stream: 'stdout' | 'stderr'; readonly text: string }[],
  most: number,
): { tally: TestRunTally; whole: GameLog } {
  const tally = new TestRunTally({
    autoloaded: new Map(),
    verbose: false,
    echo: 'MARK',
    shown: (entry) => entry,
    uncaught: (entry, byScript) =>
      byScript && !entry.detail.some((line) => line.includes('GdUnitGodotErrorAssertImpl.gd')),
  });
  const bounded = new GameLog({
    most,
    retired: (entry, byScript) => {
      tally.take(entry, byScript);
    },
  });
  const whole = new GameLog();
  for (const { stream, text: said } of printed) {
    bounded.append(stream, said);
    whole.append(stream, said);
  }
  bounded.finish();
  whole.finish();
  bounded.handOverHeld();
  return { tally, whole };
}
