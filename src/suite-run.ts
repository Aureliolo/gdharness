import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { availableParallelism } from 'node:os';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import process from 'node:process';
import { cachedClasses, staleAgainst } from './class-cache.js';
import {
  carryLaneFile,
  coresNamed,
  type EngineLaunch,
  gigabytes,
  godotNamed,
  heldRunSaid,
  homeOf,
  KEPT_RUN_DIRECTORIES,
  LANE_FILE,
  MOST_ENGINES,
  plural,
  resPathOf,
  roomFor,
  SILENCE_FLOOR_SECONDS,
  SLOW_RUN_MARK,
  sweepRunDirectories,
  versionNamed,
  watchedEngine,
} from './engine-launch.js';
import { type SelfTypedExport, selfTypedExports } from './engine-leaks.js';
import type { EngineRun } from './engine-run.js';
import { SHARES_IN, type ShareEnded, type ShareNext, shareText, splitAtLine } from './engine-shares.js';
import { EngineSlots, machineSlots } from './engine-slots.js';
import { EngineUsageError } from './errors.js';
import { FileDigests } from './file-digests.js';
import { CONTROL_SEQUENCE, GameLog } from './game-log.js';
import { type ImportOutcome, runImport } from './headless.js';
import { staleImports } from './import-freshness.js';
import { parseJUnit, type TestReport } from './junit.js';
import { ENGINE_ARG_SPELLING, engineFlagsRefusal, hiddenWindowFlags, wholeFlag } from './launch.js';
import { unlistedExtensions } from './library-copies.js';
import { cannotOpen } from './listed-reads.js';
import { prependTo, readLog } from './log-read.js';
import { commandProjectRefusal, isGodotProject } from './paths.js';
import { isRecord } from './records.js';
import { gdUnit4Unusable, shippedListedRunner } from './setup.js';
import { reachedBySuite, SuiteInputs, type SuiteReached } from './suite-inputs.js';
import {
  COMPILED_SAID,
  casesRan,
  type EngineAssignment,
  type EngineEnd,
  type EnginePeak,
  type EngineStart,
  type EngineVerdict,
  exitNamed,
  finishedPassing,
  funcOf,
  halfwayOf,
  judgeCompile,
  judgeEngineGivingBack,
  named,
  PART_MARK,
  type RunPrinted,
  ranOf,
  readExpected,
  readRun,
  rowOf,
  rowsAcross,
  rowsNow,
  uncollectedSaid,
  versionFault,
  withFinishedSuites,
} from './suite-judge.js';
import {
  HALFWAY_FILE,
  holdsAny,
  holdsNow,
  type KeptEntry,
  keptInputs,
  keptJson,
  leftOf,
  PASSED_FILE,
  parseKept,
  shareRan,
  withHalfway,
  withoutFailedTree,
  withoutShare,
  withShare,
} from './suite-kept.js';
import {
  byCodeUnit,
  type CasesBySuite,
  capsFrames,
  type DeclaredSuite,
  dealt,
  type EnginePlan,
  gdUnitFailsOnPushErrors,
  headlessInAWindow,
  inEngines,
  lanesOf,
  ProjectScripts,
  readStart,
  readTimes,
  Shares,
  SPLIT_PAST_SECONDS,
  type SuiteTimes,
  splitPastFor,
  TEST_DIRECTORIES,
  timesAfter,
  type Unit,
  unitsOf,
  viewportOf,
  windowedEnginesFor,
  windowedSaid,
  writeJson,
  writeJsonAsync,
  writeStart,
} from './suite-plan.js';
import { shareMends } from './uid-cache.js';
import { getLocalVersion } from './version.js';

export type RunOrder = 'reversed' | 'named' | number;

interface TestOptions {
  readonly projectPath: string;
  readonly selected: readonly string[];
  readonly engines: number;
  readonly slotsDirectory: string | null;
  readonly slotCount: number | null;
  readonly silenceSeconds: number;
  readonly deadlineSeconds: number | null;
  readonly memoryBudgetGb: number | null;
  readonly godotPath: string | null;
  readonly cores: number | null;
  readonly godotVersion: string | null;
  readonly roots: readonly string[];
  readonly changedOnly: boolean;
  readonly wholeTree: boolean;
  readonly reachAlso: readonly string[];
  readonly importFirst: boolean;
  readonly order: RunOrder | null;
  readonly printOutput: boolean;
  readonly verbose: boolean;
  readonly engineArgs: readonly string[];
  readonly keepSlowerThanSeconds: number | null;
  readonly resultFile: string | null;
  readonly timesFile: string | null;
}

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

export interface SlowCase {
  readonly suite: string;
  readonly case: string;
  readonly seconds: number;
  readonly engine: number;
  readonly slot: number | null;
  readonly priority: string | null;
  readonly log: string;
}

const LAST_RUN_FILE = 'last-run.json';

const COMPILED_FILE = 'compiled-together.json';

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
const WIDENED_NAMED = 5;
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

const VALUED = new Set([
  '--engines',
  '--slots',
  '--slot-count',
  '--silence',
  '--deadline',
  '--memory-budget',
  '--godot',
  '--godot-version',
  '--cores',
  '--tests',
  '--reach-also',
  '--order',
  '--result',
  '--times',
  '--keep-slower-than',
]);
const ENGINE_ARG = '--engine-arg';

function engineFlagsNamed(given: readonly string[] | undefined): readonly string[] {
  const flags = given ?? [];
  const refusal = engineFlagsRefusal(flags, {
    spelling: ENGINE_ARG_SPELLING,
    judged: true,
    movie: (asked) =>
      asked.includes('--write-movie')
        ? '--write-movie needs a run that draws, and gdharness test starts its engines headless where it can: Movie Maker reads every frame back from the renderer, the engine crashed on the first frame when asked headless, and engines that run side by side would write the one file. Leave it out.'
        : null,
  });
  if (refusal !== null) {
    throw new EngineUsageError(refusal);
  }
  return flags;
}

function racingSaid(engineArgs: readonly string[], plans: readonly EnginePlan[]): readonly string[] {
  if (!engineArgs.includes('--fixed-fps') || plans.every((plan) => plan.windowed)) {
    return [];
  }
  return [
    '--fixed-fps stops a headless engine holding its frames to the clock, and it has no window refresh to wait on, so its game time races ahead of the wall clock: gdUnit4 case timeouts and every wait on game time, such as a timer or wait_until, run out early, and a case waiting on a thread or a file can time out at once. --max-fps does not hold it back. Leave --fixed-fps out for suites that wait on real work.',
  ];
}

const SWITCHES = new Set(['--changed-only', '--whole-tree', '--import', '--print-output', '--verbose']);

interface SortedArguments {
  readonly valued: ReadonlyMap<string, readonly string[]>;
  readonly switches: ReadonlySet<string>;
  readonly positional: readonly string[];
}

function valueAfter(args: readonly string[], at: number): string {
  const value = args[at + 1];
  if (value === undefined || value === '' || (value.startsWith('--') && args[at] !== ENGINE_ARG)) {
    throw new EngineUsageError(`${args[at] ?? ''} needs a value.`);
  }
  return value;
}

function sortedArguments(args: readonly string[]): SortedArguments {
  const valued = new Map<string, string[]>();
  const switches = new Set<string>();
  const positional: string[] = [];
  for (let at = 0; at < args.length; at += 1) {
    const arg = args[at] ?? '';
    if (!arg.startsWith('--')) {
      positional.push(arg);
    } else if (SWITCHES.has(arg)) {
      switches.add(arg);
    } else if (VALUED.has(arg) || arg === ENGINE_ARG) {
      valued.set(arg, [...(valued.get(arg) ?? []), valueAfter(args, at)]);
      at += 1;
    } else {
      throw new EngineUsageError(`Unknown option ${arg} for gdharness test. Run gdharness help.`);
    }
  }
  return { valued, switches, positional };
}

function projectOfRun(
  positional: readonly string[],
  cwd: string,
): { readonly projectPath: string; readonly projectNamed: boolean } {
  const first = positional[0];
  const firstPath = first === undefined ? null : resolve(cwd, first);
  const projectNamed = firstPath !== null && isGodotProject(firstPath);
  const projectPath = projectNamed ? firstPath : resolve(cwd);
  const refused = commandProjectRefusal(projectPath);
  if (refused !== null) {
    throw new EngineUsageError(
      firstPath === null || firstPath === projectPath
        ? refused
        : `Not a Godot project: neither ${firstPath} nor ${projectPath} holds a project.godot. Name the project directory first, or run from it.`,
    );
  }
  return { projectPath, projectNamed };
}

function memoryBudgetNamed(value: string | undefined): number | null {
  if (value === undefined) {
    return null;
  }
  const budget = /^(?:\d+\.?\d*|\.\d+)$/.test(value) ? Number(value) : Number.NaN;
  if (!Number.isFinite(budget) || budget <= 0) {
    throw new EngineUsageError(
      `--memory-budget takes the gigabytes an engine may hold as a plain decimal above 0 such as 8 or 1.5, and ${value.length > 40 ? `${value.slice(0, 40)}...` : value} is not one.`,
    );
  }
  return budget;
}

