import { waitFromEnv } from '../launch.js';
import type { GodotServer } from '../server.js';
import { stillRunning } from './run-facts.js';

const CHECK_MS = 60_000;

function idleMs(): number {
  return waitFromEnv('GDHARNESS_IDLE_PACK_MS', 30 * 60_000);
}

export function packTheRunsWhenIdle(server: GodotServer): void {
  const after = idleMs();
  const check = setInterval(
    () => {
      if (server.inFlight.size > 0 || Date.now() - server.calledAt < after) {
        return;
      }
      const ended = server.runs.filter((run) => !stillRunning(run));
      const packed = ended.filter((run) => run.log.pack()).length;
      if (packed > 0) {
        server.logDebug(`Packed the logs of ${String(packed)} ended runs`);
      }
    },
    Math.min(after, CHECK_MS),
  );
  check.unref();
}
