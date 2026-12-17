/**
 * Which suites a project has, what each case cost last time, and how they are dealt to engines.
 * Read from the scripts on disk because the plan exists before any engine starts, and the case list
 * is what each engine's run is held to afterwards.
 */

import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join, posix } from 'node:path';
import { declaredClassOf, eachScript } from './class-cache.js';
import { Refusal } from './errors.js';
import { type ClassBody, codeOf, shapeOf } from './gdscript-source.js';
import { isRecord } from './records.js';
import { parseProjectGodot } from './resources.js';
import { type HandedSuite, type RowShare, type RunPrinted, rowsNow } from './suite-judge.js';
import { writeWhole, writeWholeAsync } from './whole-file.js';

const SUITE_BASE = 'GdUnitTestSuite';
const CASE_PREFIX = 'test_';
const NEEDS_WINDOW = 'GDHARNESS_NEEDS_WINDOW';
const TOGETHER = 'GDHARNESS_TOGETHER';
/** Godot builds the accessibility tree only with a window and a screen reader or `--accessibility always`. */
const ACCESSIBILITY = 'GDHARNESS_ACCESSIBILITY';

function constantIn(code: string, name: string): string | undefined {
  return new RegExp(`^const\\s+${name}\\b[^=\\n]*=([^\\n]*)$`, 'm').exec(code)?.[1]?.trim();
}
export const TEST_DIRECTORIES = ['tests', 'test'];

