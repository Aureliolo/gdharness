/**
 * A plain object whose keys have not been read yet, as `JSON.parse` or the wire gives it. Arrays are
 * excluded: a reader looks values up by name, so an array there is malformed.
 */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isStringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}
