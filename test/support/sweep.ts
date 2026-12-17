import { existsSync } from 'node:fs';
import { discard, type Surviving, untilDiscarded } from '../../src/scratch.js';
import { type EndedEngine, endEnginesUnder } from './engines.js';
import './godot-home.js';
import './slots.js';

let survived: (Surviving & { during: string | null })[] = [];

const UNSWEPT_WAIT_MS = 35_000;

const swept: { path: string; during: string | null }[] = [];

let during: string | null = null;

export function sweepingFor(fixture: string | null): void {
  during = fixture;
}

export function fixtureNow(): string | null {
  return during;
}

export function lookUnder(fixture: string, paths: readonly string[]): void {
  for (const path of paths) {
    swept.push({ path, during: fixture });
  }
}

export function sweep(...paths: (string | null | undefined)[]): void {
  for (const path of paths) {
    if (path) {
      swept.push({ path, during });
    }
  }
  survived.push(...discard(...paths).map((left) => ({ ...left, during })));
}

export function leftBehindBy(fixture: string): boolean {
  return survived.some((left) => left.during === fixture);
}

export async function endEnginesLeft(fixture?: string): Promise<(EndedEngine & { during: string | null })[]> {
  const mine = swept.filter((entry) => fixture === undefined || entry.during === fixture);
  const ended = await endEnginesUnder(...new Set(mine.map((entry) => entry.path)));
  const whose = new Map(mine.map((entry) => [entry.path, entry.during]));
  const retried = survived.filter((left) => fixture === undefined || left.during === fixture);
  survived = survived.filter((left) => !retried.includes(left));
  for (const left of retried) {
    survived.push(...discard(left.path).map((still) => ({ ...still, during: left.during })));
  }
  return ended.map((engine) => ({ ...engine, during: whose.get(engine.under) ?? null }));
}

export async function reportUnswept(): Promise<boolean> {
  await untilDiscarded(UNSWEPT_WAIT_MS);
  const still = survived.filter(({ path }) => existsSync(path));
  if (still.length === 0) {
    return false;
  }
  console.error(`${still.length} temporary director${still.length === 1 ? 'y' : 'ies'} left behind:`);
  for (const { path, reason, during: fixture } of still) {
    console.error(`  ${path}${fixture === null ? '' : ` (${fixture})`}: ${reason}`);
  }
  return true;
}
