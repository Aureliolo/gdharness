/** Running a project's gdUnit4 suites: checks, engine choice, the run itself and reading its output. */

import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, rmdirSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { answerJson, type ToolResponse } from '../answer-json.js';
import { autoloadNotCompiled, scriptsAutoloaded } from '../autoload-failure.js';
import { callProgress, callSignal } from '../call-signal.js';
import { type CutTestRun, cutTestRunNote, keepCutTestRunAsync, takeCutTestRun } from '../cut-test-run.js';
import {
  desktopBoxEnding,
  ensureHelperCompiled,
  type HelperFiles,
  helperFailure,
  helperStep,
} from '../desktop.js';
import { HelpedChild } from '../desktop-process.js';
import { diedAtStartOf, startedUntilItRuns } from '../engine-run.js';
import { errorMessage } from '../errors.js';
import { GameLog, type LogEntry } from '../game-log.js';
import type { SpawnedGame } from '../godot-process.js';
import type { HeadlessOutcome } from '../headless.js';
import { ignoredForTheRunner, parseJUnit, type TestReport, testProgressMessage } from '../junit.js';
import { envValue, resolveHeadless, userDataIn, waitFromEnv } from '../launch.js';
import { logLimitBytes, pastTheLogLimit } from '../log-read.js';
import { resolveWithinProject } from '../paths.js';
import { keepPipelineCache, type SeededFiles, seedPipelineCache } from '../pipeline-cache.js';
import { scriptsWithoutUid } from '../project-scan.js';
import { isRecord } from '../records.js';
import { discard, scratchDirectory } from '../scratch.js';
import type { GodotServer } from '../server.js';
import { gdUnit4Unusable, shippedListedRunner } from '../setup.js';
import {
  type LogRead,
  named,
  readEngineLog,
  readExpected,
  SuiteCuts,
  uncollectedSaid,
} from '../suite-judge.js';
import {
  NOT_SEARCHED_SETTING,
  ProjectScripts,
  splitByWindow,
  TEST_DIRECTORIES,
  viewportOf,
  windowNeedsOf,
} from '../suite-plan.js';
import { casesOutOfPath, scriptsWithoutCases, selectTests, suiteFilesUnder } from '../test-selection.js';
import {
  caseIgnored,
  ENGINE_START_FLOOR_MS,
  mergedTestAnswers,
  notStartedAnswer,
  timeLeft,
  withNotRun,
  withNotSuites,
} from '../test-split.js';
import { progressRead, TestRunTally } from '../test-tally.js';
import {
  type OperationParams,
  readBoolean,
  readNonEmptyString,
  readNumber,
  readPositiveNumber,
  readString,
  readStringArray,
} from '../tool-args.js';
import { spawnGame } from './game-spawn.js';
import { untilGone } from './game-stop.js';
import { headlessOutcomeAnswer } from './headless-ops.js';
import { afterTheImport, importWhatChanged, scanWaitAnswer } from './import-scan.js';
import {
  type Checked,
  checkedProject,
  chosenEngine,
  type EngineChoice,
  engineArguments,
} from './project-checks.js';
import { PATH_SOLUTIONS } from './refusals.js';
import { rebuildClassCache } from './reload.js';
import { type SpawnedTest, type TestRan, testJudged, withoutPassedLog } from './test-answer.js';
import { describeValue } from './validation.js';

/** The state of this job on one server, made the first time it is asked for. */
class TestRunState {
  readonly listedRunner = shippedListedRunner();
}

const testRunStateStates = new WeakMap<GodotServer, TestRunState>();

function testRunState(server: GodotServer): TestRunState {
  let state = testRunStateStates.get(server);
  if (state === undefined) {
    state = new TestRunState();
    testRunStateStates.set(server, state);
  }
  return state;
}

/** How many suite files a refused directory run names, so a project of hundreds stays one line. */
const SUITES_NAMED = 20;

/**
 * Waits until the engine of [param run], which was stopped, has gone. A signal is not an exit: the
 * engine still holds its log in the user data directory while it goes, and removing that directory
 * would find it there. Through the desktop helper the run's pid can be the helper's, which serves
 * every start and outlives this one, so the pid waited on is the engine's that the helper reported.
 */
export async function untilStoppedEngineGone(run: Pick<SpawnedGame, 'process' | 'pid'>): Promise<void> {
  const engine = run.process instanceof HelpedChild ? run.process.engine : (run.pid ?? undefined);
  if (engine !== undefined) {
    await untilGone([engine]);
  }
}

/**
 * Calls [param then] once [param run] has ended, at once when it already has. A start the helper
 * could not make has ended by the time the run is handed back, so a listener attached then would
 * never hear it.
 */
export function whenEnded(run: SpawnedGame, then: () => void): void {
  if (run.exitCode !== null || run.exitSignal !== null) {
    then();
    return;
  }
  run.process.once('exit', then);
  run.process.once('error', then);
}

/** The scan-wait fields an answer already carries, to be passed on by an answer built from it. */
function scanWaitIn(payload: OperationParams): { waitedForEditorScanMs?: number; scanNote?: string } {
  const waited = readNumber(payload, 'waitedForEditorScanMs');
  const note = readString(payload, 'scanNote');
  return {
    ...(waited === undefined ? {} : { waitedForEditorScanMs: waited }),
    ...(note === undefined ? {} : { scanNote: note }),
  };
}

/** How long a project_test run may take when timeoutMs is not given. */
export const TEST_TIMEOUT_MS = 600_000;

/**
 * How long a call whose client asked for progress goes without a notification before it is sent
 * one saying it is still going. A test run counts it from its last finished suite. Claude Code ends
 * a call that says nothing for thirty minutes, and the SDK's own default is a minute.
 * GDHARNESS_HEARTBEAT_MS sets another.
 */
export function heartbeatMs(): number {
  return waitFromEnv('GDHARNESS_HEARTBEAT_MS', 20_000);
}

/**
 * The scripts of [param unminted], spelled from the project root, that are among [param paths]: a
 * suite file named there, or anything inside a directory named there.
 */
