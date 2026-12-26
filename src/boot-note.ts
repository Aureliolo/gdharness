import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { ANNOUNCE_BUDGET_MS } from './runtime-announcements.js';
import { asParams } from './tool-args.js';
import { readWhole, readWholeAsync, writeWhole } from './whole-file.js';

export function bootNotePath(projectPath: string): string {
  return join(projectPath, '.godot', 'gdharness-boot.json');
}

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

const BOOTS_KEPT = 5;

function bootsOf(scenes: Record<string, unknown>, scene: string): number[] {
  const kept = asParams(scenes[scene])['boots'];
  return Array.isArray(kept)
    ? kept.filter((one): one is number => typeof one === 'number' && Number.isFinite(one) && one > 0)
    : [];
}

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
    // The usual budget next time.
  }
}

export const LONGEST_SIZED_WAIT_MS = 60_000;

export function halfAsLongAgain(lastBootMs: number): number {
  return Math.round(lastBootMs * 1.5);
}

export function waitSizedTo(lastBootMs: number | null): number {
  if (lastBootMs === null) {
    return ANNOUNCE_BUDGET_MS;
  }
  return Math.min(LONGEST_SIZED_WAIT_MS, Math.max(ANNOUNCE_BUDGET_MS, halfAsLongAgain(lastBootMs)));
}