/** gdUnit4's scene runner, whose input goes nowhere headless. A guess, overridden by a suite's declaration. */
const SCENE_RUNNER = /\bscene_runner\s*\(/;

/** `res://` folders no search goes into, such as benches written as suites. Naming one, or a path inside, still runs it. */
export const NOT_SEARCHED_SETTING = 'gdharness/tests/not_searched';
/** Whether a suite calling scene_runner and declaring nothing gets a window. Set false to turn the guess off. */
export const GUESS_WINDOW_SETTING = 'gdharness/tests/scene_runner_needs_window';

function within(path: string, folder: string): boolean {
  const [one, other] = [path, folder].map(foldCase);
  return one === other || (one ?? '').startsWith(`${other ?? ''}/`);
}

/** Windows finds a file under any letter case, so paths compare there without one. */
function foldCase(path: string): string {
  return process.platform === 'win32' ? path.toLowerCase() : path;
}

export interface DeclaredSuite {
  readonly path: string;
  readonly cases: readonly string[];
  readonly windowed: boolean;
  readonly headless: boolean;
  /**
   * Whether its cases belong in one engine. A suite memoising setup in a variable recomputes it per
   * engine, so dealing it out cost more than keeping it whole (measured 394 s whole against 612 s split).
   */
  readonly together: boolean;
  readonly accessible: boolean;
  /** The rows of a case dealt by rows that an earlier run kept as passed, so this run leaves them out. */
  readonly keptRows?: Readonly<Record<string, readonly number[]>>;
}

interface ReadScript {
  readonly source: string;
  readonly extendsAs: string | null;
  readonly funcs: readonly string[];
  readonly code: string;
  readonly body: ClassBody;
}

interface Link {
  readonly path: string;
  readonly via: readonly string[];
}

type Base = (Link & { name?: never }) | { name: string };

interface SuiteConstants {
  said: boolean | undefined;
  together: boolean | undefined;
  accessible: boolean | undefined;
  guessed: boolean;
}

function caseFunctionsIn(body: ClassBody): string[] {
  return body.declarations
    .filter((one) => one.kind === 'func')
    .map((one) => one.name)
    .filter((func) => func.startsWith(CASE_PREFIX));
}

function suiteDeclared(
  path: string,
  cases: ReadonlySet<string>,
  declared: SuiteConstants,
): DeclaredSuite | null {
  const { said, together, accessible, guessed } = declared;
  if (cases.size === 0) {
    return null;
  }
  if (accessible === true && said === false) {
    throw new Refusal(
      `${path} declares ${ACCESSIBILITY} true and ${NEEDS_WINDOW} false. Godot builds the accessibility tree only with a window. Remove ${NEEDS_WINDOW}, since ${ACCESSIBILITY} already gives the suite one.`,
    );
  }
  return {
    path,
    cases: [...cases].toSorted(),
    windowed: accessible === true || (said ?? guessed),
    headless: said === false,
    together: together === true,
    accessible: accessible === true,
  };
}

export class ProjectScripts {
  readonly sources = new Map<string, string>();
  readonly classes = new Map<string, string>();
  private readonly read = new Map<string, ReadScript>();
  readonly projectPath: string;
  readonly notSearched: readonly string[];
  private readonly guessWindow: boolean;

  constructor(projectPath: string) {
    this.projectPath = projectPath;
    let settings: Record<string, unknown> = {};
    try {
      settings =
        parseProjectGodot(readFileSync(join(projectPath, 'project.godot'), 'utf8'))['gdharness'] ?? {};
    } catch {
      // A project with no readable project.godot has no settings to read. Whatever runs it says so.
    }
    const [section, key] = [NOT_SEARCHED_SETTING, GUESS_WINDOW_SETTING].map((setting) =>
      setting.slice('gdharness/'.length),
    );
    const listed = settings[section ?? ''];
    this.notSearched =
      typeof listed === 'string'
        ? [...listed.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((found) =>
            (found[1] ?? '').replace(/\/+$/, '').replace(/^(?!res:\/\/)/, 'res://'),
          )
        : [];
    this.guessWindow = settings[key ?? ''] !== false;
    eachScript(projectPath, (script, source) => {
      this.sources.set(script, source);
      const declared = declaredClassOf(source);
      if (declared !== null) {
        this.classes.set(declared, script);
      }
    });
  }

  script(path: string): ReadScript | undefined {
    const known = this.read.get(path);
    if (known !== undefined) {
      return known;
    }
    const source = this.sources.get(path);
    if (source === undefined) {
      return undefined;
    }
    const shape = shapeOf(source);
    const read: ReadScript = {
      source,
      extendsAs: shape.body.extendsAs,
      funcs: shape.body.declarations.filter((d) => d.kind === 'func').map((d) => d.name),
      code: codeOf(source),
      body: shape.body,
    };
    this.read.set(path, read);
    return read;
  }

  spelled(path: string): string {
    if (this.sources.has(path) || process.platform !== 'win32') {
      return path;
    }
    const folded = foldCase(path);
    return [...this.sources.keys()].find((key) => foldCase(key) === folded) ?? path;
  }

  holds(folder: string, path: string): boolean {
    return path !== folder && within(path, folder);
  }

  base(path: string): { readonly path: string } | { readonly name: string } | null {
    const extendsAs = this.script(path)?.extendsAs ?? null;
    if (extendsAs === null) {
      return null;
    }
    const quote = extendsAs[0];
    if (quote === '"' || quote === "'") {
      const target = extendsAs.slice(1, -1);
      return {
        path: target.startsWith('res://')
          ? target
          : `res://${posix.join(posix.dirname(path.slice(6)), target)}`,
      };
    }
    const name = extendsAs.split('.')[0] ?? extendsAs;
    const declaring = this.classes.get(name);
    return declaring === undefined ? { name } : { path: declaring };
  }

  /**
   * What [param at] declares the constant [param name] as: a literal true or false, or a literal
   * constant of a project class. Anything else is refused, since reading it as undeclared would run
   * the suite in the wrong engine silently.
   */
  private declared(suite: string, at: string, code: string, name: string): boolean | undefined {
    const value = constantIn(code, name);
    if (value === undefined || value === 'true' || value === 'false') {
      return value === undefined ? undefined : value === 'true';
    }
    const where = at === suite ? suite : `${at}, which ${suite} extends,`;
    const named = /^([A-Za-z_]\w*)\.([A-Za-z_]\w*)$/.exec(value);
    if (named === null) {
      throw new Refusal(
        `${where} declares ${name} as ${value}, which gdharness cannot read before the run. Declare it as true or false, or as <ClassName>.<CONSTANT> naming a constant declared true or false.`,
      );
    }
    const [, className = '', constant = ''] = named;
    const declaring = this.classes.get(className);
    if (declaring === undefined) {
      throw new Refusal(
        `${where} declares ${name} as ${value}, and no script in the project declares class_name ${className}.`,
      );
    }
    const held = constantIn(this.script(declaring)?.code ?? '', constant);
    if (held !== 'true' && held !== 'false') {
      throw new Refusal(
        `${where} declares ${name} as ${value}, and ${declaring} declares no ${constant} as true or false${held === undefined ? '' : `, but as ${held}`}.`,
      );
    }
    return held === 'true';
  }

  suite(path: string): DeclaredSuite | null {
    const cases = new Set<string>();
    // The nearest declaration in the chain decides, as GDScript reads constants.
    const declared: SuiteConstants = {
      said: undefined,
      together: undefined,
      accessible: undefined,
      guessed: false,
    };
    const seen = new Set<string>();
    let at: Link = { path, via: [] };
    while (!seen.has(`${at.path}.${at.via.join('.')}`)) {
      seen.add(`${at.path}.${at.via.join('.')}`);
      const read = this.script(at.path);
      const body = read === undefined ? undefined : this.bodyOf(read.body, at.via);
      if (read === undefined || body === undefined) {
        return null;
      }
      for (const func of caseFunctionsIn(body)) {
        cases.add(func);
      }
      this.readConstants(path, at.path, read.code, declared);
      const base = this.baseOf(at.path, body.extendsAs);
      if (base === null) {
        return null;
      }
      if (this.isSuiteBase(base)) {
        return suiteDeclared(path, cases, declared);
      }
      if ('name' in base) {
        return null;
      }
      at = base;
    }
    return null;
  }

  private readConstants(suite: string, at: string, code: string, into: SuiteConstants): void {
    into.said ??= this.declared(suite, at, code, NEEDS_WINDOW);
    into.together ??= this.declared(suite, at, code, TOGETHER);
    into.accessible ??= this.declared(suite, at, code, ACCESSIBILITY);
    into.guessed ||= this.guessWindow && SCENE_RUNNER.test(code);
  }

  private isSuiteBase(base: Base): boolean {
    return 'name' in base
      ? base.name === SUITE_BASE
      : base.via.length === 0 && base.path === this.classes.get(SUITE_BASE);
  }

  private bodyOf(body: ClassBody, via: readonly string[]): ClassBody | undefined {
    let found: ClassBody | undefined = body;
    for (const name of via) {
      found = found?.inner.find((one) => one.name === name);
    }
    return found;
  }

  baseOf(script: string, extendsAs: string | null): Base | null {
    if (extendsAs === null) {
      return null;
    }
    const quote = extendsAs[0];
    if (quote === '"' || quote === "'") {
      const target = extendsAs.slice(1, -1);
      return {
        path: target.startsWith('res://')
          ? target
          : `res://${posix.join(posix.dirname(script.slice(6)), target)}`,
        via: [],
      };
    }
    const [name = extendsAs, ...via] = extendsAs.split('.');
    const declaring = this.classes.get(name);
    return declaring === undefined ? { name: extendsAs } : { path: declaring, via };
  }

  suitesUnder(roots: readonly string[]): DeclaredSuite[] {
    return this.searched(roots).flatMap((path) => this.suite(path) ?? []);
  }

  /**
   * The scripts under [param roots] that declare a case and are no suite, with their cases. gdUnit4
   * runs none of them and says nothing, so a suite extending the wrong class passes with no case run.
   */
  uncollectedUnder(roots: readonly string[]): { readonly path: string; readonly cases: readonly string[] }[] {
    const named = roots
      .filter((root) => root.endsWith('.gd'))
      .map((root) => this.spelled(root))
      .filter((root) => this.sources.has(root));
    return [...new Set([...named, ...this.searched(roots)])].flatMap((path) => {
      const cases = this.script(path)?.funcs.filter((name) => name.startsWith(CASE_PREFIX)) ?? [];
      return cases.length === 0 || this.suite(path) !== null ? [] : [{ path, cases: [...cases].toSorted() }];
    });
  }

  private searched(roots: readonly string[]): string[] {
    const trimmed = roots.map((root) => root.replace(/\/+$/, ''));
    return [...this.sources.keys()]
      .filter((path) =>
        trimmed.some(
          (root) =>
            this.holds(root, path) &&
            !this.notSearched.some((folder) => within(path, folder) && !within(root, folder)),
        ),
      )
      .toSorted();
  }

  /** [param paths] with each directory holding a folder [constant NOT_SEARCHED_SETTING] names replaced by the suites in it. */
  searchedAsTold(paths: readonly string[]): string[] {
    return [
      ...new Set(
        paths.flatMap((path) => {
          const root = path.replace(/\/+$/, '');
          return path.endsWith('.gd') || !this.notSearched.some((folder) => this.holds(root, folder))
            ? [path]
            : this.suitesUnder([root]).map((suite) => suite.path);
        }),
      ),
    ];
  }
}

interface SuiteTime {
  readonly seconds: number;
  readonly cases: Readonly<Record<string, number>>;
  /** Each row's time by index, for a parameterised case whose rows a run printed. */
  readonly rows?: Readonly<Record<string, readonly number[]>>;
}

export type SuiteTimes = Readonly<Record<string, SuiteTime>>;

export function readTimes(file: string): SuiteTimes {
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
    return Object.fromEntries(
      Object.entries(isRecord(parsed) ? parsed : {}).flatMap(([path, kept]): [string, SuiteTime][] => {
        const time = suiteTimeOf(kept);
        return time === null ? [] : [[path, time]];
      }),
    );
  } catch {
    return {};
  }
}

function suiteTimeOf(kept: unknown): SuiteTime | null {
  const { seconds, cases, rows }: Record<string, unknown> = isRecord(kept) ? kept : {};
  if (!isSeconds(seconds) || !isRecord(cases)) {
    return null;
  }
  const caseSeconds = Object.fromEntries(
    Object.entries(cases).flatMap(([name, spent]): [string, number][] =>
      isSeconds(spent) ? [[name, spent]] : [],
    ),
  );
  const rowSeconds = Object.fromEntries(
    Object.entries(isRecord(rows) ? rows : {}).flatMap(([name, spent]): [string, number[]][] =>
      isNumberList(spent) ? [[name, spent]] : [],
    ),
  );
  return {
    seconds,
    cases: caseSeconds,
    ...(isRecord(rows) ? { rows: rowSeconds } : {}),
  };
}

function isNumberList(value: unknown): value is number[] {
  return Array.isArray(value) && value.every(isSeconds);
}

/** JSON reads `1e999` as a number, and an endless time hands no engine anything. */
function isSeconds(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

/**
 * Writes [param value] as JSON to [param file] whole, since other tools read these files while a
 * run writes them. A write a reader held off, or to an uncreatable place, leaves what was there.
 */
export function writeJson(file: string, value: unknown): boolean {
  try {
    mkdirSync(dirname(file), { recursive: true });
  } catch {
    return false;
  }
  return writeWhole(file, `${JSON.stringify(value, null, 1)}\n`);
}

export async function writeJsonAsync(file: string, value: unknown): Promise<boolean> {
  try {
    mkdirSync(dirname(file), { recursive: true });
  } catch {
    return false;
  }
  return await writeWholeAsync(file, `${JSON.stringify(value, null, 1)}\n`);
}

/** [param times] with [param runs] put in and the suites and cases [param now] no longer finds removed. */
export function timesAfter(
  times: SuiteTimes,
  suites: readonly DeclaredSuite[],
  runs: ReadonlyArray<{
    readonly printed: RunPrinted;
    readonly plan?: { readonly suites: readonly HandedSuite[] };
  }>,
  now: (path: string) => DeclaredSuite | null,
  cutShort: ReadonlySet<string> = new Set(),
): Record<string, SuiteTime> {
  const next = timesStillDeclared(times, now);
  const declared = new Map(suites.map((suite) => [suite.path, suite]));
  const found = new Map(
    runs.flatMap(({ plan, printed }) =>
      plan === undefined
        ? []
        : rowsNow(plan.suites, printed).map(({ suite, func, count }) => [`${suite}:${func}`, count]),
    ),
  );
  for (const [path, entry] of timesMeasured(runs, declared)) {
    next[path] = suiteTimeAfter(times[path], declared.get(path)?.cases ?? [], entry, (func) => ({
      cutShort: cutShort.has(`${path}:${func}`),
      found: found.get(`${path}:${func}`),
    }));
  }
  return next;
}

interface Measured {
  readonly cases: Map<string, number>;
  readonly rows: Map<string, Map<number, number>>;
  around: number;
}

function timesStillDeclared(
  times: SuiteTimes,
  now: (path: string) => DeclaredSuite | null,
): Record<string, SuiteTime> {
  const next: Record<string, SuiteTime> = {};
  for (const [path, time] of Object.entries(times)) {
    const suite = now(path);
    if (suite === null) {
      continue;
    }
    const cases = Object.fromEntries(
      Object.entries(time.cases).filter(([func]) => suite.cases.includes(func)),
    );
    const dropped = Object.entries(time.cases)
      .filter(([func]) => !(func in cases))
      .reduce((sum, [, seconds]) => sum + seconds, 0);
    const rows = Object.fromEntries(
      Object.entries(time.rows ?? {}).filter(([func]) => suite.cases.includes(func)),
    );
    next[path] = {
      seconds: round(Math.max(0, time.seconds - dropped)),
      cases,
      ...(Object.keys(rows).length > 0 ? { rows } : {}),
    };
  }
  return next;
}

function timesMeasured(
  runs: ReadonlyArray<{ readonly printed: RunPrinted }>,
  declared: ReadonlyMap<string, DeclaredSuite>,
): Map<string, Measured> {
  const measured = new Map<string, Measured>();
  for (const run of runs) {
    for (const printed of run.printed.suites.values()) {
      if (printed.closed === null || !declared.has(printed.path)) {
        continue;
      }
      const entry = measured.get(printed.path) ?? {
        cases: new Map<string, number>(),
        rows: new Map<string, Map<number, number>>(),
        around: 0,
      };
      addPrinted(entry, printed.cases, printed.closed.seconds);
      measured.set(printed.path, entry);
    }
  }
  return measured;
}

function addPrinted(
  entry: Measured,
  printed: readonly { func: string; row: number | null; seconds: number }[],
  closedSeconds: number,
): void {
  const own = new Map<string, number>();
  for (const ran of printed) {
    own.set(ran.func, (own.get(ran.func) ?? 0) + ran.seconds);
    if (ran.row !== null) {
      const rows = entry.rows.get(ran.func) ?? new Map<number, number>();
      rows.set(ran.row, ran.seconds);
      entry.rows.set(ran.func, rows);
    }
  }
  const inCases = [...own.values()].reduce((sum, seconds) => sum + seconds, 0);
  entry.around = Math.max(entry.around, closedSeconds - inCases);
  // Added rather than set: a case dealt by its rows ran some of them in each of several engines.
  for (const [func, seconds] of own) {
    entry.cases.set(func, (entry.cases.get(func) ?? 0) + seconds);
  }
}

function caseTimeAfter(
  func: string,
  before: SuiteTime | undefined,
  entry: Measured,
  ended: RowsEnded,
): { readonly keptRows: readonly number[] | undefined; readonly seconds: number | undefined } {
  const measuredRows = entry.rows.get(func);
  // A case that ran and printed no row is not parameterised now, so its old rows would deal it out to engines that run nothing.
  const keptRows =
    measuredRows === undefined
      ? entry.cases.has(func)
        ? undefined
        : before?.rows?.[func]
      : rowsAfter(before?.rows?.[func], measuredRows, ended);
  const seconds =
    measuredRows === undefined || keptRows === undefined
      ? (entry.cases.get(func) ?? before?.cases[func])
      : keptRows.reduce((sum, row) => sum + row, 0);
  return { keptRows, seconds };
}

function suiteTimeAfter(
  before: SuiteTime | undefined,
  declaredCases: readonly string[],
  entry: Measured,
  ended: (func: string) => RowsEnded,
): SuiteTime {
  const cases: Record<string, number> = {};
  const rows: Record<string, number[]> = {};
  for (const func of declaredCases) {
    const { keptRows, seconds } = caseTimeAfter(func, before, entry, ended(func));
    if (keptRows !== undefined) {
      rows[func] = keptRows.map(round);
    }
    if (seconds !== undefined) {
      cases[func] = round(seconds);
    }
  }
  const inCases = Object.values(cases).reduce((sum, seconds) => sum + seconds, 0);
  return {
    seconds: round(entry.around + inCases),
    cases,
    ...(Object.keys(rows).length > 0 ? { rows } : {}),
  };
}

/** How an engine holding a case's rows ended: stopped early, and the row count one that closed found. */
interface RowsEnded {
  readonly cutShort: boolean;
  readonly found: number | undefined;
}

/**
 * A case's row times after a run that printed [param measured] of its rows. When cut short, an
 * engine stopped early, so printed rows replace their old times and the rest keep theirs: the rows
 * never reached may be the last ones, which cannot be told from a case that shrank, unless another
 * engine closed and found the count.
 */
function rowsAfter(
  before: readonly number[] | undefined,
  measured: ReadonlyMap<number, number>,
  { cutShort, found }: RowsEnded,
): number[] {
  const count = Math.max(...measured.keys()) + 1;
  const whole = !cutShort && measured.size === count;
  const length = found ?? (whole ? count : Math.max(count, before?.length ?? 0));
  return Array.from({ length }, (_, row) => measured.get(row) ?? before?.[row] ?? 0);
}

function round(seconds: number): number {
  return Math.round(seconds * 1000) / 1000;
}

const UNTIMED_CASE = 0.02;
export const SPLIT_PAST_SECONDS = 10;

/** About what starting an engine and loading gdUnit4 costs, so a few quick suites stay in one engine. */
const ENGINE_START_SECONDS = 5;

/** The lower middle of [param readings], or null with none. */
function lowerMiddle(readings: readonly number[]): number | null {
  return readings.toSorted((a, b) => a - b)[Math.floor((readings.length - 1) / 2)] ?? null;
}

/**
 * What a project's engines last took to start, kept beside [param timesFile], or null when none is kept.
 * A quicker start than the constant counts the constant, so a small project keeps its quick suites together.
 */
export function readStart(timesFile: string): number | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(startFileOf(timesFile), 'utf8'));
    const seconds = isRecord(parsed) ? parsed['seconds'] : null;
    return isSeconds(seconds) && seconds > 0 ? Math.max(seconds, ENGINE_START_SECONDS) : null;
  } catch {
    return null;
  }
}

