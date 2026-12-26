import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { cachedClasses } from './class-cache.js';
import type { EngineEnd } from './engine-end.js';
import { watchedEngine } from './engine-launch.js';
import { splitAtLine } from './engine-shares.js';
import type { EngineSlots } from './engine-slots.js';
import type { EngineLaunch } from './engine-spawn.js';
import type { FileDigests } from './file-digests.js';
import { readLog } from './log-read.js';
import type { DeclaredSuite, ProjectScripts } from './project-scripts.js';
import { isRecord } from './records.js';
import { readRun } from './run-read.js';
import { shippedListedRunner } from './setup.js';
import { SuiteInputs } from './suite-inputs.js';
import { COMPILED_SAID, judgeCompile } from './suite-judge.js';
import type { Launch, RunLogs } from './suite-launch.js';
import { writeJsonAsync } from './whole-file.js';

export const COMPILED_FILE = 'compiled-together.json';

export interface Compiled {
  readonly faults: readonly string[];
  readonly log: string;
  readonly inEngine?: true;
}

export const COMPILE_CHECK = 'compiling every script together';

export class HandedSlot {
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

export function doneWith(
  slots: Pick<EngineSlots, 'release'>,
  lock: string,
  handed: HandedSlot | undefined,
): void {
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

export interface CompileKept {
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

export async function compileUnlessUnchanged(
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

export function printCompiled(compiled: Compiled, logs: RunLogs): void {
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
