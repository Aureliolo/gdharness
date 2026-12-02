/** Noting how long a game took to boot, for the next start to wait for. */

import { statSync } from 'node:fs';
import { writeBootNote } from '../boot-note.js';
import type { GodotProcess } from '../godot-process.js';
import type { RuntimeEndpoint } from '../runtime-client.js';
import type { GodotServer } from '../server.js';

/** Longer boots are a run doing what its arguments asked, not a boot, so the next start ignores them. */
const LONGEST_BOOT_NOTED_MS = 5 * 60_000;

/**
 * Timed from the announcement file, not from when the tie was made, since a tie can come late.
 * A file older than the run is a stranger's and is ignored.
 */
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
