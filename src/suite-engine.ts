import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, join, relative, sep } from 'node:path';
import process from 'node:process';
import { readExpected } from './declared-errors.js';
import type { EngineEnd } from './engine-end.js';
import { carryLaneFile } from './engine-lanes.js';
import { watchedEngine } from './engine-launch.js';
import { SHARES_IN, type ShareEnded, type ShareNext, shareText } from './engine-shares.js';
import { parseJUnit, type TestReport } from './junit.js';
import { hiddenWindowFlags } from './launch.js';
import { readLog } from './log-read.js';
import { capsFrames, viewportOf } from './project-settings.js';
import { funcOf, type RunPrinted, rowOf } from './run-printed.js';
import { readRun } from './run-read.js';
import { shippedListedRunner } from './setup.js';
import { doneWith, type FirstCheck, type HandedSlot } from './suite-compile.js';
import type { EnginePlan } from './suite-engine-plans.js';
import { finishedPassing, halfwayOf, PART_MARK, ranOf, withFinishedSuites } from './suite-halfway.js';
import { type EngineAssignment, judgeEngineGivingBack } from './suite-judge.js';
import { type EngineRan, type KeptShare, type Launch, slotOf, uptimeMs } from './suite-launch.js';
import { reachedBySuite } from './suite-reached.js';
import type { ShareReuse } from './suite-shares.js';
import type { SuiteTimes } from './suite-times.js';
import { plural } from './words.js';

const SILENCE_TIMES_TAKEN = 4;

export function silenceWhile(
  running: RunPrinted['running'],
  times: SuiteTimes,
  floorSeconds: number,
): number {
  const time = running === null ? undefined : times[running.suite];
  if (running === null || time === undefined) {
    return floorSeconds;
  }
  let taken: number | undefined;
  if (running.during === null || running.during === 'before') {
    const cases = Object.values(time.cases).reduce((sum, seconds) => sum + seconds, 0);
    taken = Math.max(0, time.seconds - cases);
  } else {
    const func = funcOf(running.during);
    const row = rowOf(running.during);
    taken = (row === null ? undefined : time.rows?.[func]?.[row]) ?? time.cases[func];
  }
  return Math.max(floorSeconds, SILENCE_TIMES_TAKEN * (taken ?? 0));
}

export function spawnedSaid(index: number, at: number, waited: number, seeded: number): string {
  return `gdharness timing: engine ${String(index)} spawned at ${String(at)} ms, slot wait ${String(waited)} ms, pipeline cache seed ${String(seeded)} ms`;
}

export async function runLane(
  launch: Launch,
  lane: ReadonlyArray<{ readonly plan: EnginePlan; readonly index: number }>,
  times: SuiteTimes,
  taken: string | null,
  handed?: HandedSlot,
): Promise<EngineRan[]> {
  const lock = taken ?? (await launch.slots.take());
  try {
    const ran: EngineRan[] = [];
    for (const { plan, index } of lane) {
      ran.push(await runEngine(launch, plan, index, times, lock));
    }
    return ran;
  } finally {
    doneWith(launch.slots, lock, handed);
  }
}

interface EngineFiles {
  readonly suites: string;
  readonly skipping: string;
  readonly rows: string;
  readonly expected: string;
  readonly reached: string;
}

function writtenEngineFiles(plan: EnginePlan, directory: string): EngineFiles {
  const files: EngineFiles = {
    suites: join(directory, 'suites.txt'),
    skipping: join(directory, 'skipping.txt'),
    rows: join(directory, 'rows.txt'),
    expected: join(directory, 'expected.json'),
    reached: join(directory, 'reached.jsonl'),
  };
  writeFileSync(files.suites, `${plan.suites.map((suite) => suite.path).join('\n')}\n`);
  writeFileSync(files.skipping, `${plan.skipping.join('\n')}\n`);
  writeFileSync(
    files.rows,
    `${plan.suites
      .flatMap((suite) =>
        Object.entries(suite.rows ?? {}).map(([func, share]) =>
          [
            `${suite.path}:${func}`,
            ...('only' in share ? ['only', ...share.only] : ['besides', ...share.besides]),
          ].join('\t'),
        ),
      )
      .join('\n')}\n`,
  );
  return files;
}

