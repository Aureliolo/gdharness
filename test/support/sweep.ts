import { existsSync } from 'node:fs';
import { discard, type Surviving, untilDiscarded } from '../../src/scratch.js';
import { type EndedEngine, endEnginesUnder } from './engines.js';
import './godot-home.js';
import './slots.js';

/**
 * A fixture's temporary directories, removed as the server removes its own, through `discard`. Survivors are
 * collected across the run and named at the end, since a suite that leaks quietly leaks for months.
 */

let survived: (Surviving & { during: string | null })[] = [];

const UNSWEPT_WAIT_MS = 35_000;

/**
 * Every path swept, by fixture, whether or not it went: an engine still running names its project on its
 * command line after the directory is gone, which on Linux and macOS is at once.
 */
const swept: { path: string; during: string | null }[] = [];

/**
 * The fixture whose directories are being swept, named beside anything it leaves, since a temp path says which
 * helper made it and not which case.
 */
let during: string | null = null;

export function sweepingFor(fixture: string | null): void {
  during = fixture;
}

export function fixtureNow(): string | null {
  return during;
}

/**
 * Paths [param fixture] ran engines under and never swept, for `endEnginesLeft`. Nothing is removed: a named
 * project can be one the repository holds.
 */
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

/**
 * Ends every engine running under a directory [param fixture] swept (any, with no fixture) and sweeps again.
 * A server hands its game to a keeper outside its process tree, so a game survives a fixture that failed before its stop.
 */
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

/**
 * Names what is still there after the retries and answers whether anything is. Not a failed run: these sit in the
 * system temp, which the OS clears, and failing would tie a green run to when Windows lets go of a handle.
 */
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
