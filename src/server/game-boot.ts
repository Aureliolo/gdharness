/** Noting how long a game took to boot, for the next start to wait for. */

import { statSync } from 'node:fs';
import { writeBootNote } from '../boot-note.js';
import type { GodotProcess } from '../godot-process.js';
import type { RuntimeEndpoint } from '../runtime-client.js';
import type { GodotServer } from '../server.js';

/**
 * The longest boot a start notes for the next one. A game that spends ten minutes doing what its
 * arguments asked before its first frame is a run, not a boot, and the next start of the project
 * without those arguments should not wait for it.
 */
const LONGEST_BOOT_NOTED_MS = 5 * 60_000;

/**
 * How long [param run]'s game took to announce, noted for the next start of its project.
 *
 * From the announcement's own time rather than from when the tie was made, since a game tied
 * late, at the first status call after the start's wait ran out, announced well before that
 * call. Only a reading that can be one: a file older than the run is a stranger's, and a boot
 * of more than a few minutes is a run doing what it was asked before its first frame, which is
 * not what the next start should be sized to.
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