export function withoutUidUnder(unminted: readonly string[], paths: readonly string[]): string[] {
  return unminted
    .map((script) => `res://${script}`)
    .filter((script) =>
      paths.some((path) => script === path || script.startsWith(path.endsWith('/') ? path : `${path}/`)),
    );
}

/**
 * [param answer] with [param missing], the scripts it ran that have no `.uid` sidecar yet, under
 * uidsMissing. The engine writes one when it imports the project, which a test run does only when an
 * import is behind its file, so a suite written since the last import runs and passes here and then
 * fails a gate that tracks the sidecars, which is where it was found downstream.
 */
export function withUidsMissing(answer: ToolResponse, missing: readonly string[]): ToolResponse {
  const content = answer.content.map((part) => ({ ...part }));
  const last = content.at(-1);
  try {
    const parsed: unknown = JSON.parse(last?.text ?? '');
    if (last !== undefined && isRecord(parsed)) {
      last.text = answerJson({
        ...parsed,
        uidsMissing: missing,
        uidsNote: `${missing.length === 1 ? 'This script has' : 'These scripts have'} no .uid sidecar yet: the engine writes one when it imports the project, and this run had nothing to import, so a check that tracks the sidecars fails on ${missing.length === 1 ? 'it' : 'them'}. project_import refresh_uids writes them.`,
      });
    }
  } catch {
    // An answer that does not end in JSON is left as it is.
  }
  return { ...answer, content };
}

/**
 * [param answer] carrying [param previous]: its sentence after the answer's own, and the record
 * under `previousRunCut` in the JSON the answer ends with.
 */
export function withPreviousCut(answer: ToolResponse, previous: CutTestRun): ToolResponse {
  const content = answer.content.map((part) => ({ ...part }));
  const last = content.at(-1);
  let json: Record<string, unknown> | null = null;
  try {
    const parsed: unknown = JSON.parse(last?.text ?? '');
    json = isRecord(parsed) ? { ...parsed } : null;
  } catch {
    // An answer that does not end in JSON carries the sentence alone.
  }
  if (last !== undefined && json !== null) {
    last.text = answerJson({ ...json, previousRunCut: previous });
  }
  const note = cutTestRunNote(previous);
  const first = content[0];
  // A passing run answers in JSON alone, and a sentence written onto the end of it is no longer JSON.
  if (first === undefined || (first === last && json !== null) || typeof first.text !== 'string') {
    content.unshift({ type: 'text', text: note });
  } else {
    first.text = `${first.text} ${note}`;
  }
  return { ...answer, content };
}

/** Where gdUnit4 lives, which is where a backtrace stops being about the game. */
const RUNNER_DIRECTORY = 'addons/gdUnit4/';

/**
 * One engine message with the runner's own frames taken off the bottom of its backtrace.
 *
 * An error pushed inside a test carries the twenty frames gdUnit4 took to reach it, and they are
 * the same twenty every time: twenty-eight messages from one tier came back as seven hundred lines
 * of stage, execution stage and test case. What is above them is the game, ending in the test that
 * caused it, which is the whole of what anybody reads. Said rather than dropped, so a backtrace
 * that looks short is one that says why.
 */
export function aboveTheRunner(entry: LogEntry): LogEntry {
  const runner = entry.detail.findIndex((line) => line.includes(RUNNER_DIRECTORY));
  if (runner < 0) {
    return entry;
  }
  const cut = entry.detail.length - runner;
  return {
    ...entry,
    detail: [
      ...entry.detail.slice(0, runner),
      `[and ${cut === 1 ? 'one frame' : `${cut} frames`} inside ${RUNNER_DIRECTORY}]`,
    ],
  };
}

/** How many entries a test run's log holds before it hands the oldest to the run's tally. */
const ENTRIES_HELD = 10_000;

/**
 * The gdUnit4 script a test's own expected runtime error is raised under.
 *
 * `assert_error(callable).is_runtime_error(...)` calls the callable from this file and consumes the
 * error it raises, so the case passes, while the engine still prints it as a `SCRIPT ERROR` with
 * this file in the backtrace. Such an error is one the test asked for.
 */
const ERROR_ASSERT = 'GdUnitGodotErrorAssertImpl.gd';

/** Where gdUnit4 comes from, for a project without it or with one too old to run the tests. */
export function gdUnit4From(missing: boolean): string {
  return `${missing ? 'Install' : 'Update'} gdUnit4 under addons/gdUnit4, from https://github.com/godot-gdunit-labs/gdUnit4`;
}

/**
 * Where a run that found nothing might have meant instead, as a sentence, or nothing to add.
 *
 * A test path that is not there is usually one letter off one that is: `test` against `tests` is
 * the whole of what this tool's default and the plural convention disagree about, and the caller
 * who met it read a clean exit as a green tier. Only directories that are actually there are
 * named, and only when the one asked for is not, so a project whose suites are simply empty is
 * never told where else to look.
 */
