/**
 * Whether an engine started outside this process has already died as it started. It never waits
 * for a start still running.
 */

import { setTimeout as delay } from 'node:timers/promises';
import { alive } from './alive.js';
import { readLog } from './log-read.js';
import { diedAsItStarted, linesAsPrinted } from './start-race.js';

const LOOK_MS = 100;

interface EndedStart {
  readonly pid: number;
  readonly output: string;
  /** Written by the keeper after the process is gone. */
  readonly exitCode: () => number | null;
  readonly until: number;
}

/** False at once for a start still running, and false when its exit is not in by `until`. */
export async function endedAsItStarted(start: EndedStart): Promise<boolean> {
  if (alive(start.pid)) {
    return false;
  }
  for (let code = start.exitCode(); ; code = start.exitCode()) {
    if (code !== null) {
      return diedAsItStarted(code, linesOf(start.output));
    }
    if (Date.now() >= start.until) {
      return false;
    }
    await delay(LOOK_MS);
  }
}

function linesOf(file: string): string[] {
  try {
    return linesAsPrinted(readLog(file));
  } catch {
    return [];
  }
}
