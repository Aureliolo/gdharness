import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { alive } from '../../src/alive.js';
import { startTimesOf } from '../../src/process-children.js';

export async function endWhatAnnouncedIn(runtimeDir: string): Promise<void> {
  const announced = new Map<number, number>();
  for (const entry of readdirSync(runtimeDir)) {
    const named = /^runtime-(\d+)\.json$/.exec(entry);
    const pid = named === null ? 0 : Number(named[1]);
    if (pid > 0 && alive(pid)) {
      announced.set(pid, statSync(join(runtimeDir, entry)).mtimeMs);
    }
  }
  const began = await startTimesOf([...announced.keys()]);
  for (const [pid, writtenAt] of announced) {
    const start = began.get(pid);
    if (start !== undefined && start <= writtenAt + 1000) {
      try {
        process.kill(pid);
      } catch {
        // Gone between the question and the signal.
      }
    }
  }
}

export class MetProcesses {
  private readonly began = new Map<number, number | undefined>();
  private readonly meeting: Promise<void>[] = [];

  private readonly startTimes: typeof startTimesOf;

  constructor(startTimes: typeof startTimesOf = startTimesOf) {
    this.startTimes = startTimes;
  }

  meet(...pids: readonly number[]): Promise<void> {
    const given = [...new Set(pids.filter((pid) => pid > 0))];
    for (const pid of given) {
      if (!this.began.has(pid)) {
        this.began.set(pid, undefined);
      }
    }
    const met = this.startsOf(given.filter((pid) => alive(pid))).then((said) => {
      for (const pid of given) {
        this.began.set(pid, said.get(pid));
      }
    });
    this.meeting.push(met);
    return met;
  }

  async runs(pid: number): Promise<boolean | 'unsaid'> {
    // Zero is no process: a signal to it goes to this process's own group.
    if (pid <= 0 || !alive(pid)) {
      return false;
    }
    const began = this.began.get(pid);
    const now = (await this.startTimes([pid])).get(pid);
    if (now === undefined || (began === undefined && this.began.has(pid))) {
      return alive(pid) ? 'unsaid' : false;
    }
    return began !== undefined && now === began;
  }

  private async startsOf(pids: readonly number[]): Promise<Map<number, number>> {
    const said = await this.startTimes(pids);
    const unsaid = pids.filter((pid) => !said.has(pid) && alive(pid));
    if (unsaid.length > 0) {
      for (const [pid, began] of await this.startTimes(unsaid)) {
        said.set(pid, began);
      }
    }
    return said;
  }

  async gone(pid: number, withinMs = 0): Promise<boolean> {
    const until = Date.now() + withinMs;
    for (;;) {
      if ((await this.runs(pid)) === false) {
        return true;
      }
      if (Date.now() >= until) {
        return false;
      }
      await new Promise((resolve) => {
        setTimeout(resolve, 250);
      });
    }
  }

  async end(): Promise<void> {
    await Promise.all(this.meeting);
    for (const pid of this.began.keys()) {
      if ((await this.runs(pid)) === true) {
        try {
          process.kill(pid);
        } catch {
          // Gone between the question and the signal.
        }
      }
    }
  }
}