/** Keeps the lower middle of [param starts] as what an engine start costs, and leaves what was kept when none is given. */
export function writeStart(timesFile: string, starts: readonly number[]): boolean {
  const seconds = lowerMiddle(starts.filter((start) => Number.isFinite(start) && start > 0));
  return seconds === null || writeJson(startFileOf(timesFile), { seconds: round(seconds) });
}

function startFileOf(timesFile: string): string {
  return join(dirname(timesFile), 'engine-start.json');
}

/**
 * What a suite must cost to be dealt over [param engines] engines: an even share, never below
 * [constant SPLIT_PAST_SECONDS]. Splitting a suite within its share gains nothing and every extra
 * engine pays its shared setup again.
 */
export function splitPastFor(suites: readonly DeclaredSuite[], times: SuiteTimes, engines: number): number {
  const whole = unitsOf(suites, times, Number.POSITIVE_INFINITY).reduce((sum, unit) => sum + unit.cost, 0);
  return Math.max(SPLIT_PAST_SECONDS, whole / Math.max(1, engines));
}

export interface Unit {
  readonly suite: string;
  readonly cases: readonly string[];
  /** `kept` rides on the unit taking the rest: the rows it must leave out besides those dealt to other engines. */
  readonly row?: { readonly index: number; readonly rest: boolean; readonly kept?: readonly number[] };
  readonly cost: number;
  /** What a case unit's cost holds of its suite's set-up, which one engine pays once however many of the suite's units it runs. */
  readonly around?: number;
  readonly timed: boolean;
  readonly windowed: boolean;
  readonly accessible: boolean;
  readonly headless: boolean;
}

