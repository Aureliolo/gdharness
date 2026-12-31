import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { isRecord } from './json-rpc.js';

export function get(value: unknown, ...path: (string | number)[]): unknown {
  let current = value;
  for (const step of path) {
    if (typeof step === 'number') {
      if (!Array.isArray(current)) return undefined;
      current = current[step];
    } else {
      if (!isRecord(current) || Array.isArray(current)) return undefined;
      current = current[step];
    }
  }
  return current;
}

/** Whether an object anywhere in a JSON answer has all these fields with these values. */
export function holds(answer: string, fields: Record<string, unknown>): boolean {
  const within = (value: unknown): boolean => {
    if (!isRecord(value)) return false;
    const here = Object.entries(fields).every(([name, field]) => isDeepStrictEqual(value[name], field));
    return here || Object.values(value).some(within);
  };
  return within(JSON.parse(answer));
}

export function assertHolds(answer: string, fields: Record<string, unknown>, why?: string): void {
  assert.ok(holds(answer, fields), why === undefined ? answer : `${why}: ${answer}`);
}

export function plainFloats(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(plainFloats);
  if (!isRecord(value)) return value;
  const carried = value['value'];
  if (value['_type'] === 'float' && typeof carried === 'number' && Object.keys(value).length === 2) {
    return carried;
  }
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, plainFloats(item)]));
}

export function asObject(value: unknown, what = 'value'): Record<string, unknown> {
  assert.ok(isRecord(value) && !Array.isArray(value), `${what} should be an object`);
  return value;
}

export function suitesKeptIn(file: string): Record<string, unknown> {
  return asObject(asObject(JSON.parse(readFileSync(file, 'utf8')), file)['suites'], `the suites of ${file}`);
}

export function asArray(value: unknown, what = 'value'): unknown[] {
  assert.ok(Array.isArray(value), `${what} should be an array`);
  return value as unknown[];
}

export function asString(value: unknown, what = 'value'): string {
  assert.ok(typeof value === 'string', `${what} should be a string`);
  return value;
}

export function asNumber(value: unknown, what = 'value'): number {
  assert.ok(typeof value === 'number', `${what} should be a number`);
  return value;
}

export function text(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === undefined || typeof value === 'function' || typeof value === 'symbol') return '';
  return JSON.stringify(value);
}

export function lastJsonLine(output: string, what = 'output'): unknown {
  const line = output
    .split('\n')
    .map((raw) => raw.trim())
    .findLast((trimmed) => trimmed.startsWith('{'));
  assert.ok(line, `${what} printed no JSON payload:\n${output.trim()}`);
  return JSON.parse(line) as unknown;
}