function slowLimitNamed(value: string | undefined): number | null {
  if (value === undefined) {
    return null;
  }
  if (!/^(?:\d+\.?\d*|\.\d+)$/.test(value)) {
    throw new EngineUsageError(
      `--keep-slower-than takes the seconds a case may take as a plain decimal such as 10, 2.5 or .5, with no sign, exponent or unit, and ${value} is not one.`,
    );
  }
  const given = value.length > 40 ? `${value.slice(0, 40)}...` : value;
  const fix = 'Give the slowest a case may be before its log is kept, such as 10.';
  if (/^[0.]+$/.test(value)) {
    throw new EngineUsageError(
      `--keep-slower-than takes a number of seconds above 0, and ${given} is not. ${fix}`,
    );
  }
  const seconds = Number(value);
  if (!Number.isFinite(seconds)) {
    throw new EngineUsageError(`--keep-slower-than ${given} is too large to be a limit in seconds. ${fix}`);
  }
  if (seconds === 0) {
    throw new EngineUsageError(`--keep-slower-than ${given} is too small to tell from 0. ${fix}`);
  }
  return seconds;
}

function pathNamed(value: string | undefined, cwd: string): string | null {
  return value === undefined ? null : resolve(cwd, value);
}

function orderNamed(order: string | undefined, selected: readonly string[]): RunOrder | null {
  if (order === undefined) {
    return null;
  }
  if (order === 'named' && selected.length === 0) {
    throw new EngineUsageError(
      '--order named needs suites named on the command line: gdharness test a_test.gd b_test.gd --order named.',
    );
  }
  return order === 'reversed' || order === 'named' ? order : seedOf(order);
}

export function testOptionsOf(args: readonly string[], cwd: string): TestOptions {
  const { valued, switches, positional } = sortedArguments(args);
  const { projectPath, projectNamed } = projectOfRun(positional, cwd);
  const last = (flag: string): string | undefined => valued.get(flag)?.at(-1);
  const selected = positional.slice(projectNamed ? 1 : 0).map((entry) => resPathOf(entry, projectPath, cwd));
  return {
    projectPath,
    selected,
    engines: wholeFlag(last('--engines'), '--engines') ?? MOST_ENGINES,
    slotsDirectory: pathNamed(last('--slots'), cwd),
    slotCount: wholeFlag(last('--slot-count'), '--slot-count'),
    silenceSeconds: wholeFlag(last('--silence'), '--silence') ?? SILENCE_FLOOR_SECONDS,
    deadlineSeconds: wholeFlag(last('--deadline'), '--deadline'),
    memoryBudgetGb: memoryBudgetNamed(last('--memory-budget')),
    godotPath: godotNamed(last('--godot'), cwd),
    godotVersion: versionNamed(last('--godot-version')),
    cores: coresNamed(last('--cores')),
    roots: (valued.get('--tests') ?? []).map((root) => resPathOf(root, projectPath, cwd).replace(/\/$/, '')),
    changedOnly: switches.has('--changed-only'),
    wholeTree: switches.has('--whole-tree'),
    reachAlso: (valued.get('--reach-also') ?? []).map((path) => resolve(projectPath, path)),
    importFirst: switches.has('--import'),
    order: orderNamed(last('--order'), selected),
    printOutput: switches.has('--print-output'),
    verbose: switches.has('--verbose'),
    engineArgs: engineFlagsNamed(valued.get(ENGINE_ARG)),
    keepSlowerThanSeconds: slowLimitNamed(last('--keep-slower-than')),
    resultFile: pathNamed(last('--result'), cwd),
    timesFile: pathNamed(last('--times'), cwd),
  };
}

function seedOf(value: string): number {
  const seed = Number(value);
  if (!Number.isInteger(seed) || seed < 0) {
    throw new EngineUsageError(
      `--order takes reversed, named or a whole number to shuffle by, not ${value}.`,
    );
  }
  return seed;
}

function rootsOf(options: TestOptions): readonly string[] {
  return options.roots.length > 0
    ? options.roots
    : TEST_DIRECTORIES.filter((root) => existsSync(join(options.projectPath, root))).map(
        (root) => `res://${root}`,
      );
}

function searchedRoots(options: TestOptions): readonly string[] {
  return options.selected.length === 0
    ? rootsOf(options)
    : options.selected.filter((entry) => {
        const directory = join(options.projectPath, entry.slice('res://'.length));
        return existsSync(directory) && statSync(directory).isDirectory();
      });
}

function selectedSuites(scripts: ProjectScripts, options: TestOptions): DeclaredSuite[] {
  if (options.selected.length === 0) {
    return suitesOfTheRoots(scripts, options);
  }
  const chosen = new Map<string, { suite: DeclaredSuite; cases: Set<string> }>();
  for (const entry of options.selected) {
    const caseAt = /^(res:\/\/.*\.gd):(\w+)$/.exec(entry);
    const path = caseAt?.[1] ?? entry;
    const asked = caseAt?.[2];
    for (const suite of suitesOfEntry(scripts, options, path)) {
      const picked = chosen.get(suite.path) ?? { suite, cases: new Set<string>() };
      for (const func of casesAsked(suite, asked)) {
        picked.cases.add(func);
      }
      chosen.set(suite.path, picked);
    }
  }
  return [...chosen.values()].map(({ suite, cases }) => ({
    ...suite,
    cases: suite.cases.filter((c) => cases.has(c)),
  }));
}

function casesAsked(suite: DeclaredSuite, asked: string | undefined): readonly string[] {
  if (asked === undefined) {
    return suite.cases;
  }
  if (!suite.cases.includes(asked)) {
    throw new EngineUsageError(
      `${suite.path} declares no case ${asked}. It declares ${suite.cases.join(', ')}.`,
    );
  }
  return [asked];
}

function suitesOfTheRoots(scripts: ProjectScripts, options: TestOptions): DeclaredSuite[] {
  const roots = rootsOf(options);
  const missing = roots.find((root) => !existsSync(join(options.projectPath, root.slice('res://'.length))));
  if (missing !== undefined) {
    throw new EngineUsageError(`Nothing at ${missing} in the project at ${options.projectPath}.`);
  }
  const found = scripts.suitesUnder(roots);
  if (found.length === 0) {
    throw new EngineUsageError(
      roots.length === 0
        ? 'The project has no tests or test directory to look for suites in. Name one with --tests.'
        : `No gdUnit4 suite under ${roots.join(' or ')}: no script there extends GdUnitTestSuite and declares a test_ function.`,
    );
  }
  return found;
}

function suitesOfEntry(scripts: ProjectScripts, options: TestOptions, path: string): DeclaredSuite[] {
  const directory = join(options.projectPath, path.slice(6));
  const suites =
    existsSync(directory) && statSync(directory).isDirectory()
      ? scripts.suitesUnder([path.replace(/\/$/, '')])
      : [scripts.suite(path)].filter((suite) => suite !== null);
  if (suites.length === 0) {
    throw new EngineUsageError(
      existsSync(directory)
        ? `${path} holds no gdUnit4 suite: nothing there extends GdUnitTestSuite and declares a test_ function.`
        : `Nothing at ${path} in the project at ${options.projectPath}.`,
    );
  }
  return suites;
}

export function ordered(units: readonly Unit[], order: RunOrder, selected: readonly string[]): Unit[] {
  const sorted = [...units].toSorted((a, b) => byCodeUnit(a.suite, b.suite));
  if (order === 'reversed') {
    return sorted.toReversed();
  }
  if (order === 'named') {
    const rank = (suite: string): number =>
      selected.findIndex((entry) => {
        const path = /^(.+\.gd):[^/]*$/.exec(entry)?.[1] ?? entry;
        return path === suite || suite.startsWith(path.endsWith('/') ? path : `${path}/`);
      });
    return sorted.toSorted((a, b) => rank(a.suite) - rank(b.suite));
  }
  let state = order >>> 0;
  const next = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
  for (let at = sorted.length - 1; at > 0; at -= 1) {
    const other = Math.floor(next() * (at + 1));
    const here = sorted[at];
    const there = sorted[other];
    if (here !== undefined && there !== undefined) {
      sorted[at] = there;
      sorted[other] = here;
    }
  }
  return sorted;
}

interface EngineRan {
  readonly index: number;
  readonly plan: EnginePlan;
  readonly printed: RunPrinted;
  readonly verdict: EngineVerdict;
  readonly log: string;
  readonly began: number;
  readonly seconds: number;
  readonly handedOn: boolean;
  readonly reached: string;
  readonly slot: number | null;
  readonly priority: string | null;
  readonly peak: EnginePeak | null;
}

function slotOf(lock: string): number | null {
  const number = /(\d+)\.held$/.exec(lock)?.[1];
  return number === undefined ? null : Number(number);
}

export class RunLogs {
  readonly directory: string;
  private readonly kept: string | null;

  constructor(directory: string, kept: string | null) {
    this.directory = directory;
    this.kept = kept;
  }

  get shown(): string {
    return this.kept ?? this.directory;
  }

  named(path: string): string {
    return this.kept === null ? path : join(this.kept, relative(this.directory, path));
  }

