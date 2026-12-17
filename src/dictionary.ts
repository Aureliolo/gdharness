export function emptyRecord<T>(): Record<string, T> {
  // The compiler types Object.create(null) any.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  return Object.create(null) as Record<string, T>;
}

export function dictionary<T>(entries: Record<string, T>): Record<string, T> {
  return Object.assign(emptyRecord<T>(), entries);
}
