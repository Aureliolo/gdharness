/**
 * The servers' own log: a line when a server starts, learns its client, takes a project over, and
 * ends and why. A client can end a server mid-call with no sign of why, and each cause wants a
 * different fix. One file serves every server of the user, since a harness restarts them all and
 * each line names its project.
 */

import { appendFileSync, mkdirSync, renameSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import process from 'node:process';
import { runtimeDirectory } from './runtime-directories.js';
import { SERVER_VERSION } from './server-version.js';

export function lifecycleLogPath(): string {
  return join(runtimeDirectory(), 'servers.log');
}

/**
 * Past this many bytes the file moves to `servers.log.1`, so the log never holds more than twice
 * this.
 */
export const LIFECYCLE_LOG_LIMIT = 1_000_000;

export interface CallInFlight {
  readonly tool: string;
  readonly op: string;
  readonly startedAt: number;
  /** The call's projectPath, or null when it named none. */
  readonly project?: string | null;
}

/**
 * Written synchronously, because the ended line is written as the server exits. Never throws: a log
 * that cannot be written must not take the server down.
 */
export function writeLifecycle(event: string, fields: Record<string, unknown> = {}): void {
  const path = lifecycleLogPath();
  try {
    mkdirSync(dirname(path), { recursive: true });
    if ((statSync(path, { throwIfNoEntry: false })?.size ?? 0) > LIFECYCLE_LOG_LIMIT) {
      // Two servers can both find it full. The second rename finds nothing to move.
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
