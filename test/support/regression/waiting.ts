import { existsSync, readFileSync } from 'node:fs';
import { runRecordPath } from '../../../src/run-record.js';
import { endEnginesUnder } from '../engines.js';
import { get } from '../json.js';
import { sweep } from '../sweep.js';

export function delay(milliseconds: number): Promise<void> {
  return new Promise((done) => {
    setTimeout(done, milliseconds).unref();
  });
}

export async function lateAfter(ms: number): Promise<'late'> {
  await delay(ms);
  return 'late';
}

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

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

export async function sweepAKeeperCase(project: string, runtime: string): Promise<void> {
  await endEnginesUnder(project);
  const note = runRecordPath(project, runtime);
  for (let waited = 0; waited < 15_000 && existsSync(note); waited += 100) {
    let record: unknown = null;
    try {
      record = JSON.parse(readFileSync(note, 'utf8'));
    } catch {
      // Being written.
    }
    if (get(record, 'exitCode') !== undefined || get(record, 'endedAt') !== undefined) {
      break;
    }
    await delay(100);
  }
  sweep(project, runtime);
}
