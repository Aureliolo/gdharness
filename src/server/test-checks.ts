import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { answerJson, type ToolResponse } from '../answer-json.js';
import { ensureHelperCompiled } from '../desktop.js';
import { resolveHeadless } from '../launch.js';
import { NOT_SEARCHED_SETTING, ProjectScripts, windowNeedsOf } from '../project-scripts.js';
import { named } from '../run-printed.js';
import type { GodotServer } from '../server.js';
import { gdUnit4Unusable } from '../setup.js';
import { uncollectedSaid } from '../suite-judge.js';
import { scriptsWithoutCases, selectTests } from '../test-selection.js';
import { readStringArray } from '../tool-args.js';
import { chosenEngine, engineArguments } from './project-checks.js';
import { elsewhereIn } from './test-answer.js';
import { testRebuilt } from './test-prepare.js';
import type { TestBase, TestCollected, TestFlags } from './test-stages.js';
import { windowedNeeds } from './test-window.js';

export function gdUnit4From(missing: boolean): string {
  return `${missing ? 'Install' : 'Update'} gdUnit4 under addons/gdUnit4, from https://github.com/godot-gdunit-labs/gdUnit4`;
}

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
  const scripts = new ProjectScripts(project.value.path);
  const present = paths.filter((path) => !missing.includes(path));
  const asked = scripts.searchedAsTold(present);
  const unusable = gdUnit4Unusable(project.value.path);
  if (asked.length === 0 && missing.length > 0) {
    return nothingToTestAnswer(project.value.path, missing, unusable);
  }
  if (unusable !== null) {
    return server.createErrorResponse(`${unusable.reason}.`, [gdUnit4From(unusable.missing)]);
  }
  const caseless = scriptsWithoutCases(project.value.path, asked);
  if (caseless.length > 0) {
    const one = caseless.length === 1;
    return server.createErrorResponse(
      `${caseless.join(' and ')} ${one ? 'declares' : 'declare'} no case: gdUnit4 runs the functions named test_ at the top level of a script that extends GdUnitTestSuite, and ${one ? 'it has' : 'they have'} none.`,
    );
  }
  return await testSuiteChecks(server, { ...base, flags, missing, scripts, present, asked });
}

function nothingToTestAnswer(
  projectPath: string,
  missing: readonly string[],
  unusable: ReturnType<typeof gdUnit4Unusable>,
): ToolResponse {
  const verdict = `nothing at ${missing.join(' and ')}`;
  const andNoRunner = unusable === null ? '' : `, and ${unusable.reason}`;
  const runnerFrom = unusable === null ? '' : ` ${gdUnit4From(unusable.missing)}.`;
  return {
    content: [
      {
        type: 'text',
        text: `No tests ran: ${verdict}${andNoRunner}.${elsewhereIn(projectPath, missing[0] ?? '')}${runnerFrom}`,
      },
      {
        type: 'text',
        text: answerJson({
          passed: false,
          verdict,
          tests: 0,
          ...(unusable?.missing === true ? { gdUnit4Installed: false } : {}),
        }),
      },
    ],
    isError: true,
  };
}

async function testSuiteChecks(server: GodotServer, run: TestFlags): Promise<ToolResponse> {
  const { scripts, present } = run;
  const uncollected = scripts.uncollectedUnder(present);
  const suiteless = present.filter(
    (path) => !path.endsWith('.gd') && scripts.suitesUnder([path]).length === 0,
  );
  const namedNoSuite = uncollected.filter((one) => present.includes(one.path));
  if (suiteless.length > 0 || namedNoSuite.length > 0) {
    const one = suiteless.length === 1;
    const under = (path: string): boolean =>
      suiteless.some((folder) => path.startsWith(`${folder.replace(/\/+$/, '')}/`));
    const holding = uncollected.filter((script) => namedNoSuite.includes(script) || under(script.path));
    const keptOut = scripts.notSearched
      .map((folder) => `res://${folder.replace(/^res:\/\//, '')}`)
      .filter((folder) => under(folder) && scripts.suitesUnder([folder]).length > 0);
    const keptOutSaid =
      keptOut.length === 0
        ? 'no script there does'
        : `the only ones there are under ${named(keptOut)}, which ${NOT_SEARCHED_SETTING} keeps out of every search: name ${keptOut.length === 1 ? 'it' : 'them'} as path to run ${keptOut.length === 1 ? 'its' : 'their'} suites`;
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
  const selection = selectTests(project.value.path, asked, args['tests']);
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
