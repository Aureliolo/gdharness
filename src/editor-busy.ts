import type { callProgress } from './call-signal.js';
import { waitFromEnv } from './launch.js';

export const BUSY_RETRY_MS = 100;

export class EditorBusy extends Error {
  readonly doing: string;
  readonly progress: string;

  constructor(toolName: string, doing: string, progress: string) {
    super(`The editor was ${doing}, so ${toolName} was not run.`);
    this.doing = doing;
    this.progress = progress;
  }
}

export function busyWaitMs(): number {
  return waitFromEnv('GDHARNESS_SCAN_WAIT_MS', 30_000);
}

export interface BusyWait {
  readonly began: number;
  stillAt: number;
  lastProgress: string | null;
  readonly progress: ReturnType<typeof callProgress>;
  toldDoing: string | null;
}

export function noteBusy(wait: BusyWait, error: EditorBusy, waitMs: number): string | null {
  const now = Date.now();
  if (wait.progress !== undefined && error.doing !== wait.toldDoing) {
    wait.toldDoing = error.doing;
    wait.progress((now - wait.began) / 1000, `Waiting for the editor, which is ${error.doing}.`);
  }
  if (error.progress !== '' && error.progress !== wait.lastProgress) {
    wait.lastProgress = error.progress;
    wait.stillAt = now;
  }
  return busyGiveUpReason(error.doing, { now, began: wait.began, stillAt: wait.stillAt, waitMs });
}

function busyGiveUpReason(
  doing: string,
  waits: { now: number; began: number; stillAt: number; waitMs: number },
): string | null {
  const { now, began, stillAt, waitMs } = waits;
  if (now - stillAt >= waitMs) {
    return `The editor was ${doing} and had not moved on in ${Math.round(waitMs / 1000)} s`;
  }
  if (now - began >= waitMs * 10) {
    return `The editor was ${doing} for all of ${Math.round((now - began) / 1000)} s`;
  }
  return null;
}
