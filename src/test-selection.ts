/**
 * The cases a project_test run is asked for by name, turned into what gdUnit4 takes. gdUnit4 cannot
 * add one case, so the suites holding the cases are added and their other cases left out.
 */

import { existsSync } from 'node:fs';
import { basename, join } from 'node:path';
import { nearest } from './nearest.js';
import { resolveWithinProject } from './paths.js';
import { projectFiles } from './project-scan.js';
import { ProjectScripts } from './suite-plan.js';

const CASE_AFTER_SCRIPT = /^(.*\.gd):(\w+)$/;

/**
 * [param given] with each `script.gd:test_case` entry split into its suite, kept under path, and its
 * case, added to [param tests]. Refused beside a whole suite or a directory, since the rest would not run.
 */
export function casesOutOfPath(
  projectPath: string,
  given: unknown,
  tests: unknown,
): { ok: true; path: unknown; tests: unknown } | { ok: false; reason: string } {
  const entries: unknown[] = Array.isArray(given) ? given : [given];
  const cases: string[] = [];
  const whole: string[] = [];
  const path = entries.map((entry) => {
    const caseAt = typeof entry === 'string' ? CASE_AFTER_SCRIPT.exec(entry.trim()) : null;
    const suite =
      caseAt === null ? null : resolveWithinProject(projectPath, caseAt[1] ?? '', { forTheEngine: true });
    if (caseAt === null || suite === null || !suite.ok) {
      if (typeof entry === 'string') {
        whole.push(entry);
      }
      return entry;
    }
    cases.push(`res://${suite.relativePath}:${caseAt[2] ?? ''}`);
    return `res://${suite.relativePath}`;
  });
  if (cases.length === 0) {
    return { ok: true, path: given, tests };
  }
  if (whole.length > 0) {
    return {
      ok: false,
      reason: `path names ${cases.length === 1 ? 'a case' : 'cases'}, ${cases.join(', ')}, beside ${whole.join(', ')}, and a run with cases named runs only those: run the cases on their own, and the rest in a run of its own.`,
    };
  }
  const named: unknown[] =
    tests === undefined || tests === null ? [] : Array.isArray(tests) ? tests : [tests];
  return { ok: true, path: [...new Set(path)], tests: [...named, ...cases] };
}

export function caseInSuites(given: unknown): string | null {
  const entries: unknown[] = Array.isArray(given) ? given : [given];
  const cased = entries.filter(
    (entry): entry is string => typeof entry === 'string' && CASE_AFTER_SCRIPT.test(entry.trim()),
  );
  const first = cased[0];
  if (first === undefined) {
    return null;
  }
  const file = CASE_AFTER_SCRIPT.exec(first.trim())?.[1] ?? first;
  return `suites plays whole suites, and ${cased.join(', ')} ${cased.length === 1 ? 'names' : 'name'} one case: name the file, ${file}, to play every case in it, or run the case alone with project_test, whose path takes ${first}.`;
}

interface SelectedTest {
  readonly entry: string;
  readonly suite: string;
  readonly test: string;
}

interface TestSelection {
  readonly suites: readonly string[];
  readonly ignore: readonly string[];
  readonly selected: readonly SelectedTest[];
}

/**
 * The cases a suite file runs, as gdUnit4 names them: top-level test_ functions, including those of
 * the project scripts it extends. Reading the file alone would miss inherited cases.
 */
function casesIn(scripts: ProjectScripts, suite: string): readonly string[] {
  return (
    scripts.suite(suite)?.cases ??
    scripts.script(suite)?.funcs.filter((name) => name.startsWith('test_')) ??
    []
  );
}

/**
 * The scripts among [param asked] that declare no case. gdUnit4 given them runs an engine for seconds
 * and answers with its console and exit code 0 beside passed false.
 */
export function scriptsWithoutCases(projectPath: string, asked: readonly string[]): string[] {
  const scripts = new ProjectScripts(projectPath);
  return asked.filter(
    (path) =>
      path.endsWith('.gd') &&
      existsSync(join(projectPath, path.slice('res://'.length))) &&
      casesIn(scripts, scripts.spelled(path)).length === 0,
  );
}

export function suiteFilesUnder(projectPath: string, folders: readonly string[]): string[] {
  const scripts = new ProjectScripts(projectPath);
  return suitesUnder(projectPath, scripts, folders)
    .filter((path) => casesIn(scripts, path).length > 0)
    .toSorted();
}

// Spelled as the disk spells them, which a case-insensitive file system lets a caller get wrong.
function suitesUnder(projectPath: string, scripts: ProjectScripts, asked: readonly string[]): string[] {
  const files = projectFiles(projectPath, ['.gd']).map((path) => `res://${path}`);
  return [
    ...new Set(
      asked.flatMap((path) => {
        if (path.endsWith('.gd')) {
          return existsSync(join(projectPath, path.slice('res://'.length))) ? [scripts.spelled(path)] : [];
        }
        const folder = path.replace(/\/+$/, '');
        return files.filter((file) => scripts.holds(folder, file));
      }),
    ),
  ];
}