  keep(only?: ReadonlySet<string>): void {
    if (this.kept === null) {
      return;
    }
    const kept = only === undefined ? undefined : withLaneFiles(only);
    for (const file of readdirSync(this.directory, { recursive: true, encoding: 'utf8' })) {
      if (
        (file.endsWith('.log') || basename(file) === LANE_FILE) &&
        file.split(sep).length === 2 &&
        (kept === undefined || kept.has(join(this.directory, file)))
      ) {
        mkdirSync(dirname(join(this.kept, file)), { recursive: true });
        copyFileSync(join(this.directory, file), join(this.kept, file));
      }
    }
  }

  keepOnly(only: ReadonlySet<string>): void {
    this.keep(only);
    removeExcept(this.directory, withLaneFiles(only));
    for (const directory of [this.directory, ...(this.kept === null ? [] : [this.kept])]) {
      writeFileSync(join(directory, SLOW_RUN_MARK), '');
    }
  }
}

function withLaneFiles(logs: ReadonlySet<string>): Set<string> {
  return new Set([...logs, ...[...logs].map((log) => join(dirname(log), LANE_FILE))]);
}

function removeExcept(directory: string, kept: ReadonlySet<string>): void {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (kept.has(path)) {
      continue;
    }
    if (entry.isDirectory() && [...kept].some((file) => file.startsWith(`${path}${sep}`))) {
      removeExcept(path, kept);
    } else {
      rmSync(path, { recursive: true, force: true });
    }
  }
}

interface Launch extends EngineLaunch {
  readonly runDirectory: string;
  readonly logs: RunLogs;
  readonly slots: EngineSlots;
  readonly silenceFloorSeconds: number;
  readonly selfTyped: readonly SelfTypedExport[];
  readonly godotVersion: string | null;
  readonly verbose: boolean;
  readonly engineArgs: readonly string[];
  readonly failsOnPushErrors: boolean;
  readonly judged?: (engine: EngineRan) => void;
  readonly suiteFinished?: (share: KeptShare) => void;
}

export interface KeptShare {
  readonly plan: Pick<EnginePlan, 'suites'>;
  readonly printed: Pick<RunPrinted, 'suites'>;
  readonly reached: string;
  readonly passing: readonly string[];
  readonly halfway?: ReadonlyMap<string, SuiteReached>;
}

function keptOf(engine: EngineRan): KeptShare {
  return {
    plan: engine.plan,
    printed: withFinishedSuites(engine.printed),
    reached: engine.reached,
    passing: engine.verdict.unattributed ? [] : engine.verdict.passedSuites,
  };
}

export function wholeTreeSaid(options: TestOptions): string[] {
  const scripts = new ProjectScripts(options.projectPath);
  const suites = selectedSuites(scripts, options).map((suite) => suite.path);
  const reads = new SuiteInputs(scripts, []).wholeTreeReads(suites);
  if (reads.length === 0) {
    return [`No script makes a suite depend on every file (${plural(suites.length, 'suite')} checked).`];
  }
  return readsSaid(reads, suites.length);
}

function readsSaid(reads: ReturnType<SuiteInputs['wholeTreeReads']>, suites: number): string[] {
  return reads.map(
    (read) =>
      `${read.path}:${String(read.line)}: ${read.argument} could be any path, reached by ${String(read.suites)} of ${plural(suites, 'suite')}.`,
  );
}

export function widenedSaid(
  inputs: Pick<SuiteInputs, 'widenedReads'>,
  kept: ReadonlySet<string>,
  changedOnly: boolean,
): string[] {
  if (!changedOnly) {
    return [];
  }
  return firstNamed(readsSaid(inputs.widenedReads(kept), kept.size));
}

function firstNamed(said: readonly string[]): string[] {
  return said.length > WIDENED_NAMED
    ? [...said.slice(0, WIDENED_NAMED), `and ${String(said.length - WIDENED_NAMED)} more.`]
    : [...said];
}

export function changedSaid({ kept, changed }: PassesHeld, changedOnly: boolean): string[] {
  if (!changedOnly) {
    return [];
  }
  const suites = new Map<string, number>();
  for (const path of [...changed.values()].flat()) {
    suites.set(path, (suites.get(path) ?? 0) + 1);
  }
  const passed = plural(new Set([...kept, ...changed.keys()]).size, 'suite');
  return firstNamed(
    [...suites]
      .toSorted(([one, some], [other, more]) => more - some || one.localeCompare(other))
      .map(([path, count]) => `${path}: ${String(count)} of ${passed} that passed.`),
  );
}

export interface PassesHeld {
  readonly kept: Set<string>;
  readonly changed: Map<string, readonly string[]>;
}

export async function runTestCommand(options: TestOptions, godotPath: string): Promise<number> {
  const unusable = gdUnit4Unusable(options.projectPath);
  if (unusable !== null) {
    throw new EngineUsageError(`${unusable.reason}. Install gdUnit4 6.0 or later under addons/gdUnit4.`);
  }
  const startedAt = Date.now();
  const began = uptimeMs();
  const scripts = new ProjectScripts(options.projectPath);
  const home = homeOf(options.projectPath);
  const state = join(home, '.godot', 'gdharness');
  const suites = selectedSuites(scripts, options);
  const uncollected = uncollectedSaid(scripts.uncollectedUnder(searchedRoots(options)));
  const wholeSuites = suites.map((suite) => scripts.suite(suite.path) ?? suite);
  const declared: CasesBySuite = new Map(wholeSuites.map((suite) => [suite.path, suite.cases]));
  const found = uptimeMs();
  const { launch, interrupted } = openedRun(options, godotPath, scripts, state, startedAt);
  const opened = uptimeMs();
  const mendEach = shareMends(options.projectPath);
  try {
    return await runStages({
      marks: { began, found, opened },
      options,
      godotPath,
      startedAt,
      state,
      timesFile: options.timesFile ?? join(state, 'suite-times.json'),
      passedFile: join(state, PASSED_FILE),
      halfwayFile: join(state, HALFWAY_FILE),
      lastRunFile: join(state, LAST_RUN_FILE),
      suites,
      uncollected,
      wholeSuites,
      declared,
      scripts,
      launch,
    });
  } finally {
    mendEach();
    process.off('SIGINT', interrupted);
    process.off('SIGTERM', interrupted);
  }
}

function uptimeMs(): number {
  return Math.round(process.uptime() * 1000);
}

export function planningSaid(marks: ReadonlyArray<readonly [string, number]>): string {
  return `gdharness timing: ${marks.map(([name, at]) => `${name} ${String(at)} ms`).join(', ')}`;
}

export function spawnedSaid(index: number, at: number, waited: number, seeded: number): string {
  return `gdharness timing: engine ${String(index)} spawned at ${String(at)} ms, slot wait ${String(waited)} ms, pipeline cache seed ${String(seeded)} ms`;
}

interface RunContext {
  readonly marks: { readonly began: number; readonly found: number; readonly opened: number };
  readonly options: TestOptions;
  readonly godotPath: string;
  readonly startedAt: number;
  readonly state: string;
  readonly timesFile: string;
  readonly passedFile: string;
  readonly halfwayFile: string;
  readonly lastRunFile: string;
  readonly suites: readonly DeclaredSuite[];
  readonly uncollected: readonly string[];
  readonly wholeSuites: readonly DeclaredSuite[];
  readonly declared: CasesBySuite;
  readonly scripts: ProjectScripts;
  readonly launch: Launch;
}

function openedRun(
  options: TestOptions,
  godotPath: string,
  scripts: ProjectScripts,
  state: string,
  startedAt: number,
): { readonly launch: Launch; readonly interrupted: () => void } {
  const testRuns = join(options.projectPath, '.godot', 'gdharness', 'test-runs');
  const keptRuns = join(state, 'test-runs');
  const held = sweepRunDirectories(testRuns);
  if (keptRuns !== testRuns) {
    held.push(...sweepRunDirectories(keptRuns));
  }
  for (const directory of held) {
    console.log(heldRunSaid(directory));
  }
  const runName = `${String(startedAt)}-${String(process.pid)}`;
  const runDirectory = join(testRuns, runName);
  mkdirSync(runDirectory, { recursive: true });
  const logs = new RunLogs(runDirectory, keptRuns === testRuns ? null : join(keptRuns, runName));
  const chosen = machineSlots({ directory: options.slotsDirectory, count: options.slotCount });
  const slots = new EngineSlots(chosen.directory, chosen.count, (line) => {
    console.log(line);
  });
  const running = new Set<() => void>();
  const interrupted = (): void => {
    for (const end of running) {
      end();
    }
    slots.releaseAll();
    process.exit(130);
  };
  process.once('SIGINT', interrupted);
  process.once('SIGTERM', interrupted);
  const launch: Launch = {
    godotPath,
    projectPath: options.projectPath,
    runDirectory,
    logs,
    slots,
    silenceFloorSeconds: options.silenceSeconds,
    deadlineSeconds: options.deadlineSeconds,
    memoryBudgetBytes: options.memoryBudgetGb === null ? null : options.memoryBudgetGb * 1024 ** 3,
    running,
    selfTyped: selfTypedExports(scripts.sources),
    godotVersion: options.godotVersion,
    cores: options.cores,
    verbose: options.verbose,
    engineArgs: options.engineArgs,
    failsOnPushErrors: gdUnitFailsOnPushErrors(options.projectPath),
  };
  return { launch, interrupted };
}