function median(values: readonly number[]): number | undefined {
  if (values.length === 0) {
    return undefined;
  }
  const sorted = [...values].toSorted((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle] : ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2;
}

/**
 * [param suites] as units: whole, or case by case (rows for a parameterised case) above
 * [param splitPast] seconds. A windowed suite stays whole, as does one declaring GDHARNESS_TOGETHER.
 */
export function unitsOf(
  suites: readonly DeclaredSuite[],
  times: SuiteTimes,
  splitPast = SPLIT_PAST_SECONDS,
): Unit[] {
  const known = Object.values(times);
  const caseCost = median(known.flatMap((time) => Object.values(time.cases))) ?? UNTIMED_CASE;
  const aroundCost =
    median(known.map((time) => time.seconds - Object.values(time.cases).reduce((sum, s) => sum + s, 0))) ?? 0;
  // A suite never measured costs the measured average, as one whole unit.
  const meanSuite =
    known.length === 0 ? undefined : known.reduce((sum, time) => sum + time.seconds, 0) / known.length;
  return suites.flatMap((suite) => {
    const time = times[suite.path];
    if (time === undefined && meanSuite !== undefined) {
      return [
        {
          suite: suite.path,
          cases: suite.cases,
          cost: meanSuite,
          timed: false,
          windowed: suite.windowed,
          accessible: suite.accessible,
          headless: suite.headless,
        },
      ];
    }
    const costOf = (func: string): number => time?.cases[func] ?? caseCost;
    const timedCase = (func: string): boolean => time?.cases[func] !== undefined;
    const around =
      time === undefined
        ? aroundCost
        : Math.max(0, time.seconds - Object.values(time.cases).reduce((sum, s) => sum + s, 0));
    const whole = around + suite.cases.reduce((sum, func) => sum + costOf(func), 0);
    const wholly: Unit = {
      suite: suite.path,
      cases: suite.cases,
      cost: whole,
      timed: suite.cases.every(timedCase),
      windowed: suite.windowed,
      accessible: suite.accessible,
      headless: suite.headless,
    };
    const keptRows = suite.keptRows ?? {};
    const hasKept = Object.keys(keptRows).length > 0;
    if (suite.windowed || suite.together || (whole <= splitPast && !hasKept)) {
      return [wholly];
    }
    const units = suite.cases.flatMap((func): Unit[] => {
      const rows = time?.rows?.[func] ?? [];
      const kept = keptRows[func] ?? [];
      if (kept.length > 0) {
        // Past the last row timed, since the engine taking the rest runs whatever no other was dealt.
        const left = Array.from(
          { length: Math.max(rows.length, ...kept.map((row) => row + 1)) },
          (_, row) => row,
        ).filter((row) => !kept.includes(row));
        const last = left.at(-1) ?? Math.max(rows.length, ...kept.map((row) => row + 1));
        return (left.length > 0 ? left : [last]).map((index) => ({
          suite: suite.path,
          cases: [func],
          row: { index, rest: index === last, ...(index === last ? { kept } : {}) },
          cost: around + (rows[index] ?? costOf(func)),
          around,
          timed: rows.length > 0,
          windowed: false,
          accessible: false,
          headless: suite.headless,
        }));
      }
      if (rows.length < 2 || (around + costOf(func) <= splitPast && !hasKept)) {
        return [
          {
            suite: suite.path,
            cases: [func],
            cost: around + costOf(func),
            around,
            timed: timedCase(func),
            windowed: false,
            accessible: false,
            headless: suite.headless,
          },
        ];
      }
      return rows.map((seconds, index) => ({
        suite: suite.path,
        cases: [func],
        row: { index, rest: index === rows.length - 1 },
        cost: around + seconds,
        around,
        timed: true,
        windowed: false,
        accessible: false,
        headless: suite.headless,
      }));
    });
    return units.length < 2 && !hasKept ? [wholly] : units;
  });
}

export interface EnginePlan {
  readonly suites: readonly HandedSuite[];
  readonly skipping: readonly string[];
  readonly cost: number;
  readonly windowed: boolean;
  readonly accessible: boolean;
  /** The engines of one lane run one after another in the slot, so a headless engine follows the windowed one. */
  readonly lane: number;
}

export type CasesBySuite = ReadonlyMap<string, readonly string[]>;

/**
 * [param units] dealt to at most [param most] lanes, slowest first, each to the lane with least.
 * Windowed units get windowed engines of their own, at most [param windowedMost], since sharing a
 * display runs about a tenth slower. A headless engine follows a windowed one in its lane.
 * [param start] is what an engine start costs.
 */
export function dealt(
  units: readonly Unit[],
  declared: CasesBySuite,
  most: number,
  windowedMost = 1,
  start = ENGINE_START_SECONDS,
): EnginePlan[] {
  if (units.length === 0) {
    return [];
  }
  const windowed = units.filter((unit) => unit.windowed);
  const headless = units.filter((unit) => !unit.windowed).toSorted(slowestFirst);
  // Summed in sorted order, since a float sum differs by order and a plan depends on its units alone.
  const sorted = windowed.toSorted(slowestFirst);
  const together = sorted.reduce((sum, unit) => sum + unit.cost, 0);
  const windowedCount =
    windowed.length === 0
      ? 0
      : Math.max(
          1,
          Math.min(
            most,
            windowedMost,
            windowed.length,
            Math.ceil(together / Math.max(sorted[0]?.cost ?? 0, start)),
          ),
        );
  const windowedLoads: number[] = Array.from({ length: windowedCount }, () => 0);
  const windowedBins: { readonly lane: number; readonly units: Unit[] }[] = [];
  for (const kind of byAccessibility(sorted)) {
    const bins: Unit[][] = windowedLoads.map(() => []);
    for (const unit of kind) {
      const lightest = windowedLoads.indexOf(Math.min(...windowedLoads));
      bins[lightest]?.push(unit);
      windowedLoads[lightest] = (windowedLoads[lightest] ?? 0) + unit.cost;
    }
    windowedBins.push(...bins.flatMap((bin, lane) => (bin.length === 0 ? [] : [{ lane, units: bin }])));
  }
  const restart = start;
  const total = together + headless.reduce((sum, unit) => sum + unit.cost, 0);
  const slowest = Math.max(...windowedLoads, headless[0]?.cost ?? 0);
  const count = Math.max(
    1,
    windowedCount,
    Math.min(
      most,
      headless.length + windowedCount,
      Math.ceil(total / Math.max(slowest, start)) +
        (headless.some((unit) => unit.timed) ? 0 : headless.length),
    ),
  );
  const bins: Unit[][] = Array.from({ length: count }, () => []);
  const loads = Array.from({ length: count }, (_, lane) =>
    lane < windowedCount
      ? (windowedLoads[lane] ?? 0) + restart * windowedBins.filter((bin) => bin.lane === lane).length
      : 0,
  );
  for (const unit of headless) {
    const lightest = loads.indexOf(Math.min(...loads));
    bins[lightest]?.push(unit);
    loads[lightest] = (loads[lightest] ?? 0) + unit.cost;
  }
  return [
    ...windowedBins.map((bin) => planOf(cheapestFirst(bin.units, declared), declared, true, bin.lane, units)),
    ...bins.flatMap((bin, lane) =>
      bin.length === 0 ? [] : [planOf(cheapestFirst(bin, declared), declared, false, lane, units)],
    ),
  ];
}

/**
 * [param units] as one engine runs them: each suite's units in declared case order, then rows by
 * index, suites cheapest first by total, ties by path. A case can memoise setup for later ones, so
 * a suite's own order is never touched.
 */
export function cheapestFirst(units: readonly Unit[], declared: CasesBySuite): Unit[] {
  const suites = new Map<string, Unit[]>();
  for (const unit of units) {
    suites.set(unit.suite, [...(suites.get(unit.suite) ?? []), unit]);
  }
  const position = (unit: Unit): number => {
    const at = (declared.get(unit.suite) ?? []).indexOf(unit.cases[0] ?? '');
    return at === -1 ? Number.POSITIVE_INFINITY : at;
  };
  const inSuite = (a: Unit, b: Unit): number =>
    (position(a) === position(b) ? 0 : position(a) < position(b) ? -1 : 1) ||
    byCodeUnit(a.cases[0] ?? '', b.cases[0] ?? '') ||
    (a.row?.index ?? 0) - (b.row?.index ?? 0);
  const total = (own: readonly Unit[]): number => own.reduce((sum, unit) => sum + unit.cost, 0);
  return [...suites]
    .map(([path, own]) => {
      const inOrder = own.toSorted(inSuite);
      return { path, own: inOrder, cost: total(inOrder) };
    })
    .toSorted((a, b) => a.cost - b.cost || byCodeUnit(a.path, b.path))
    .flatMap((suite) => suite.own);
}

export function byCodeUnit(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function slowestFirst(a: Unit, b: Unit): number {
  return (
    b.cost - a.cost ||
    byCodeUnit(a.suite, b.suite) ||
    byCodeUnit(a.cases[0] ?? '', b.cases[0] ?? '') ||
    (a.row?.index ?? 0) - (b.row?.index ?? 0)
  );
}

/** The least work a windowed share holds, in engine starts, since a windowed share is an engine started. */
const SHARE_FLOOR_STARTS = 6;

/** The least work a headless share holds while that is no more than the run's longest share, in engine starts. */
const HEADLESS_FLOOR_STARTS = 2;

/**
 * [param units] handed out a share at a time, since dealing once leaves nothing for a lane whose
 * slot frees later. A lane takes the slowest windowed share while fewer than the most windowed
 * engines run, else the slowest headless unit with cheaper ones that fit its cost. A windowed
 * share is one kind's slowest unit with cheaper ones that fit it, never below the floor. A windowed
 * engine takes the next share of its own kind in the same process, and [method ended] frees its place.
 */
export class Shares {
  private windowed: readonly Unit[];
  private headless: readonly Unit[];
  private readonly declared: CasesBySuite;
  private all: readonly Unit[];
  private lanes: number;
  private readonly windowedMost: number;
  private windowedRunning = 0;
  private readonly starts: number[] = [];
  private readonly start: number;
  private readonly longestHeadless: number;
  private headlessHanded = 0;
  private readonly caseSplit: boolean;
  private readonly dealtTo = new Map<EnginePlan, readonly Unit[]>();
  private readonly returned = new Set<Unit>();

  constructor(
    units: readonly Unit[],
    declared: CasesBySuite,
    lanes: number,
    windowedMost = 1,
    start = ENGINE_START_SECONDS,
  ) {
    this.start = start;
    this.windowed = units.filter((unit) => unit.windowed);
    this.headless = units.filter((unit) => !unit.windowed).toSorted(slowestFirst);
    this.declared = declared;
    this.all = units;
    this.lanes = Math.max(1, lanes);
    this.windowedMost = Math.max(1, windowedMost);
    this.longestHeadless = this.headless[0]?.cost ?? 0;
    this.caseSplit = this.headless.some((unit) => unit.around !== undefined);
  }

  widen(lanes: number): void {
    this.lanes = Math.max(this.lanes, lanes);
  }

  noteStart(seconds: number): void {
    if (Number.isFinite(seconds) && seconds > 0) {
      this.starts.push(seconds);
    }
  }

  /**
   * What starting an engine costs as this run's engines showed: the remembered start, or the constant,
   * counts as one more reading and the lower middle one is taken. Nothing moves before two engines
   * have shown a start.
   */
  startSeconds(): number {
    if (this.starts.length < 2) {
      return this.start;
    }
    return lowerMiddle([this.start, ...this.starts]) ?? this.start;
  }

  get empty(): boolean {
    return this.windowed.length === 0 && this.headless.length === 0;
  }

  /**
   * Drops the rows of [param func] in [param suite] from [param count] on, which an engine found the
   * case no longer has. A share holding only those would start an engine that runs nothing.
   */
  rowsFound(suite: string, func: string, count: number): void {
    const kept = (unit: Unit): boolean =>
      unit.suite !== suite || unit.cases[0] !== func || unit.row === undefined || unit.row.index < count;
    this.headless = this.headless.filter(kept);
    this.all = this.all.filter(kept);
  }

  /** Frees the windowed place of [param plan], once its engine has ended. */
  ended(plan: EnginePlan): void {
    if (plan.windowed) {
      this.windowedRunning = Math.max(0, this.windowedRunning - 1);
    }
  }

  /**
   * The next share for [param lane]. An engine already started passes what it may run as [param reuse]:
   * 'headless', or the accessibility kind of a windowed engine, which keeps its windowed place and
   * takes none of the other kind. Without it the lane starts an engine and takes a windowed place if one is free.
   */
  next(lane: number, reuse?: 'headless' | { readonly accessible: boolean }): EnginePlan | null {
    if (typeof reuse === 'object') {
      return this.windowedShare(lane, reuse.accessible);
    }
    if (reuse === undefined && this.windowedFree()) {
      const plan = this.windowedShare(lane);
      this.windowedRunning += 1;
      return plan;
    }
    if (this.headless.length === 0) {
      return null;
    }
    const { share, rest } = this.headlessSplit();
    this.headless = rest;
    this.headlessHanded += 1;
    return this.dealt(
      planOf(cheapestFirst(share, this.declared), this.declared, false, lane, this.all),
      share,
    );
  }

  peek(): readonly string[] {
    const units = this.windowedFree() ? this.windowedSplit().share : this.headlessSplit().share;
    return [...new Set(units.map((unit) => unit.suite))];
  }

  private windowedShare(lane: number, accessible?: boolean): EnginePlan | null {
    if (accessible !== undefined && !this.windowed.some((unit) => unit.accessible === accessible)) {
      return null;
    }
    const { share, rest } = this.windowedSplit(accessible);
    this.windowed = rest;
    return this.dealt(
      planOf(cheapestFirst(share, this.declared), this.declared, true, lane, this.all),
      share,
    );
  }

  /** What the times expect [param plan] to take, or null when any of its units has no recorded time. */
  expected(plan: EnginePlan): number | null {
    const share = this.dealtTo.get(plan) ?? [];
    return share.length === 0 || share.some((unit) => !unit.timed)
      ? null
      : share.reduce((sum, unit) => sum + unit.cost, 0);
  }

  private dealt(plan: EnginePlan, share: readonly Unit[]): EnginePlan {
    this.dealtTo.set(plan, share);
    return plan;
  }

  /**
   * Takes the suites [param paths] of [param plan] back into the deal, since the engine ended before it
   * started them, and answers those taken. A suite goes back once: one already given back stays where it is.
   */
  giveBack(plan: EnginePlan, paths: readonly string[]): string[] {
    const share = this.dealtTo.get(plan) ?? [];
    const taken: string[] = [];
    const units: Unit[] = [];
    for (const path of paths) {
      const own = share.filter((unit) => unit.suite === path);
      if (own.length > 0 && !own.some((unit) => this.returned.has(unit))) {
        taken.push(path);
        units.push(...own);
      }
    }
    for (const unit of units) {
      this.returned.add(unit);
    }
    this.windowed = [...this.windowed, ...units.filter((unit) => unit.windowed)];
    this.headless = [...this.headless, ...units.filter((unit) => !unit.windowed)].toSorted(slowestFirst);
    return taken;
  }

  private windowedFree(): boolean {
    return this.windowed.length > 0 && this.windowedRunning < Math.min(this.windowedMost, this.lanes);
  }

  /**
   * The windowed units a share takes, all of one kind: [param accessible], or the kind holding the slowest unit
   * left. Cut like a headless share, but never below the floor.
   */
  private windowedSplit(accessible?: boolean): { share: Unit[]; rest: Unit[] } {
    const kinds = byAccessibility(this.windowed).map((kind) => kind.toSorted(slowestFirst));
    const slowest = (kind: readonly Unit[]): number => kind[0]?.cost ?? 0;
    const kind =
      accessible === undefined
        ? (kinds.toSorted((a, b) => slowest(b) - slowest(a))[0] ?? [])
        : (kinds.find((one) => one[0]?.accessible === accessible) ?? []);
    const floor = SHARE_FLOOR_STARTS * this.startSeconds();
    const { share, rest } = Shares.cut(kind, Math.max(floor, slowest(kind)));
    return { share, rest: [...rest, ...kinds.filter((one) => one !== kind).flat()] };
  }

  private headlessSplit(): { share: Unit[]; rest: Unit[] } {
    const longest = this.headless[0]?.cost ?? 0;
    // Small suites fill a share up to the floor, so the cost every share pays is paid once for several. Never past
    // what the run's first share held, so no share runs longer than before.
    // Case by case, a suite is cut into no more shares than lanes, so its set-up is not paid for every few cases.
    const split = this.caseSplit;
    const even = split ? Shares.work(this.headless) / Math.max(1, this.lanes - this.headlessHanded) : 0;
    const most = Math.max(this.longestHeadless, this.startSeconds(), even);
    const floor = HEADLESS_FLOOR_STARTS * this.startSeconds();
    const last = split && this.headlessHanded + 1 >= this.lanes;
    return Shares.cut(
      this.headless,
      last ? Number.POSITIVE_INFINITY : Math.min(most, Math.max(longest, this.startSeconds(), floor, even)),
    );
  }

  /** What [param units] cost an engine running them all, each suite's set-up counted once. */
  private static work(units: readonly Unit[]): number {
    const suites = new Set<string>();
    let cost = 0;
    for (const unit of units) {
      cost += suites.has(unit.suite) ? unit.cost - (unit.around ?? 0) : unit.cost;
      suites.add(unit.suite);
    }
    return cost;
  }

  private static cut(units: readonly Unit[], target: number): { share: Unit[]; rest: Unit[] } {
    const share: Unit[] = [];
    const rest: Unit[] = [];
    const suites = new Set<string>();
    let cost = 0;
    // The head's suite first, since its other units pay no set-up again.
    const first = units[0]?.suite;
    const ordered = [...units.filter((u) => u.suite === first), ...units.filter((u) => u.suite !== first)];
    const taken = new Set<Unit>();
    for (const unit of ordered) {
      const own = suites.has(unit.suite) ? unit.cost - (unit.around ?? 0) : unit.cost;
      // An untimed unit costs a guess, so it never shares an engine: it may run far past the guess
      // and leave the engines that took the rest idle.
      const apart = !unit.timed || units[0]?.timed === false;
      if (taken.size === 0 || (!apart && cost + own <= target)) {
        taken.add(unit);
        suites.add(unit.suite);
        cost += own;
      }
    }
    for (const unit of units) {
      (taken.has(unit) ? share : rest).push(unit);
    }
    return { share, rest };
  }
}

/**
 * How many windowed engines may run at once on [param platform]. Elsewhere than Windows one, since
 * windows share the one display and contend for focus. On Windows each has a hidden desktop but
 * they share the GPU: twelve at once left GPU copies unfinished after 10 s.
 */
export function windowedEnginesFor(platform: NodeJS.Platform = process.platform): number {
  return platform === 'win32' ? 3 : 1;
}

export function lanesOf(plans: readonly EnginePlan[]): number {
  return new Set(plans.map((plan) => plan.lane)).size;
}

export function windowedSaid(plans: readonly EnginePlan[]): string {
  const windowed = plans.filter((plan) => plan.windowed).length;
  if (windowed === 0) {
    return '';
  }
  if (plans.length === 1) {
    return ', with a window';
  }
  if (windowed > 1) {
    return `, ${String(windowed)} of them windowed`;
  }
  const followed = plans.some((plan) => !plan.windowed && plan.lane === 0);
  return followed
    ? ', one of them windowed and followed in its slot by a headless one'
    : ', one of them windowed';
}

/** The suites saying they run headless that a windowed engine holds, only when they need the accessibility tree too. */
export function headlessInAWindow(plans: readonly EnginePlan[], units: readonly Unit[]): string[] {
  const said = new Set(units.filter((unit) => unit.headless).map((unit) => unit.suite));
  return plans
    .filter((plan) => plan.windowed)
    .flatMap((plan) => plan.suites.map((suite) => suite.path))
    .filter((path) => said.has(path));
}

/**
 * Every unit in the order given: windowed units in one engine, or two when only some build the accessibility tree,
 * and the rest in another, which follows them in the slot.
 */
export function inEngines(units: readonly Unit[], declared: CasesBySuite): EnginePlan[] {
  const headless = units.filter((unit) => !unit.windowed);
  return [
    ...byAccessibility(units.filter((unit) => unit.windowed)).map((kind) =>
      planOf(kind, declared, true, 0, units),
    ),
    ...(headless.length > 0 ? [planOf(headless, declared, false, 0, units)] : []),
  ];
}

/**
 * [param windowed] as the engines they need: those building the accessibility tree, then the rest, leaving out an empty
 * one. --accessibility always is the whole engine's, and changes what a suite that never asked for it prints.
 */
function byAccessibility(windowed: readonly Unit[]): Unit[][] {
  return [windowed.filter((unit) => unit.accessible), windowed.filter((unit) => !unit.accessible)].filter(
    (kind) => kind.length > 0,
  );
}

export function splitByWindow<T extends { readonly windowed: boolean }>(
  suites: readonly T[],
): { readonly windowed: T[]; readonly headless: T[] } {
  return {
    windowed: suites.filter((suite) => suite.windowed),
    headless: suites.filter((suite) => !suite.windowed),
  };
}

/**
 * The engine [param bin] makes, among [param all] the units dealt. A case dealt by rows runs only
 * its rows, unless it holds the last known row, then it runs every row no other engine was dealt.
 */
function planOf(
  bin: readonly Unit[],
  declared: CasesBySuite,
  windowed: boolean,
  lane: number,
  all: readonly Unit[],
): EnginePlan {
  const held = new Map<string, string[]>();
  for (const unit of bin) {
    const cases = held.get(unit.suite) ?? [];
    held.set(unit.suite, [...cases, ...unit.cases.filter((func) => !cases.includes(func))]);
  }
  const skipping = [...held].flatMap(([path, cases]) =>
    (declared.get(path) ?? []).filter((func) => !cases.includes(func)).map((func) => `${path}:${func}`),
  );
  const rowsOf = (units: readonly Unit[], path: string, func: string): number[] =>
    units.flatMap((unit) =>
      unit.suite === path && unit.cases[0] === func && unit.row !== undefined ? [unit.row.index] : [],
    );
  const sharesOf = (path: string, cases: readonly string[]): Record<string, RowShare> => {
    const shares: Record<string, RowShare> = {};
    for (const func of cases) {
      const mine = rowsOf(bin, path, func);
      const dealtOut = rowsOf(all, path, func);
      const kept = bin.flatMap((unit) =>
        unit.suite === path && unit.cases[0] === func ? (unit.row?.kept ?? []) : [],
      );
      if (mine.length === 0 || (mine.length === dealtOut.length && kept.length === 0)) {
        continue;
      }
      const rest = bin.some(
        (unit) => unit.suite === path && unit.cases[0] === func && unit.row?.rest === true,
      );
      shares[func] = rest
        ? {
            besides: [...dealtOut.filter((row) => !mine.includes(row)), ...kept].toSorted((a, b) => a - b),
          }
        : { only: mine.toSorted((a, b) => a - b) };
    }
    return shares;
  };
  return {
    suites: [...held].map(([path, cases]) => {
      const rows = sharesOf(path, cases);
      return { path, cases: [...cases].toSorted(), ...(Object.keys(rows).length > 0 ? { rows } : {}) };
    }),
    skipping,
    cost: bin.reduce((sum, unit) => sum + unit.cost, 0),
    windowed,
    accessible: bin.some((unit) => unit.accessible),
    lane,
  };
}

export function windowNeedsOf(
  scripts: ProjectScripts,
  paths: readonly string[],
): { readonly needing: string[]; readonly headless: string[]; readonly accessible: string[] } {
  const suites = new Map(
    paths
      .flatMap((path) => (path.endsWith('.gd') ? (scripts.suite(path) ?? []) : scripts.suitesUnder([path])))
      .map((suite) => [suite.path, suite]),
  );
  const sorted = [...suites.values()].toSorted((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return {
    needing: sorted.filter((suite) => suite.windowed).map((suite) => suite.path),
    headless: sorted.filter((suite) => suite.headless).map((suite) => suite.path),
    accessible: sorted.filter((suite) => suite.accessible).map((suite) => suite.path),
  };
}

export function capsFrames(projectPath: string): boolean {
  const file = `${projectPath}/project.godot`;
  if (!existsSync(file)) {
    return false;
  }
  const cap = parseProjectGodot(readFileSync(file, 'utf8'))['application']?.['run/max_fps'];
  return typeof cap === 'number' && cap > 0;
}

export function gdUnitFailsOnPushErrors(projectPath: string): boolean {
  const file = `${projectPath}/project.godot`;
  if (!existsSync(file)) {
    return false;
  }
  return parseProjectGodot(readFileSync(file, 'utf8'))['gdunit4']?.['report/godot/push_error'] === true;
}

export function viewportOf(projectPath: string): { width: number; height: number } | null {
  const file = `${projectPath}/project.godot`;
  if (!existsSync(file)) {
    return null;
  }
  const text = readFileSync(file, 'utf8');
  const width = /^window\/size\/viewport_width\s*=\s*(\d+)/m.exec(text)?.[1];
  const height = /^window\/size\/viewport_height\s*=\s*(\d+)/m.exec(text)?.[1];
  return width === undefined || height === undefined
    ? null
    : { width: Number(width), height: Number(height) };
}
