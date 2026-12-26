import { rmSync } from 'node:fs';
import { join } from 'node:path';
import type { EnginePeak } from './engine-end.js';
import { CONTROL_SEQUENCE } from './game-log.js';
import { prependTo, readLog } from './log-read.js';
import { homeOf, KEPT_RUN_DIRECTORIES } from './run-directories.js';
import { casesRan, type EngineStart, named } from './run-printed.js';
import { COMPILE_CHECK, type Compiled, printCompiled } from './suite-compile.js';
import type { EnginePlan } from './suite-engine-plans.js';
import type { EngineRan, RunLogs } from './suite-launch.js';
import type { TestOptions } from './suite-options.js';
import { writeJson } from './whole-file.js';
import { gigabytes, plural } from './words.js';

export interface RunResult {
  readonly passed: boolean;
  readonly seconds: number;
  readonly problems: readonly string[];
  readonly suites: readonly {
    readonly path: string;
    readonly seconds: number;
    readonly loadSeconds: number | null;
    readonly beforeSeconds: number | null;
    readonly verdict: string;
    readonly engine: number;
  }[];
  readonly engines: readonly {
    readonly index: number;
    readonly lane: number;
    readonly startedAfter: number;
    readonly seconds: number;
    readonly startSeconds: number | null;
    readonly compiledSeconds: number | null;
    readonly dealt: number;
    readonly passed: boolean;
    readonly windowed: boolean;
    readonly suites: readonly string[];
    readonly log: string | null;
    readonly peakBytes: number | null;
    readonly peakSuite: string | null;
  }[];
  readonly logs: string | null;
  readonly slowCases?: readonly SlowCase[] | undefined;
  readonly wholeTreeReads?: readonly string[] | undefined;
  readonly changedWhileRunning?: readonly string[] | undefined;
  readonly enginesAsked: number;
  readonly slotsFree: number;
  readonly dealing: readonly string[];
}

interface SlowCase {
  readonly suite: string;
  readonly case: string;
  readonly seconds: number;
  readonly engine: number;
  readonly slot: number | null;
  readonly priority: string | null;
  readonly log: string;
}

export const LAST_RUN_FILE = 'last-run.json';

interface ResultTargets {
  readonly resultFile: string | null;
  readonly lastRunFile: string;
  readonly dealing: readonly string[];
  readonly engines: number;
  readonly slotsFree: number;
  readonly keepSlowerThanSeconds: number | null;
  readonly wholeTreeReads: readonly string[];
  readonly changedWhileRunning: readonly string[];
}

const SLOWEST_NAMED = 5;

function slowCasesSaid(
  ran: readonly EngineRan[],
  logs: RunLogs,
  limit: number | null,
  passed: boolean,
): { readonly named: readonly SlowCase[] | undefined; readonly logs: ReadonlySet<string> } {
  if (limit === null) {
    return { named: undefined, logs: new Set() };
  }
  const slow = slowCasesOf(ran, limit);
  const kept = slow.map((one) => ({ ...one, log: logs.named(one.log) }));
  printSlowCases(kept, limit, passed ? logs.shown : null);
  return { named: kept, logs: new Set(slow.map((one) => one.log)) };
}

function settleLogs(logs: RunLogs, passed: boolean, slow: ReadonlySet<string>): void {
  if (!passed) {
    logs.keep();
  } else if (slow.size > 0) {
    logs.keepOnly(slow);
  } else {
    rmSync(logs.directory, { recursive: true, force: true });
  }
}

