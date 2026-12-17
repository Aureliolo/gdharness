export function emptyRecord<T>(): Record<string, T> {
  // The compiler types Object.create(null) any.
  return Object.create(null) as Record<string, T>;
}

export function dictionary<T>(entries: Record<string, T>): Record<string, T> {
  return Object.assign(emptyRecord<T>(), entries);
}
