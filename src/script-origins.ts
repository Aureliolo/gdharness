/**
 * The script whose parse error the others could not get past, which gdUnit4 never names. A parse
 * error in a `class_name` script stops discovery, so only its dependents fail and none names it.
 * The class is mapped to its file from the sources, and that script is put to the engine's own
 * check.
 */
import { join } from 'node:path';
import { howItEnded, runEngine } from './engine-run.js';
import type { LogEntry } from './game-log.js';
import { discoveryListing, type ScriptError } from './junit.js';
import { discard, scratchDirectory } from './scratch.js';

const UNRESOLVED = /Could not resolve class "([\p{L}_][\p{L}\p{N}_]*)", because of a parser error/u;

export interface ScriptOrigin extends ScriptError {
  readonly declares: string;
}

export interface UnconfirmedOrigin {
  readonly path: string;
  readonly declares: string;
  readonly why: string;
}

export function unresolvedClassIn(message: string): string | null {
  return UNRESOLVED.exec(message)?.[1] ?? null;
}

export type CheckScript = (path: string) => Promise<{ errors: ScriptError[]; failure: string | null }>;

const MOST_CHECKED = 8;

/**
 * The longest chain of classes followed back. Each step is an engine start, so a longer one is a
 * cycle or not worth following.
 */
export async function originsOf(
  errors: readonly ScriptError[],
  declared: ReadonlyMap<string, string>,
  check: CheckScript,
): Promise<{ origins: ScriptOrigin[]; unconfirmed: UnconfirmedOrigin[] }> {
  const listed = new Set(errors.map((error) => error.path));
  const origins: ScriptOrigin[] = [];
  const unconfirmed: UnconfirmedOrigin[] = [];
  const asked = new Set<string>();
  const waiting = errors.map((error) => unresolvedClassIn(error.message)).filter((name) => name !== null);
  while (waiting.length > 0 && asked.size < MOST_CHECKED) {
    const name = waiting.shift() ?? '';
    const path = declared.get(name);
    if (path === undefined || listed.has(path) || asked.has(path)) {
      continue;
    }
    asked.add(path);
    const checked = await check(path);
    const own = checked.errors.filter((error) => error.path === path);
    if (own.length === 0) {
      unconfirmed.push({ path, declares: name, why: whyNothingFound(checked.failure) });
      continue;
    }
    for (const error of own) {
      origins.push({ ...error, declares: name });
      queueDeeperClass(error, waiting);
    }
  }
  return { origins, unconfirmed };
}

function whyNothingFound(failure: string | null): string {
  return failure === null
    ? "the engine's check of it found no error"
    : `the engine's check of it did not finish (${failure})`;
}

/**
 * The scripts declaring a class [param errors] could not resolve: `origins` holds each error the
 * engine's check found in one, `unconfirmed` those it found nothing in. A script already among
 * [param errors] is not checked again. A class [param declared] does not hold is left unnamed.
 */
function queueDeeperClass(error: ScriptError, waiting: string[]): void {
  const deeper = unresolvedClassIn(error.message);
  if (deeper !== null) {
    waiting.push(deeper);
  }
}

const RELOADED_AT = /GDScript::reload \((res:\/\/.+):(\d+)\)$/;

const NOT_COMPILED =
  /^Failed to load script "(res:\/\/[^"]+)" with error "(?:Parse error|Compilation failed)"/;

/**
 * The script [param entry] says the engine could not load because it did not compile, or undefined.
 */
export function notCompiledIn(entry: LogEntry): string | undefined {
  return NOT_COMPILED.exec(entry.text)?.[1];
}

export function compileErrorsIn(entries: readonly LogEntry[]): ScriptError[] {
  return entries.flatMap((entry) => {
    const at = entry.severity === 'error' ? reloadedAt(entry) : null;
    return at === null ? [] : [{ ...at, message: entry.text }];
  });
}

function reloadedAt(entry: LogEntry): { path: string; line: number | null } | null {
  for (const line of entry.detail) {
    const at = RELOADED_AT.exec(line.trim());
    if (at !== null) {
      return { path: at[1] ?? '', line: Number(at[2]) === 0 ? null : Number(at[2]) };
    }
  }
  return null;
}

export function checkWithEngine(godotPath: string, projectPath: string): CheckScript {
  return async (path) => {
    const logDir = scratchDirectory('tests');
    try {
      const ran = await runEngine(
        godotPath,
        [
          '--headless',
          '--log-file',
          join(logDir, 'engine.log'),
          '--path',
          projectPath,
          '--check-only',
          '-s',
          path,
        ],
        { timeout: { ms: 60_000, said: 'minute' }, project: projectPath },
      );
      const errors = ran.log
        .select({ severity: 'error', sinceLastCall: false, limit: 50 })
        .entries.flatMap((entry) => {
          const at = reloadedAt(entry);
          return at === null ? [] : [{ ...at, message: entry.text }];
        });
      return { errors, failure: ran.failure === null ? null : howItEnded(ran) };
    } finally {
      discard(logDir);
    }
  };
}

/**
 * The engine's own check of the script at [param path]. Away from the project log, which a running
 * game may still write.
 */
export function withoutListed(entries: readonly LogEntry[], errors: readonly ScriptError[]): LogEntry[] {
  if (errors.length === 0) {
    return [...entries];
  }
  const listing = discoveryListing(entries.map((entry) => entry.text));
  return entries.filter(
    (entry, at) =>
      !(listing !== null && at >= listing.from && at < listing.to) &&
      !listedUnder(listedMarks(entry), errors),
  );
}

/**
 * [param entries] without what the answer already says under `scriptErrors`, which would otherwise
 * run it past fifteen kilobytes.
 */
export interface ListedMarks {
  readonly text: string;
  readonly reloaded: { readonly path: string; readonly line: number | null } | null;
  readonly failedToLoad: string | null;
}

export function listedMarks(entry: LogEntry): ListedMarks {
  return {
    text: entry.text,
    reloaded: reloadedAt(entry),
    failedToLoad:
      /^Failed to load script "(res:\/\/[^"]+)" with error "[^"]+"\.$/.exec(entry.text)?.[1] ?? null,
  };
}

export function listedUnder(marks: ListedMarks, errors: readonly ScriptError[]): boolean {
  const { text, reloaded, failedToLoad } = marks;
  return (
    (reloaded !== null &&
      errors.some(
        (error) => error.path === reloaded.path && error.line === reloaded.line && error.message === text,
      )) ||
    (failedToLoad !== null && errors.some((error) => error.path === failedToLoad))
  );
}