export function report(
  ran: readonly EngineRan[],
  compiled: Compiled,
  across: readonly string[],
  uncollected: readonly string[],
  unkept: readonly string[],
  startedAt: number,
  logs: RunLogs,
  printOutput: boolean,
  targets: ResultTargets,
): number {
  if (printOutput) {
    printWhatEnginesPrinted(ran);
  }
  const failed = ran.filter((engine) => !engine.verdict.passed);
  printFailedEngines(failed, logs);
  printNotCounted(ran);
  printSection('the cases dealt by their rows, over every engine holding them:', across);
  printCompiled(compiled, logs);
  printUncollected(uncollected);
  printSection('what this run keeps for the next:', unkept);
  printSection('suites kept as depending on every file, by the read that did it:', targets.wholeTreeReads);
  printSection(
    'suites that passed and run again next time, by what changed while they ran:',
    targets.changedWhileRunning,
  );
  const took = (Date.now() - startedAt) / 1000;
  const closed = closedSuitesOf(ran);
  printTimings(ran, closed, compiled.inEngine === true);
  const outside = [...across, ...uncollected, ...unkept];
  const passed = failed.length === 0 && compiled.faults.length === 0 && outside.length === 0;
  const slow = slowCasesSaid(ran, logs, targets.keepSlowerThanSeconds, passed);
  const totals = totalsSaid(ran, took);
  console.log('');
  settleLogs(logs, passed, slow.logs);
  const unwritten = writeResult(targets, {
    passed,
    seconds: took,
    problems: [
      ...failed.flatMap((engine) =>
        engine.verdict.faults.map((fault) => `engine ${String(engine.index)}: ${fault}`),
      ),
      ...compiled.faults.map((fault) => `${COMPILE_CHECK}: ${fault}`),
      ...outside,
    ],
    suites: closed,
    engines: engineRecordsOf(ran, startedAt, logs, passed ? slow.logs : null),
    logs: passed && slow.logs.size === 0 ? null : logs.shown,
    ...(slow.named === undefined ? {} : { slowCases: slow.named }),
    ...(targets.wholeTreeReads.length === 0 ? {} : { wholeTreeReads: targets.wholeTreeReads }),
    ...(targets.changedWhileRunning.length === 0 ? {} : { changedWhileRunning: targets.changedWhileRunning }),
    enginesAsked: targets.engines,
    slotsFree: targets.slotsFree,
    dealing: targets.dealing,
  });
  if (passed) {
    console.log(`Passed: ${totals}`);
    return exitAfter(0, unwritten);
  }
  const problems = failed.reduce(
    (sum, engine) => sum + engine.verdict.faults.length,
    compiled.faults.length + outside.length,
  );
  console.log(`Failed: ${plural(problems, 'problem')}, listed above. Ran ${totals}`);
  console.log(
    `Every engine's output is kept under ${logs.shown} until ${String(KEPT_RUN_DIRECTORIES)} later runs have failed.`,
  );
  if (logs.shown !== logs.directory) {
    console.log(
      `That is a copy beside the main checkout. The run wrote them under ${logs.directory} in this worktree, and they go with it when the worktree is removed.`,
    );
  }
  return exitAfter(1, unwritten);
}

function printWhatEnginesPrinted(ran: readonly EngineRan[]): void {
  for (const engine of ran) {
    console.log('');
    console.log(
      `--- what engine ${String(engine.index)} printed, running ${named(engine.plan.suites.map((suite) => suite.path))}:`,
    );
    console.log(readLog(engine.log).replace(CONTROL_SEQUENCE, '').trimEnd());
  }
}

function printFailedEngines(failed: readonly EngineRan[], logs: RunLogs): void {
  for (const engine of failed) {
    const heading = `--- engine ${String(engine.index)}: ${plural(engine.plan.suites.length, 'suite')}, ${engine.seconds.toFixed(1)} s`;
    console.log('');
    console.log(heading);
    for (const fault of engine.verdict.faults) {
      console.log(`  ${fault}`);
    }
    const verdict = [`gdharness: ${heading.slice(4)}`, ...engine.verdict.faults.map((fault) => `  ${fault}`)];
    prependTo(engine.log, `${verdict.join('\n')}\n---\n`);
    if (engine.verdict.shown.length > 0) {
      console.log('');
      for (const line of engine.verdict.shown) {
        console.log(line);
      }
    }
    console.log(`everything it printed: ${logs.named(engine.log)}`);
  }
}

function printNotCounted(ran: readonly EngineRan[]): void {
  for (const engine of ran.filter((one) => one.verdict.notes.length > 0)) {
    console.log('');
    console.log(`--- engine ${String(engine.index)}, not counted against the run:`);
    for (const note of engine.verdict.notes) {
      console.log(`  ${note}`);
    }
  }
}

function printSection(heading: string, lines: readonly string[]): void {
  if (lines.length === 0) {
    return;
  }
  console.log('');
  console.log(`--- ${heading}`);
  for (const line of lines) {
    console.log(`  ${line}`);
  }
}

function closedSuitesOf(ran: readonly EngineRan[]) {
  return ran
    .flatMap((engine) =>
      [...engine.printed.suites.values()].flatMap((suite) =>
        suite.closed === null
          ? []
          : [
              {
                path: suite.path,
                seconds: suite.closed.seconds,
                loadSeconds: suite.setUp?.loadSeconds ?? null,
                beforeSeconds: suite.setUp?.beforeSeconds ?? null,
                verdict: suite.closed.verdict,
                engine: engine.index,
              },
            ],
      ),
    )
    .toSorted((a, b) => b.seconds - a.seconds);
}

