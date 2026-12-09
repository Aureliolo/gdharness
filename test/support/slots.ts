/**
 * Keeps the suite's engine slots off the machine's own: a suite on the default would hold slots a game's gate
 * waits on. Set on import, before any spawn, since each inherits the variables. A run that names its own keeps them.
 */
import { existsSync, readdirSync } from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { MOST_ENGINES } from '../../src/engine-launch.js';
import {
  PROJECTS_FOLDER,
  SLOT_COUNT_VARIABLE,
  SLOT_HOLDS_VARIABLE,
  SLOT_WAITS_VARIABLE,
  SLOTS_VARIABLE,
} from '../../src/engine-slots.js';
import { tryOsLock } from '../../src/os-lock.js';

/**
 * The variables that tell a process how it takes engine slots, whichever program set them: the queue's jobs
 * and gates set them for what they start.
 */
export const SLOT_VARIABLES = [
  'GODOT_ENGINE_HELD',
  SLOTS_VARIABLE,
  SLOT_COUNT_VARIABLE,
  SLOT_WAITS_VARIABLE,
  SLOT_HOLDS_VARIABLE,
  // The marker of a job the machine's queue runs, which only a program started inside the job reads.
  ['GODOT', 'TOOLS', 'JOB'].join('_'),
];

/**
 * How many engines the suite may run at once, set by whoever starts it. The machine's own slot count is no cap.
 */
export const TEST_ENGINES_VARIABLE = 'GDHARNESS_TEST_ENGINES';

/**
 * The most a run takes, no more than the processors, lowered by [param cap]. A value that is not a whole
 * number above 0 sets no cap.
 */
export function suiteSlotCount(cap: string | undefined, processors: number): number {
  const most = Math.min(MOST_ENGINES, processors);
  const allowed = Number(cap);
  return Number.isInteger(allowed) && allowed >= 1 ? Math.min(most, allowed) : most;
}

/**
 * Leaves the process with a bare shell's slot variables and the suite's own directory and count, so a result
 * does not depend on the shell that started it.
 */
export function withTheSuitesOwnSlotVariables(): void {
  for (const name of SLOT_VARIABLES) {
    delete process.env[name];
  }
  process.env[SLOTS_VARIABLE] = join(tmpdir(), 'gdharness-test-slots');
  process.env[SLOT_COUNT_VARIABLE] = String(
    suiteSlotCount(process.env[TEST_ENGINES_VARIABLE], availableParallelism()),
  );
}

withTheSuitesOwnSlotVariables();

/**
 * The slot count at which a run can hold [param engines] engines: [param suiteCount] raised to it where a cap holds it lower.
 */
export function slotCountForEngines(engines: number, suiteCount = process.env[SLOT_COUNT_VARIABLE]): string {
  return String(Math.max(engines, Number(suiteCount) || 0));
}

function lockHeld(lock: string): boolean {
  const taken = tryOsLock(lock);
  taken?.release();
  return taken === null;
}

function heldIn(slots: string, folder: string): string[] {
  const path = folder === '' ? slots : join(slots, folder);
  return existsSync(path)
    ? readdirSync(path)
        .filter((name) => name.endsWith('.held') && lockHeld(join(path, name)))
        .map((name) => (folder === '' ? name : `${folder}/${name}`))
    : [];
}

/**
 * Every slot lock and project lock (as `projects/<name>`) held in [param slots]. The files stay once made, so
 * a lock counts only while something holds it.
 */
export function leftInSlots(slots: string): string[] {
  return [...heldIn(slots, ''), ...heldIn(slots, PROJECTS_FOLDER)].toSorted();
}

/** Every held lock in the suite's slot directory, for a call that stalled on held slots. */
export function slotsSaid(): string {
  const slots = process.env[SLOTS_VARIABLE];
  if (slots === undefined || !existsSync(slots)) {
    return 'The slot directory holds nothing.';
  }
  const held = leftInSlots(slots);
  return held.length === 0
    ? `The slot directory ${slots} holds no held lock.`
    : `The slot directory ${slots} has held locks:\n${held.join('\n')}`;
}
