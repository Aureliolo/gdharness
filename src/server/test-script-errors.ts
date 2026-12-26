import type { ScriptError } from '../gdunit-console.js';
import { type ScriptOrigin, type UnconfirmedOrigin, unresolvedClassIn } from '../script-origins.js';

const DEPENDED_FAILED = 'Failed to compile depended scripts';

export function foldedScriptErrors(errors: readonly ScriptError[]): {
  scriptErrors: ScriptError[];
  failedThroughDependency: string[];
  followFromUnresolved: ScriptError[];
} {
  const unresolved = new Map<string, Set<string>>();
  for (const error of errors) {
    const name = unresolvedClassIn(error.message);
    if (name !== null) {
      unresolved.set(error.path, (unresolved.get(error.path) ?? new Set()).add(name));
    }
  }
  const follows = (error: ScriptError): boolean => {
    const names = unresolved.get(error.path);
    if (names === undefined) {
      return false;
    }
    const reparsed = /Could not parse global class "([A-Za-z_][A-Za-z0-9_]*)"/.exec(error.message)?.[1];
    return (
      error.message.includes('the inferred type "Variant"') || (reparsed !== undefined && names.has(reparsed))
    );
  };
  const scriptErrors = errors.filter((error) => !error.message.includes(DEPENDED_FAILED) && !follows(error));
  const own = new Set(scriptErrors.map((error) => error.path));
  return {
    scriptErrors,
    failedThroughDependency: [...new Set(errors.map((error) => error.path))].filter((path) => !own.has(path)),
    followFromUnresolved: errors.filter(follows),
  };
}

export function scriptErrorsNote(
  errors: readonly ScriptError[],
  {
    origins,
    unconfirmed,
  }: { origins: readonly ScriptOrigin[]; unconfirmed: readonly UnconfirmedOrigin[] } = {
    origins: [],
    unconfirmed: [],
  },
): string {
  const {
    scriptErrors: own,
    failedThroughDependency: dependents,
    followFromUnresolved: consequences,
  } = foldedScriptErrors(errors);
  const causes = new Map<string, ScriptError>();
  for (const error of own) {
    if (!causes.has(error.path)) {
      causes.set(error.path, error);
    }
  }
  const scripts = causes.size + dependents.length;
  const first = [...new Map(origins.map((origin) => [origin.path, origin])).values()].toSorted(
    (a, b) => Number(unresolvedClassIn(a.message) !== null) - Number(unresolvedClassIn(b.message) !== null),
  );
  const causesSaid = causesSaidIn(causes, first, unconfirmed);
  const around = scriptErrorsAround({
    dependents,
    causeCount: causes.size,
    ownCount: own.length,
    consequenceCount: consequences.length,
    unnamed: first.length,
    scripts,
  });
  return [around.opening, causesSaid, around.following, around.rest, around.after]
    .filter((part) => part !== '')
    .join(' ');
}

function scriptErrorAt(error: ScriptError): string {
  return error.line === null ? error.path : `${error.path}:${error.line}`;
}

function sentenceOf(text: string): string {
  return `${text}${/[.!?]\)?$/.test(text) ? '' : '.'}`;
}

function causesSaidIn(
  causes: ReadonlyMap<string, ScriptError>,
  first: readonly ScriptOrigin[],
  unconfirmed: readonly UnconfirmedOrigin[],
): string {
  const at = scriptErrorAt;
  const sentence = sentenceOf;
  const traced = new Set<string>();
  const failedOn = (declares: string): string => {
    const through = [...causes.values()].filter((error) => unresolvedClassIn(error.message) === declares);
    for (const error of through) {
      traced.add(error.path);
    }
    return through.length === 0
      ? ''
      : ` ${through.map(at).join(', ')} could not resolve ${declares} because of it.`;
  };
  return [
    ...first.map(
      (origin) =>
        `${at(origin)} ${sentence(origin.message)} gdUnit4 did not name this script, which declares ${origin.declares}. The engine's own check of it found the error.${failedOn(origin.declares)}`,
    ),
    ...unconfirmed.map(
      (origin) =>
        `${origin.path} declares ${origin.declares}, which gdUnit4 did not name, and ${origin.why}.${failedOn(origin.declares)}`,
    ),
    ...[...causes.values()]
      .filter((error) => !traced.has(error.path))
      .map((error) => `${at(error)} ${sentence(error.message)}`),
  ].join(' ');
}

