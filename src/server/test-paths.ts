import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { resolveWithinProject } from '../paths.js';
import { TEST_DIRECTORIES } from '../project-scripts.js';
import { describeValue } from './validation.js';

export function testPathsIn(
  projectPath: string,
  given: unknown,
  argument: 'path' | 'suites' = 'path',
): { ok: true; value: string[] } | { ok: false; reason: string } {
  const defaults = TEST_DIRECTORIES.filter((directory) => existsSync(join(projectPath, directory)));
  const entries =
    given === undefined || given === null || given === ''
      ? defaults.length > 0
        ? defaults
        : TEST_DIRECTORIES
      : given;
  const listed: unknown[] = Array.isArray(entries) ? entries : [entries];
  if (listed.length === 0) {
    return {
      ok: false,
      reason: `${argument} is an empty list: name a suite file or a directory${argument === 'path' ? ', or leave path out for tests and test' : ''}.`,
    };
  }
  const resolved = resolveTestEntries(projectPath, listed, argument, Array.isArray(entries));
  if (!resolved.ok) {
    return resolved;
  }
  return { ok: true, value: withoutNestedPaths(resolved.value) };
}

function resolveTestEntries(
  projectPath: string,
  listed: readonly unknown[],
  argument: 'path' | 'suites',
  wasList: boolean,
): { ok: true; value: string[] } | { ok: false; reason: string } {
  const resolved: string[] = [];
  for (const [index, entry] of listed.entries()) {
    if (typeof entry !== 'string' || entry.trim() === '') {
      return {
        ok: false,
        reason: `${argument}${wasList ? `[${index}]` : ''} is ${typeof entry === 'string' ? 'empty' : describeValue(entry)}, not a suite file or a directory in the project.`,
      };
    }
    const location = resolveWithinProject(projectPath, entry, { forTheEngine: true });
    if (!location.ok) {
      return { ok: false, reason: location.reason };
    }
    resolved.push(location.relativePath.replace(/\/+$/, ''));
  }
  return { ok: true, value: resolved };
}

function withoutNestedPaths(resolved: readonly string[]): string[] {
  const folded = (path: string): string =>
    process.platform === 'win32' || process.platform === 'darwin' ? path.toLowerCase() : path;
  const unique = resolved.filter(
    (path, at) => resolved.findIndex((one) => folded(one) === folded(path)) === at,
  );
  return unique
    .filter((path) => !unique.some((other) => other !== path && folded(path).startsWith(`${folded(other)}/`)))
    .map((path) => `res://${path}`);
}
