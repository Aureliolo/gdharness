import { syncSharedGdscript } from '../scripts/sync-shared-gd.js';
import { retireHelper } from '../src/desktop-process.js';
import {
  beginWindow,
  describeOpenHandles,
  openChildren,
  openTimers,
  testsThatLeftTimers,
  trackTimers,
} from './support/open-handles.js';
import { regressionCases } from './support/regression/cases.js';
import { stopServersOf, unansweredBy } from './support/server.js';
import { regressionPart } from './support/shards.js';
import { withTheSuitesOwnSlotVariables } from './support/slots.js';
import { endEnginesLeft, leftBehindBy, lookUnder, reportUnswept, sweepingFor } from './support/sweep.js';

const TESTS = await regressionCases();

async function main(): Promise<void> {
  syncSharedGdscript();
  trackTimers();
  const named = regressionsNamedOnTheCommandLine();
  if (named === null) {
    return;
  }
  const chosen = regressionsOfThisPart(named);
  if (chosen === null) {
    return;
  }

  const failed: string[] = [];
  const deadlineMs = Number(process.env['GDHARNESS_REGRESSION_DEADLINE_MS'] ?? 5 * 60_000);
  const budget = process.env['GDHARNESS_REGRESSION_BUDGET_MS'];
  const budgetMs = budget === undefined ? Number.POSITIVE_INFINITY : Number(budget);
  if (!(budgetMs > 0)) {
    console.error(
      `GDHARNESS_REGRESSION_BUDGET_MS is ${String(budget)}; it takes the run's time in milliseconds.`,
    );
    process.exitCode = 2;
    return;
  }
  const runEnds = Date.now() + budgetMs;
  const ranPast: string[] = [];
  const unreached: string[] = [];
  const run: RegressionRun = { failed, ranPast, deadlineMs, budgetMs, runEnds };
  for (const [index, test] of chosen.entries()) {
    if (Date.now() >= runEnds) {
      unreached.push(...chosen.slice(index).map((left) => left.name));
      break;
    }
    await runOneRegression(test, run);
  }
  sweepingFor(null);
  recordEnginesLeftRunning(await endEnginesLeft(), failed);

  await reportUnswept();
  await failTheTestsThatLeftTimers(failed);

  if (failed.length > 0 || unreached.length > 0) {
    reportRegressionFailures({ run, unreached, chosenCount: chosen.length });
  } else {
    console.log(`regression tests passed (${chosen.length})`);
  }
  process.exit(process.exitCode ?? 0);
}

async function failTheTestsThatLeftTimers(failed: string[]): Promise<void> {
  const timers = openTimers();
  const children = await openChildren();
  if (timers.length + children.length > 0) {
    console.error(`${timers.length + children.length} still open at the end of the run:`);
    for (const line of describeOpenHandles([...timers, ...children])) {
      console.error(line);
    }
  }
  for (const name of testsThatLeftTimers(timers)) {
    if (!failed.includes(name)) {
      failed.push(name);
    }
  }
}

type RegressionCase = () => void | Promise<void>;

interface RegressionRun {
  failed: string[];
  ranPast: string[];
  deadlineMs: number;
  budgetMs: number;
  runEnds: number;
}

function regressionsNamedOnTheCommandLine(): RegressionCase[] | null {
  const wanted = process.argv.slice(2).map((argument) => argument.toLowerCase());
  const named =
    wanted.length === 0
      ? TESTS
      : TESTS.filter((test) => wanted.some((word) => test.name.toLowerCase().includes(word)));
  if (named.length === 0) {
    console.error(`No regression is named ${process.argv.slice(2).join(' ')}.`);
    process.exitCode = 2;
    return null;
  }
  return named;
}

