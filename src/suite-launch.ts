import { copyFileSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, sep } from 'node:path';
import process from 'node:process';
import type { EnginePeak } from './engine-end.js';
import { LANE_FILE } from './engine-lanes.js';
import type { SelfTypedExport } from './engine-leaks.js';
import type { EngineSlots } from './engine-slots.js';
import type { EngineLaunch } from './engine-spawn.js';
import { SLOW_RUN_MARK } from './run-directories.js';
import type { RunPrinted } from './run-printed.js';
import type { EnginePlan } from './suite-engine-plans.js';
import type { EngineVerdict } from './suite-judge.js';
import type { SuiteReached } from './suite-reached.js';

export interface EngineRan {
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

export function slotOf(lock: string): number | null {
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

export interface Launch extends EngineLaunch {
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
  readonly measured?: RunPrinted;
  readonly halfway?: ReadonlyMap<string, SuiteReached>;
}

export function uptimeMs(): number {
  return Math.round(process.uptime() * 1000);
}