async function runStages(context: RunContext): Promise<number> {
  const { options, launch, godotPath, state, startedAt } = context;
  const importing = await importedFirst(context);
  if (importing.exit !== null) {
    return importing.exit;
  }
  const importChecked = uptimeMs();
  const suitesBegan = importing.imported ? Date.now() : startedAt;
  const loaded = importing.imported ? new ProjectScripts(options.projectPath) : context.scripts;
  const always = [
    getLocalVersion(),
    readFileSync(shippedListedRunner(), 'utf8'),
    engineSaid(godotPath),
    ...reachedAlsoSaid(options.reachAlso),
    ...(launch.engineArgs.length > 0 ? [`engine flags ${JSON.stringify(launch.engineArgs)}`] : []),
  ];
  const digests = new FileDigests(options.projectPath);
  if (options.changedOnly) {
    await digests.glance();
  }
  const judging = new SuiteInputs(loaded, always, digests);
  const compileKept = options.changedOnly
    ? { file: join(state, COMPILED_FILE), scripts: loaded, always, digests, judged: judging }
    : null;
  const suites = options.changedOnly ? withoutTheUnchanged(context, judging) : context.suites;
  digests.save();
  if (options.changedOnly && suites.length === 0) {
    return await nothingChanged(context, compileKept);
  }
  const judged = uptimeMs();
  const deal = dealtRun(context, suites);
  const dealtAt = uptimeMs();
  console.log(
    planningSaid([
      ['command began', context.marks.began],
      ['suites found', context.marks.found],
      ['run opened', context.marks.opened],
      ['import checked', importChecked],
      ...(options.changedOnly ? [['changes judged', judged] as const] : []),
      ['dealt', dealtAt],
    ]),
  );
  const dealing: string[] = [];
  const say = (line: string): void => {
    dealing.push(line);
    console.log(line);
  };
  announceDeal(context, suites, deal, say);
  for (const line of racingSaid(launch.engineArgs, deal.plans)) {
    say(line);
  }
  const started = takenLanes(
    {
      slots: launch.slots,
      ordered: options.order !== null,
      plans: deal.plans,
    },
    say,
  );
  const first = started.shared
    ? new FirstCheck(context.suites, join(launch.runDirectory, 'compile'))
    : undefined;
  const handed = started.shared ? undefined : new HandedSlot();
  const compiling = compileUnlessUnchanged(launch, context.suites, compileKept, handed, first);
  compiling.catch(() => undefined);
  const recording = new SuiteInputs(loaded, always, digests);
  const inFull = new Set(
    context.suites
      .filter((suite) => (context.declared.get(suite.path) ?? []).every((func) => suite.cases.includes(func)))
      .map((suite) => suite.path),
  );
  const everySuite = new Set(context.scripts.suitesUnder(rootsOf(options)).map((suite) => suite.path));
  let everyShareKept = true;
  const held: PassesHeld = { kept: new Set(), changed: new Map() };
  let recorded: Promise<void> = Promise.resolve();
  // Its own reads, so a file read for half a suite is read again when the suite is judged whole.
  const recordingHalfway = new SuiteInputs(loaded, always, digests);
  const recordIn = (file: string, engine: KeptShare, inputs: SuiteInputs, into: PassesHeld): boolean =>
    recordShare(
      file,
      options.projectPath,
      engine,
      inputs,
      suitesBegan,
      context.declared,
      inFull,
      everySuite,
      into,
    );
  const keepShare = (engine: KeptShare): void => {
    recorded = recorded.then(async () => {
      if (engine.halfway !== undefined) {
        await recordingHalfway.warm(engine.halfway);
        recordIn(context.halfwayFile, engine, recordingHalfway, { kept: new Set(), changed: new Map() });
        return;
      }
      await recording.warm(reachedBySuite(engine.reached));
      everyShareKept = recordIn(context.passedFile, engine, recording, held) && everyShareKept;
      dropHalfway(
        context.halfwayFile,
        options.projectPath,
        engine.plan.suites.map((suite) => suite.path),
      );
    });
    recorded.catch(() => undefined);
  };
  const ran = await ranEngines(context, loaded, deal, started, handed, first, say, keepShare);
  await recorded;
  first?.unrun();
  recordTimes(context, loaded, ran);
  const keptRows = new Map(
    suites.flatMap((suite) =>
      Object.entries(suite.keptRows ?? {}).map(([func, rows]) => [`${suite.path} > ${func}`, rows] as const),
    ),
  );
  const across = rowsAcross(
    ran.map((engine) => ({ handed: engine.plan.suites, printed: engine.printed })),
    keptRows,
  );
  const passKept =
    settlePassed(
      context.passedFile,
      options.projectPath,
      new Set(across.map((fault) => fault.suite)),
      ran,
      recording,
      held,
    ) && everyShareKept;
  digests.save();
  return report(
    ran,
    await compiling,
    across.map((fault) => fault.fault),
    context.uncollected,
    passKept ? [] : [unkeptSaid(context.passedFile)],
    startedAt,
    launch.logs,
    options.printOutput,
    {
      resultFile: options.resultFile,
      lastRunFile: context.lastRunFile,
      dealing,
      engines: options.engines,
      slotsFree: started.taken.length,
      keepSlowerThanSeconds: options.keepSlowerThanSeconds,
      wholeTreeReads: widenedSaid(recording, held.kept, options.changedOnly),
      changedWhileRunning: changedSaid(held, options.changedOnly),
    },
  );
}

async function importedFirst(
  context: RunContext,
): Promise<{ readonly exit: number | null; readonly imported: boolean }> {
  const { options, launch, startedAt, lastRunFile } = context;
  const needed = options.importFirst
    ? null
    : await importNeeded(options.projectPath, context.scripts.sources);
  if (needed !== null) {
    console.log(needed);
  }
  if (!options.importFirst && needed === null) {
    return { exit: null, imported: false };
  }
  const imported = await importProject(launch, needed !== null);
  if (imported === null) {
    return { exit: null, imported: true };
  }
  launch.logs.keep();
  const unwritten = writeEarlyResult(
    { resultFile: options.resultFile, lastRunFile, engines: options.engines },
    startedAt,
    [`the import failed: ${imported}`],
    launch.logs.shown,
  );
  console.log(`The import failed, so no suite ran: ${imported}`);
  return { exit: exitAfter(1, unwritten), imported: true };
}

function withoutTheUnchanged(context: RunContext, inputs: SuiteInputs): readonly DeclaredSuite[] {
  const printOf = (list: readonly string[]): string => inputs.printOf(list);
  const passedBefore = passedWithHalfway(context, printOf);
  const unchanged = new Set(
    context.suites.filter((suite) => holdsAny(passedBefore[suite.path]?.passes ?? [], printOf)),
  );
  const left = new Map<DeclaredSuite, DeclaredSuite | null>();
  for (const suite of context.suites) {
    if (unchanged.has(suite)) {
      continue;
    }
    const shares = (passedBefore[suite.path]?.shares ?? []).filter(
      (share) => inputs.printOf(share.inputs) === share.print,
    );
    if (shares.length > 0) {
      left.set(suite, leftOf(suite, shares));
    }
  }
  const partly = [...left].flatMap(([suite, rest]) =>
    rest !== null && (rest.cases.length < suite.cases.length || rest.keptRows !== undefined)
      ? [suite.path]
      : [],
  );
  if (unchanged.size > 0) {
    console.log(
      `${plural(unchanged.size, 'suite')} passed on everything ${unchanged.size === 1 ? 'its engine' : 'their engines'} loaded as it stands now, and ${unchanged.size === 1 ? 'is' : 'are'} not run: ${named([...unchanged].map((suite) => suite.path))}.`,
    );
  }
  if (partly.length > 0) {
    console.log(
      `${plural(partly.length, 'suite')} kept some of ${partly.length === 1 ? 'its' : 'their'} cases and rows from an earlier run, which run again only for what is left: ${named(partly)}.`,
    );
  }
  return context.suites.flatMap((suite) => {
    if (unchanged.has(suite) || left.get(suite) === null) {
      return [];
    }
    return [left.get(suite) ?? suite];
  });
}

async function nothingChanged(context: RunContext, compileKept: CompileKept | null): Promise<number> {
  const { options, launch, uncollected, startedAt, lastRunFile } = context;
  console.log('Nothing has changed since every suite last passed.');
  const compiled = await compileUnlessUnchanged(launch, context.suites, compileKept);
  const problems = [...compiled.faults.map((fault) => `${COMPILE_CHECK}: ${fault}`), ...uncollected];
  if (problems.length === 0) {
    rmSync(launch.runDirectory, { recursive: true, force: true });
  } else {
    launch.logs.keep();
  }
  const unwritten = writeEarlyResult(
    { resultFile: options.resultFile, lastRunFile, engines: options.engines },
    startedAt,
    problems,
    problems.length === 0 ? null : launch.logs.shown,
  );
  if (problems.length === 0) {
    return exitAfter(0, unwritten);
  }
  printCompiled(compiled, launch.logs);
  printUncollected(uncollected);
  console.log('');
  console.log(`Failed: ${plural(problems.length, 'problem')}, listed above.`);
  return exitAfter(1, unwritten);
}

