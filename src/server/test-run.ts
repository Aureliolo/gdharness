import { answerJson, type ToolResponse } from '../answer-json.js';
import { callSignal, limitSlotWaits } from '../call-signal.js';
import { type CutTestRun, cutTestRunNote, takeCutTestRun } from '../cut-test-run.js';
import { envValue, resolveHeadless } from '../launch.js';
import { scriptsWithoutUid } from '../project-scan.js';
import { isRecord } from '../records.js';
import type { GodotServer } from '../server.js';
import { shippedListedRunner, testRunnerOf } from '../setup.js';
import { casesOutOfPath, suiteFilesUnder } from '../test-selection.js';
import { type OperationParams, readPositiveNumber } from '../tool-args.js';
import { checkedProject } from './project-checks.js';
import { PATH_SOLUTIONS } from './refusals.js';
import { testFlagsAndPaths } from './test-checks.js';
import { TEST_TIMEOUT_MS } from './test-endings.js';
import { engineRunnerOf, enginesOfTestRun, runEngines, type TestEnginePlan } from './test-halves.js';
import { testPathsIn } from './test-paths.js';

export class TestRunState {
  readonly listedRunner = shippedListedRunner();
}

const SUITES_NAMED = 20;

export function withoutUidUnder(unminted: readonly string[], paths: readonly string[]): string[] {
  return unminted
    .map((script) => `res://${script}`)
    .filter((script) =>
      paths.some((path) => script === path || script.startsWith(path.endsWith('/') ? path : `${path}/`)),
    );
}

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
    // Left as it is.
  }
  return { ...answer, content };
}

export function withPreviousCut(answer: ToolResponse, previous: CutTestRun): ToolResponse {
  const content = answer.content.map((part) => ({ ...part }));
  const last = content.at(-1);
  let json: Record<string, unknown> | null = null;
  try {
    const parsed: unknown = JSON.parse(last?.text ?? '');
    json = isRecord(parsed) ? { ...parsed } : null;
  } catch {
    // The sentence alone.
  }
  if (last !== undefined && json !== null) {
    last.text = answerJson({ ...json, previousRunCut: previous });
  }
  const note = cutTestRunNote(previous);
  const first = content[0];
  if (first === undefined || (first === last && json !== null) || typeof first.text !== 'string') {
    content.unshift({ type: 'text', text: note });
  } else {
    first.text = `${first.text} ${note}`;
  }
  return { ...answer, content };
}

export async function handleRunTests(server: GodotServer, given: OperationParams): Promise<ToolResponse> {
  limitSlotWaits(readPositiveNumber(given, 'timeoutMs') ?? TEST_TIMEOUT_MS, 'timeoutMs');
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

function enginesOfTheTestRun(server: GodotServer, args: OperationParams): TestEnginePlan | null {
  const project = checkedProject(server, args);
  const paths = project.ok ? testPathsIn(project.value.path, args['path']) : null;
  if (!project.ok || !paths?.ok) {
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
  const folders = paths.value.filter((path) => !path.endsWith('.gd'));
  if (folders.length > 0 && envValue('GDHARNESS_SUITE_FILES_ONLY') !== undefined) {
    const suites = suiteFilesUnder(
      project.value.path,
      folders,
      testRunnerOf(project.value.path, args['runner']),
    );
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