function regressionsOfThisPart(named: RegressionCase[]): RegressionCase[] | null {
  const shard = process.env['GDHARNESS_REGRESSION_SHARD'];
  const part = shard === undefined ? null : /^(\d+)\/(\d+)$/.exec(shard);
  if (shard !== undefined && (part === null || Number(part[1]) < 1 || Number(part[1]) > Number(part[2]))) {
    console.error(`GDHARNESS_REGRESSION_SHARD is ${shard}; it takes k/n, the kth part of n, such as 1/2.`);
    process.exitCode = 2;
    return null;
  }
  const inPart =
    part === null
      ? null
      : new Set(
          regressionPart(
            named.map((test) => test.name),
            Number(part[1]),
            Number(part[2]),
          ),
        );
  const chosen = inPart === null ? named : named.filter((test) => inPart.has(test.name));
  if (part !== null) {
    console.log(`part ${part[1]} of ${part[2]}: ${chosen.length} of ${named.length} regressions`);
  }
  return chosen;
}

function recordEnginesLeftRunning(
  engines: { pid: number; under: string; during: string | null }[],
  failed: string[],
): void {
  for (const { pid, under, during } of engines) {
    const name = during ?? 'a fixture';
    console.error(`${name} left engine ${pid} running under ${under}; it has been ended`);
    if (!failed.includes(name)) {
      failed.push(name);
    }
  }
}

function saidOfAFailure(error: unknown): string | undefined {
  return error instanceof Error
    ? error.stack
    : typeof error === 'object' && error !== null && 'message' in error
      ? `${Object.prototype.toString.call(error)}: ${String(error.message)}`
      : String(error);
}

async function runOneRegression(test: RegressionCase, run: RegressionRun): Promise<void> {
  const { failed, ranPast, deadlineMs, budgetMs, runEnds } = run;
  withTheSuitesOwnSlotVariables();
  sweepingFor(test.name);
  console.log(`start ${test.name}`);
  const endWindow = beginWindow(test.name);
  let passed = true;
  const began = Date.now();
  const allowedMs = Math.min(deadlineMs, runEnds - began);
  let deadline: NodeJS.Timeout | undefined;
  const running = Promise.resolve().then(() => test());
  running.catch(() => undefined);
  try {
    await Promise.race([
      running,
      new Promise<never>((_resolve, reject) => {
        deadline = setTimeout(() => {
          ranPast.push(test.name);
          const took = `${(allowedMs / 1000).toFixed(1)}s after it started${unansweredBy(test.name)}`;
          reject(
            new Error(
              allowedMs < deadlineMs
                ? `${test.name} was still running when the run's ${budgetMs / 1000}s ran out, ${took}`
                : `${test.name} was still running ${took}`,
            ),
          );
        }, allowedMs);
      }),
    ]);
  } catch (error) {
    passed = false;
    failed.push(test.name);
    console.error(`\n${test.name} failed\n${saidOfAFailure(error)}\n`);
  } finally {
    clearTimeout(deadline);
    endWindow();
  }
  const took = Date.now() - began;
  if (took >= 5_000) {
    console.log(`${test.name} took ${(took / 1000).toFixed(1)}s`);
  }
  if (ranPast.includes(test.name)) {
    lookUnder(test.name, await stopServersOf(test.name));
  }
  if (!passed || leftBehindBy(test.name)) {
    recordEnginesLeftRunning(await endEnginesLeft(test.name), failed);
  }
  await retireHelper();
}

function reportRegressionFailures(report: {
  run: RegressionRun;
  unreached: string[];
  chosenCount: number;
}): void {
  const { run, unreached, chosenCount } = report;
  if (run.failed.length > 0) {
    console.error(`${run.failed.length} of ${chosenCount} regressions failed:`);
    for (const name of run.failed) {
      console.error(`  ${name}`);
    }
  }
  if (unreached.length > 0) {
    console.error(
      `${unreached.length} of ${chosenCount} regressions were not reached before the run's ${run.budgetMs / 1000}s ran out:`,
    );
    for (const name of unreached) {
      console.error(`  ${name}`);
    }
  }
  process.exitCode = 1;
  if (run.ranPast.length > 0) {
    process.exit(1);
  }
}

await main();