interface DeclaredCase {
  readonly suite: string;
  readonly test: string;
}

function nameOfSuite(suite: string): string {
  return basename(suite, '.gd');
}

function splitEntry(spelled: string): { suiteNamed: string | null; test: string } {
  // The colon of res:// is not the one between a suite and its case.
  const at = spelled.lastIndexOf(':');
  const suiteNamed = at === -1 || spelled.slice(at).startsWith('://') ? null : spelled.slice(0, at);
  return { suiteNamed, test: suiteNamed === null ? spelled : spelled.slice(at + 1) };
}

function nearCases(found: {
  readonly test: string;
  readonly suiteNamed: string | null;
  readonly declared: readonly DeclaredCase[];
  readonly inSuite: readonly DeclaredCase[];
}): string[] {
  const { test, suiteNamed, declared, inSuite } = found;
  // Compared without the shared test_ prefix or the suite name, which made every name near.
  const bare = (name: string): string => name.replace(/^test_/, '');
  const spell = (one: DeclaredCase): string =>
    suiteNamed === null ? one.test : `${nameOfSuite(one.suite)}:${one.test}`;
  return [
    ...new Set([
      ...nearest(bare(test), [...new Set(inSuite.map((one) => bare(one.test)))]).flatMap((name) =>
        inSuite.filter((one) => bare(one.test) === name).map(spell),
      ),
      ...(suiteNamed === null ? [] : declared.filter((one) => one.test === test).map(spell)),
    ]),
  ];
}

function noCaseReason(found: {
  readonly asked: readonly string[];
  readonly spelled: string;
  readonly test: string;
  readonly suiteNamed: string | null;
  readonly declared: readonly DeclaredCase[];
  readonly inSuite: readonly DeclaredCase[];
}): string {
  const { asked, spelled, declared } = found;
  const said = `No suite under ${asked.join(', ')} has a case ${spelled}`;
  if (declared.length === 0) {
    return `${said}: none of them declares a func test_ at the top level.`;
  }
  const close = nearCases(found);
  if (close.length > 0) {
    return `${said}. The nearest ${close.length === 1 ? 'is' : 'are'} ${close.join(', ')}.`;
  }
  return `${said}. The cases there are ${casesListed(declared)}.`;
}

function casesListed(declared: readonly DeclaredCase[]): string {
  const written = declared.map((one) => `${nameOfSuite(one.suite)}:${one.test}`);
  return `${written.slice(0, 12).join(', ')}${written.length > 12 ? `, and ${written.length - 12} more` : ''}`;
}

/**
 * What [param given], the run's `tests` argument, selects among [param asked], or why it selects
 * nothing. Each entry is "test_name" or "suite:test_name". Null when no case was named.
 */
export function selectTests(
  projectPath: string,
  asked: readonly string[],
  given: unknown,
): { ok: true; value: TestSelection | null } | { ok: false; reason: string } {
  if (given === undefined || given === null) {
    return { ok: true, value: null };
  }
  const entries: unknown[] = Array.isArray(given) ? given : [given];
  if (entries.length === 0) {
    return { ok: false, reason: 'tests is an empty list: name a case, or leave tests out to run every one.' };
  }
  const scripts = new ProjectScripts(projectPath);
  const declared = suitesUnder(projectPath, scripts, asked).flatMap((suite) =>
    casesIn(scripts, suite).map((test) => ({ suite, test })),
  );
  const selected: SelectedTest[] = [];
  for (const [index, entry] of entries.entries()) {
    if (typeof entry !== 'string' || entry.trim() === '') {
      return {
        ok: false,
        reason: `tests[${index}] is not a case name: give "test_name" or "suite:test_name".`,
      };
    }
    const spelled = entry.trim();
    const { suiteNamed, test } = splitEntry(spelled);
    const suitePath = suiteNamed?.startsWith('res://') === true ? scripts.spelled(suiteNamed) : null;
    const inSuite =
      suiteNamed === null
        ? declared
        : declared.filter((one) => one.suite === suitePath || nameOfSuite(one.suite) === suiteNamed);
    const matches = inSuite.filter((one) => one.test === test);
    if (matches.length === 0) {
      return { ok: false, reason: noCaseReason({ asked, spelled, test, suiteNamed, declared, inSuite }) };
    }
    selected.push(...matches.map((one) => ({ entry: spelled, ...one })));
  }
  const suites = [...new Set(selected.map((one) => one.suite))];
  return { ok: true, value: { suites, ignore: unselectedIn(suites, declared, selected), selected } };
}

function unselectedIn(
  suites: readonly string[],
  declared: readonly DeclaredCase[],
  selected: readonly SelectedTest[],
): string[] {
  const chosen = new Set(selected.map((one) => `${one.suite}:${one.test}`));
  return declared
    .filter((one) => suites.includes(one.suite) && !chosen.has(`${one.suite}:${one.test}`))
    .map((one) => `${one.suite}:${one.test}`);
}