type Room = ReturnType<typeof roomFor>;

interface Deal {
  readonly times: SuiteTimes;
  readonly room: Room;
  readonly units: readonly Unit[];
  readonly splitPast: number;
  readonly plans: readonly EnginePlan[];
}

function roomOf(options: TestOptions): Room {
  return options.cores === null
    ? roomFor(options.engines, availableParallelism())
    : roomFor(options.engines, options.cores, `--cores holds it to ${plural(options.cores, 'processor')}`);
}

function dealtRun(context: RunContext, suites: readonly DeclaredSuite[]): Deal {
  const { options, declared } = context;
  const times = readTimes(context.timesFile);
  const start = readStart(context.timesFile) ?? undefined;
  const room = roomOf(options);
  if (options.cores !== null && process.platform === 'darwin') {
    console.log(
      'macOS offers no way to hold a process to some processors, so --cores holds only the number of engines here.',
    );
  }
  const splitPast = splitPastFor(suites, times, room.engines);
  const units = unitsOf(suites, times, splitPast, windowedEnginesFor());
  const plans =
    options.order === null
      ? dealt(units, declared, room.engines, windowedEnginesFor(), start)
      : inEngines(ordered(units, options.order, options.selected), declared);
  return { times, room, units, splitPast, plans };
}

function dealSaid(context: RunContext, suites: readonly DeclaredSuite[], deal: Deal): string {
  const { options, declared } = context;
  const { times, room, plans } = deal;
  const asked = unitsOf(suites, times, splitPastFor(suites, times, options.engines), windowedEnginesFor());
  const held = roomSaid(
    plans.length,
    lanesOf(plans),
    lanesOf(
      dealt(
        asked,
        declared,
        options.engines,
        windowedEnginesFor(),
        readStart(context.timesFile) ?? undefined,
      ),
    ),
    room.held,
    options.engines,
  );
  const how =
    options.order === null
      ? `${held === '' ? atOnceSaid(plans.length, lanesOf(plans)) : ''}${windowedSaid(plans)}${held}`
      : options.order === 'reversed'
        ? `, in reverse order of path${windowedSaid(plans)}`
        : options.order === 'named'
          ? `, in the order named${windowedSaid(plans)}`
          : `, shuffled by ${String(options.order)}${windowedSaid(plans)}`;
  const functions = suites.reduce((sum, suite) => sum + suite.cases.length, 0);
  return `${plural(functions, 'test function')} in ${plural(suites.length, 'suite')} over ${plural(plans.length, 'engine')}${how}.`;
}

function announceDeal(
  context: RunContext,
  suites: readonly DeclaredSuite[],
  deal: Deal,
  say: (line: string) => void,
): void {
  const { options } = context;
  const { units, plans, room, splitPast } = deal;
  say(dealSaid(context, suites, deal));
  const windowedAnyway = headlessInAWindow(plans, units);
  if (windowedAnyway.length > 0) {
    const one = windowedAnyway.length === 1;
    say(
      `${named(windowedAnyway)} ${one ? 'says it runs' : 'say they run'} headless and ${one ? 'runs' : 'run'} with a window here, since ${one ? 'it also declares' : 'each also declares'} GDHARNESS_ACCESSIBILITY, which needs one.`,
    );
  }
  sayWhatWasCutUp(deal, say);
  const keptWhole = units.flatMap((unit) =>
    unit.cost > splitPast &&
    (!unit.windowed || windowedEnginesFor() > 1) &&
    suites.some((s) => s.path === unit.suite && s.together)
      ? [unit.suite]
      : [],
  );
  if (options.order === null && room.engines > 1 && keptWhole.length > 0) {
    const one = keptWhole.length === 1;
    say(
      `Kept whole in one engine, since ${one ? 'it declares' : 'each declares'} GDHARNESS_TOGETHER: ${named(keptWhole)}.`,
    );
  }
}

function sayWhatWasCutUp(deal: Deal, say: (line: string) => void): void {
  const { units, plans, splitPast } = deal;
  const past =
    splitPast > SPLIT_PAST_SECONDS
      ? `an engine's share of this run (${String(Math.round(splitPast))} s)`
      : `${String(SPLIT_PAST_SECONDS)} s`;
  const split = [...new Set(units.map((unit) => unit.suite))].filter(
    (path) => units.filter((unit) => unit.suite === path && unit.row === undefined).length > 1,
  );
  if (plans.length > 1 && split.length > 0) {
    say(
      `Dealt out case by case, since ${split.length === 1 ? 'it' : 'each'} took more than ${past} last time: ${named(split)}.`,
    );
  }
  const byRows = [
    ...new Set(
      units.flatMap((unit) => (unit.row === undefined ? [] : [`${unit.suite} > ${unit.cases[0] ?? ''}`])),
    ),
  ];
  if (plans.length > 1 && byRows.length > 0) {
    say(
      `Dealt out row by row, since ${byRows.length === 1 ? 'it' : 'each'} took more than ${past} last time: ${named(byRows)}.`,
    );
  }
}

interface StartedLanes<P = EnginePlan> {
  readonly lanes: ReadonlyArray<ReadonlyArray<{ readonly plan: P; readonly index: number }>>;
  readonly taken: readonly string[];
  readonly shared: boolean;
}

function slotsFreeNow(slots: Pick<EngineSlots, 'takeFree'>, most: number): string[] {
  const taken: string[] = [];
  while (taken.length < most) {
    const lock = slots.takeFree();
    if (lock === null) {
      break;
    }
    taken.push(lock);
  }
  return taken;
}

export function takenLanes<P extends { readonly lane: number }>(
  run: {
    readonly slots: Pick<EngineSlots, 'takeFree' | 'take' | 'release'>;
    readonly ordered: boolean;
    readonly plans: readonly P[];
  },
  say: (line: string) => void,
): StartedLanes<P> {
  const { plans } = run;
  const lanes = [...new Set(plans.map((plan) => plan.lane))].map((lane) =>
    plans.flatMap((plan, index) => (plan.lane === lane ? [{ plan, index }] : [])),
  );
  const taken = slotsFreeNow(run.slots, lanes.length);
  const shared = !run.ordered && lanes.length > 1;
  if (shared && taken.length < lanes.length) {
    say(sharesSaid(taken.length, lanes.length));
  }
  return { lanes, taken, shared };
}

async function ranEngines(
  context: RunContext,
  loaded: ProjectScripts,
  deal: Deal,
  started: StartedLanes,
  handed: HandedSlot | undefined,
  first: FirstCheck | undefined,
  say: (line: string) => void,
  keepShare: (engine: KeptShare) => void,
): Promise<EngineRan[]> {
  const { declared } = context;
  const everyCase = new Set(
    context.wholeSuites.flatMap((suite) => suite.cases.map((func) => `${suite.path}:${func}`)),
  );
  const finished: EngineRan[] = [];
  const launch: Launch = {
    ...context.launch,
    judged: (engine) => {
      finished.push(engine);
      timesWritten(context, loaded, finished, everyCase);
      keepShare(keptOf(engine));
    },
    suiteFinished: keepShare,
  };
  const { units, times } = deal;
  const { lanes, taken, shared } = started;
  const ran: EngineRan[] = shared
    ? await runShares(
        launch.slots,
        units,
        declared,
        lanes.length,
        taken,
        (plan, index, lock, reuse) =>
          runEngine(
            launch,
            plan,
            index,
            times,
            lock,
            reuse,
            undefined,
            first?.claim() === true ? first : undefined,
          ),
        windowedEnginesFor(),
        undefined,
        undefined,
        say,
        readStart(context.timesFile) ?? undefined,
      )
    : (await Promise.all(lanes.map((lane, at) => runLane(launch, lane, times, taken[at] ?? null, handed))))
        .flat()
        .toSorted((a, b) => a.index - b.index);
  return ran;
}

function recordTimes(context: RunContext, loaded: ProjectScripts, ran: readonly EngineRan[]): void {
  const cutShort = new Set(
    ran.flatMap((engine) =>
      engine.plan.suites
        .filter((suite) => (engine.printed.suites.get(suite.path)?.closed ?? null) === null)
        .flatMap((suite) => suite.cases.map((func) => `${suite.path}:${func}`)),
    ),
  );
  if (!timesWritten(context, loaded, ran, cutShort)) {
    console.log(
      `The times could not be written to ${context.timesFile}, so the next run is dealt by what that file held before.`,
    );
  }
}

function timesWritten(
  context: RunContext,
  loaded: ProjectScripts,
  ran: readonly EngineRan[],
  cutShort: ReadonlySet<string>,
): boolean {
  const { timesFile } = context;
  const starts = ran.flatMap((engine) => engine.printed.started?.seconds ?? []);
  return (
    writeJson(
      timesFile,
      timesAfter(readTimes(timesFile), context.wholeSuites, ran, (path) => loaded.suite(path), cutShort),
    ) && writeStart(timesFile, starts)
  );
}