function scriptErrorsAround(counts: {
  readonly dependents: readonly string[];
  readonly causeCount: number;
  readonly ownCount: number;
  readonly consequenceCount: number;
  readonly unnamed: number;
  readonly scripts: number;
}): { opening: string; following: string; rest: string; after: string } {
  const { dependents, causeCount } = counts;
  const following =
    dependents.length === 0
      ? ''
      : causeCount === 0
        ? `${dependents.join(', ')} ${dependents.length === 1 ? 'depends' : 'depend'} on a script that did not compile, and gdUnit4 named none with an error of its own: script_diagnostics on one of them finds it.`
        : `${dependents.length === 1 ? 'One more' : `${dependents.length} more`} failed only because a script ${dependents.length === 1 ? 'it depends' : 'they depend'} on did: ${dependents.join(', ')}.`;
  return { following, ...errorsLeftSaid(counts), opening: scriptsNotLoadedSaid(counts) };
}

type ScriptErrorCounts = Parameters<typeof scriptErrorsAround>[0];

function errorsLeftSaid(counts: ScriptErrorCounts): { rest: string; after: string } {
  const { causeCount, consequenceCount } = counts;
  const more = counts.ownCount - causeCount;
  const rest =
    more > 0
      ? `${more === 1 ? 'One more error' : `${more} more errors`} in ${causeCount === 1 ? 'that script' : 'those scripts'} ${more === 1 ? 'is' : 'are'} under scriptErrors.`
      : '';
  const after =
    consequenceCount > 0
      ? `${consequenceCount === 1 ? 'One more error comes' : `${consequenceCount} more errors come`} only from a class that did not resolve, which the engine reads as Variant, and ${consequenceCount === 1 ? 'is' : 'are'} under followFromUnresolved.`
      : '';
  return { rest, after };
}

function scriptsNotLoadedSaid(counts: ScriptErrorCounts): string {
  const { unnamed, scripts } = counts;
  return unnamed === 0
    ? `No tests ran: gdUnit4 could not load ${scripts === 1 ? 'one script' : `${scripts} scripts`} while looking for suites, and it runs no suite at all when one fails to load.`
    : `No tests ran: ${scripts + unnamed} scripts did not compile, and gdUnit4 runs no suite at all when one fails to load. It could not load ${scripts === 1 ? 'one' : scripts} of them while looking for suites, and ${unnamed === 1 ? 'the one it did not name comes' : `the ${unnamed} it did not name come`} first.`;
}

export function autoloadNotCompiledNote(
  at: { readonly name: string; readonly path: string },
  errors: ReturnType<typeof foldedScriptErrors>,
  stoppedEarly: boolean,
): string {
  const first = errors.scriptErrors[0];
  const where =
    first === undefined
      ? ''
      : `, and the first error the engine raised compiling was at ${first.path}${first.line === null ? '' : `:${first.line}`}: ${first.message}`;
  const others = errors.scriptErrors.length - 1;
  const more =
    others > 0
      ? ` ${others === 1 ? 'One more error is' : `${others} more errors are`} under scriptErrors.`
      : '';
  const through = errors.failedThroughDependency.length;
  const dependents =
    through > 0
      ? ` ${through === 1 ? 'One script' : `${through} scripts`} failed only through ${first === undefined ? 'it' : 'that'}, listed under failedThroughDependency.`
      : '';
  const ended = stoppedEarly
    ? 'The run was stopped as soon as the engine said so rather than left to its timeout'
    : 'The run ended before that was read, and what its suites said is set aside';
  const stop = /[.!?]\)?$/.test(where) ? '' : '.';
  return `No result counts: the autoload ${at.name} (${at.path}) did not compile${where}${stop}${more}${dependents} Every suite runs with the autoloads, so a case calling into a script that did not compile fails the same way on every pass, and one waiting in a loop for the call to succeed never ends. ${ended}. script_diagnostics checks a script without running anything.`;
}
