/** Narrowing for `unknown` caught values, so every site gets the same sentence or Error. */

/**
 * A failure anticipated by the caller's or their machine's state (a bad port variable, a script path
 * outside the project), thrown where returning it is not an option. Anything else thrown is a defect.
 */
export class Refusal extends Error {}

export class EngineUsageError extends Refusal {}

/**
 * The sentence to show a caller. Objects and symbols are not stringified, since "[object Object]"
 * says nothing and `String(Object.create(null))` throws. `toError` keeps them on `cause`.
 */
export function errorMessage(error: unknown, fallback = 'Unknown error'): string {
  if (error instanceof Error) {
    return error.message || fallback;
  }
  if (typeof error === 'string') {
    return error || fallback;
  }
  if (typeof error === 'number' || typeof error === 'boolean') {
    return String(error);
  }
  return fallback;
}

/** The caught value as an Error. An Error passes through with its own stack. */
export function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(errorMessage(error), { cause: error });
}

export function errorCode(error: unknown): string | undefined {
  return error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : undefined;
}