export function displayFlags(
  launch: Pick<Launch, 'projectPath' | 'engineArgs'>,
  plan: Pick<EnginePlan, 'windowed'>,
  platform: NodeJS.Platform = process.platform,
): string[] {
  if (!plan.windowed) {
    return ['--headless'];
  }
  const viewport = viewportOf(launch.projectPath);
  return [
    ...(viewport === null ? [] : ['--resolution', `${String(viewport.width)}x${String(viewport.height)}`]),
    ...(platform === 'win32' ? hiddenWindowFlags(launch.engineArgs, capsFrames(launch.projectPath)) : []),
  ];
}

function shareArguments(plan: EnginePlan, files: EngineFiles): string[] {
  return [
    // The engine keeps --accessibility to itself, so the runner is told to ask for the tree.
    ...(plan.accessible ? ['--ask-for-the-tree'] : []),
    '--suites-in',
    files.suites,
    '--skipping-in',
    files.skipping,
    '--rows-in',
    files.rows,
    '--html-report-off',
    '--compile-together',
    '--expected-out',
    files.expected,
    '--reached-out',
    files.reached,
  ];
}

function engineArguments(
  launch: Launch,
  plan: EnginePlan,
  directory: string,
  files: EngineFiles,
  sharesIn?: string,
  checkedIn: readonly string[] = [],
): string[] {
  return [
    ...displayFlags(launch, plan),
    '--audio-driver',
    'Dummy',
    ...(plan.accessible ? ['--accessibility', 'always'] : []),
    '--path',
    launch.projectPath,
    ...(launch.verbose ? ['--verbose'] : []),
    ...launch.engineArgs,
    '-s',
    shippedListedRunner(),
    ...(plan.windowed ? [] : ['--ignoreHeadlessMode']),
    '-c',
    // Named from res://, since gdUnit4 reads a path starting with a slash as one under res://: an
    // absolute path on Linux or macOS would put the reports in a tree of their own in the project.
    '-rd',
    `res://${relative(launch.projectPath, join(directory, 'reports')).split(sep).join('/')}`,
    '-rc',
    '1',
    '--',
    ...shareArguments(plan, files),
    ...(sharesIn === undefined ? [] : [SHARES_IN, sharesIn]),
    ...checkedIn,
  ];
}

export async function runEngine(
  launch: Launch,
  plan: EnginePlan,
  index: number,
  times: SuiteTimes,
  slot: string | null = null,
  reuse?: ShareReuse<EngineRan>,
  note?: string,
  check?: FirstCheck,
): Promise<EngineRan> {
  const directory = join(launch.runDirectory, `engine-${String(index)}`);
  mkdirSync(join(directory, 'user'), { recursive: true });
  const sharesIn = reuse === undefined ? undefined : join(directory, 'shares');
  if (sharesIn !== undefined) {
    mkdirSync(sharesIn, { recursive: true });
  }
  const files = writtenEngineFiles(plan, directory);
  const args = engineArguments(launch, plan, directory, files, sharesIn, check?.argumentsIn(directory));
  const log = join(directory, reuse === undefined ? 'engine.log' : 'process.log');
  const lock = slot ?? (await launch.slots.take());
  const waited = launch.slots.waitedFor(lock);
  const reports = join(directory, 'reports');
  const running = {
    share: {
      plan,
      index,
      directory,
      files,
      reports,
      reportsBefore: new Map<string, string>(),
      began: Date.now(),
      from: 0,
      slot: slotOf(lock),
      ...(note === undefined ? {} : { notes: [note] }),
      ...(check === undefined ? {} : { check }),
    },
  };
  const halfway = new HalfwayShares(launch);
  let end: EngineEnd;
  try {
    end = await watchedEngine(
      {
        ...launch,
        lane: plan.lane,
        ...(plan.windowed ? { windowed: true } : {}),
        spawned: (seeded) => {
          console.log(spawnedSaid(index, uptimeMs(), waited, seeded));
        },
      },
      lock,
      args,
      directory,
      log,
      launch.silenceFloorSeconds,
      (printed) => silenceWhile(printed.running, times, 0),
      reuse === undefined || sharesIn === undefined
        ? undefined
        : {
            directory: sharesIn,
            ended: (ended) => handedOn(launch, reuse, running, log, ended),
          },
      () => {
        launch.suiteFinished?.(finishedShare(launch, running.share, log));
      },
      (text) => {
        const share = halfway.look(text, running.share, log);
        if (share !== null) {
          launch.suiteFinished?.(share);
        }
      },
    );
  } finally {
    if (slot === null) {
      launch.slots.release(lock);
    }
  }
  const last = judgedShare(
    launch,
    running.share,
    log,
    end,
    undefined,
    reuse === undefined ? undefined : (paths) => reuse.unreached(running.share.plan, paths),
  );
  launch.judged?.(last);
  if (!foundNothingReused(running.share, last)) {
    return last;
  }
  const kept = join(running.share.directory, 'found-nothing.log');
  renameSync(last.log, kept);
  return await runEngine(
    launch,
    running.share.plan,
    running.share.index,
    times,
    slot,
    reuse,
    `ran again in a fresh engine, since the engine it was handed to after an earlier share found none of its cases, as ${kept} shows`,
  );
}

