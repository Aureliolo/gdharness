import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { ToolResponse } from '../answer-json.js';
import type { HelperFiles } from '../helper-files.js';
import { ignoredForTheRunner } from '../ignored-tests.js';
import type { ProjectScripts } from '../project-scripts.js';
import { viewportOf } from '../project-settings.js';
import { scratchDirectory } from '../scratch.js';
import type { GodotServer } from '../server.js';
import {
  type OperationParams,
  readBoolean,
  readNumber,
  readPositiveNumber,
  readString,
  readStringArray,
} from '../tool-args.js';
import { headlessOutcomeAnswer } from './headless-ops.js';
import { afterTheImport, importWhatChanged } from './import-scan.js';
import { rebuildClassCache } from './reload.js';
import { scanWaitAnswer } from './scan-wait.js';
import { TEST_TIMEOUT_MS } from './test-endings.js';
import { testRunning } from './test-engine.js';
import { gutArguments } from './test-gut.js';
import { testPathsIn } from './test-paths.js';
import { scriptsThatDoNotLoad } from './test-preflight.js';
import type { TestEngine, TestScanned } from './test-stages.js';
import { displayArguments, windowNoteFor } from './test-window.js';

function scanWaitIn(payload: OperationParams): { waitedForEditorScanMs?: number; scanNote?: string } {
  const waited = readNumber(payload, 'waitedForEditorScanMs');
  const note = readString(payload, 'scanNote');
  return {
    ...(waited === undefined ? {} : { waitedForEditorScanMs: waited }),
    ...(note === undefined ? {} : { scanNote: note }),
  };
}

function suitesUnderPaths(scripts: ProjectScripts, paths: readonly string[]) {
  return paths.flatMap((path) =>
    path.endsWith('.gd') ? (scripts.suite(path) ?? []) : scripts.suitesUnder([path]),
  );
}

export async function testRebuilt(server: GodotServer, run: TestEngine): Promise<ToolResponse> {
  const { project } = run;
  const began = Date.now();
  const classes = await rebuildClassCache(server, project.value.path);
  if (!classes.ok) {
    return headlessOutcomeAnswer(server, classes);
  }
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
  const preflightPaths = testPathsIn(project.value.path, run.args['path']);
  const unloadable = preflightPaths.ok
    ? await scriptsThatDoNotLoad(server, project.value.path, preflightPaths.value, run.scripts.runner)
    : null;
  if (unloadable !== null) {
    return unloadable;
  }
  const waitedMs = (rebuildWaited.waitedForEditorScanMs ?? 0) + (importWaited.waitedForEditorScanMs ?? 0);
  const scanNote = importWaited.scanNote ?? rebuildWaited.scanNote;
  const scanned = {
    ...importWaited,
    ...(waitedMs > 0 ? { waitedForEditorScanMs: waitedMs } : {}),
    ...(scanNote === undefined ? {} : { scanNote }),
  };

  return await testPrepared(server, { ...run, began, classes, rebuiltAt, importedAt, scanned });
}

function runnerArguments(
  server: GodotServer,
  plan: TestScanned,
  files: Readonly<Record<'userData' | 'reports' | 'suitesFile' | 'skippingFile' | 'expectedFile', string>>,
): string[] {
  if (plan.scripts.runner === 'gut') {
    return gutArguments(plan, files.userData);
  }
  const { args, windowed, accessible } = plan;
  return [
    '-s',
    server.testRuns.listedRunner,
    ...(windowed ? [] : ['--ignoreHeadlessMode']),
    ...(readBoolean(args, 'failFast') === true ? [] : ['-c']),
    '-rd',
    files.reports,
    '-rc',
    '1',
    '--',
    ...(windowed && accessible.length > 0 ? ['--ask-for-the-tree'] : []),
    '--suites-in',
    files.suitesFile,
    '--skipping-in',
    files.skippingFile,
    '--html-report-off',
    '--expected-out',
    files.expectedFile,
  ];
}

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
  const ours = `gdharness-reports/${randomUUID()}`;
  const reports = `res://.godot/${ours}`;
  const ignored = readStringArray(args, 'ignore') ?? [];
  const declaredUnder = ignored.length === 0 ? [] : suitesUnderPaths(scripts, asked);
  const userData = scratchDirectory('tests');
  const suitesFile = join(userData, 'suites.txt');
  const skippingFile = join(userData, 'skipping.txt');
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
    ...displayArguments(windowed, viewport),
    '--audio-driver',
    'Dummy',
    ...(windowed && accessible.length > 0 ? ['--accessibility', 'always'] : []),
    '--path',
    project.value.path,
    ...flags.value,
    '--log-file',
    engineLog,
    ...runnerArguments(server, plan, { userData, reports, suitesFile, skippingFile, expectedFile }),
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
