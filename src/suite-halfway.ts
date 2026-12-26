import type { EngineEnd } from './engine-end.js';
import { SuitesRead, suitesPrinted } from './gdunit-console.js';
import { casesRan, funcOf, type RunPrinted, rowOf, type SuitePrinted } from './run-printed.js';
import { type EngineAssignment, judgeEngine } from './suite-judge.js';
import type { HandedSuite } from './suite-rows.js';

export function withFinishedSuites(printed: RunPrinted): RunPrinted {
  const suites = new Map(printed.suites);
  for (const done of suitesPrinted(printed.lines).finished) {
    const held = suites.get(done.path);
    if (held?.closed != null) {
      continue;
    }
    suites.set(done.path, {
      path: done.path,
      cases: done.ran.map(({ name, verdict }) => ({
        name,
        func: funcOf(name),
        row: rowOf(name),
        verdict: verdict === 'FAILED' ? 'FAILED' : verdict === 'SKIPPED' ? 'SKIPPED' : 'PASSED',
        seconds: 0,
        message: null,
      })),
      closed: { verdict: done.failures + done.errors > 0 ? 'FAILED' : 'PASSED', seconds: 0 },
      printedClosing: true,
      setUp: held?.setUp ?? null,
    });
  }
  return { ...printed, suites };
}

export function finishedPassing(
  printed: RunPrinted,
  handed: EngineAssignment,
  end: EngineEnd = { code: 0, signal: null, ended: null },
): string[] {
  const verdict = judgeEngine({ ...printed, executed: printed.executed ?? casesRan(printed) }, handed, end);
  return verdict.unattributed
    ? []
    : verdict.passedSuites.filter((path) => printed.suites.get(path)?.closed != null);
}

export const PART_MARK = 'gdharness kept part ';

interface Halfway {
  readonly path: string;
  readonly ran: SuitePrinted['cases'];
  readonly passing: boolean;
}

export function ranOf(
  handed: HandedSuite,
  ran: readonly { readonly func: string; readonly row: number | null }[],
): HandedSuite {
  // Cases run one after another, so only the last one can have rows still to come.
  const last = ran.at(-1)?.func;
  const only = ran.flatMap(({ func, row }) => (func === last && row !== null ? [row] : []));
  const cases = [...new Set(ran.map(({ func }) => func))];
  const rows = Object.fromEntries(
    Object.entries(handed.rows ?? {}).filter(([func]) => func !== last && cases.includes(func)),
  );
  return {
    ...handed,
    cases,
    rows: last === undefined || only.length === 0 ? rows : { ...rows, [last]: { only } },
  };
}

export function halfwayOf(printed: RunPrinted, handed: EngineAssignment): Halfway | null {
  const at = printed.lines.findLastIndex((line) => line.startsWith(PART_MARK));
  const path = printed.lines[at]?.slice(PART_MARK.length).trim();
  const suite = handed.suites.find((one) => one.path === path);
  if (path === undefined || suite === undefined) {
    return null;
  }
  const read = new SuitesRead();
  let before: SuitePrinted['cases'] = [];
  for (const [index, line] of printed.lines.entries()) {
    if (index === at) {
      before = casesOf(read.runningRan);
    }
    read.take(line);
  }
  if (read.result().running !== path) {
    return null;
  }
  const ran = casesOf(read.runningRan);
  const suites = new Map(printed.suites).set(path, {
    path,
    cases: ran,
    closed: { verdict: 'PASSED', seconds: 0 },
    printedClosing: true,
    setUp: null,
  });
  const passing =
    ran.every(({ verdict }) => verdict === 'PASSED') &&
    finishedPassing(
      { ...printed, suites },
      {
        ...handed,
        suites: handed.suites.map((one) => (one === suite ? ranOf(suite, ran) : one)),
      },
    ).includes(path);
  // With no case running, after() may be all that is left, so the last case or row stays open for it.
  const all =
    printed.running?.during == null && suite.cases.every((func) => before.some((one) => one.func === func));
  return { path, ran: all ? before.slice(0, -1) : before, passing };
}

function casesOf(ran: readonly { readonly name: string; readonly verdict: string }[]): SuitePrinted['cases'] {
  return ran.map(({ name, verdict }) => ({
    name,
    func: funcOf(name),
    row: rowOf(name),
    verdict,
    seconds: 0,
    message: null,
  }));
}
