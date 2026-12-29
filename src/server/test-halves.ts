import { existsSync } from 'node:fs';
import { basename, join } from 'node:path';
import { answerJson, type ToolResponse } from '../answer-json.js';
import { callSignal } from '../call-signal.js';
import { type CutTestRun, keepCutTestRunAsync, takeCutTestRun } from '../cut-test-run.js';
import { envValue } from '../launch.js';
import { ProjectScripts } from '../project-scripts.js';
import { isRecord } from '../records.js';
import { testRunnerOf, testRunnerUnusable } from '../setup.js';
import { splitByWindow } from '../suite-engine-plans.js';
import { uncollectedSaid } from '../suite-judge.js';
import { scriptsWithoutCases, selectTests } from '../test-selection.js';
import {
  caseIgnored,
  ENGINE_START_FLOOR_MS,
  mergedTestAnswers,
  notStartedAnswer,
  timeLeft,
  withNotRun,
  withNotSuites,
} from '../test-split.js';
import { type OperationParams, readPositiveNumber, readStringArray } from '../tool-args.js';
import { TEST_TIMEOUT_MS } from './test-endings.js';

function answeredAsARun(answer: ToolResponse): Record<string, unknown> | null {
  const text = answer.content.findLast((part) => part.type === 'text');
  try {
    const json: unknown = JSON.parse(text?.type === 'text' ? text.text : '');
    return isRecord(json) && typeof json['passed'] === 'boolean' ? json : null;
  } catch {
    return null;
  }
}

function explanationsOf(answer: ToolResponse, kind: string): { type: 'text'; text: string }[] {
  return answer.content
    .slice(0, -1)
    .flatMap((part) =>
      part.type === 'text' ? [{ type: 'text' as const, text: `The ${kind} engine: ${part.text}` }] : [],
    );
}

const ENGINE_KINDS = ['windowed', 'headless'] as const;

export interface TestEnginePlan {
  readonly halves: OperationParams[];
  readonly notSuites: string[];
  readonly notRun: string[];
  readonly root: string;
}

export function enginesOfTestRun(
  root: string,
  paths: readonly string[],
  args: OperationParams,
): TestEnginePlan | null {
  const present = paths.filter((path) => existsSync(join(root, path.slice('res://'.length))));
  const missing = paths.filter((path) => !present.includes(path));
  const runner = testRunnerOf(root, args['runner']);
  const scripts = new ProjectScripts(root, runner);
  const asked = scripts.searchedAsTold(present);
  const uncollected = scripts.uncollectedUnder(present);
  const refused =
    (present.some((path) => !path.endsWith('.gd')) && envValue('GDHARNESS_SUITE_FILES_ONLY') !== undefined) ||
    asked.length === 0 ||
    testRunnerUnusable(root, runner) !== null ||
    scriptsWithoutCases(root, asked, runner).length > 0 ||
    uncollected.some((one) => present.includes(one.path)) ||
    present.some((path) => !path.endsWith('.gd') && scripts.suitesUnder([path]).length === 0);
  const selection = refused ? null : selectTests(root, asked, args['tests'], runner);
  if (!selection?.ok) {
    return null;
  }
  const ignore = readStringArray(args, 'ignore') ?? [];
  const chosen: { path: string; windowed: boolean; suite: boolean; cases: readonly string[] }[] =
    selection.value === null
      ? asked
          .flatMap((path) =>
            path.endsWith('.gd') ? (scripts.suite(path) ?? []) : scripts.suitesUnder([path]),
          )
          .filter((suite, at, all) => all.findIndex((one) => one.path === suite.path) === at)
          .map((suite) => ({ path: suite.path, windowed: suite.windowed, suite: true, cases: suite.cases }))
      : selection.value.suites.map((path) => {
          const suite = scripts.suite(path);
          return {
            path,
            windowed: suite?.windowed ?? false,
            suite: suite !== null,
            cases: (selection.value?.selected ?? [])
              .filter((one) => one.suite === path)
              .map((one) => one.test),
          };
        });
  const live = chosen.filter(
    (one) => one.suite && one.cases.some((test) => !caseIgnored(one.path, test, ignore)),
  );
  const running = splitByWindow(live);
  if (running.windowed.length === 0 && running.headless.length === 0) {
    return null;
  }
  if (running.windowed.length === 0) {
    return null;
  }
  if (running.headless.length === 0) {
    return null;
  }
  const all = splitByWindow(chosen.filter((one) => one.suite));
  const notRun =
    selection.value === null
      ? []
      : selection.value.selected
          .filter((one) => chosen.some((script) => script.path === one.suite && !script.suite))
          .map((one) => `${basename(one.suite, '.gd')}:${one.test}`);
  const half = (group: readonly { path: string }[], also: readonly string[]): OperationParams => ({
    path: [...group.map((suite) => suite.path), ...also],
    ...(selection.value === null
      ? {}
      : {
          tests: selection.value.selected
            .filter((one) => group.some((suite) => suite.path === one.suite))
            .map((one) => `${one.suite}:${one.test}`),
        }),
  });
  return {
    halves: [half(all.windowed, missing), half(all.headless, [])],
    notSuites: selection.value === null ? uncollectedSaid(uncollected) : [],
    notRun,
    root,
  };
}

