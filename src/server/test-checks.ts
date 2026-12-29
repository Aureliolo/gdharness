import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { answerJson, type ToolResponse } from '../answer-json.js';
import { ensureHelperCompiled } from '../desktop.js';
import { resolveHeadless } from '../launch.js';
import { NOT_SEARCHED_SETTING, ProjectScripts, type TestRunner, windowNeedsOf } from '../project-scripts.js';
import { named } from '../run-printed.js';
import type { GodotServer } from '../server.js';
import { testRunnerOf, testRunnerUnusable } from '../setup.js';
import { uncollectedSaid } from '../suite-judge.js';
import { scriptsWithoutCases, selectTests } from '../test-selection.js';
import { readBoolean, readStringArray } from '../tool-args.js';
import { chosenEngine, engineArguments } from './project-checks.js';
import { elsewhereIn } from './test-answer.js';
import { testRebuilt } from './test-prepare.js';
import type { TestBase, TestCollected, TestFlags } from './test-stages.js';
import { windowedNeeds } from './test-window.js';

export function gdUnit4From(missing: boolean): string {
  return `${missing ? 'Install' : 'Update'} gdUnit4 under addons/gdUnit4, from https://github.com/godot-gdunit-labs/gdUnit4`;
}

function runnerFrom(runner: TestRunner, missing: boolean): string {
  return runner === 'gut'
    ? 'Install GUT under addons/gut, from https://github.com/bitwes/Gut'
    : gdUnit4From(missing);
}

const GUT_SUITE =
  'GUT runs the functions named test_ of a script that extends GutTest, or of an inner class named Test* that does, and a folder is searched for files named as .gutconfig.json says (test_*.gd by default)';

export async function testFlagsAndPaths(server: GodotServer, base: TestBase): Promise<ToolResponse> {
  const { args, project, paths } = base;
  const flags = engineArguments(server, args, {
    projectPath: project.value.path,
    headless: true,
    judged: true,
  });
  if (!flags.ok) {
    return flags.response;
  }
  const missing = paths.filter((path) => !existsSync(join(project.value.path, path.slice('res://'.length))));
  const runner = testRunnerOf(project.value.path, args['runner']);
  const scripts = new ProjectScripts(project.value.path, runner);
  const present = paths.filter((path) => !missing.includes(path));
  const asked = scripts.searchedAsTold(present);
  const unusable = testRunnerUnusable(project.value.path, runner);
  if (asked.length === 0 && missing.length > 0) {
    return nothingToTestAnswer(project.value.path, missing, runner, unusable);
  }
  if (unusable !== null) {
    return server.createErrorResponse(`${unusable.reason}.`, [runnerFrom(runner, unusable.missing)]);
  }
  const refused = casesRefused(server, scripts, args, asked);
  if (refused !== null) {
    return refused;
  }
  return await testSuiteChecks(server, { ...base, flags, missing, scripts, present, asked });
}

function casesRefused(
  server: GodotServer,
  scripts: ProjectScripts,
  args: TestFlags['args'],
  asked: readonly string[],
): ToolResponse | null {
  const { projectPath, runner } = scripts;
  if (runner === 'gut' && readBoolean(args, 'failFast') === true) {
    return server.createErrorResponse(
      'GUT has no way to stop at the first failure: leave failFast out to run every case, or name the cases to run in tests.',
    );
  }
  const caseless = scriptsWithoutCases(projectPath, asked, runner);
  if (caseless.length > 0) {
    const one = caseless.length === 1;
    const rule =
      runner === 'gut'
        ? `${GUT_SUITE}, and ${one ? 'it has' : 'they have'} none.`
        : `gdUnit4 runs the functions named test_ at the top level of a script that extends GdUnitTestSuite, and ${one ? 'it has' : 'they have'} none.`;
    return server.createErrorResponse(
      `${caseless.join(' and ')} ${one ? 'declares' : 'declare'} no case: ${rule}`,
    );
  }
  return null;
}

function nothingToTestAnswer(
  projectPath: string,
  missing: readonly string[],
  runner: TestRunner,
  unusable: ReturnType<typeof testRunnerUnusable>,
): ToolResponse {
  const verdict = `nothing at ${missing.join(' and ')}`;
  const andNoRunner = unusable === null ? '' : `, and ${unusable.reason}`;
  const fromWhere = unusable === null ? '' : ` ${runnerFrom(runner, unusable.missing)}.`;
  return {
    content: [
      {
        type: 'text',
        text: `No tests ran: ${verdict}${andNoRunner}.${elsewhereIn(projectPath, missing[0] ?? '')}${fromWhere}`,
      },
      {
        type: 'text',
        text: answerJson({
          passed: false,
          verdict,
          tests: 0,
          ...(unusable?.missing === true && runner === 'gdunit4' ? { gdUnit4Installed: false } : {}),
        }),
      },
    ],
    isError: true,
  };
}

