import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { plural } from './engine-launch.js';
import { cannotOpen } from './listed-reads.js';
import { type DeclaredSuite, ProjectScripts } from './project-scripts.js';
import { named } from './run-printed.js';
import { withFinishedSuites } from './suite-halfway.js';
import { SuiteInputs } from './suite-inputs.js';
import {
  holdsAny,
  holdsNow,
  type KeptEntry,
  keptInputs,
  keptJson,
  leftOf,
  parseKept,
  shareRan,
  withHalfway,
  withoutFailedTree,
  withoutShare,
  withShare,
} from './suite-kept.js';
import type { EngineRan, KeptShare } from './suite-launch.js';
import type { TestOptions } from './suite-options.js';
import { reachedBySuite, type SuiteReached } from './suite-reached.js';
import { selectedSuites } from './suite-selection.js';
import type { CasesBySuite } from './suite-units.js';
import { writeJson } from './whole-file.js';

interface PassContext {
  readonly options: TestOptions;
  readonly declared: CasesBySuite;
  readonly suites: readonly DeclaredSuite[];
  readonly passedFile: string;
  readonly halfwayFile: string;
}

const WIDENED_NAMED = 5;

export function keptOf(engine: EngineRan): KeptShare {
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

export function withoutTheUnchanged(context: PassContext, inputs: SuiteInputs): readonly DeclaredSuite[] {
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

export function settlePassed(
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
  { passedFile, halfwayFile, options, declared }: PassContext,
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

export function dropHalfway(file: string, projectPath: string, paths: readonly string[]): void {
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

export function unkeptSaid(file: string): string {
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