export function sharesSaid(free: number, lanes: number): string {
  return `${free === 0 ? 'None' : String(free)} of the ${String(lanes)} slots this run uses ${free === 1 ? 'was' : 'were'} free as it began, so its engines are handed the suites a share at a time as each starts, and an engine starts as each slot comes free.`;
}

export function roomSaid(
  engines: number,
  lanes: number,
  unheld: number,
  held: string | undefined,
  asked: number,
): string {
  if (held === undefined || lanes >= unheld) {
    return '';
  }
  return engines > lanes
    ? `${atOnceSaid(engines, lanes)}, since ${held}`
    : `, of the ${String(asked)} asked for, since ${held}`;
}

export function atOnceSaid(engines: number, lanes: number): string {
  return engines > lanes ? `, ${lanes === 1 ? 'one' : String(lanes)} at a time` : '';
}

function readPassed(file: string): Record<string, KeptEntry> {
  try {
    return parseKept(JSON.parse(readFileSync(file, 'utf8')));
  } catch {
    return {};
  }
}

function loadedIn(engine: KeptShare): ReadonlyMap<string, SuiteReached> {
  return engine.halfway ?? reachedBySuite(engine.reached);
}

export function recordShare(
  file: string,
  projectPath: string,
  engine: KeptShare,
  inputs: SuiteInputs,
  began: number,
  declared: CasesBySuite,
  inFull: ReadonlySet<string>,
  suites: ReadonlySet<string>,
  held: PassesHeld,
): boolean {
  const passed = readPassed(file);
  const passing = new Set(engine.passing);
  const loaded = loadedIn(engine);
  for (const handed of engine.plan.suites) {
    const { path } = handed;
    const reached = inputsReached(inputs, path, loaded.get(path), suites);
    const entry = passed[path];
    const changed = inputs.changesSaid(path, reached, began);
    const failed = !passing.has(path) || reached.length === 0 || changed.length > 0;
    const full = inFull.has(path);
    if (failed) {
      if (full && passing.has(path)) {
        addChanged(held, path, changed);
      }
      setKept(passed, path, withoutLost(entry, full ? handed : undefined, inputs));
      continue;
    }
    if (!full) {
      continue;
    }
    const share = shareRan(handed, engine.printed.suites.get(path)?.cases ?? [], {
      print: inputs.printOf(reached),
      inputs: reached,
    });
    passed[path] = withShare(entry, share, declared.get(path) ?? [], (list) => inputs.printOf(list));
    held.kept.add(path);
  }
  return writeKept(file, projectPath, passed);
}

function inputsReached(
  inputs: SuiteInputs,
  path: string,
  recorded: Parameters<SuiteInputs['inputsOfSuite']>[1] | undefined,
  suites: ReadonlySet<string>,
): string[] {
  return recorded === undefined ? [] : keptInputs(inputs.inputsOfSuite(path, recorded, suites));
}

function withoutLost(
  entry: Parameters<typeof withoutShare>[0],
  handed: Parameters<typeof withoutShare>[1],
  inputs: SuiteInputs,
): ReturnType<typeof withoutShare> {
  return withoutShare(entry, handed, (one) => holdsNow(one, (list) => inputs.printOf(list)));
}

function addChanged({ changed }: PassesHeld, path: string, said: readonly string[]): void {
  if (said.length > 0) {
    changed.set(path, [...new Set([...(changed.get(path) ?? []), ...said])]);
  }
}

function settlePassed(
  file: string,
  projectPath: string,
  failedAcross: ReadonlySet<string>,
  ran: readonly EngineRan[],
  inputs: SuiteInputs,
  held: PassesHeld,
): boolean {
  const passed = readPassed(file);
  const failed = new Set(failedAcross);
  for (const engine of ran) {
    const passing = new Set(engine.verdict.unattributed ? [] : engine.verdict.passedSuites);
    for (const { path } of engine.plan.suites) {
      if (!passing.has(path)) {
        failed.add(path);
      }
    }
  }
  for (const path of failed) {
    held.kept.delete(path);
    held.changed.delete(path);
    const entry = passed[path];
    if (entry === undefined) {
      continue;
    }
    setKept(
      passed,
      path,
      withoutFailedTree(entry, failedAcross.has(path), (list) => inputs.printOf(list)),
    );
  }
  return writeKept(file, projectPath, passed);
}

function passedWithHalfway(
  { passedFile, halfwayFile, options, declared }: RunContext,
  printOf: (inputs: readonly string[]) => string,
): Record<string, KeptEntry> {
  const passed = readPassed(passedFile);
  const halfway = Object.entries(readPassed(halfwayFile)).filter(([path]) => declared.has(path));
  if (halfway.length === 0) {
    return passed;
  }
  for (const [path, entry] of halfway) {
    setKept(passed, path, withHalfway(passed[path], entry, declared.get(path) ?? [], printOf));
  }
  if (writeKept(passedFile, options.projectPath, passed)) {
    dropHalfway(
      halfwayFile,
      options.projectPath,
      halfway.map(([path]) => path),
    );
  }
  return passed;
}

function dropHalfway(file: string, projectPath: string, paths: readonly string[]): void {
  const halfway = readPassed(file);
  if (paths.some((path) => halfway[path] !== undefined)) {
    for (const path of paths) {
      setKept(halfway, path, undefined);
    }
    writeKept(file, projectPath, halfway);
  }
}

function setKept(passed: Record<string, KeptEntry>, path: string, entry: KeptEntry | undefined): void {
  if (entry === undefined) {
    delete passed[path];
  } else {
    passed[path] = entry;
  }
}

function writeKept(file: string, projectPath: string, passed: Record<string, KeptEntry>): boolean {
  for (const path of Object.keys(passed)) {
    if (!existsSync(join(projectPath, path.slice('res://'.length)))) {
      delete passed[path];
    }
  }
  return writeJson(file, keptJson(passed));
}

function unkeptSaid(file: string): string {
  return `what passed could not be written to ${file}, which still keeps a suite that failed here as passed for a --changed-only run`;
}

export function engineSaid(godotPath: string): string {
  const engine = realpathSync.native(godotPath);
  const stat = statSync(engine);
  return `${engine}\n${String(stat.size)}\n${String(stat.mtimeMs)}`;
}

export function reachedAlsoSaid(paths: readonly string[]): string[] {
  const textOf = (file: string): string => {
    try {
      return readFileSync(file, 'latin1');
    } catch (error) {
      if (!cannotOpen(error)) {
        throw error;
      }
      return `unopened at ${String(Date.now())}`;
    }
  };
  return paths.map((path) => {
    if (!existsSync(path)) {
      return 'missing';
    }
    if (!statSync(path).isDirectory()) {
      return textOf(path);
    }
    return readdirSync(path, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath, entry.name))
      .toSorted()
      .map((file) => `${relative(path, file).split(sep).join('/')}\n${textOf(file)}`)
      .join('\n');
  });
}

interface Compiled {
  readonly faults: readonly string[];
  readonly log: string;
  readonly inEngine?: true;
}

const COMPILE_CHECK = 'compiling every script together';

class HandedSlot {
  private wanted = true;
  private handOver: (lock: string) => void = () => undefined;
  readonly lock = new Promise<string>((received) => {
    this.handOver = received;
  });

  ended(): void {
    this.wanted = false;
  }

  give(lock: string): boolean {
    if (!this.wanted) {
      return false;
    }
    this.wanted = false;
    this.handOver(lock);
    return true;
  }
}

const COMPILE_FIRST = '--compile-first';
const CLEAN_END: EngineEnd = { code: 0, signal: null, ended: null };

export class FirstCheck {
  readonly outcome: Promise<Compiled>;
  private settle: (compiled: Compiled) => void = () => undefined;
  private armed = false;
  private claimed = false;
  private settled = false;

  private readonly suites: readonly DeclaredSuite[];
  private readonly directory: string;

  constructor(suites: readonly DeclaredSuite[], directory: string) {
    this.suites = suites;
    this.directory = directory;
    this.outcome = new Promise((received) => {
      this.settle = received;
    });
  }

  arm(): void {
    this.armed = true;
  }

  claim(): boolean {
    const taken = this.armed && !this.claimed;
    this.claimed ||= taken;
    return taken;
  }

  argumentsIn(directory: string): string[] {
    const file = join(directory, 'checked.txt');
    writeFileSync(file, `${this.suites.map((suite) => suite.path).join('\n')}\n`);
    return [COMPILE_FIRST, file];
  }

  cut(text: string, end: EngineEnd): string {
    const split = splitAtLine(text, COMPILED_SAID);
    if (!this.settled) {
      this.settled = true;
      mkdirSync(this.directory, { recursive: true });
      const log = join(this.directory, 'engine.log');
      writeFileSync(log, split?.through ?? text);
      this.settle({
        faults: judgeCompile(readRun(split?.through ?? text), split === null ? end : CLEAN_END),
        log,
        inEngine: true,
      });
    }
    return split?.after ?? '';
  }

  unrun(): void {
    if (this.armed && !this.settled) {
      this.settled = true;
      this.settle({ faults: ['no engine ran it'], log: '', inEngine: true });
    }
  }
}

function doneWith(slots: Pick<EngineSlots, 'release'>, lock: string, handed: HandedSlot | undefined): void {
  if (handed?.give(lock) !== true) {
    slots.release(lock);
  }
}

