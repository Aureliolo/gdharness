import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { ANNOUNCE_BUDGET_MS } from './runtime-client.js';
import { asParams } from './tool-args.js';
import { readWhole, readWholeAsync, writeWhole } from './whole-file.js';

/**
 * How long the last games of a project took to announce, kept in the project's `.godot`.
 *
 * A slow-booting project overruns the usual announce budget, so the next wait is sized to the slowest
 * recent boot. Kept per scene (MAIN_SCENE for none), so a harness scene does not size a menu start.
 */
export function bootNotePath(projectPath: string): string {
  return join(projectPath, '.godot', 'gdharness-boot.json');
}

/** The key a start naming no scene notes its boot under: the project's main scene, whichever it is. */
export const MAIN_SCENE = '';

function scenesIn(text: string | null): Record<string, unknown> {
  try {
    return text === null ? {} : asParams(asParams(JSON.parse(text))['scenes']);
  } catch {
    return {};
  }
}

function readScenes(projectPath: string): Record<string, unknown> {
  try {
    return scenesIn(readWhole(bootNotePath(projectPath)));
  } catch {
    return {};
  }
}

async function readScenesAsync(projectPath: string): Promise<Record<string, unknown>> {
  try {
    return scenesIn(await readWholeAsync(bootNotePath(projectPath)));
  } catch {
    return {};
  }
}

/** How many of a scene's boots are kept. A boot moves with machine load, so a quiet one must not undo the busy ones. */
const BOOTS_KEPT = 5;

function bootsOf(scenes: Record<string, unknown>, scene: string): number[] {
  const kept = asParams(scenes[scene])['boots'];
  return Array.isArray(kept)
    ? kept.filter((one): one is number => typeof one === 'number' && Number.isFinite(one) && one > 0)
    : [];
}

/** The slowest of the last [constant BOOTS_KEPT] boots of [param scene], or null when none. */
export function readBootNote(projectPath: string, scene: string): number | null {
  return slowestOf(bootsOf(readScenes(projectPath), scene));
}

export async function readBootNoteAsync(projectPath: string, scene: string): Promise<number | null> {
  return slowestOf(bootsOf(await readScenesAsync(projectPath), scene));
}

function slowestOf(boots: readonly number[]): number | null {
  return boots.length === 0 ? null : Math.max(...boots);
}

export function writeBootNote(projectPath: string, scene: string, announcedAfterMs: number): void {
  try {
    const path = bootNotePath(projectPath);
    mkdirSync(dirname(path), { recursive: true });
    // A note that is held shut throws here and is left alone, since writing over it would drop
    // every other scene's boots.
    const held = scenesIn(readWhole(path));
    const scenes = {
      ...held,
      [scene]: {
        boots: [...bootsOf(held, scene), Math.round(announcedAfterMs)].slice(-BOOTS_KEPT),
        at: new Date().toISOString(),
      },
    };
    writeWhole(path, JSON.stringify({ scenes }, null, 2));
  } catch {
    // A project that cannot be written into gets the usual budget next time, which is what it had.
  }
}

/** The longest a start waits by default. Past this a caller has to ask. */
export const LONGEST_SIZED_WAIT_MS = 60_000;

/**
 * The wait a boot of [param lastBootMs] earns before the ceiling: half as long again, since a boot
 * varies and a budget the last boot exactly fills is overrun half the time.
 */
export function halfAsLongAgain(lastBootMs: number): number {
  return Math.round(lastBootMs * 1.5);
}

/**
 * The wait a start gives when the caller names none: the usual budget, or half as long again as
 * the last boot when that is more, up to the ceiling.
 */
export function waitSizedTo(lastBootMs: number | null): number {
  if (lastBootMs === null) {
    return ANNOUNCE_BUDGET_MS;
  }
  return Math.min(LONGEST_SIZED_WAIT_MS, Math.max(ANNOUNCE_BUDGET_MS, halfAsLongAgain(lastBootMs)));
}
