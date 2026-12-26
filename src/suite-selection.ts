import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { EngineUsageError } from './errors.js';
import { type DeclaredSuite, type ProjectScripts, TEST_DIRECTORIES } from './project-scripts.js';
import type { TestOptions } from './suite-options.js';

export function rootsOf(options: TestOptions): readonly string[] {
  return options.roots.length > 0
    ? options.roots
    : TEST_DIRECTORIES.filter((root) => existsSync(join(options.projectPath, root))).map(
        (root) => `res://${root}`,
      );
}

export function searchedRoots(options: TestOptions): readonly string[] {
  return options.selected.length === 0
    ? rootsOf(options)
    : options.selected.filter((entry) => {
        const directory = join(options.projectPath, entry.slice('res://'.length));
        return existsSync(directory) && statSync(directory).isDirectory();
      });
}

export function selectedSuites(scripts: ProjectScripts, options: TestOptions): DeclaredSuite[] {
  if (options.selected.length === 0) {
    return suitesOfTheRoots(scripts, options);
  }
  const chosen = new Map<string, { suite: DeclaredSuite; cases: Set<string> }>();
  for (const entry of options.selected) {
    const caseAt = /^(res:\/\/.*\.gd):(\w+)$/.exec(entry);
    const path = caseAt?.[1] ?? entry;
    const asked = caseAt?.[2];
    for (const suite of suitesOfEntry(scripts, options, path)) {
      const picked = chosen.get(suite.path) ?? { suite, cases: new Set<string>() };
      for (const func of casesAsked(suite, asked)) {
        picked.cases.add(func);
      }
      chosen.set(suite.path, picked);
    }
  }
  return [...chosen.values()].map(({ suite, cases }) => ({
    ...suite,
    cases: suite.cases.filter((c) => cases.has(c)),
  }));
}

function casesAsked(suite: DeclaredSuite, asked: string | undefined): readonly string[] {
  if (asked === undefined) {
    return suite.cases;
  }
  if (!suite.cases.includes(asked)) {
    throw new EngineUsageError(
      `${suite.path} declares no case ${asked}. It declares ${suite.cases.join(', ')}.`,
    );
  }
  return [asked];
}

function suitesOfTheRoots(scripts: ProjectScripts, options: TestOptions): DeclaredSuite[] {
  const roots = rootsOf(options);
  const missing = roots.find((root) => !existsSync(join(options.projectPath, root.slice('res://'.length))));
  if (missing !== undefined) {
    throw new EngineUsageError(`Nothing at ${missing} in the project at ${options.projectPath}.`);
  }
  const found = scripts.suitesUnder(roots);
  if (found.length === 0) {
    throw new EngineUsageError(
      roots.length === 0
        ? 'The project has no tests or test directory to look for suites in. Name one with --tests.'
        : `No gdUnit4 suite under ${roots.join(' or ')}: no script there extends GdUnitTestSuite and declares a test_ function.`,
    );
  }
  return found;
}

function suitesOfEntry(scripts: ProjectScripts, options: TestOptions, path: string): DeclaredSuite[] {
  const directory = join(options.projectPath, path.slice(6));
  const suites =
    existsSync(directory) && statSync(directory).isDirectory()
      ? scripts.suitesUnder([path.replace(/\/$/, '')])
      : [scripts.suite(path)].filter((suite) => suite !== null);
  if (suites.length === 0) {
    throw new EngineUsageError(
      existsSync(directory)
        ? `${path} holds no gdUnit4 suite: nothing there extends GdUnitTestSuite and declares a test_ function.`
        : `Nothing at ${path} in the project at ${options.projectPath}.`,
    );
  }
  return suites;
}
