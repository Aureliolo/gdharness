import { existsSync, readFileSync } from 'node:fs';
import { runRecordPath } from '../../../src/run-record.js';
import { endEnginesUnder } from '../engines.js';
import { get } from '../json.js';
import { sweep } from '../sweep.js';

/**
 * A pause that does not hold the process. The test running holds it through its deadline timer, so
 * a pause nothing waits on any more, the loser of a race against a child's exit, must not keep the
 * run alive for the rest of its time.
 */
export function delay(milliseconds: number): Promise<void> {
  return new Promise((done) => {
    setTimeout(done, milliseconds).unref();
  });
}

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** What [param read] answers once it is not undefined, asked every 100 ms for at most [param ms]. */
export async function answeredWithin<T>(read: () => T | undefined, ms: number): Promise<T | undefined> {
  for (let waited = 0; waited < ms; waited += 100) {
    const answer = read();
    if (answer !== undefined) {
      return answer;
    }
    await delay(100);
  }
  return read();
}

/**
 * Ends what a case that went through the keeper left running, waits for the run's note to hold its
 * end, and only then removes the case's folders. A keeper writes the note as the game it holds ends,
 * and one written after the removal put the folder back.
 */
export async function sweepAKeeperCase(project: string, runtime: string): Promise<void> {
  await endEnginesUnder(project);
  const note = runRecordPath(project, runtime);
  for (let waited = 0; waited < 15_000 && existsSync(note); waited += 100) {
    let record: unknown = null;
    try {
      record = JSON.parse(readFileSync(note, 'utf8'));
    } catch {
      // Being written, so it is read again.
    }
    if (get(record, 'exitCode') !== undefined || get(record, 'endedAt') !== undefined) {
      break;
    }
    await delay(100);
  }
  sweep(project, runtime);
}