export function foundNothingReused(
  share: Pick<ShareRun, 'from' | 'plan'>,
  judged: Pick<EngineRan, 'printed'>,
): boolean {
  return (
    share.from > 0 &&
    share.plan.suites.length > 0 &&
    judged.printed.reusedCompiledSeconds === null &&
    judged.printed.suites.size === 0 &&
    judged.printed.leftOut.size === 0
  );
}

interface ShareRun {
  readonly plan: EnginePlan;
  readonly index: number;
  readonly directory: string;
  readonly files: EngineFiles;
  readonly reports: string;
  readonly reportsBefore: ReadonlyMap<string, string>;
  readonly began: number;
  readonly from: number;
  readonly slot: number | null;
  readonly notes?: readonly string[];
  readonly check?: FirstCheck;
}

async function handedOn(
  launch: Launch,
  reuse: ShareReuse<EngineRan>,
  running: { share: ShareRun },
  log: string,
  ended: ShareEnded,
): Promise<ShareNext | null> {
  const judged = judgedShare(launch, running.share, log, ended.end, ended.to);
  if (foundNothingReused(running.share, judged)) {
    launch.judged?.(judged);
    return null;
  }
  const drawn = await reuse.next(judged);
  if (drawn === null) {
    launch.judged?.(judged);
    return null;
  }
  reuse.done(judged);
  const directory = join(launch.runDirectory, `engine-${String(drawn.index)}`);
  mkdirSync(directory, { recursive: true });
  carryLaneFile(running.share.directory, directory);
  const files = writtenEngineFiles(drawn.plan, directory);
  running.share = {
    plan: drawn.plan,
    index: drawn.index,
    directory,
    files,
    reports: running.share.reports,
    reportsBefore: reportFiles(running.share.reports),
    began: Date.now(),
    from: ended.to,
    slot: running.share.slot,
  };
  return {
    args: shareArguments(drawn.plan, files),
    after: () => {
      launch.judged?.(judged);
    },
  };
}

function assignmentOf(launch: Launch, share: ShareRun): EngineAssignment {
  return {
    suites: share.plan.suites,
    expected: readExpected(share.files.expected),
    selfTyped: launch.selfTyped,
    godotVersion: launch.godotVersion,
    failsOnPushErrors: launch.failsOnPushErrors,
  };
}

const MAY_LOSE_A_PART = /ERROR|WARNING|FAILED|gdharness orphans/;

class HalfwayShares {
  private readonly launch: Launch;
  private readonly kept = new Set<string>();

  constructor(launch: Launch) {
    this.launch = launch;
  }

  look(text: string, share: ShareRun, log: string): KeptShare | null {
    if (!(text.includes(PART_MARK) || (this.kept.size > 0 && MAY_LOSE_A_PART.test(text)))) {
      return null;
    }
    const found = halfwayOf(readRun(shareSoFar(share, log)), assignmentOf(this.launch, share));
    const handed = share.plan.suites.find((suite) => suite.path === found?.path);
    if (found === null || handed === undefined) {
      return null;
    }
    const { path, ran, passing } = found;
    if (passing ? ran.length === 0 : !this.kept.delete(path)) {
      return null;
    }
    if (passing) {
      this.kept.add(path);
    }
    return {
      plan: { suites: [passing ? ranOf(handed, ran) : handed] },
      printed: {
        suites: new Map([[path, { path, cases: ran, closed: null, printedClosing: false, setUp: null }]]),
      },
      reached: share.files.reached,
      passing: passing ? [path] : [],
      halfway: reachedBySuite(share.files.reached, true),
    };
  }
}

