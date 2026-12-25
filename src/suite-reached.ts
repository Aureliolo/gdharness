import { existsSync, readFileSync } from 'node:fs';
import { isRecord } from './records.js';

export interface SuiteReached {
  readonly autoloads: readonly string[];
  readonly during: readonly string[];
  readonly resident: readonly string[];
}

function recordOf(line: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(line);
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

interface Records {
  autoloads: string[];
  readonly resident: Map<string, string[]>;
  readonly parts: Map<string, string[]>;
  readonly finished: Map<string, SuiteReached>;
}

function takeRecord(records: Records, recorded: Record<string, unknown>): void {
  const paths = (value: unknown): string[] =>
    Array.isArray(value) ? value.filter((path): path is string => typeof path === 'string') : [];
  const { began, part, suite } = recorded;
  const { autoloads, resident, parts, finished } = records;
  if (recorded['autoloads'] === true) {
    records.autoloads = paths(recorded['reached']);
  } else if (typeof began === 'string') {
    resident.set(began, paths(recorded['resident']));
  } else if (typeof part === 'string') {
    parts.set(part, [...(parts.get(part) ?? []), ...paths(recorded['reached'])]);
  } else if (typeof suite === 'string') {
    const held = resident.get(suite);
    if (held !== undefined) {
      const during = [...(parts.get(suite) ?? []), ...paths(recorded['reached'])];
      finished.set(suite, { autoloads, during, resident: held });
    }
    parts.delete(suite);
  }
}

function unfinishedOf({ autoloads, resident, parts }: Records): Map<string, SuiteReached> {
  const unfinished = new Map<string, SuiteReached>();
  for (const [suite, during] of parts) {
    const held = resident.get(suite);
    if (held !== undefined) {
      unfinished.set(suite, { autoloads, during, resident: held });
    }
  }
  return unfinished;
}

export function reachedBySuite(file: string, unfinished = false): Map<string, SuiteReached> {
  if (!existsSync(file)) {
    return new Map();
  }
  const records: Records = { autoloads: [], resident: new Map(), parts: new Map(), finished: new Map() };
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (line.trim() !== '') {
      takeRecord(records, recordOf(line));
    }
  }
  const bySuite = unfinished ? unfinishedOf(records) : records.finished;
  const { resident } = records;
  for (const [suite, reached] of bySuite) {
    bySuite.set(suite, { ...reached, resident: reached.resident.filter((path) => !resident.has(path)) });
  }
  return bySuite;
}
