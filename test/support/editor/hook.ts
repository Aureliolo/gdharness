import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { writeWhole } from '../../../src/whole-file.js';
import { get } from '../json.js';

export const noStall = async (): Promise<void> => {
  await Promise.resolve();
};

export const stall = { note: noStall };

export async function hook(project: string, request: Record<string, unknown>): Promise<unknown> {
  const directory = join(project, '.hook');
  mkdirSync(directory, { recursive: true });
  const answer = join(directory, 'answer.json');
  rmSync(answer, { force: true });
  // Renamed into place: the editor polls every frame, and a half read on macOS answered with nothing
  // done.
  const pending = join(directory, 'request.json.part');
  writeFileSync(pending, JSON.stringify(request));
  renameSync(pending, join(directory, 'request.json'));
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (existsSync(answer)) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(readFileSync(answer, 'utf8'));
      } catch {
        await delay(100);
        continue;
      }
      rmSync(answer, { force: true });
      assert.equal(
        get(parsed, 'op'),
        request['op'],
        `the fixture hook did not carry out ${JSON.stringify(request)}: ${JSON.stringify(parsed)}`,
      );
      return parsed;
    }
    await delay(100);
  }
  await stall.note();
  throw new Error(`the fixture hook never answered ${JSON.stringify(request)}`);
}

// auto_reload rereads a changed file every second, and Windows refuses a write while it is open.
export function writeWatched(path: string, contents: string): void {
  assert.ok(writeWhole(path, contents), `${path} was written while the editor watches it`);
}
