import { syncSharedGdscript } from '../scripts/sync-shared-gd.js';
import { retireHelper } from '../src/desktop.js';
import {
  beginWindow,
  describeOpenHandles,
  openChildren,
  openTimers,
  testsThatLeftTimers,
  trackTimers,
} from './support/open-handles.js';
import { regressionCases } from './support/regression/cases.js';
import { stopServersOf } from './support/server.js';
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
  // A regression that hangs fails by name rather than taking the leg's whole budget with it: a job
  // its own limit ends uploads no log, so nothing says which test it was. Five minutes is room for a
  // loaded runner, and a regression that comes near it on a CI leg is split.
  // The variable shortens it to check the deadline.
  const deadlineMs = Number(process.env['GDHARNESS_REGRESSION_DEADLINE_MS'] ?? 5 * 60_000);
  // The time the whole run has, which CI sets below the job's limit. A deadline alone did not keep
  // inside it: a part takes about twelve minutes of a twenty-minute job, so a test hanging for its
  // full deadline and the tests after it ran into the limit, and the job ended with no log again.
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
  // Whatever a test left referenced would keep this process, and the job waiting on it, alive past
  // the last line. The handles are named above, so the exit costs the next reader nothing.
  process.exit(process.exitCode ?? 0);
}

/**
 * Names what is still open once every test is done and fails each test that left a timer, since a
 * timer nobody cleared holds the process after the last line and the job after it. Children the
 * run started are named too, without failing anyone.
 */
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

/** One test of the list, as the runner takes it. */
type RegressionCase = () => void | Promise<void>;

/** What the runner keeps while it goes down the list. */
interface RegressionRun {
  failed: string[];
  ranPast: string[];
  deadlineMs: number;
  budgetMs: number;
  runEnds: number;
}

/** The tests the command line names, all of them when it names none, or null after saying none match. */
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

/** The tests of the part GDHARNESS_REGRESSION_SHARD names, or null after refusing it. */
function regressionsOfThisPart(named: RegressionCase[]): RegressionCase[] | null {
  // One part of the list, for CI to run the parts on several machines at once: run one after
  // another, the engine leg took fifteen minutes of a 23-minute run, nearly all of it waiting on
  // Godot processes. Split by measured weight, so the parts finish together.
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

/**
 * Fails each fixture that left an engine running, passed or not: it takes a core from every fixture
 * after it, and a frame rate case run beside one read the machine rather than the code. Looked for
 * at once after a failure or a directory left behind, since those are how it shows, and once more
 * over the whole run, since on Linux and macOS a held directory is removed all the same.
 */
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

/** What a rejection reads as in the log. */
function saidOfAFailure(error: unknown): string | undefined {
  // A thrown event is not an Error and prints as "[object ErrorEvent]", so its message is added.
  return error instanceof Error
    ? error.stack
    : typeof error === 'object' && error !== null && 'message' in error
      ? `${Object.prototype.toString.call(error)}: ${String(error.message)}`
      : String(error);
}

/** Runs one test against its deadline, then sweeps the engines and servers it left. */
async function runOneRegression(test: RegressionCase, run: RegressionRun): Promise<void> {
  const { failed, ranPast, deadlineMs, budgetMs, runEnds } = run;
  withTheSuitesOwnSlotVariables();
  sweepingFor(test.name);
  // Said before the test runs, since a job that never ends keeps no log and the live page is all
  // that names the test it was in.
  console.log(`start ${test.name}`);
  const endWindow = beginWindow(test.name);
  let passed = true;
  const began = Date.now();
  const allowedMs = Math.min(deadlineMs, runEnds - began);
  let deadline: NodeJS.Timeout | undefined;
  const running = Promise.resolve().then(() => test());
  // A test that settles after its deadline has nobody waiting on it any more.
  running.catch(() => undefined);
  try {
    await Promise.race([
      running,
      new Promise<never>((_resolve, reject) => {
        deadline = setTimeout(() => {
          ranPast.push(test.name);
          const took = `${(allowedMs / 1000).toFixed(1)}s after it started`;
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
  // Said for the slow ones, so a leg creeping towards its limit shows which tests are growing,
  // and so the weights the parts are split by (test/support/shards.ts) can be read off a run.
  const took = Date.now() - began;
  if (took >= 5_000) {
    console.log(`${test.name} took ${(took / 1000).toFixed(1)}s`);
  }
  if (ranPast.includes(test.name)) {
    // Still running, it never reached its own stops and sweeps.
    lookUnder(test.name, await stopServersOf(test.name));
  }
  if (!passed || leftBehindBy(test.name)) {
    recordEnginesLeftRunning(await endEnginesLeft(test.name), failed);
  }
  // The runner's own process shares one desktop helper across engine runs. It ends after the
  // sweeps, since a test past its deadline may still be using it, and a test that ended it
  // itself leaves nothing to end.
  await retireHelper();
}

/** Names every failed and unreached test and sets the exit code. */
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
  // A test past its deadline is still running and holds whatever it opened, which would keep
  // this process, and the job waiting on it, alive until the job's own limit.
  if (run.ranPast.length > 0) {
    process.exit(1);
  }
}

await main();