function shareSoFar(share: ShareRun, log: string): string {
  const shareLog = join(share.directory, 'engine.log');
  return log === shareLog ? readLog(shareLog) : shareText(log, share.from);
}

function finishedShare(launch: Launch, share: ShareRun, log: string): KeptShare {
  const printed = withFinishedSuites(readRun(shareSoFar(share, log)));
  const passing = finishedPassing(printed, assignmentOf(launch, share));
  return {
    plan: { suites: share.plan.suites.filter((suite) => printed.suites.get(suite.path)?.closed != null) },
    printed,
    measured: printed,
    reached: share.files.reached,
    passing,
  };
}

function judgedShare(
  launch: Launch,
  share: ShareRun,
  log: string,
  end: EngineEnd,
  to?: number,
  giveBack?: (paths: string[]) => readonly string[],
): EngineRan {
  const shareLog = join(share.directory, 'engine.log');
  if (log !== shareLog) {
    const text = shareText(log, share.from, to);
    writeFileSync(shareLog, share.check === undefined ? text : share.check.cut(text, end));
  }
  const { reported, read } = reportedBy(share.reports, share.reportsBefore);
  const printed = readRun(readLog(shareLog), reported);
  const assignment = assignmentOf(launch, share);
  const mayGiveBack = giveBack !== undefined && !foundNothingReused(share, { printed });
  const { verdict: judged, handed: kept } = judgeEngineGivingBack(
    printed,
    assignment,
    end,
    mayGiveBack ? giveBack : () => [],
  );
  const written = reportsFault(share.reports, new Map([...share.reportsBefore, ...read]));
  const ran: EngineRan = {
    index: share.index,
    plan:
      kept.suites.length === share.plan.suites.length ? share.plan : { ...share.plan, suites: kept.suites },
    printed,
    verdict: {
      ...judged,
      ...(end.ended === null
        ? {}
        : { passedSuites: finishedPassing(withFinishedSuites(printed), assignment), unattributed: false }),
      ...(written === null ? {} : { passed: false, faults: [...judged.faults, written] }),
      notes: [...(share.notes ?? []), ...judged.notes],
    },
    log: shareLog,
    began: share.began,
    seconds: (Date.now() - share.began) / 1000,
    handedOn: share.from > 0,
    reached: share.files.reached,
    slot: share.slot,
    priority: end.priority ?? null,
    peak: end.peak ?? null,
  };
  return ran;
}

function reportedBy(
  reports: string,
  known: ReadonlyMap<string, string>,
): { readonly reported: readonly TestReport[] | undefined; readonly read: ReadonlyMap<string, string> } {
  const parsed: TestReport[] = [];
  const read = new Map<string, string>();
  for (const [file, seen] of reportFiles(reports)) {
    if (known.get(file) !== seen && basename(file) === JUNIT_FILE) {
      read.set(file, seen);
      try {
        parsed.push(parseJUnit(readFileSync(join(reports, file), 'utf8')));
      } catch {
        // Not a report gdUnit4 finished writing.
      }
    }
  }
  return { reported: parsed.length === 0 ? undefined : parsed, read };
}

const JUNIT_FILE = 'results.xml';

function reportFiles(reports: string): ReadonlyMap<string, string> {
  const found = new Map<string, string>();
  if (!existsSync(reports)) {
    return found;
  }
  for (const file of readdirSync(reports, { recursive: true, encoding: 'utf8' }).toSorted()) {
    const stat = statSync(join(reports, file));
    if (stat.isFile()) {
      found.set(file, `${String(stat.size)}:${String(stat.mtimeMs)}`);
    }
  }
  return found;
}

const REPORT_FILES_NAMED = 3;

export function reportsFault(reports: string, known: ReadonlyMap<string, string> = new Map()): string | null {
  const files = [...reportFiles(reports)]
    .filter(([file, seen]) => known.get(file) !== seen)
    .map(([file]) => file);
  if (files.length === 0) {
    return null;
  }
  const shown = files.slice(0, REPORT_FILES_NAMED).map((file) => file.split(sep).join('/'));
  const more = files.length - shown.length;
  return `gdUnit4 wrote ${plural(files.length, 'file')} into ${reports} (${shown.join(', ')}${more > 0 ? ` and ${String(more)} more` : ''}), a report the runner had turned off, so the gdUnit4 installed no longer honours a session hook marked off. Report it to gdharness with gdUnit4's version`;
}
