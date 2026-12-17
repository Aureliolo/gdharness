import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isRecord } from '../json-rpc.js';

export type RegressionCase = () => void | Promise<void>;

const FOLDER = join(import.meta.dirname, '..', '..', 'regressions');

export function declaredCases(source: string): string[] {
  return [...source.matchAll(/^(?:export )?(?:async )?function (test[A-Z0-9]\w*)\(/gmu)].map(
    (match) => match[1] ?? '',
  );
}

function isRegressionCase(value: unknown): value is RegressionCase {
  return typeof value === 'function';
}

export function areaFiles(): string[] {
  return readdirSync(FOLDER)
    .filter((name) => name.endsWith('.ts'))
    .toSorted();
}

export async function regressionCases(): Promise<RegressionCase[]> {
  const cases: RegressionCase[] = [];
  for (const file of areaFiles()) {
    const area: unknown = await import(pathToFileURL(join(FOLDER, file)).href);
    for (const name of declaredCases(readFileSync(join(FOLDER, file), 'utf8'))) {
      const found = isRecord(area) ? area[name] : undefined;
      if (isRegressionCase(found)) {
        cases.push(found);
      }
    }
  }
  return cases;
}
