import { isRecord } from './records.js';

export type OperationParams = Record<string, unknown>;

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

export function readNonEmptyString(params: OperationParams, key: string): string | undefined {
  const value = readString(params, key);
  return value !== undefined && value.trim() !== '' ? value : undefined;
}

export function readPositiveNumber(params: OperationParams, key: string): number | undefined {
  const value = params[key];
  const number = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  return typeof number === 'number' && Number.isFinite(number) && number > 0 ? number : undefined;
}

export function readNonNegativeNumber(params: OperationParams, key: string): number | undefined {
  const value = params[key];
  const number = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  return typeof number === 'number' && Number.isFinite(number) && number >= 0 ? number : undefined;
}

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
