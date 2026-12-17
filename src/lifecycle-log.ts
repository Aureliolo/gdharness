import { appendFileSync, mkdirSync, renameSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import process from 'node:process';
import { runtimeDirectory } from './runtime-directories.js';
import { SERVER_VERSION } from './server-version.js';

export function lifecycleLogPath(): string {
  return join(runtimeDirectory(), 'servers.log');
}

export const LIFECYCLE_LOG_LIMIT = 1_000_000;

export interface CallInFlight {
  readonly tool: string;
  readonly op: string;
  readonly startedAt: number;
  readonly project?: string | null;
}

export function writeLifecycle(event: string, fields: Record<string, unknown> = {}): void {
  const path = lifecycleLogPath();
  try {
    mkdirSync(dirname(path), { recursive: true });
    if ((statSync(path, { throwIfNoEntry: false })?.size ?? 0) > LIFECYCLE_LOG_LIMIT) {
      try {
        renameSync(path, `${path}.1`);
      } catch {
        // Moved by the other one.
      }
    }
    const line: Record<string, unknown> = {
      at: new Date().toISOString(),
      pid: process.pid,
      ppid: process.ppid,
      version: SERVER_VERSION,
      event,
    };
    for (const [name, value] of Object.entries(fields)) {
      if (!Object.hasOwn(line, name)) {
        line[name] = value;
      }
    }
    appendFileSync(path, `${JSON.stringify(line)}\n`, 'utf8');
  } catch {
    console.error(`[SERVER] Could not write the lifecycle log at ${path}.`);
  }
}

export function callsInFlight(
  calls: Iterable<CallInFlight>,
  now: number = Date.now(),
): Record<string, unknown>[] {
  return [...calls].map((call) => ({
    tool: call.tool,
    ...(call.op === '' ? {} : { op: call.op }),
    runningMs: now - call.startedAt,
  }));
}