export function elsewhereIn(projectPath: string, asked: string): string {
  const wanted = asked.replace(/^res:\/\//, '').replace(/\/+$/, '');
  if (wanted === '' || existsSync(join(projectPath, wanted))) {
    return '';
  }
  const root = (wanted.split('/')[0] ?? '').toLowerCase();
  let near: string[] = [];
  try {
    near = readdirSync(projectPath, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && entry.name.toLowerCase() !== root)
      .map((entry) => entry.name)
      .filter((name) => name.toLowerCase().startsWith('test') || root.startsWith(name.toLowerCase()));
  } catch {
    return '';
  }
  const there = near.map((name) => `res://${name}`).join(' and ');
  return near.length === 0 ? '' : ` The project does have ${there}.`;
}

const WINDOW_NEEDED_WHY =
  'A suite needs one when it declares GDHARNESS_NEEDS_WINDOW or GDHARNESS_ACCESSIBILITY as true. It needs one too when it calls scene_runner and declares nothing. One that uses the scene runner only to stand a scene up declares GDHARNESS_NEEDS_WINDOW false and runs headless.';

/** What a test run says about windowed suites on a machine with no display, where it ran headless. */
function headlessWindowNote(needing: readonly string[], accessible: readonly string[]): string {
  const one = needing.length === 1;
  const noTree =
    accessible.length === 0
      ? ''
      : ` No accessibility tree was built, so what ${named(accessible)} ${accessible.length === 1 ? 'checks' : 'check'} in it never ran.`;
  return `${named(needing)} ${one ? 'needs' : 'need'} a window, as gdharness test reads ${one ? 'it' : 'them'}. This machine has no display, so the run was headless. Input events went nowhere.${noTree} ${WINDOW_NEEDED_WHY} Run under xvfb-run to give it a display.`;
}

/** The JSON a test run answered, or null for a refusal or any answer that is not a run's. */
function answeredAsARun(answer: ToolResponse): Record<string, unknown> | null {
  const text = answer.content.findLast((part) => part.type === 'text');
  try {
    const json: unknown = JSON.parse(text?.type === 'text' ? text.text : '');
    return isRecord(json) && typeof json['passed'] === 'boolean' ? json : null;
  } catch {
    return null;
  }
}

/** The text parts before the JSON of [param answer], each naming the [param kind] of engine it is from. */
function explanationsOf(answer: ToolResponse, kind: string): { type: 'text'; text: string }[] {
  return answer.content
    .slice(0, -1)
    .flatMap((part) =>
      part.type === 'text' ? [{ type: 'text' as const, text: `The ${kind} engine: ${part.text}` }] : [],
    );
}

/** The kinds of engine a cut run has, in the order they run. */
const ENGINE_KINDS = ['windowed', 'headless'] as const;

/** The engines a project_test run is cut into, as the arguments each is given on top of the call's. */
export interface TestEnginePlan {
  readonly halves: OperationParams[];
  /** The scripts declaring cases that are no suite, which a folder run names and fails for. */
  readonly notSuites: string[];
  /** The cases asked for by name in a script that is no suite, as `script:test_case`. */
  readonly notRun: string[];
  readonly root: string;
}

/**
 * The engines a run of [param paths] in the project at [param root] is cut into on a machine with a
 * display, or null when it is one engine as it stands. A set mixing suites needing a window with
 * suites that do not is cut after `ignore` and `tests` are applied, so a kind with no case left
 * gets no engine. Whatever a single run would refuse is left to it.
 */
export function enginesOfTestRun(
  root: string,
  paths: readonly string[],
  args: OperationParams,
): TestEnginePlan | null {
  const present = paths.filter((path) => existsSync(join(root, path.slice('res://'.length))));
  const missing = paths.filter((path) => !present.includes(path));
  const scripts = new ProjectScripts(root);
  const asked = scripts.searchedAsTold(present);
  const uncollected = scripts.uncollectedUnder(present);
  const refused =
    (present.some((path) => !path.endsWith('.gd')) && envValue('GDHARNESS_SUITE_FILES_ONLY') !== undefined) ||
    asked.length === 0 ||
    gdUnit4Unusable(root) !== null ||
    scriptsWithoutCases(root, asked).length > 0 ||
    uncollected.some((one) => present.includes(one.path)) ||
    present.some((path) => !path.endsWith('.gd') && scripts.suitesUnder([path]).length === 0);
  const selection = refused ? null : selectTests(root, asked, args['tests']);
  if (selection === null || !selection.ok) {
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
    // Suites needing a window are all left out, so the single run gives what is left no window.
    return null;
  }
  if (running.headless.length === 0) {
    return null;
  }
  // A case asked for in a script that is no suite is handed to no engine, and answered as not run.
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

/** What an engine of a cut run finished, as the record of a cut call holds it. */
interface RanEngine {
  readonly paths: readonly string[];
  readonly finished: readonly string[];
  readonly failing: NonNullable<CutTestRun['suitesFailing']>;
}

/** What the engine that answered [param json] for [param half] had finished. */
function ranEngineOf(half: OperationParams, json: Record<string, unknown>): RanEngine {
  const paths = readStringArray(half, 'path') ?? [];
  const absent = new Set(readStringArray(json, 'missing') ?? []);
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

/**
 * Keeps the record of a call cut off after the engine in [param ran] last, the one that answered:
 * every suite still to run, in [param rest], and what the engines before it finished. An engine cut
 * inside keeps its own record, which this adds to. One that answered whole is among what finished.
 */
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
    // Nothing of this call to keep, so a record an earlier cut call left stays as it was.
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

/** How a call cut into engines starts them, so that a run of it can be driven without any. */
export interface EngineRunner {
  run(args: OperationParams): Promise<ToolResponse>;
  aborted(): boolean;
  now(): number;
}

/** The runner of a call being answered: [param run] for each engine, the call's own signal and the clock. */
export function engineRunnerOf(run: (args: OperationParams) => Promise<ToolResponse>): EngineRunner {
  return {
    run,
    aborted: () => callSignal()?.aborted === true,
    now: () => Date.now(),
  };
}

/**
 * Runs the engines of [param plan] one after the other, under one limit for the whole call, and
 * answers them as one run. An engine with too little of the limit left is not started, and the
 * answer names its suites as not run.
 */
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
    // A refusal or an answer of another shape is the whole answer, since there is nothing to add to.
    if (json === null) {
      return answer;
    }
    answers.push(answer);
    parsed.push(json);
    ran.push(ranEngineOf(half, json));
    // What an engine without a report said of itself, which the merged answer would otherwise lose.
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

/**
 * The suites of a run that need a window and the accessibility tree among them, less those whose
 * every case [param casesOf] gives is left out by [param ignore]: by the suite's name, a piece of
 * its path or the case by name.
 */
export function windowedNeeds(
  needs: ReturnType<typeof windowNeedsOf>,
  casesOf: (path: string) => readonly string[],
  ignore: readonly string[],
): { needing: string[]; accessible: string[] } {
  const kept = (paths: readonly string[]): string[] =>
    paths.filter((path) => casesOf(path).some((test) => !caseIgnored(path, test, ignore)));
  return { needing: kept(needs.needing), accessible: kept(needs.accessible) };
}

/**
 * What a test run says about [param needing], the suites gdharness test would give a window: that
 * the run had one, beside [param sharing], those that say they run headless and shared it, or, when
 * the run had none, that the machine has no display.
 */
export function windowNoteFor(
  needing: readonly string[],
  sharing: readonly string[] | null,
  accessible: readonly string[],
): string {
  const one = needing.length === 1;
  const why = WINDOW_NEEDED_WHY;
  if (sharing === null) {
    return headlessWindowNote(needing, accessible);
  }
  const tree =
    accessible.length === 0
      ? ''
      : ` The engine also ran with --accessibility always, since ${named(accessible)} ${accessible.length === 1 ? 'declares' : 'declare'} GDHARNESS_ACCESSIBILITY.`;
  const shared =
    sharing.length === 0
      ? ''
      : ` ${named(sharing)} ${sharing.length === 1 ? 'says it runs' : 'say they run'} headless, and ${sharing.length === 1 ? 'every case of it was' : 'every case of each was'} left out, so ${sharing.length === 1 ? 'it' : 'none'} ran no case in the window.`;
  return `${named(needing)} ${one ? 'needs' : 'need'} a window, as gdharness test reads ${one ? 'it' : 'them'}, so the run had one. The engine ran without --headless, at the size project.godot gives its viewport, with no sound.${process.platform === 'win32' ? ' Its window sat on a desktop of its own, so it neither showed nor took the keyboard.' : ''}${tree} ${why}${shared}`;
}

/**
 * The suites and directories a test run was asked for, as `res://` paths in the order given, or why
 * one of them cannot be run.
 *
 * One path or a list, so a named set of suites runs on one engine rather than one engine each, which
 * spent nearly all of a set of small suites on booting. Each entry is held inside the project as any
 * file argument is. An entry given twice, or a suite inside a directory also given, is dropped,
 * because gdUnit4 runs a suite once for every path handed to it that reaches it.
 */
export function testPathsIn(
  projectPath: string,
  given: unknown,
  argument: 'path' | 'suites' = 'path',
): { ok: true; value: string[] } | { ok: false; reason: string } {
  // The directories gdharness test looks in, so the tool and the gate run the same suites. Only
  // those there, since a default directory a project does not have is not a path it asked for.
  // Both when neither is, so the refusal names each.
  const defaults = TEST_DIRECTORIES.filter((directory) => existsSync(join(projectPath, directory)));
  const entries =
    given === undefined || given === null || given === ''
      ? defaults.length > 0
        ? defaults
        : TEST_DIRECTORIES
      : given;
  const listed: unknown[] = Array.isArray(entries) ? entries : [entries];
  if (listed.length === 0) {
    return {
      ok: false,
      reason: `${argument} is an empty list: name a suite file or a directory${argument === 'path' ? ', or leave path out for tests and test' : ''}.`,
    };
  }
  const resolved = resolveTestEntries(projectPath, listed, argument, Array.isArray(entries));
  if (!resolved.ok) {
    return resolved;
  }
  return { ok: true, value: withoutNestedPaths(resolved.value) };
}

/** Each of [param listed] held inside the project as a path without a trailing slash, or the refusal. */
function resolveTestEntries(
  projectPath: string,
  listed: readonly unknown[],
  argument: 'path' | 'suites',
  wasList: boolean,
): { ok: true; value: string[] } | { ok: false; reason: string } {
  const resolved: string[] = [];
  for (const [index, entry] of listed.entries()) {
    if (typeof entry !== 'string' || entry.trim() === '') {
      return {
        ok: false,
        reason: `${argument}${wasList ? `[${index}]` : ''} is ${typeof entry === 'string' ? 'empty' : describeValue(entry)}, not a suite file or a directory in the project.`,
      };
    }
    const location = resolveWithinProject(projectPath, entry, { forTheEngine: true });
    if (!location.ok) {
      return { ok: false, reason: location.reason };
    }
    resolved.push(location.relativePath.replace(/\/+$/, ''));
  }
  return { ok: true, value: resolved };
}

/** [param resolved] as `res://` paths, without a repeat and without a suite inside a directory also given. */
function withoutNestedPaths(resolved: readonly string[]): string[] {
  // Two spellings of one path are one suite on a file system that ignores case.
  const folded = (path: string): string =>
    process.platform === 'win32' || process.platform === 'darwin' ? path.toLowerCase() : path;
  const unique = resolved.filter(
    (path, at) => resolved.findIndex((one) => folded(one) === folded(path)) === at,
  );
  return unique
    .filter((path) => !unique.some((other) => other !== path && folded(path).startsWith(`${folded(other)}/`)))
    .map((path) => `res://${path}`);
}

/** What every step of a test run knows once the project and the paths asked for are read. */
interface TestBase {
  args: OperationParams;
  project: { value: { path: string; file: string } };
  paths: string[];
}

/** A test run whose flags are checked and whose paths are sorted into present and missing. */
interface TestFlags extends TestBase {
  flags: Extract<Checked<readonly string[]>, { ok: true }>;
  missing: string[];
  scripts: ProjectScripts;
  present: string[];
  asked: ReturnType<ProjectScripts['searchedAsTold']>;
}

/** A test run whose paths hold no script that is no suite. */
interface TestCollected extends TestFlags {
  uncollected: ReturnType<ProjectScripts['uncollectedUnder']>;
}

/** A test run whose cases are chosen and whose engine is found. */
interface TestEngine extends TestCollected {
  selection: Extract<ReturnType<typeof selectTests>, { ok: true }>;
  notSuites: string[];
  leftOut: Set<string>;
  needs: ReturnType<typeof windowNeedsOf>;
  needing: string[];
  accessible: string[];
  windowed: boolean;
  engine: Extract<EngineChoice, { ok: true }>;
}

/** A test run whose class cache is rebuilt and whose imports are done. */
interface TestScanned extends TestEngine {
  began: number;
  classes: Extract<HeadlessOutcome, { ok: true }>;
  rebuiltAt: number;
  importedAt: number;
  scanned: ReturnType<typeof scanWaitAnswer>;
}

/** The suites of the scripts and folders named, each folder as the suites gdharness test finds in it. */
function suitesUnderPaths(scripts: ProjectScripts, paths: readonly string[]) {
  return paths.flatMap((path) =>
    path.endsWith('.gd') ? (scripts.suite(path) ?? []) : scripts.suitesUnder([path]),
  );
}

/** The engine arguments that choose a window at the project's size, or no window at all. */
function displayArguments(windowed: boolean, viewport: { width: number; height: number } | null): string[] {
  if (!windowed) {
    return ['--headless'];
  }
  return viewport === null ? [] : ['--resolution', `${String(viewport.width)}x${String(viewport.height)}`];
}

/** A test run whose command line and files are made. */
export interface TestPrepared extends TestScanned {
  ours: string;
  ignored: string[];
  declaredUnder: ReturnType<ProjectScripts['suitesUnder']>;
  userData: string;
  engineLog: string;
  expectedFile: string;
  windowSaid: { windowed?: boolean; windowNote?: string };
  cmdArgs: string[];
  timeoutMs: number;
  helperFiles: HelperFiles;
}

/**
 * Progress for a test run, read off [param log] as it fills: a notification each time a suite
 * finishes, and one at least every twenty seconds while none does, so a client with an idle
 * limit sees a live call through a long suite. Claude Code ends a call that says nothing for
 * thirty minutes, and the SDK's own default is a minute. The number sent is the seconds the run
 * has taken, which only goes up as the protocol asks. The counts are in the message.
 */
function reportTestProgress(log: GameLog, tally: TestRunTally): NodeJS.Timeout | undefined {
  const progress = callProgress();
  if (progress === undefined) {
    return undefined;
  }
  const began = Date.now();
  let read = 0;
  let lastSent = began;
  const ticker = setInterval(() => {
    const looked = progressRead(log, tally, read);
    const { suites, finishedOne } = looked;
    read = looked.read;
    const now = Date.now();
    if (!finishedOne && now - lastSent < heartbeatMs()) {
      return;
    }
    lastSent = now;
    // Whole seconds, from ticks at least a second apart, so each is more than the last.
    progress(Math.floor((now - began) / 1000), testProgressMessage(suites, now - began));
  }, 1000);
  ticker.unref();
  return ticker;
}

/**
 * project_test: gdUnit4's command line runner, driven the way its own runtest script does
 * and read through the JUnit report it writes rather than its console. The class list is
 * rebuilt first because the runner is itself a set of class_names the engine has to resolve,
 * and so is any suite written since the editor last scanned.
 *
 * With the answer goes what the run before it in this project had finished when its client cut
 * it off, taken only by a call that is still being waited on: one that is not would take what
 * it had itself just kept, and hand it to nobody.
 */
export async function handleRunTests(server: GodotServer, given: OperationParams): Promise<ToolResponse> {
  const project = checkedProject(server, given);
  if (!project.ok) {
    return project.response;
  }
  const split = casesOutOfPath(project.value.path, given['path'], given['tests']);
  if (!split.ok) {
    return server.createErrorResponse(split.reason);
  }
  const args: OperationParams =
    split.path === given['path'] ? given : { ...given, path: split.path, tests: split.tests };
  const ran = await runInEngines(server, args);
  if (callSignal()?.aborted === true) {
    return ran;
  }
  const paths = testPathsIn(project.value.path, args['path']);
  const unminted = paths.ok ? withoutUidUnder(scriptsWithoutUid(project.value.path), paths.value) : [];
  const answer = unminted.length === 0 ? ran : withUidsMissing(ran, unminted);
  const previous = takeCutTestRun(project.value.path);
  return previous === null ? answer : withPreviousCut(answer, previous);
}

/**
 * A run of a named set that mixes suites needing a window with suites that do not, in the two
 * engines gdharness test gives them, answered as one run. A suite measuring the display server or
 * its frames reads a different engine once a window is there. Any other run is one engine.
 */
async function runInEngines(server: GodotServer, args: OperationParams): Promise<ToolResponse> {
  const plan = enginesOfTheTestRun(server, args);
  if (plan === null) {
    return await runTests(server, args);
  }
  return await runEngines(
    plan,
    args,
    engineRunnerOf(async (given) => await runTests(server, given)),
  );
}

/**
 * The arguments of the two engines a run is cut into, or null when it is one: a path list with
 * suites needing a window and suites not needing one, on a machine with a display, that
 * the checks of a single run have nothing to refuse.
 */
function enginesOfTheTestRun(server: GodotServer, args: OperationParams): TestEnginePlan | null {
  const project = checkedProject(server, args);
  const paths = project.ok ? testPathsIn(project.value.path, args['path']) : null;
  if (!project.ok || paths === null || !paths.ok) {
    return null;
  }
  if (resolveHeadless(undefined, { platform: process.platform, variables: process.env })) {
    return null;
  }
  return enginesOfTestRun(project.value.path, paths.value, args);
}

async function runTests(server: GodotServer, args: OperationParams): Promise<ToolResponse> {
  const project = checkedProject(server, args);
  if (!project.ok) {
    return project.response;
  }
  const paths = testPathsIn(project.value.path, args['path']);
  if (!paths.ok) {
    return server.createErrorResponse(paths.reason, PATH_SOLUTIONS);
  }
  // For a setup that runs whole suites some other way and wants its callers to name suite files.
  const folders = paths.value.filter((path) => !path.endsWith('.gd'));
  if (folders.length > 0 && envValue('GDHARNESS_SUITE_FILES_ONLY') !== undefined) {
    const suites = suiteFilesUnder(project.value.path, folders);
    const shown = suites.slice(0, SUITES_NAMED);
    const more = suites.length - shown.length;
    const next =
      suites.length === 0
        ? `${folders.length === 1 ? 'It holds' : 'They hold'} no suite file.`
        : `Name one of the suite files there: ${shown.join(', ')}${more > 0 ? ` and ${more} more` : ''}.`;
    return server.createErrorResponse(
      `Refused a run of ${folders.join(' and ')}: GDHARNESS_SUITE_FILES_ONLY is set, so only named suite files run. ${next}`,
    );
  }
  return await testFlagsAndPaths(server, { args, project, paths: paths.value });
}

/** A test run's engine flags and the paths it was given, checked for what is there and what can run. */
async function testFlagsAndPaths(server: GodotServer, base: TestBase): Promise<ToolResponse> {
  const { args, project, paths } = base;
  // Before any engine starts, the class rebuild's included: a refused flag costs nothing.
  const flags = engineArguments(server, args, {
    projectPath: project.value.path,
    headless: true,
    judged: true,
  });
  if (!flags.ok) {
    return flags.response;
  }
  // An entry not there is left out of the run rather than handed to gdUnit4, which runs the rest
  // and then sums the whole run up as having found nothing. Left out, and not the reason to run
  // nothing: a set of suites named from memory met one wrong name four times in a day, and each
  // time the rest waited a round trip for it. Named in the answer, and never a pass, since a run
  // of fewer suites than were asked for is not the run asked for.
  const missing = paths.filter((path) => !existsSync(join(project.value.path, path.slice('res://'.length))));
  // gdUnit4 searches a directory it is handed itself, into the folders the project keeps out of
  // every search, so a directory holding one is handed as the suites gdharness test finds in it.
  const scripts = new ProjectScripts(project.value.path);
  const present = paths.filter((path) => !missing.includes(path));
  const asked = scripts.searchedAsTold(present);
  const unusable = gdUnit4Unusable(project.value.path);
  // With nothing missing, an empty list is a directory whose suites all sit in folders the project
  // keeps out of the search, which the refusal below names.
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

/** What a test run answers when every path it was given is missing, beside the runner if that is missing too. */
function nothingToTestAnswer(
  projectPath: string,
  missing: readonly string[],
  unusable: ReturnType<typeof gdUnit4Unusable>,
): ToolResponse {
  const verdict = `nothing at ${missing.join(' and ')}`;
  // Both, when both: a project with neither tests nor gdUnit4 was told only about the folder,
  // and the caller who wrote tests into it next would have been refused again for the runner.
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

/** A test run's paths checked for suites: the scripts that are no suite, and the folders with none. */
async function testSuiteChecks(server: GodotServer, run: TestFlags): Promise<ToolResponse> {
  const { scripts, present } = run;
  // gdUnit4 says nothing of a script that declares cases and is no suite, so a suite whose extends
  // named the wrong class passed with none of its cases run. Named in the answer, and never a pass.
  const uncollected = scripts.uncollectedUnder(present);
  // A directory with no suite in it started an engine for gdUnit4 to print that it found none, and
  // the answer carried that engine's command line and console beside exit code 0.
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

/** A test run's cases chosen, the window the suites need found and the engine and class cache made ready. */
async function testSelected(server: GodotServer, run: TestCollected): Promise<ToolResponse> {
  const { args, project, scripts, asked, uncollected } = run;
  const selection = selectTests(project.value.path, asked, args['tests']);
  if (!selection.ok) {
    return server.createErrorResponse(selection.reason);
  }
  // A run of cases asked for by name is not the run of the whole path, and a case asked for in a
  // script that is no suite comes back under testsNotRun.
  const notSuites = selection.value === null ? uncollectedSaid(uncollected) : [];
  // As gdharness test deals them, so a suite passing there is not failed here for running without
  // the window it was given there: a scene that sets itself up only off the headless display
  // server answered six errors pointing at the game. A suite left out whole by ignore is not run.
  const leftOut = new Set(readStringArray(args, 'ignore') ?? []);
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

/** A test run's class cache rebuilt and its imports brought up to date, before the engine starts. */
async function testRebuilt(server: GodotServer, run: TestEngine): Promise<ToolResponse> {
  const { project } = run;
  // The rebuild waits out the editor's scan before it runs, so what it waited is what this run
  // waited, and the engine below starts on the cache the rebuild left.
  const began = Date.now();
  const classes = await rebuildClassCache(server, project.value.path);
  if (!classes.ok) {
    return headlessOutcomeAnswer(server, classes);
  }
  // After the rebuild, so classes still says what the files declared that the cache lacked,
  // whatever the import writes into the cache after it.
  const rebuildWaited = scanWaitIn(classes.payload);
  const rebuiltAt = Date.now();
  const importWaited = scanWaitAnswer(
    await afterTheImport(
      server,
      project.value.path,
      { waitedMs: 0, stillScanning: false },
      await importWhatChanged(server, project.value.path),
    ),
  );
  const importedAt = Date.now();
  const waitedMs = (rebuildWaited.waitedForEditorScanMs ?? 0) + (importWaited.waitedForEditorScanMs ?? 0);
  const scanNote = importWaited.scanNote ?? rebuildWaited.scanNote;
  const scanned = {
    ...importWaited,
    ...(waitedMs > 0 ? { waitedForEditorScanMs: waitedMs } : {}),
    ...(scanNote === undefined ? {} : { scanNote }),
  };

  return await testPrepared(server, { ...run, began, classes, rebuiltAt, importedAt, scanned });
}

/** A test run's files and engine command line made, with the report directory under a name of its own. */
async function testPrepared(server: GodotServer, plan: TestScanned): Promise<ToolResponse> {
  const {
    args,
    project,
    flags,
    scripts,
    asked,
    selection,
    leftOut,
    needs,
    needing,
    accessible,
    windowed,
    engine,
  } = plan;
  // Under a name of this run's own. The directory is a path in the project rather than in this
  // process, so a second run against the same project wrote its report_1 beside the first's,
  // and the reading below takes the highest-numbered one it finds: whichever run finished first
  // read the other's results as its own and then removed the lot, leaving the run still going
  // with nothing to report. A project is allowed more than one thing happening to it at once.
  const ours = `gdharness-reports/${randomUUID()}`;
  const reports = `res://.godot/${ours}`;
  const ignored = readStringArray(args, 'ignore') ?? [];
  const declaredUnder = ignored.length === 0 ? [] : suitesUnderPaths(scripts, asked);
  // The engine's application data directory, beside the folder user:// is made in, so the
  // lists are not among what a suite finds there.
  const userData = scratchDirectory('tests');
  const suitesFile = join(userData, 'suites.txt');
  const skippingFile = join(userData, 'skipping.txt');
  // Both of the engine's streams in the order printed, which two pipes do not keep: an error is
  // judged as the case's that was running when it was printed, read as gdharness test reads it.
  const engineLog = join(userData, 'engine.log');
  const expectedFile = join(userData, 'expected.json');
  writeFileSync(suitesFile, `${(selection.value?.suites ?? asked).join('\n')}\n`);
  writeFileSync(
    skippingFile,
    `${[...ignoredForTheRunner(ignored, declaredUnder), ...(selection.value?.ignore ?? [])].join('\n')}\n`,
  );
  const viewport = windowed ? viewportOf(project.value.path) : null;
  const sharing = needs.headless.filter((path) => !leftOut.has(basename(path, '.gd')));
  const windowSaid =
    needing.length === 0
      ? {}
      : { windowed, windowNote: windowNoteFor(needing, windowed ? sharing : null, accessible) };
  const cmdArgs = [
    // The engine as gdharness test starts it: windowed at the project's viewport size, and
    // either way with no sound, since a suite can read the driver off the command line.
    ...displayArguments(windowed, viewport),
    '--audio-driver',
    'Dummy',
    ...(windowed && accessible.length > 0 ? ['--accessibility', 'always'] : []),
    '--path',
    project.value.path,
    // Before the script, where the engine reads its own options rather than handing them on.
    ...flags.value,
    '--log-file',
    engineLog,
    '-s',
    testRunState(server).listedRunner,
    ...(windowed ? [] : ['--ignoreHeadlessMode']),
    ...(readBoolean(args, 'failFast') === true ? [] : ['-c']),
    '-rd',
    reports,
    '-rc',
    '1',
    '--',
    // The engine keeps --accessibility to itself, so the runner is told to ask for the tree.
    ...(windowed && accessible.length > 0 ? ['--ask-for-the-tree'] : []),
    '--suites-in',
    suitesFile,
    '--skipping-in',
    skippingFile,
    '--html-report-off',
    '--expected-out',
    expectedFile,
  ];
  const timeoutMs = readPositiveNumber(args, 'timeoutMs') ?? TEST_TIMEOUT_MS;
  server.logDebug(`Running tests: ${engine.value} ${cmdArgs.join(' ')}`);
  const helperFiles: HelperFiles = {
    spec: join(userData, 'spec'),
    pid: join(userData, 'pid'),
    error: join(userData, 'error'),
    stop: join(userData, 'stop'),
    step: join(userData, 'step'),
    exit: join(userData, 'exit'),
  };
  return await testRunning(server, {
    ...plan,
    ours,
    ignored,
    declaredUnder,
    userData,
    engineLog,
    expectedFile,
    windowSaid,
    cmdArgs,
    timeoutMs,
    helperFiles,
  });
}

/** A test run's engine started and watched until it ends, is cut off or is stopped for an autoload. */
async function testRunning(server: GodotServer, prepared: TestPrepared): Promise<ToolResponse> {
  const { project, needing, windowed, ours, userData, helperFiles } = prepared;
  const onDesktop = windowed && process.platform === 'win32';
  // As gdharness test does: a drawing run starts with the shaders the last run on this engine
  // build compiled, and leaves its own for the next. Neither throws: a fault is a cold start.
  const seeded = await seedPipelineCache(userData, project.value.path, prepared.engine.value);
  const autoloaded = scriptsAutoloaded(project.value.path);
  // An engine that died as it started never reached the project, so the run is started again.
  // Every start keeps against the one seed: a start that died wrote nothing over it.
  const attempt = await startedUntilItRuns(
    () => testEngineRan(server, prepared, onDesktop, autoloaded, seeded),
    callSignal(),
    (one) => !one.timedOut && one.stopped.for === null && diedAtStartOf(one.run),
  );
  const { run, tally, timedOut, capped, silentForMs, saidAnything, stopped } = attempt;
  // The helper's own failure reaches only its file, and the exit it leaves says nothing.
  // Or its pid never came, which is a helper that hung until the run's limit ended it.
  const helperFailed = onDesktop
    ? (helperFailure(helperFiles.error) ??
      (existsSync(helperFiles.pid) ? null : `it never started, and ${helperStep(helperFiles.step)}`))
    : null;
  if (helperFailed !== null) {
    discard(join(project.value.path, '.godot', ...ours.split('/')), userData);
    return server.createErrorResponse(
      `No tests ran: ${named(needing)} ${needing.length === 1 ? 'needs' : 'need'} a window, and the engine could not be started on a desktop of its own: ${helperFailed}`,
    );
  }
  const onABox = onDesktop ? desktopBoxEnding(run.log.all) : null;
  if (onABox !== null) {
    discard(join(project.value.path, '.godot', ...ours.split('/')), userData);
    return server.createErrorResponse(`The tests did not finish: ${onABox}`);
  }
  return await testRead(server, {
    ...prepared,
    run,
    tally,
    timedOut,
    capped,
    silentForMs,
    saidAnything,
    autoloaded,
    stopped,
  });
}

/** One start of a test run's engine, watched until it ends, is cut off or is stopped for an autoload. */
async function testEngineRan(
  server: GodotServer,
  prepared: TestPrepared,
  onDesktop: boolean,
  autoloaded: ReturnType<typeof scriptsAutoloaded>,
  seeded: SeededFiles,
): Promise<{
  readonly run: SpawnedTest;
  readonly tally: TestRunTally;
  readonly timedOut: boolean;
  readonly capped: string | null;
  readonly silentForMs: number;
  readonly saidAnything: boolean;
  readonly stopped: { for: { name: string; path: string } | null };
  readonly crashedStarts?: number;
}> {
  const { args, flags, project, engine, cmdArgs, timeoutMs, userData, helperFiles, engineLog } = prepared;
  // Every reading the answer takes from the piped streams is taken as the log lets each entry go,
  // so a run's memory does not grow with what it prints.
  const tally = new TestRunTally({
    autoloaded,
    verbose: flags.value.includes('--verbose'),
    echo: readNonEmptyString(args, 'printed'),
    shown: aboveTheRunner,
    uncaught: (entry, byScript) => byScript && !entry.detail.some((line) => line.includes(ERROR_ASSERT)),
  });
  const log = new GameLog({
    most: ENTRIES_HELD,
    retired: (entry, byScript) => {
      tally.take(entry, byScript);
    },
  });
  // On a desktop of its own on Windows, where its window neither shows nor takes the keyboard.
  // Elsewhere it uses the display there is.
  const run = await spawnGame(
    server,
    engine.value,
    cmdArgs,
    userDataIn(userData),
    onDesktop ? { directory: project.value.path, files: helperFiles } : undefined,
    log,
  );
  // Once the engine has gone, whatever way it ended, and before the read below removes the folder.
  const keep = async (): Promise<void> => {
    await keepPipelineCache(userData, project.value.path, engine.value, undefined, seeded);
  };
  const keeping = run.settled.then(keep, keep);
  // A suite printing past what a log may hold ends the engine, as a share doing so ends gdharness
  // test's. Each suite is judged on the log and on the console, the console's errors counted with
  // its other lines, from where the suite began to where the next one does.
  const limit = logLimitBytes();
  const logCuts = new SuiteCuts(limit);
  const consoleCuts = new SuiteCuts(limit);
  const capped: { why: string | null } = { why: null };
  const capPast = (cuts: SuiteCuts): boolean => {
    if (capped.why === null && cuts.past !== null) {
      capped.why = pastTheLogLimit(cuts.past.suite, limit);
      run.stop();
    }
    return capped.why !== null;
  };
  // When it last said anything, on either stream, which is what tells a run the limit cut off
  // mid-stride from one that had stopped.
  let lastSaid = Date.now();
  let saidAnything = false;
  run.process.stdout?.on('data', (data: Buffer) => {
    consoleCuts.take(data);
    capPast(consoleCuts);
    lastSaid = Date.now();
    saidAnything = true;
  });
  run.process.stderr?.on('data', (data: Buffer) => {
    consoleCuts.add(data.length);
    capPast(consoleCuts);
    lastSaid = Date.now();
    saidAnything = true;
  });
  const reporting = reportTestProgress(run.log, tally);
  let silentForMs = 0;
  const stopped: { for: { name: string; path: string } | null } = { for: null };
  const timedOut = await new Promise<boolean>((resolve) => {
    let read = 0;
    const watching = setInterval(() => {
      const fresh = run.log.heldFrom(read);
      for (const entry of fresh.entries) {
        stopped.for ??= autoloadNotCompiled(entry, autoloaded);
      }
      read = fresh.next;
      // What the log let go before this look was read by the tally.
      stopped.for ??= tally.notCompiled;
      if (stopped.for !== null) {
        clearInterval(watching);
        run.stop();
      } else {
        logCuts.takeFrom(engineLog);
        if (capPast(logCuts)) {
          clearInterval(watching);
        }
      }
    }, 100);
    const timer = setTimeout(() => {
      clearInterval(watching);
      silentForMs = Date.now() - lastSaid;
      run.stop();
      resolve(true);
    }, timeoutMs);
    const ended = (): void => {
      clearInterval(watching);
      clearTimeout(timer);
      resolve(false);
    };
    whenEnded(run, ended);
  });
  clearInterval(reporting);
  if (timedOut || stopped.for !== null || capped.why !== null) {
    await untilStoppedEngineGone(run);
  }
  await run.settled;
  await keeping;
  run.log.handOverHeld();
  return {
    run,
    tally,
    timedOut,
    capped: capped.why,
    silentForMs,
    saidAnything,
    stopped,
  };
}

/** A test run's report, engine log and console read once the engine has ended. */
async function testRead(server: GodotServer, ran: TestRan): Promise<ToolResponse> {
  const { project, began, rebuiltAt, importedAt, tally, stopped, ours, userData, engineLog, expectedFile } =
    ran;
  const endedAt = Date.now();
  const tookMs = endedAt - began;
  // A run on a quiet project took nine minutes once, with no import and two seconds of suites, and
  // nothing in the answer said which step the time went to.
  const declaredErrors = readExpected(expectedFile);
  // Read again once the run is over, so a run that ended between two looks answers as one that
  // was stopped: whether it got through its suites first is a race, and what they said about
  // code that did not compile is not an answer either way.
  const notCompiled = stopped.for ?? tally.notCompiled;

  const reportsDir = join(project.value.path, '.godot', ...ours.split('/'));
  let report: TestReport | null = null;
  let reportProblem: string | null = null;
  let casePrinted: LogRead;
  try {
    try {
      const written =
        existsSync(reportsDir) && notCompiled === null
          ? readdirSync(reportsDir)
              .filter((name) => name.startsWith('report_'))
              .toSorted((a, b) => Number(a.slice('report_'.length)) - Number(b.slice('report_'.length)))
          : [];
      const newest = written.at(-1);
      if (newest !== undefined) {
        report = parseJUnit(readFileSync(join(reportsDir, newest, 'results.xml'), 'utf8'));
      }
    } catch (error) {
      reportProblem = errorMessage(error);
    }
    // Read after the report, which holds every case's outcome, and before the folder the log is in
    // is discarded.
    casePrinted = readEngineLog(
      engineLog,
      tally.nested,
      declaredErrors,
      undefined,
      report === null ? undefined : [report],
    );
  } finally {
    // The user folder goes with the answer, once it is known whether the run passed.
    discard(reportsDir);
    // The directory the runs share goes with the last report in it, so a project that has
    // been tested is left as it was found. A run still writing beside this one keeps it full,
    // and a removal that fails for that reason is the answer wanted.
    try {
      rmdirSync(dirname(reportsDir));
    } catch {
      // Not empty, or already gone: either way it is not this run's to take.
    }
  }

  const { started } = casePrinted;
  const tookMsBy = {
    classes: rebuiltAt - began,
    import: importedAt - rebuiltAt,
    engine: endedAt - importedAt,
    // Parts of engine: what it spent before its first suite, the suites' compile included, which
    // gdUnit4's case and suite times leave out.
    ...(started === null
      ? {}
      : {
          engineStart: Math.round(started.seconds * 1000),
          engineCompile: Math.round(started.compiledSeconds * 1000),
        }),
  };

  const answered = await testJudged(server, {
    ...ran,
    tookMs,
    tookMsBy,
    casePrinted,
    notCompiled,
    report,
    reportProblem,
  });
  return withoutPassedLog(answered, userData, engineLog);
}
