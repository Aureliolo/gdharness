import { alive } from './alive.js';
import { amendRunRecord, type RunRecord, readRunRecord, sameRun } from './run-record.js';

const ORPHANED_AFTER_MS = 10 * 60_000;
const ORPHANED_AFTER_VARIABLE = 'GDHARNESS_ORPHANED_AFTER_MS';

function orphanedAfterMs(): number {
  const set = Number(process.env[ORPHANED_AFTER_VARIABLE]);
  return Number.isInteger(set) && set > 0 ? set : ORPHANED_AFTER_MS;
}

export function orphanedSince(
  serverPid: number | undefined,
  since: number | null,
  now: number,
  isAlive: (pid: number) => boolean = alive,
): { readonly since: number | null; readonly orphaned: boolean } {
  if (serverPid === undefined || isAlive(serverPid)) {
    return { since: null, orphaned: false };
  }
  const from = since ?? now;
  return { since: from, orphaned: now - from >= orphanedAfterMs() };
}

export function claimRun(record: RunRecord, pid: number): void {
  if (record.endedAt !== undefined || record.serverPid === pid || !alive(record.pid)) {
    return;
  }
  try {
    amendRunRecord({ ...record, serverPid: pid });
  } catch {
    // The keeper then ends the game after its limit, which a note that cannot be written is owed.
  }
}

export function endWhenOrphaned(record: RunRecord, end: () => void): () => void {
  if (record.serverPid === undefined) {
    return () => undefined;
  }
  let since: number | null = null;
  const look = setInterval(
    () => {
      const noted = readRunRecord(record.projectPath, undefined, record.savesIn);
      const server = noted !== null && sameRun(noted, record) ? noted.serverPid : record.serverPid;
      const seen = orphanedSince(server, since, Date.now());
      since = seen.since;
      if (seen.orphaned) {
        clearInterval(look);
        end();
      }
    },
    Math.min(30_000, Math.max(250, orphanedAfterMs() / 4)),
  );
  return () => {
    clearInterval(look);
  };
}
