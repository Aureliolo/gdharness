import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isRecord } from '../json-rpc.js';

/** One regression, as the runner takes it. */
export type RegressionCase = () => void | Promise<void>;

const FOLDER = join(import.meta.dirname, '..', '..', 'regressions');

/** The `export function test…` lines of a source text, in the order the file declares them. */
export function declaredCases(source: string): string[] {
  return [...source.matchAll(/^(?:export )?(?:async )?function (test[A-Z0-9]\w*)\(/gmu)].map(
    (match) => match[1] ?? '',
  );
}

/** Whether [param value] can run as a case. */
function isRegressionCase(value: unknown): value is RegressionCase {
  return typeof value === 'function';
}

/** The area files of the regressions folder, by name. */
export function areaFiles(): string[] {
  return readdirSync(FOLDER)
    .filter((name) => name.endsWith('.ts'))
    .toSorted();
}

/**
 * Every case the area files export: files by name, cases in the order a file declares them. The
 * runner and the parts CI deals out are both made from this one order, so a case is added by
 * writing it in an area file and nowhere else.
 */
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
