import { isRecord } from './records.js';

/**
 * Tool arguments as they arrive over MCP: caller-chosen keys, unchecked values. `unknown` makes every
 * read say what it expects.
 */
export type OperationParams = Record<string, unknown>;

/**
 * Readers for tool arguments. The MCP SDK checks nothing and the JSON schema is only advice, so each
 * read states its type and gets `undefined` for anything else, the same as a missing key.
 */

export function asParams(value: unknown): OperationParams {
  return isRecord(value) ? value : {};
}

export function readString(params: OperationParams, key: string): string | undefined {
  const value = params[key];
  return typeof value === 'string' ? value : undefined;
}

export function readNumber(params: OperationParams, key: string): number | undefined {
  const value = params[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/** A string with something in it. `""` is an omission, so the caller's default applies. */
export function readNonEmptyString(params: OperationParams, key: string): string | undefined {
  const value = readString(params, key);
  return value !== undefined && value.trim() !== '' ? value : undefined;
}

/**
 * A number above zero, or a string wholly one. Zero is no usable limit anywhere here, so it reads as
 * absent. Text-building clients send `"3"` for 3.
 */
export function readPositiveNumber(params: OperationParams, key: string): number | undefined {
  const value = params[key];
  const number = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  return typeof number === 'number' && Number.isFinite(number) && number > 0 ? number : undefined;
}

/**
 * The same, where zero is an answer: a budget of zero means "do not wait", and read as absent it
 * would bring the default wait back.
 */
export function readNonNegativeNumber(params: OperationParams, key: string): number | undefined {
  const value = params[key];
  const number = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  return typeof number === 'number' && Number.isFinite(number) && number >= 0 ? number : undefined;
}

/** A boolean, or "true" or "false", as text-building clients send them. Anything else reads as absent. */
export function readBoolean(params: OperationParams, key: string): boolean | undefined {
  const value = params[key];
  if (typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (normalized === 'true') return true;
    if (normalized === 'false') return false;
  }
  return undefined;
}

export function readStringArray(params: OperationParams, key: string): string[] | undefined {
  const value = params[key];
  if (!Array.isArray(value)) {
    return undefined;
  }
  return value.every((item): item is string => typeof item === 'string') ? value : undefined;
}

export function readArray(params: OperationParams, key: string): unknown[] | undefined {
  const value = params[key];
  return Array.isArray(value) ? value : undefined;
}

export function readParams(params: OperationParams, key: string): OperationParams | undefined {
  const value = params[key];
  return isRecord(value) ? value : undefined;
}