export function slowCasesOf(
  ran: readonly Pick<EngineRan, 'index' | 'printed' | 'slot' | 'priority' | 'log'>[],
  limit: number,
): SlowCase[] {
  return ran
    .flatMap((engine) =>
      [...engine.printed.suites.values()].flatMap((suite) =>
        suite.cases
          .filter((one) => one.seconds > limit)
          .map((slow) => ({
            suite: suite.path,
            case: slow.name,
            seconds: slow.seconds,
            engine: engine.index,
            slot: engine.slot,
            priority: engine.priority,
            log: engine.log,
          })),
      ),
    )
    .toSorted((a, b) => b.seconds - a.seconds);
}

export function slowTimeSaid(seconds: number): string {
  return seconds.toFixed(3);
}

function printSlowCases(slow: readonly SlowCase[], limit: number, keptUnder: string | null): void {
  if (slow.length === 0) {
    return;
  }
  const where =
    keptUnder === null
      ? ''
      : `, their engines' logs kept under ${keptUnder} until ${String(KEPT_RUN_DIRECTORIES)} later runs have kept a slow log`;
  printSection(
    `cases slower than ${String(limit)} s${where}:`,
    slow.map(
      (one) =>
        `${one.suite} > ${one.case} ${slowTimeSaid(one.seconds)} s, engine ${String(one.engine)}, ${one.slot === null ? 'slot unknown' : `slot ${String(one.slot)}`}, ${one.priority === null ? 'priority not read' : `priority ${one.priority}`}: ${one.log}`,
    ),
  );
}

function printTimings(
  ran: readonly EngineRan[],
  closed: ReturnType<typeof closedSuitesOf>,
  checked: boolean,
): void {
  if (ran.length > 1) {
    console.log('');
    console.log(
      `The engines took ${ran.map((engine) => `${engine.seconds.toFixed(1)} s`).join(', ')}, dealt ${ran.map((engine) => `${engine.plan.cost.toFixed(1)} s`).join(', ')}.`,
    );
  }
  const peak = peakSaid(ran);
  if (peak !== null) {
    console.log(peak);
  }
  const starts = ran.flatMap((engine) => (engine.printed.started === null ? [] : [engine.printed.started]));
  if (starts.length > 0) {
    console.log(startsSaid(starts, checked));
  }
  const slowest = closed.slice(0, SLOWEST_NAMED);
  if (slowest.length > 1) {
    console.log(
      `The slowest suites: ${slowest.map((suite) => `${suite.path} ${suite.seconds.toFixed(1)} s`).join(', ')}.`,
    );
  }
}

function totalsSaid(ran: readonly EngineRan[], took: number): string {
  const cases = ran.reduce((sum, engine) => sum + casesRan(engine.printed), 0);
  const suites = new Set(ran.flatMap((engine) => engine.plan.suites.map((suite) => suite.path))).size;
  const longest = Math.max(0, ...ran.map((engine) => engine.seconds));
  return `${plural(cases, 'case')} in ${plural(suites, 'suite')} ${acrossSaid(ran)}, ${took.toFixed(1)} s. The longest engine took ${longest.toFixed(1)} s.`;
}

function engineRecordsOf(
  ran: readonly EngineRan[],
  startedAt: number,
  logs: RunLogs,
  kept: ReadonlySet<string> | null,
) {
  return ran.map((engine) => ({
    index: engine.index,
    lane: engine.plan.lane,
    startedAfter: (engine.began - startedAt) / 1000,
    seconds: engine.seconds,
    startSeconds: engine.printed.started?.seconds ?? null,
    compiledSeconds: engine.printed.started?.compiledSeconds ?? engine.printed.reusedCompiledSeconds,
    dealt: engine.plan.cost,
    passed: engine.verdict.passed,
    windowed: engine.plan.windowed,
    suites: engine.plan.suites.map((suite) => suite.path),
    log: kept === null || kept.has(engine.log) ? logs.named(engine.log) : null,
    peakBytes: engine.peak?.bytes ?? null,
    peakSuite: engine.peak?.suite ?? null,
  }));
}

export function peakSaid(ran: readonly Pick<EngineRan, 'index' | 'peak'>[]): string | null {
  let heaviest: { readonly index: number; readonly peak: EnginePeak } | null = null;
  for (const engine of ran) {
    if (engine.peak !== null && (heaviest === null || engine.peak.bytes > heaviest.peak.bytes)) {
      heaviest = { index: engine.index, peak: engine.peak };
    }
  }
  if (heaviest === null) {
    return null;
  }
  const where = heaviest.peak.suite === null ? '' : `, in ${heaviest.peak.suite}`;
  return `Peak memory: ${gigabytes(heaviest.peak.bytes)} GB (engine ${String(heaviest.index)}${where}).`;
}