async function compileCheck(
  launch: CheckLaunch,
  suites: readonly DeclaredSuite[],
  handed?: HandedSlot,
): Promise<Compiled> {
  try {
    const directory = join(launch.runDirectory, 'compile');
    mkdirSync(join(directory, 'user'), { recursive: true });
    const suitesFile = join(directory, 'suites.txt');
    writeFileSync(suitesFile, `${suites.map((suite) => suite.path).join('\n')}\n`);
    const args = [
      '--headless',
      '--audio-driver',
      'Dummy',
      '--path',
      launch.projectPath,
      '-s',
      shippedListedRunner(),
      '--',
      '--suites-in',
      suitesFile,
      '--compile-only',
    ];
    const log = join(directory, 'engine.log');
    const lock = await checkSlot(launch.slots, handed);
    let end: EngineEnd;
    try {
      end = await watchedEngine(launch, lock, args, directory, log, launch.silenceFloorSeconds);
    } finally {
      launch.slots.release(lock);
      handed?.ended();
    }
    return { faults: judgeCompile(readRun(readLog(log)), end), log };
  } finally {
    handed?.ended();
  }
}

type CheckLaunch = EngineLaunch & Pick<Launch, 'runDirectory' | 'slots' | 'silenceFloorSeconds'>;

async function checkSlot(
  slots: Pick<EngineSlots, 'take' | 'takeFree' | 'release'>,
  handed: HandedSlot | undefined,
): Promise<string> {
  if (handed === undefined) {
    return await slots.take();
  }
  const free = slots.takeFree();
  if (free !== null && !handed.give(free)) {
    slots.release(free);
  }
  return await handed.lock;
}

interface CompileKept {
  readonly file: string;
  readonly scripts: ProjectScripts;
  readonly always: readonly string[];
  readonly digests: FileDigests;
  readonly judged: SuiteInputs;
}

function compileRoots(projectPath: string, suites: readonly DeclaredSuite[]): string[] {
  const classes = [...(cachedClasses(projectPath)?.values() ?? [])];
  return [...suites.map((suite) => suite.path), ...classes].toSorted();
}

export function compiledPrint(
  inputs: SuiteInputs,
  projectPath: string,
  suites: readonly DeclaredSuite[],
): { inputs: SuiteInputs; roots: string[]; read: string[]; print: string } {
  const roots = compileRoots(projectPath, suites);
  const read = inputs.inputsOf(roots);
  return { inputs, roots, read, print: inputs.printOf(read) };
}

interface KeptCompile {
  readonly print: string;
  readonly roots: readonly string[];
  readonly inputs: readonly string[];
}

export function compileIsKept(
  file: string,
  judged: SuiteInputs,
  projectPath: string,
  suites: readonly DeclaredSuite[],
): boolean {
  const record = readKeptCompile(file);
  if (record === null) {
    return false;
  }
  const roots = compileRoots(projectPath, suites);
  if (judged.printOf(record.inputs) !== record.print) {
    return false;
  }
  const compiled = new Set(record.roots);
  return (
    roots.every((root) => compiled.has(root)) ||
    compiledPrint(judged, projectPath, suites).print === record.print
  );
}

export function keptCompileOf(after: { roots: string[]; read: string[]; print: string }): KeptCompile {
  return { print: after.print, roots: after.roots, inputs: after.read };
}

async function compileUnlessUnchanged(
  launch: CheckLaunch,
  suites: readonly DeclaredSuite[],
  kept: CompileKept | null,
  handed?: HandedSlot,
  first?: FirstCheck,
): Promise<Compiled> {
  try {
    return await compiledUnlessKept(launch, suites, kept, handed, first);
  } finally {
    handed?.ended();
  }
}

async function compiledUnlessKept(
  launch: CheckLaunch,
  suites: readonly DeclaredSuite[],
  kept: CompileKept | null,
  handed: HandedSlot | undefined,
  first: FirstCheck | undefined,
): Promise<Compiled> {
  const check = (): Promise<Compiled> => {
    if (first === undefined) {
      return compileCheck(launch, suites, handed);
    }
    first.arm();
    return first.outcome;
  };
  if (kept === null) {
    return await check();
  }
  let unchanged: boolean;
  try {
    unchanged = compileIsKept(kept.file, kept.judged, launch.projectPath, suites);
  } finally {
    kept.digests.forgetGlance();
  }
  if (unchanged) {
    console.log(
      'Every script compiled together on these same files when last checked, so it is not compiled again.',
    );
    return { faults: [], log: '' };
  }
  const began = Date.now();
  const compiled = await check();
  const after = compiledPrint(
    new SuiteInputs(kept.scripts, kept.always, kept.digests),
    launch.projectPath,
    suites,
  );
  if (compiled.faults.length === 0 && !after.inputs.modifiedAfter(after.read, began)) {
    await writeJsonAsync(kept.file, keptCompileOf(after));
  } else {
    rmSync(kept.file, { force: true });
  }
  return compiled;
}

function readKeptCompile(file: string): KeptCompile | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
    if (!isRecord(parsed)) {
      return null;
    }
    const { print, roots, inputs } = parsed;
    const strings = (value: unknown): value is string[] =>
      Array.isArray(value) && value.every((one) => typeof one === 'string');
    return typeof print === 'string' && strings(roots) && strings(inputs) ? { print, roots, inputs } : null;
  } catch {
    return null;
  }
}

function printCompiled(compiled: Compiled, logs: RunLogs): void {
  if (compiled.faults.length === 0) {
    return;
  }
  console.log('');
  console.log(`--- ${COMPILE_CHECK}:`);
  for (const fault of compiled.faults) {
    console.log(`  ${fault}`);
  }
  console.log(`everything it printed: ${logs.named(compiled.log)}`);
}

export function importFault(printed: RunPrinted): string | null {
  const first = printed.errors[0];
  if (first === undefined) {
    return null;
  }
  const warnings = printed.errors.filter((error) => error.warning).length;
  const errors = printed.errors.length - warnings;
  const counted = [
    ...(errors === 0 ? [] : [errors === 1 ? 'an engine error' : `${String(errors)} engine errors`]),
    ...(warnings === 0 ? [] : [warnings === 1 ? 'an engine warning' : `${String(warnings)} engine warnings`]),
  ].join(' and ');
  return `it printed ${counted}, the first ${first.warning ? 'warning' : 'error'} ${JSON.stringify(first.text)}`;
}

export async function importNeeded(
  projectPath: string,
  sources?: ReadonlyMap<string, string>,
): Promise<string | null> {
  const cached = cachedClasses(projectPath);
  if (cached === null) {
    return 'The project has never been imported, so it is imported first.';
  }
  const unlisted = unlistedExtensions(projectPath);
  if (unlisted.length > 0) {
    return `No import has listed the project's extensions, ${named(unlisted)}, so the engine would load none of them, and the project is imported first.`;
  }
  const uncached = staleAgainst(cached, projectPath, sources).toSorted();
  if (uncached.length > 0) {
    return `The class cache does not list ${named(uncached)} where the scripts declare ${uncached.length === 1 ? 'it' : 'them'}, so the project is imported first.`;
  }
  const behind = await staleImports(projectPath);
  const [only] = behind;
  if (only !== undefined && behind.length === 1) {
    return `The import of ${only.path} is out of date, since ${only.reason}, so the project is imported first.`;
  }
  if (behind.length > 1) {
    return `The imports of ${named(behind.map((one) => one.path).toSorted())} are out of date, so the project is imported first.`;
  }
  return null;
}

async function importProject(launch: Launch, known = false): Promise<string | null> {
  if (!known && (await importNeeded(launch.projectPath)) === null) {
    console.log('The import was skipped: every imported file and the class cache are current.');
    return null;
  }
  const directory = join(launch.runDirectory, 'import');
  mkdirSync(join(directory, 'user'), { recursive: true });
  const log = join(directory, 'import.log');
  const lock = await launch.slots.take();
  try {
    let last: EngineEnd = { code: null, signal: null, ended: null };
    const watched = async (args: readonly string[]): Promise<EngineEnd> => {
      last = await watchedEngine(launch, lock, args, directory, log, launch.silenceFloorSeconds);
      return last;
    };
    const imported = await suiteImport(launch.godotPath, launch.projectPath, importStartOf(watched, log));
    if (imported.extensionsListed !== undefined) {
      console.log(
        `Wrote .godot/extension_list.cfg naming ${named(imported.extensionsListed)}, so the import loads them.`,
      );
    }
    const where = `and everything it printed is in ${launch.logs.named(log)}`;
    const end = importEnd(last);
    if (end !== null) {
      return `${end}, ${where}`;
    }
    // Godot's import exits 0 whatever it printed, so the whole log is read.
    const printed = readRun(readLog(log));
    const wrongEngine =
      launch.godotVersion === null ? null : versionFault(printed.engineVersion, launch.godotVersion);
    if (wrongEngine !== null) {
      return `${wrongEngine}, ${where}`;
    }
    if (!imported.ok) {
      return `${imported.message} ${where}`;
    }
    const fault = importFault(printed);
    return fault === null ? null : `${fault}, ${where}`;
  } finally {
    launch.slots.release(lock);
  }
}

