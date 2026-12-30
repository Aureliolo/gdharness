import { resolve } from 'node:path';
import { coresNamed, godotNamed, resPathOf, SILENCE_FLOOR_SECONDS, versionNamed } from './command-values.js';
import { MOST_ENGINES } from './engine-lanes.js';
import { EngineUsageError } from './errors.js';
import { ENGINE_ARG_SPELLING, engineFlagsRefusal, wholeFlag } from './launch.js';
import { commandProjectRefusal, isGodotProject } from './paths.js';
import { ownLine } from './server-version.js';

export type RunOrder = 'reversed' | 'named' | number;

export interface TestOptions {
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

const SWITCHES = new Set([
  '--changed-only',
  '--whole-tree',
  '--import',
  '--print-output',
  '--verbose',
  '--gut',
]);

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
      throw new EngineUsageError(`Unknown option ${arg} for gdharness test. Run  ${ownLine('help')}.`);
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
      `--order named needs suites named on the command line: ${ownLine('test a_test.gd b_test.gd --order named')}.`,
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
