import { statSync } from 'node:fs';
import { writeBootNote } from '../boot-note.js';
import type { GodotProcess } from '../godot-process.js';
import type { RuntimeEndpoint } from '../runtime-announcements.js';
import type { GodotServer } from '../server.js';

const LONGEST_BOOT_NOTED_MS = 5 * 60_000;

export function noteBootOf(server: GodotServer, run: GodotProcess, endpoint: RuntimeEndpoint): void {
  if (run.projectPath === null || run.bootScene === undefined) {
    return;
  }
  let announcedAt: number;
  try {
    announcedAt = statSync(endpoint.file).mtimeMs;
  } catch {
    return;
  }
  const took = announcedAt - run.startedAt;
  server.logDebug(
    `boot of pid ${endpoint.pid} announced ${Math.round(took)}ms after the start of ${run.projectPath}`,
  );
  if (took > 0 && took <= LONGEST_BOOT_NOTED_MS) {
    writeBootNote(run.projectPath, run.bootScene, took);
  }
}