export function startsSaid(starts: readonly EngineStart[], checked = false): string {
  const seconds = (all: readonly number[]): string => all.map((one) => `${one.toFixed(1)} s`).join(', ');
  const one = starts.length === 1;
  const of = (pick: (start: EngineStart) => number): string => seconds(starts.map(pick));
  return `Before ${one ? 'its' : 'their'} first suite the ${one ? 'engine' : 'engines'} spent ${of((start) => start.seconds)} starting: ${of((start) => start.autoloadsSeconds)} until ${one ? 'its' : 'their'} autoloads were up, ${of((start) => start.compiledSeconds)} compiling the suites and every script they reach, ${of((start) => start.foundSeconds)} finding the tests, ${of((start) => start.hooksSeconds)} loading the gdUnit4 session hooks, ${of((start) => start.madeSeconds)} making the runner, ${of((start) => start.firstFrameSeconds)} until ${one ? 'its' : 'their'} first frame, ${of((start) => start.setUpSeconds)} setting the runner up and ${of((start) => start.beganSeconds)} beginning the session.${checked ? ' The first engine also compiled every script of the run for the compile check, which its figures include.' : ''}`;
}

export function writeEarlyResult(
  targets: Pick<ResultTargets, 'resultFile' | 'lastRunFile' | 'engines'>,
  startedAt: number,
  problems: readonly string[],
  logs: string | null,
): string[] {
  return writeResult(targets, {
    passed: problems.length === 0,
    seconds: (Date.now() - startedAt) / 1000,
    problems,
    suites: [],
    engines: [],
    logs,
    enginesAsked: targets.engines,
    slotsFree: 0,
    dealing: [],
  });
}

export function acrossSaid(
  ran: ReadonlyArray<
    Pick<EngineRan, 'began' | 'seconds' | 'handedOn'> & { readonly plan: Pick<EnginePlan, 'windowed'> }
  >,
): string {
  const engines = ran.filter((share) => !share.handedOn);
  const windowed = engines.filter((engine) => engine.plan.windowed).length;
  const together = mostAtOnce(ran);
  const over = ran.length > engines.length ? ` over ${plural(ran.length, 'share')}` : '';
  const parts = [
    ...(windowed > 0 ? [`${String(windowed)} windowed`] : []),
    ...(together < engines.length ? [`at most ${String(together)} at once`] : []),
  ];
  return `across ${plural(engines.length, 'engine')}${over}${parts.length === 0 ? '' : ` (${parts.join(', ')})`}`;
}

function mostAtOnce(ran: readonly Pick<EngineRan, 'began' | 'seconds'>[]): number {
  const changes = ran
    .flatMap((engine): [number, number][] => [
      [engine.began, 1],
      [engine.began + engine.seconds * 1000, -1],
    ])
    .toSorted((a, b) => a[0] - b[0] || a[1] - b[1]);
  let running = 0;
  let most = 0;
  for (const [, change] of changes) {
    running += change;
    most = Math.max(most, running);
  }
  return most;
}

function writeResult(
  targets: Pick<ResultTargets, 'resultFile' | 'lastRunFile'>,
  result: RunResult,
): string[] {
  const files = [targets.lastRunFile, ...(targets.resultFile === null ? [] : [targets.resultFile])];
  return files.filter((file) => !writeJson(file, result));
}

export function exitAfter(code: number, unwritten: readonly string[]): number {
  for (const file of unwritten) {
    console.log(
      `The result could not be written to ${file}, which holds an earlier run's or nothing, so this run exits 1.`,
    );
  }
  return unwritten.length > 0 ? 1 : code;
}

export function writeRefusedResult(options: TestOptions, startedAt: number, error: unknown): void {
  writeEarlyResult(
    {
      resultFile: options.resultFile,
      lastRunFile: join(homeOf(options.projectPath), '.godot', 'gdharness', LAST_RUN_FILE),
      engines: options.engines,
    },
    startedAt,
    [error instanceof Error ? error.message : String(error)],
    null,
  );
}

export function printUncollected(uncollected: readonly string[]): void {
  if (uncollected.length === 0) {
    return;
  }
  console.log('');
  console.log('--- scripts among the suites that gdUnit4 never runs:');
  for (const fault of uncollected) {
    console.log(`  ${fault}`);
  }
}
