/**
 * Dictionaries safe to index with a name somebody else chose.
 * An object literal inherits from `Object.prototype`, so a key such as `constructor` reaches an inherited
 * function and `__proto__` re-parents the object. These have no prototype, so a name has nothing to reach.
 */

export function emptyRecord<T>(): Record<string, T> {
  // The compiler types Object.create(null) any.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  return Object.create(null) as Record<string, T>;
}

/** The same, filled from a literal, so the annotation on a table still checks. */
export function dictionary<T>(entries: Record<string, T>): Record<string, T> {
  return Object.assign(emptyRecord<T>(), entries);
}
