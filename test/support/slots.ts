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

export const SLOT_VARIABLES = [
  'GODOT_ENGINE_HELD',
  SLOTS_VARIABLE,
  SLOT_COUNT_VARIABLE,
  SLOT_WAITS_VARIABLE,
  SLOT_HOLDS_VARIABLE,
  ['GODOT', 'TOOLS', 'JOB'].join('_'),
];

export const TEST_ENGINES_VARIABLE = 'GDHARNESS_TEST_ENGINES';

export function suiteSlotCount(cap: string | undefined, processors: number): number {
  const most = Math.min(MOST_ENGINES, processors);
  const allowed = Number(cap);
  return Number.isInteger(allowed) && allowed >= 1 ? Math.min(most, allowed) : most;
}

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

export function leftInSlots(slots: string): string[] {
  return [...heldIn(slots, ''), ...heldIn(slots, PROJECTS_FOLDER)].toSorted();
}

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
