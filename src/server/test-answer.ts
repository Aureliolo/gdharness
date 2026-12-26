import { copyFileSync, existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { withAddonClassesCounted } from '../addon-counts.js';
import { answerJson, type ToolResponse } from '../answer-json.js';
import type { autoloadNotCompiled } from '../autoload-failure.js';
import { callSignal } from '../call-signal.js';
import { cachedClasses } from '../class-cache.js';
import { declaredClasses } from '../class-declarations.js';
import { keepCutTestRun } from '../cut-test-run.js';
import type { ScriptError } from '../gdunit-console.js';
import { SAVES_NOT_MOVED_NOTE, savesStayPut } from '../launch.js';
import { isRecord } from '../records.js';
import { settingKeys } from '../resources.js';
import { discard, scratchDirectory } from '../scratch.js';
import { checkWithEngine, originsOf, unresolvedClassIn } from '../script-origins.js';
import type { GodotServer } from '../server.js';
import { nonEmpty } from './notes.js';
import { howItExited } from './run-facts.js';
import {
  failedVerdict,
  finishedBeforeTheEnd,
  repeatingScriptError,
  timedOutVerdict,
} from './test-endings.js';
import { printedCapped } from './test-report-answer.js';
import { testReported } from './test-reported.js';
import { autoloadNotCompiledNote, foldedScriptErrors, scriptErrorsNote } from './test-script-errors.js';
import type { SpawnedTest, TestJudged, TestReadOut, TestWorded } from './test-stages.js';

function gdUnitFailsOnScriptErrors(projectPath: string): boolean {
  try {
    return (
      settingKeys(readFileSync(join(projectPath, 'project.godot'), 'utf8')).get(
        'gdunit4/report/godot/script_error',
      ) !== false
    );
  } catch {
    return true;
  }
}

function ranAsOf(facts: {
  notCompiled: ReturnType<typeof autoloadNotCompiled>;
  capped: string | null;
  cutShort: ReturnType<typeof timedOutVerdict> | null;
  nothingRan: string | null | undefined;
  brokenScripts: number;
  uncaught: number;
  exitCode: SpawnedTest['exitCode'];
  verdicts: Readonly<Record<number, string>>;
  run: SpawnedTest;
}): string {
  const { notCompiled, cutShort, nothingRan, brokenScripts, uncaught, exitCode, verdicts, run } = facts;
  if (notCompiled !== null) {
    return `the autoload ${notCompiled.name} (${notCompiled.path}) did not compile, so no result counts`;
  }
  if (facts.capped !== null) {
    return facts.capped;
  }
  if (cutShort !== null) {
    return cutShort.verdict;
  }
  return (
    nothingRan ??
    (brokenScripts > 0
      ? `script errors in ${brokenScripts === 1 ? 'one script' : `${brokenScripts} scripts`}, so no suite ran`
      : undefined) ??
    (uncaught > 0
      ? `${uncaught === 1 ? 'one script error' : `${uncaught} script errors`} that failed no case`
      : undefined) ??
    (run.neverStarted === true ? 'the engine could not be started' : undefined) ??
    (exitCode === null ? undefined : verdicts[exitCode]) ??
    howItExited(run)
  );
}

function noReportWhy(facts: {
  notCompiled: ReturnType<typeof autoloadNotCompiled>;
  scriptErrors: ScriptError[];
  stoppedFor: boolean;
  nothingRan: string | null | undefined;
  printedErrors: ScriptError[];
  declaring: Awaited<ReturnType<typeof originsOf>>;
  reportProblem: string | null;
  ranAs: string;
  finished: number;
  failing: number;
  running: string | null;
}): string {
  const { notCompiled, scriptErrors, nothingRan, reportProblem, ranAs } = facts;
  if (notCompiled !== null) {
    return autoloadNotCompiledNote(notCompiled, foldedScriptErrors(scriptErrors), facts.stoppedFor);
  }
  if (nothingRan !== null) {
    return `No tests ran: ${ranAs}.`;
  }
  if (scriptErrors.length > 0) {
    return scriptErrorsNote(facts.printedErrors, facts.declaring);
  }
  if (reportProblem !== null) {
    return `The test run's report could not be read (${reportProblem}). The engine's own verdict was ${ranAs}.`;
  }
  return `The test run wrote no report (${ranAs}).${finishedBeforeTheEnd(facts.finished, facts.failing, facts.running)}`;
}

export function withoutPassedLog(answered: ToolResponse, userData: string, engineLog: string): ToolResponse {
  const texts = answered.content.filter((part) => part.type === 'text');
  const shown = texts.at(-1);
  let payload: Record<string, unknown> | null = null;
  try {
    const parsed: unknown = shown === undefined ? null : JSON.parse(shown.text);
    payload = isRecord(parsed) ? parsed : null;
  } catch {
    // Nothing to name the log in.
  }
  if (shown === undefined || payload === null || payload['passed'] === true || !existsSync(engineLog)) {
    discard(userData);
    return answered;
  }
  const kept = scratchDirectory('tests');
  const keptLog = join(kept, 'engine.log');
  try {
    copyFileSync(engineLog, keptLog);
  } catch {
    discard(userData, kept);
    return answered;
  }
  discard(userData);
  shown.text = answerJson({ ...payload, engineLog: keptLog });
  return answered;
}

async function declaringOrigins(
  printedErrors: readonly ScriptError[],
  projectPath: string,
  engine: string,
): Promise<Awaited<ReturnType<typeof originsOf>>> {
  if (!printedErrors.some((error) => unresolvedClassIn(error.message) !== null)) {
    return { origins: [], unconfirmed: [] };
  }
  return await originsOf(printedErrors, declaredClasses(projectPath), checkWithEngine(engine, projectPath));
}

function cutShortBy(read: TestReadOut): { readonly verdict: string; readonly hung: boolean } | null {
  const { tally, timedOut, timeoutMs, silentForMs, saidAnything } = read;
  return timedOut
    ? timedOutVerdict(timeoutMs, silentForMs, repeatingScriptError(tally.repeats), saidAnything)
    : null;
}

export async function testJudged(server: GodotServer, read: TestReadOut): Promise<ToolResponse> {
  const { run, asked, timedOut, capped, engine, project, notCompiled, report, tally } = read;
  const cutOff = timedOut || capped !== null;
  const engineEntries = tally.engine.result();
  const verdicts: Readonly<Record<number, string>> = {
    0: 'passed',
    100: failedVerdict(report),
    101: 'warnings: orphan nodes',
    103: 'headless not supported by this gdUnit4',
    104: 'Godot version not supported by this gdUnit4',
    105: 'script errors',
  };
  const exitCode = run.neverStarted === true ? null : run.exitCode;
  const uncaught =
    report !== null && exitCode === 0 && !cutOff && gdUnitFailsOnScriptErrors(project.value.path)
      ? tally.uncaught
      : null;
  // gdUnit4 leaves the exit code at zero for a run that found nothing.
  const endedEarly = cutOff;
  const nothingRan = endedEarly || notCompiled !== null ? null : tally.noReport.result()(asked.join(' and '));
  const cutShort = notCompiled === null ? cutShortBy(read) : null;
  const hung = cutShort?.hung ?? false;
  const printedErrors =
    notCompiled !== null
      ? tally.compileErrors
      : cutOff || exitCode !== 105
        ? []
        : (tally.discovery.result()?.errors ?? []);
  const declaring = await declaringOrigins(printedErrors, project.value.path, engine.value);
  const scriptErrors: ScriptError[] = [...declaring.origins, ...printedErrors];
  const ranAs = ranAsOf({
    notCompiled,
    capped,
    cutShort,
    nothingRan,
    brokenScripts: new Set(scriptErrors.map((error) => error.path)).size,
    uncaught: uncaught?.count ?? 0,
    exitCode,
    verdicts,
    run,
  });
  return testVerdict(server, {
    ...read,
    engineEntries,
    exitCode,
    uncaught,
    nothingRan,
    hung,
    printedErrors,
    declaring,
    scriptErrors,
    ranAs,
  });
}

function testVerdict(server: GodotServer, judged: TestJudged): ToolResponse {
  const { project, asked, missing, tally, nothingRan, ranAs } = judged;
  const nothingAt = missing.join(' and ');
  const verdict =
    missing.length === 0
      ? ranAs
      : ranAs === 'passed'
        ? `nothing at ${nothingAt}`
        : `${ranAs}, with nothing at ${nothingAt}`;
  const missingNote =
    missing.length === 0
      ? undefined
      : `Nothing at ${nothingAt}, so ${missing.length === 1 ? 'it was' : 'they were'} left out and only ${asked.join(', ')} ran. A run of fewer paths than were asked for is not called a pass.${elsewhereIn(project.value.path, missing[0] ?? '')}`;
  const savesNote = savesStayPut() && nothingRan === null ? SAVES_NOT_MOVED_NOTE : undefined;
  const echoed = tally.echoed?.result();
  const printedLines =
    echoed === undefined
      ? {}
      : {
          printed: echoed.entries.map((entry) => entry.text),
          ...(echoed.omitted > 0 ? { printedOmitted: echoed.omitted } : {}),
        };

  return testWithoutReport(server, { ...judged, verdict, missingNote, savesNote, printedLines });
}

function testWithoutReport(server: GodotServer, worded: TestWorded): ToolResponse {
  const {
    project,
    asked,
    missing,
    run,
    cmdArgs,
    classes,
    scanned,
    windowSaid,
    report,
    notCompiled,
    stopped,
    declaring,
    exitCode,
    hung,
    missingNote,
    nothingRan,
    printedErrors,
    printedLines,
    ranAs,
    reportProblem,
    savesNote,
    scriptErrors,
    silentForMs,
    tally,
    timedOut,
    tookMs,
    tookMsBy,
    verdict,
  } = worded;
  if (report === null) {
    const { finished, running } = tally.suites.result();
    const entries = tally.entriesWithout(scriptErrors, 60);
    const failing = finished.filter((suite) => suite.errors + suite.failures > 0);
    const atTheEnd = {
      ...nonEmpty({
        suitesFinished: finished.map((suite) => suite.path),
        suitesFailing: failing.map(({ path, errors, failures, failed }) => ({
          path,
          errors,
          failures,
          failed,
        })),
      }),
      ...(running === null ? {} : { suiteRunning: running }),
    };
    const why = noReportWhy({
      notCompiled,
      scriptErrors,
      stoppedFor: stopped.for !== null,
      nothingRan,
      printedErrors,
      declaring,
      reportProblem,
      ranAs,
      finished: finished.length,
      failing: failing.length,
      running,
    });
    const note = missingNote === undefined ? why : `${why} ${missingNote}`;
    if (callSignal()?.aborted === true) {
      keepCutTestRun(project.value.path, { cutAt: new Date().toISOString(), paths: asked, ...atTheEnd });
    }
    return {
      content: [
        { type: 'text', text: note },
        {
          type: 'text',
          text: JSON.stringify(
            {
              passed: false,
              verdict,
              tests: 0,
              tookMs,
              tookMsBy,
              exitCode,
              exitSignal: run.exitSignal ?? undefined,
              hung,
              ...(timedOut ? { timedOut, silentForMs } : {}),
              ...(missing.length > 0 ? { missing } : {}),
              ...nonEmpty(foldedScriptErrors(scriptErrors)),
              ...atTheEnd,
              arguments: cmdArgs,
              entries,
              ...printedLines,
              ...printedCapped(tally),
              savesNote,
              ...scanned,
              ...windowSaid,
              classes: withAddonClassesCounted(
                classes.payload,
                cachedClasses(project.value.path) ?? new Map(),
              ),
            },
            null,
            2,
          ),
        },
      ],
      isError: true,
    };
  }

  return testReported(server, { ...worded, report });
}

export function elsewhereIn(projectPath: string, asked: string): string {
  const wanted = asked.replace(/^res:\/\//, '').replace(/\/+$/, '');
  if (wanted === '' || existsSync(join(projectPath, wanted))) {
    return '';
  }
  const root = (wanted.split('/')[0] ?? '').toLowerCase();
  let near: string[];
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