interface RanEngine {
  readonly paths: readonly string[];
  readonly finished: readonly string[];
  readonly failing: NonNullable<CutTestRun['suitesFailing']>;
}

function ranEngineOf(half: OperationParams, json: Record<string, unknown>): RanEngine {
  const paths = readStringArray(half, 'path') ?? [];
  const absent = new Set(readStringArray(json, 'missing'));
  const failedList = Array.isArray(json['failed']) ? json['failed'] : [];
  const suites = Array.isArray(json['suites']) ? json['suites'] : [];
  return {
    paths,
    finished: paths.filter((path) => path.endsWith('.gd') && !absent.has(path)),
    failing: suites.flatMap((suite: unknown) => {
      if (!isRecord(suite) || typeof suite['path'] !== 'string') {
        return [];
      }
      const errors = typeof suite['errors'] === 'number' ? suite['errors'] : 0;
      const failures = typeof suite['failures'] === 'number' ? suite['failures'] : 0;
      return errors + failures === 0
        ? []
        : [
            {
              path: suite['path'],
              errors,
              failures,
              failed: failedList.flatMap((one: unknown) =>
                isRecord(one) && one['path'] === suite['path'] && typeof one['name'] === 'string'
                  ? [one['name']]
                  : [],
              ),
            },
          ];
    }),
  };
}

async function keepCutAcross(
  root: string,
  ran: readonly RanEngine[],
  rest: readonly OperationParams[],
  since: number,
): Promise<void> {
  const left = rest.flatMap((half) => readStringArray(half, 'path') ?? []);
  const kept = takeCutTestRun(root);
  const inner = kept !== null && Date.parse(kept.cutAt) >= since ? kept : null;
  if (inner === null && left.length === 0) {
    if (kept !== null) {
      await keepCutTestRunAsync(root, kept);
    }
    return;
  }
  const done = inner === null ? ran : ran.slice(0, -1);
  await keepCutTestRunAsync(root, {
    cutAt: inner?.cutAt ?? new Date().toISOString(),
    paths: [...done.flatMap((one) => one.paths), ...(inner?.paths ?? []), ...left],
    suitesFinished: [...done.flatMap((one) => one.finished), ...(inner?.suitesFinished ?? [])],
    suitesFailing: [...done.flatMap((one) => one.failing), ...(inner?.suitesFailing ?? [])],
    ...(inner?.suiteRunning === undefined ? {} : { suiteRunning: inner.suiteRunning }),
  });
}

interface EngineRunner {
  run(args: OperationParams): Promise<ToolResponse>;
  aborted(): boolean;
  now(): number;
}

export function engineRunnerOf(run: (args: OperationParams) => Promise<ToolResponse>): EngineRunner {
  return {
    run,
    aborted: () => callSignal()?.aborted === true,
    now: () => Date.now(),
  };
}

export async function runEngines(
  plan: TestEnginePlan,
  args: OperationParams,
  runner: EngineRunner,
): Promise<ToolResponse> {
  const limit = readPositiveNumber(args, 'timeoutMs') ?? TEST_TIMEOUT_MS;
  const began = runner.now();
  const answers: ToolResponse[] = [];
  const parsed: Record<string, unknown>[] = [];
  const explained: { type: 'text'; text: string }[] = [];
  const ran: RanEngine[] = [];
  for (const [at, half] of plan.halves.entries()) {
    const left = timeLeft(limit, began, runner.now());
    if (at > 0 && left < ENGINE_START_FLOOR_MS) {
      parsed.push(
        notStartedAnswer(ENGINE_KINDS[at] ?? 'next', readStringArray(half, 'path') ?? [], limit, left),
      );
      continue;
    }
    const answer = await runner.run({ ...args, ...half, timeoutMs: at === 0 ? limit : left });
    const json = answeredAsARun(answer);
    if (json === null) {
      return answer;
    }
    answers.push(answer);
    parsed.push(json);
    ran.push(ranEngineOf(half, json));
    explained.push(...explanationsOf(answer, ENGINE_KINDS[at] ?? 'next'));
    if (runner.aborted()) {
      await keepCutAcross(plan.root, ran, plan.halves.slice(at + 1), began);
      return answer;
    }
  }
  const merged = mergedTestAnswers(parsed, ENGINE_KINDS);
  withNotSuites(merged, plan.notSuites);
  withNotRun(merged, plan.notRun);
  return {
    content: [...explained, { type: 'text', text: answerJson(merged) }],
    ...(answers.some((answer) => answer.isError === true) ? { isError: true } : {}),
  };
}