export function importStartOf(
  watched: (args: readonly string[]) => Promise<EngineEnd>,
  log: string,
): (args: readonly string[]) => Promise<EngineRun> {
  return async (args) => {
    const ended = await watched(args);
    const printed = new GameLog();
    printed.append('stdout', readLog(log));
    printed.finish();
    return { log: printed, exitCode: ended.code, exitSignal: ended.signal, failure: ended.ended };
  };
}

export async function suiteImport(
  godotPath: string,
  projectPath: string,
  engine: (args: readonly string[]) => Promise<EngineRun>,
): Promise<ImportOutcome> {
  return await runImport(godotPath, projectPath, {
    forcing: (await staleImports(projectPath)).map((one) => one.path),
    engine,
  });
}

export function importEnd(ended: EngineEnd): string | null {
  if (ended.ended !== null) {
    return ended.ended;
  }
  if (ended.code === null) {
    return `the engine was ended by ${ended.signal ?? 'a signal'}`;
  }
  return ended.code === 0 ? null : `the engine exited ${exitNamed(ended.code)}`;
}

async function runLane(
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

const ENGINE_AGE_LIMIT_SECONDS = 300;
const ENGINE_SLOWED_RATIO = 1.3;
const ENGINE_PACE_MIN_EXPECTED_SECONDS = 10;

function kindOf(
  plan: Pick<EnginePlan, 'windowed' | 'accessible'>,
): 'headless' | { readonly accessible: boolean } {
  return plan.windowed ? { accessible: plan.accessible } : 'headless';
}

export async function runShares<
  T extends {
    readonly index: number;
    readonly plan?: EnginePlan;
    readonly verdict?: { readonly faults: readonly string[] };
    readonly printed?: { readonly started: { readonly seconds: number } | null } & Partial<
      Pick<RunPrinted, 'suites' | 'leftOut'>
    >;
  },
>(
  slots: Pick<EngineSlots, 'take' | 'release'>,
  units: readonly Unit[],
  declared: CasesBySuite,
  lanes: number,
  taken: readonly string[],
  run: (plan: EnginePlan, index: number, lock: string, reuse?: ShareReuse<T>) => Promise<T>,
  windowedMost = 1,
  ageLimit = ENGINE_AGE_LIMIT_SECONDS,
  clock: () => number = () => performance.now() / 1000,
  say: (line: string) => void = () => undefined,
  start?: number,
): Promise<T[]> {
  const shares = new Shares(units, declared, lanes, windowedMost, start);
  const handedOut = new AbortController();
  if (shares.empty) {
    handedOut.abort();
  }
  let engines = 0;
  const busyUntil = new Map<number, number>();
  const empty = (): boolean => shares.empty;
  const liveTakesTheRest = (): boolean =>
    shares.headlessNext() &&
    shares.headlessWaiting() <=
      2 *
        shares.startSeconds() *
        [...busyUntil.values()].filter(
          (until) => until >= clock() && until - clock() <= shares.startSeconds(),
        ).length;
  const slotTaken = async (held: { lock: string | null }): Promise<string | null> => {
    try {
      held.lock ??= await slots.take(handedOut.signal);
    } catch (error) {
      if (handedOut.signal.aborted) {
        return null;
      }
      throw error;
    }
    return held.lock;
  };
  const draw = (
    at: number,
    reusing?: 'headless' | { readonly accessible: boolean },
  ): { readonly plan: EnginePlan; readonly index: number } | null => {
    const plan = shares.next(at, reusing);
    if (plan === null) {
      return null;
    }
    if (empty()) {
      handedOut.abort();
    }
    const index = engines;
    engines += 1;
    return { plan, index };
  };
  const learned = (one: T): void => {
    const { plan, printed } = one;
    if (plan === undefined || printed?.suites === undefined || printed.leftOut === undefined) {
      return;
    }
    for (const { suite, func, count } of rowsNow(plan.suites, {
      suites: printed.suites,
      leftOut: printed.leftOut,
    })) {
      shares.rowsFound(suite, func, count);
    }
    if (empty()) {
      handedOut.abort();
    }
  };
  const runDrawn = async (
    first: { readonly plan: EnginePlan; readonly index: number },
    lock: string,
    at: number,
  ): Promise<T[]> => {
    const ran: T[] = [];
    const retired: { why: string | null } = { why: null };
    const kindDone = { now: false };
    const busy = (plan: EnginePlan, starting: boolean): void => {
      if (plan.windowed) {
        return;
      }
      const expected = shares.expected(plan);
      busyUntil.set(
        at,
        expected === null
          ? Number.POSITIVE_INFINITY
          : clock() + (starting ? shares.startSeconds() : 0) + expected,
      );
    };
    busy(first.plan, true);
    const sameKindNext = (old: boolean): ReturnType<typeof draw> => {
      const drawn = empty() || old ? null : draw(at, kindOf(first.plan));
      kindDone.now = drawn === null && !old;
      if (drawn !== null) {
        busy(drawn.plan, false);
      }
      return drawn;
    };
    const redealt: string[] = [];
    const bornAt = clock();
    const paces: number[] = [];
    const paceOf = (ended: T): number | null => {
      const { plan, printed } = ended;
      const expected = plan === undefined ? null : shares.expected(plan);
      if (plan === undefined || printed?.suites === undefined || expected === null) {
        return null;
      }
      if (expected < ENGINE_PACE_MIN_EXPECTED_SECONDS) {
        return null;
      }
      const took = plan.suites.reduce(
        (sum, suite) => sum + (printed.suites?.get(suite.path)?.closed?.seconds ?? 0),
        0,
      );
      return took / expected;
    };
    const slowedBy = (ended: T): number | null => {
      const pace = paceOf(ended);
      if (pace !== null) {
        paces.push(pace);
      }
      const last = paces.at(-1);
      const earlier = paces.slice(0, -1);
      if (last === undefined || earlier.length === 0) {
        return null;
      }
      const ratio = last / Math.min(...earlier);
      return Number.isFinite(ratio) ? ratio : null;
    };
    const noted = (one: T): void => {
      learned(one);
      const started = one.printed?.started?.seconds;
      if (started !== undefined) {
        shares.noteStart(started);
      }
      ran.push(one);
    };
    const reuse: ShareReuse<T> = {
      next: (ended) => {
        learned(ended);
        const ratio = slowedBy(ended);
        const past = clock() - bornAt > ageLimit;
        const old = past && (ratio === null || ratio >= ENGINE_SLOWED_RATIO);
        if (old && !empty()) {
          retired.why =
            ratio === null
              ? `it is older than ${String(ageLimit)} s`
              : `it is older than ${String(ageLimit)} s and ran its last share at ${ratio.toFixed(1)} times its best pace`;
          say(`engine ${String(ended.index)} replaced: ${retired.why}`);
        }
        return Promise.resolve(sameKindNext(old));
      },
      done: noted,
      unreached: (plan, paths) => {
        const back = shares.giveBack(plan, paths);
        redealt.push(...back);
        return back;
      },
    };
    try {
      noted(await run(first.plan, first.index, lock, reuse));
    } finally {
      busyUntil.delete(at);
      shares.ended(first.plan);
    }
    const last = ran.at(-1);
    if (retired.why === null && !kindDone.now && last !== undefined && !empty()) {
      const why = last.verdict?.faults[0] ?? 'it ended with shares left';
      const back =
        redealt.length === 0 ? '' : ` (its unreached suites go back to the deal: ${redealt.join(', ')})`;
      say(`engine ${String(last.index)} replaced: ${why}${back}`);
    }
    return ran;
  };
  const lane = async (at: number): Promise<T[]> => {
    const held = { lock: taken[at] ?? null };
    const ran: T[] = [];
    let leftToLive = (): boolean => false;
    try {
      while (!(empty() || leftToLive())) {
        const lock = await slotTaken(held);
        if (lock === null) {
          break;
        }
        const drawn = draw(at);
        if (drawn === null) {
          break;
        }
        ran.push(...(await runDrawn(drawn, lock, at)));
        leftToLive = liveTakesTheRest;
      }
      return ran;
    } finally {
      if (held.lock !== null) {
        slots.release(held.lock);
      }
    }
  };
  const started = Array.from({ length: lanes }, (_, at) => lane(at));
  try {
    await Promise.all(started);
  } finally {
    handedOut.abort();
  }
  return (await Promise.all(started)).flat().toSorted((a, b) => a.index - b.index);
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

async function runEngine(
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

interface DrawnShare {
  readonly plan: EnginePlan;
  readonly index: number;
}

export interface ShareReuse<T> {
  readonly unreached: (plan: EnginePlan, paths: readonly string[]) => readonly string[];
  readonly next: (ended: T) => Promise<DrawnShare | null>;
  readonly done: (ran: T) => void;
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

function report(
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

function writeEarlyResult(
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

function exitAfter(code: number, unwritten: readonly string[]): number {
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

function printUncollected(uncollected: readonly string[]): void {
  if (uncollected.length === 0) {
    return;
  }
  console.log('');
  console.log('--- scripts among the suites that gdUnit4 never runs:');
  for (const fault of uncollected) {
    console.log(`  ${fault}`);
  }
}
