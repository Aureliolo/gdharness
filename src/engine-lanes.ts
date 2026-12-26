import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { plural } from './words.js';

export const MOST_ENGINES = 4;

export function roomFor(
  most: number,
  processors: number,
  processorsSaid = `the machine has ${plural(processors, 'processor')}`,
): { engines: number; held: string | undefined } {
  const engines = Math.max(1, Math.min(most, processors));
  return engines >= most ? { engines, held: undefined } : { engines, held: processorsSaid };
}

export async function inTurns<T, R>(
  items: readonly T[],
  at: number,
  run: (item: T, index: number, lane: number) => Promise<R>,
): Promise<R[]> {
  const answers: R[] = [];
  const queue = items.entries();
  const lane = async (_: unknown, number: number): Promise<void> => {
    for (const [index, item] of queue) {
      answers[index] = await run(item, index, number);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(at, items.length)) }, lane));
  return answers;
}

export const LANE_FILE = 'lane.json';

export function writeLaneFile(directory: string, lane: number, pid: number): void {
  const file = join(directory, LANE_FILE);
  const temporary = `${file}.tmp`;
  writeFileSync(temporary, `${JSON.stringify({ lane, pid })}\n`);
  renameSync(temporary, file);
}

export function carryLaneFile(from: string, to: string): void {
  const said = readFileSync(join(from, LANE_FILE), 'utf8');
  const temporary = join(to, `${LANE_FILE}.tmp`);
  writeFileSync(temporary, said);
  renameSync(temporary, join(to, LANE_FILE));
}