function noGutSuite(server: GodotServer, suiteless: readonly string[]): ToolResponse {
  return server.createErrorResponse(
    `${named(suiteless)} ${suiteless.length === 1 ? 'holds' : 'hold'} no GUT suite: ${GUT_SUITE}. Name a script as path to run it whatever it is called.`,
  );
}

function keptOutOf(scripts: ProjectScripts, under: (path: string) => boolean): string {
  const keptOut = scripts.notSearched
    .map((folder) => `res://${folder.replace(/^res:\/\//, '')}`)
    .filter((folder) => under(folder) && scripts.suitesUnder([folder]).length > 0);
  return keptOut.length === 0
    ? 'no script there does'
    : `the only ones there are under ${named(keptOut)}, which ${NOT_SEARCHED_SETTING} keeps out of every search: name ${keptOut.length === 1 ? 'it' : 'them'} as path to run ${keptOut.length === 1 ? 'its' : 'their'} suites`;
}

async function testSuiteChecks(server: GodotServer, run: TestFlags): Promise<ToolResponse> {
  const { scripts, present } = run;
  const uncollected = scripts.uncollectedUnder(present);
  const suiteless = present.filter(
    (path) => !path.endsWith('.gd') && scripts.suitesUnder([path]).length === 0,
  );
  const namedNoSuite = uncollected.filter((one) => present.includes(one.path));
  if (suiteless.length > 0 && scripts.runner === 'gut') {
    return noGutSuite(server, suiteless);
  }
  if (suiteless.length > 0 || namedNoSuite.length > 0) {
    const one = suiteless.length === 1;
    const under = (path: string): boolean =>
      suiteless.some((folder) => path.startsWith(`${folder.replace(/\/+$/, '')}/`));
    const holding = uncollected.filter((script) => namedNoSuite.includes(script) || under(script.path));
    const keptOutSaid = keptOutOf(scripts, under);
    return server.createErrorResponse(
      [
        suiteless.length === 0
          ? undefined
          : `${named(suiteless)} ${one ? 'holds' : 'hold'} no gdUnit4 suite: gdUnit4 runs the functions named test_ at the top level of a script that extends GdUnitTestSuite, directly or through what it extends, and ${keptOutSaid}.`,
        ...uncollectedSaid(holding).map((sentence) => `${sentence}.`),
      ]
        .filter((part) => part !== undefined)
        .join(' '),
    );
  }
  return await testSelected(server, { ...run, uncollected });
}

async function testSelected(server: GodotServer, run: TestCollected): Promise<ToolResponse> {
  const { args, project, scripts, asked, uncollected } = run;
  const selection = selectTests(project.value.path, asked, args['tests'], scripts.runner);
  if (!selection.ok) {
    return server.createErrorResponse(selection.reason);
  }
  const notSuites = selection.value === null ? uncollectedSaid(uncollected) : [];
  const leftOut = new Set(readStringArray(args, 'ignore'));
  const needs = windowNeedsOf(scripts, selection.value?.suites ?? asked);
  const casesOf = (path: string): readonly string[] =>
    selection.value === null
      ? (scripts.suite(path)?.cases ?? [])
      : selection.value.selected.filter((one) => one.suite === path).map((one) => one.test);
  const { needing, accessible } = windowedNeeds(needs, casesOf, readStringArray(args, 'ignore') ?? []);
  const noDisplay = resolveHeadless(undefined, { platform: process.platform, variables: process.env });
  const windowed = needing.length > 0 && !noDisplay;
  const engine = await chosenEngine(server, project.value.path);
  if (!engine.ok) {
    return engine.response;
  }
  if (windowed && process.platform === 'win32') {
    const compiled = await ensureHelperCompiled();
    if (compiled !== null) {
      return server.createErrorResponse(
        `${named(needing)} ${needing.length === 1 ? 'needs' : 'need'} a window, and the helper that starts a windowed engine on a desktop of its own could not be made: ${compiled}`,
      );
    }
  }

  return await testRebuilt(server, {
    ...run,
    selection,
    notSuites,
    leftOut,
    needs,
    needing,
    accessible,
    windowed,
    engine,
  });
}
