import { errorMessage } from '../errors.js';
import { waitFromEnv } from '../launch.js';
import type { GodotServer } from '../server.js';
import { stillRunning } from './run-facts.js';

const CHECK_MS = 60_000;

async function packTheUnread(server: GodotServer, after: number): Promise<void> {
  let packed = 0;
  for (const run of server.runs.filter((one) => one.log.unusedForMs >= after && !stillRunning(one))) {
    if (await run.log.pack()) {
      packed += 1;
    }
  }
  if (packed > 0) {
    server.logDebug(`Packed the logs of ${String(packed)} ended runs`);
  }
}

export function packUnreadRuns(server: GodotServer): void {
  const after = waitFromEnv('GDHARNESS_IDLE_PACK_MS', 5 * 60_000);
  const check = setInterval(
    () => {
      packTheUnread(server, after).catch((error: unknown) => {
        console.error(`[SERVER] A run's log was not packed: ${errorMessage(error)}`);
      });
    },
    Math.min(after, CHECK_MS),
  );
  check.unref();
}
