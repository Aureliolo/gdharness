import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { selfTypedExports } from './engine-leaks.js';
import { EngineSlots, machineSlots } from './engine-slots.js';
import { EngineUsageError } from './errors.js';
import { FileDigests } from './file-digests.js';
import { type DeclaredSuite, ProjectScripts } from './project-scripts.js';
import { gdUnitFailsOnPushErrors } from './project-settings.js';
import { heldRunSaid, homeOf, sweepRunDirectories } from './run-directories.js';
import { gdUnit4Unusable, shippedListedRunner, testRunnerOf } from './setup.js';
import {
  COMPILE_CHECK,
  COMPILED_FILE,
  type CompileKept,
  compileUnlessUnchanged,
  FirstCheck,
  HandedSlot,
  printCompiled,
} from './suite-compile.js';
import {
  announceDeal,
  type Deal,
  dealtRun,
  racingSaid,
  type StartedLanes,
  takenLanes,
} from './suite-deal.js';
import { runEngine, runLane } from './suite-engine.js';
import { windowedEnginesFor } from './suite-engine-plans.js';
import { importNeeded, importProject } from './suite-import.js';
import { SuiteInputs } from './suite-inputs.js';
import { uncollectedSaid } from './suite-judge.js';
import { HALFWAY_FILE, PASSED_FILE } from './suite-kept.js';
import { type EngineRan, type KeptShare, type Launch, RunLogs, uptimeMs } from './suite-launch.js';
import type { TestOptions } from './suite-options.js';
import {
  changedSaid,
  dropHalfway,
  engineSaid,
  keptOf,
  type PassesHeld,
  reachedAlsoSaid,
  recordShare,
  settlePassed,
  unkeptSaid,
  widenedSaid,
  withoutTheUnchanged,
} from './suite-passes.js';
import { reachedBySuite } from './suite-reached.js';
import { exitAfter, LAST_RUN_FILE, printUncollected, report, writeEarlyResult } from './suite-report.js';
import { rowsAcross } from './suite-rows.js';
import { rootsOf, searchedRoots, selectedSuites } from './suite-selection.js';
import { runShares } from './suite-shares.js';
import { readStart, readTimes, timesAfter, writeStart } from './suite-times.js';
import type { CasesBySuite } from './suite-units.js';
import { shareMends } from './uid-cache.js';
import { getLocalVersion } from './version.js';
import { writeJson } from './whole-file.js';
import { plural } from './words.js';

export async function runTestCommand(options: TestOptions, godotPath: string): Promise<number> {
  const unusable = gdUnit4Unusable(options.projectPath);
  if (unusable !== null) {
    if (testRunnerOf(options.projectPath, undefined) === 'gut') {
      throw new EngineUsageError(
        `gdharness test runs gdUnit4 suites. Run this project's GUT suites with the project_test tool.`,
      );
    }
    throw new EngineUsageError(`${unusable.reason}. Install gdUnit4 6.0 or later under addons/gdUnit4.`);
  }
  const startedAt = Date.now();
  const began = uptimeMs();
  const scripts = new ProjectScripts(options.projectPath);
  const home = homeOf(options.projectPath);
  const state = join(home, '.godot', 'gdharness');
  const suites = selectedSuites(scripts, options);
  const uncollected = uncollectedSaid(scripts.uncollectedUnder(searchedRoots(options)));
  const wholeSuites = suites.map((suite) => scripts.suite(suite.path) ?? suite);
  const declared: CasesBySuite = new Map(wholeSuites.map((suite) => [suite.path, suite.cases]));
  const found = uptimeMs();
  const { launch, interrupted } = openedRun(options, godotPath, scripts, state, startedAt);
  const opened = uptimeMs();
  const mendEach = shareMends(options.projectPath);
  try {
    return await runStages({
      marks: { began, found, opened },
      options,
      godotPath,
      startedAt,
      state,
      timesFile: options.timesFile ?? join(state, 'suite-times.json'),
      passedFile: join(state, PASSED_FILE),
      halfwayFile: join(state, HALFWAY_FILE),
      lastRunFile: join(state, LAST_RUN_FILE),
      suites,
      uncollected,
      wholeSuites,
      declared,
      scripts,
      launch,
    });
  } finally {
    mendEach();
    process.off('SIGINT', interrupted);
    process.off('SIGTERM', interrupted);
  }
}

export function planningSaid(marks: ReadonlyArray<readonly [string, number]>): string {
  return `gdharness timing: ${marks.map(([name, at]) => `${name} ${String(at)} ms`).join(', ')}`;
}

interface RunContext {
  readonly marks: { readonly began: number; readonly found: number; readonly opened: number };
  readonly options: TestOptions;
  readonly godotPath: string;
  readonly startedAt: number;
  readonly state: string;
  readonly timesFile: string;
  readonly passedFile: string;
  readonly halfwayFile: string;
  readonly lastRunFile: string;
  readonly suites: readonly DeclaredSuite[];
  readonly uncollected: readonly string[];
  readonly wholeSuites: readonly DeclaredSuite[];
  readonly declared: CasesBySuite;
  readonly scripts: ProjectScripts;
  readonly launch: Launch;
}

function openedRun(
  options: TestOptions,
  godotPath: string,
  scripts: ProjectScripts,
  state: string,
  startedAt: number,
): { readonly launch: Launch; readonly interrupted: () => void } {
  const testRuns = join(options.projectPath, '.godot', 'gdharness', 'test-runs');
  const keptRuns = join(state, 'test-runs');
  const held = sweepRunDirectories(testRuns);
  if (keptRuns !== testRuns) {
    held.push(...sweepRunDirectories(keptRuns));
  }
  for (const directory of held) {
    console.log(heldRunSaid(directory));
  }
  const runName = `${String(startedAt)}-${String(process.pid)}`;
  const runDirectory = join(testRuns, runName);
  mkdirSync(runDirectory, { recursive: true });
  const logs = new RunLogs(runDirectory, keptRuns === testRuns ? null : join(keptRuns, runName));
  const chosen = machineSlots({ directory: options.slotsDirectory, count: options.slotCount });
  const slots = new EngineSlots(chosen.directory, chosen.count, (line) => {
    console.log(line);
  });
  const running = new Set<() => void>();
  const interrupted = (): void => {
    for (const end of running) {
      end();
    }
    slots.releaseAll();
    process.exit(130);
  };
  process.once('SIGINT', interrupted);
  process.once('SIGTERM', interrupted);
  const launch: Launch = {
    godotPath,
    projectPath: options.projectPath,
    runDirectory,
    logs,
    slots,
    silenceFloorSeconds: options.silenceSeconds,
    deadlineSeconds: options.deadlineSeconds,
    memoryBudgetBytes: options.memoryBudgetGb === null ? null : options.memoryBudgetGb * 1024 ** 3,
    running,
    selfTyped: selfTypedExports(scripts.sources),
    godotVersion: options.godotVersion,
    cores: options.cores,
    verbose: options.verbose,
    engineArgs: options.engineArgs,
    failsOnPushErrors: gdUnitFailsOnPushErrors(options.projectPath),
  };
  return { launch, interrupted };
}

async function runStages(context: RunContext): Promise<number> {
  const { options, launch, godotPath, state, startedAt } = context;
  const importing = await importedFirst(context);
  if (importing.exit !== null) {
    return importing.exit;
  }
  const importChecked = uptimeMs();
  const suitesBegan = importing.imported ? Date.now() : startedAt;
  const loaded = importing.imported ? new ProjectScripts(options.projectPath) : context.scripts;
  const always = [
    getLocalVersion(),
    readFileSync(shippedListedRunner(), 'utf8'),
    engineSaid(godotPath),
    ...reachedAlsoSaid(options.reachAlso),
    ...(launch.engineArgs.length > 0 ? [`engine flags ${JSON.stringify(launch.engineArgs)}`] : []),
  ];
  const digests = new FileDigests(options.projectPath);
  if (options.changedOnly) {
    await digests.glance();
  }
  const judging = new SuiteInputs(loaded, always, digests);
  const compileKept = options.changedOnly
    ? { file: join(state, COMPILED_FILE), scripts: loaded, always, digests, judged: judging }
    : null;
  const suites = options.changedOnly ? withoutTheUnchanged(context, judging) : context.suites;
  digests.save();
  if (options.changedOnly && suites.length === 0) {
    return await nothingChanged(context, compileKept);
  }
  const judged = uptimeMs();
  const deal = dealtRun(context, suites);
  const dealtAt = uptimeMs();
  console.log(
    planningSaid([
      ['command began', context.marks.began],
      ['suites found', context.marks.found],
      ['run opened', context.marks.opened],
      ['import checked', importChecked],
      ...(options.changedOnly ? [['changes judged', judged] as const] : []),
      ['dealt', dealtAt],
    ]),
  );
  const dealing: string[] = [];
  const say = (line: string): void => {
    dealing.push(line);
    console.log(line);
  };
  announceDeal(context, suites, deal, say);
  for (const line of racingSaid(launch.engineArgs, deal.plans)) {
    say(line);
  }
  const started = takenLanes(
    {
      slots: launch.slots,
      ordered: options.order !== null,
      plans: deal.plans,
    },
    say,
  );
  const first = started.shared
    ? new FirstCheck(context.suites, join(launch.runDirectory, 'compile'))
    : undefined;
  const handed = started.shared ? undefined : new HandedSlot();
  const compiling = compileUnlessUnchanged(launch, context.suites, compileKept, handed, first);
  compiling.catch(() => undefined);
  const recording = new SuiteInputs(loaded, always, digests);
  const inFull = new Set(
    context.suites
      .filter((suite) => (context.declared.get(suite.path) ?? []).every((func) => suite.cases.includes(func)))
      .map((suite) => suite.path),
  );
  const everySuite = new Set(context.scripts.suitesUnder(rootsOf(options)).map((suite) => suite.path));
  let everyShareKept = true;
  const held: PassesHeld = { kept: new Set(), changed: new Map() };
  let recorded: Promise<void> = Promise.resolve();
  // Its own reads, so a file read for half a suite is read again when the suite is judged whole.
  const recordingHalfway = new SuiteInputs(loaded, always, digests);
  const recordIn = (file: string, engine: KeptShare, inputs: SuiteInputs, into: PassesHeld): boolean =>
    recordShare(
      file,
      options.projectPath,
      engine,
      inputs,
      suitesBegan,
      context.declared,
      inFull,
      everySuite,
      into,
    );
  const keepShare = (engine: KeptShare): void => {
    recorded = recorded.then(async () => {
      if (engine.halfway !== undefined) {
        await recordingHalfway.warm(engine.halfway);
        recordIn(context.halfwayFile, engine, recordingHalfway, { kept: new Set(), changed: new Map() });
        return;
      }
      await recording.warm(reachedBySuite(engine.reached));
      everyShareKept = recordIn(context.passedFile, engine, recording, held) && everyShareKept;
      dropHalfway(
        context.halfwayFile,
        options.projectPath,
        engine.plan.suites.map((suite) => suite.path),
      );
    });
    recorded.catch(() => undefined);
  };
  const ran = await ranEngines(context, loaded, deal, started, handed, first, say, keepShare);
  await recorded;
  first?.unrun();
  recordTimes(context, loaded, ran);
  const keptRows = new Map(
    suites.flatMap((suite) =>
      Object.entries(suite.keptRows ?? {}).map(([func, rows]) => [`${suite.path} > ${func}`, rows] as const),
    ),
  );
  const across = rowsAcross(
    ran.map((engine) => ({ handed: engine.plan.suites, printed: engine.printed })),
    keptRows,
  );
  const passKept =
    settlePassed(
      context.passedFile,
      options.projectPath,
      new Set(across.map((fault) => fault.suite)),
      ran,
      recording,
      held,
    ) && everyShareKept;
  digests.save();
  return report(
    ran,
    await compiling,
    across.map((fault) => fault.fault),
    context.uncollected,
    passKept ? [] : [unkeptSaid(context.passedFile)],
    startedAt,
    launch.logs,
    options.printOutput,
    {
      resultFile: options.resultFile,
      lastRunFile: context.lastRunFile,
      dealing,
      engines: options.engines,
      slotsFree: started.taken.length,
      keepSlowerThanSeconds: options.keepSlowerThanSeconds,
      wholeTreeReads: widenedSaid(recording, held.kept, options.changedOnly),
      changedWhileRunning: changedSaid(held, options.changedOnly),
    },
  );
}

async function importedFirst(
  context: RunContext,
): Promise<{ readonly exit: number | null; readonly imported: boolean }> {
  const { options, launch, startedAt, lastRunFile } = context;
  const needed = options.importFirst
    ? null
    : await importNeeded(options.projectPath, context.scripts.sources);
  if (needed !== null) {
    console.log(needed);
  }
  if (!options.importFirst && needed === null) {
    return { exit: null, imported: false };
  }
  const imported = await importProject(launch, needed !== null);
  if (imported === null) {
    return { exit: null, imported: true };
  }
  launch.logs.keep();
  const unwritten = writeEarlyResult(
    { resultFile: options.resultFile, lastRunFile, engines: options.engines },
    startedAt,
    [`the import failed: ${imported}`],
    launch.logs.shown,
  );
  console.log(`The import failed, so no suite ran: ${imported}`);
  return { exit: exitAfter(1, unwritten), imported: true };
}

async function nothingChanged(context: RunContext, compileKept: CompileKept | null): Promise<number> {
  const { options, launch, uncollected, startedAt, lastRunFile } = context;
  console.log('Nothing has changed since every suite last passed.');
  const compiled = await compileUnlessUnchanged(launch, context.suites, compileKept);
  const problems = [...compiled.faults.map((fault) => `${COMPILE_CHECK}: ${fault}`), ...uncollected];
  if (problems.length === 0) {
    rmSync(launch.runDirectory, { recursive: true, force: true });
  } else {
    launch.logs.keep();
  }
  const unwritten = writeEarlyResult(
    { resultFile: options.resultFile, lastRunFile, engines: options.engines },
    startedAt,
    problems,
    problems.length === 0 ? null : launch.logs.shown,
  );
  if (problems.length === 0) {
    return exitAfter(0, unwritten);
  }
  printCompiled(compiled, launch.logs);
  printUncollected(uncollected);
  console.log('');
  console.log(`Failed: ${plural(problems.length, 'problem')}, listed above.`);
  return exitAfter(1, unwritten);
}

async function ranEngines(
  context: RunContext,
  loaded: ProjectScripts,
  deal: Deal,
  started: StartedLanes,
  handed: HandedSlot | undefined,
  first: FirstCheck | undefined,
  say: (line: string) => void,
  keepShare: (engine: KeptShare) => void,
): Promise<EngineRan[]> {
  const { declared } = context;
  const everyCase = new Set(
    context.wholeSuites.flatMap((suite) => suite.cases.map((func) => `${suite.path}:${func}`)),
  );
  const finished: EngineRan[] = [];
  const launch: Launch = {
    ...context.launch,
    judged: (engine) => {
      finished.push(engine);
      timesWritten(context, loaded, finished, everyCase);
      keepShare(keptOf(engine));
    },
    suiteFinished: (share) => {
      if (share.measured !== undefined) {
        timesKept(context, loaded, [...finished, { plan: share.plan, printed: share.measured }], everyCase);
      }
      keepShare(share);
    },
  };
  const { units, times } = deal;
  const { lanes, taken, shared } = started;
  const ran: EngineRan[] = shared
    ? await runShares(
        launch.slots,
        units,
        declared,
        lanes.length,
        taken,
        (plan, index, lock, reuse) =>
          runEngine(
            launch,
            plan,
            index,
            times,
            lock,
            reuse,
            undefined,
            first?.claim() === true ? first : undefined,
          ),
        windowedEnginesFor(),
        undefined,
        undefined,
        say,
        readStart(context.timesFile) ?? undefined,
      )
    : (await Promise.all(lanes.map((lane, at) => runLane(launch, lane, times, taken[at] ?? null, handed))))
        .flat()
        .toSorted((a, b) => a.index - b.index);
  return ran;
}

function recordTimes(context: RunContext, loaded: ProjectScripts, ran: readonly EngineRan[]): void {
  const cutShort = new Set(
    ran.flatMap((engine) =>
      engine.plan.suites
        .filter((suite) => (engine.printed.suites.get(suite.path)?.closed ?? null) === null)
        .flatMap((suite) => suite.cases.map((func) => `${suite.path}:${func}`)),
    ),
  );
  if (!timesWritten(context, loaded, ran, cutShort)) {
    console.log(
      `The times could not be written to ${context.timesFile}, so the next run is dealt by what that file held before.`,
    );
  }
}

function timesWritten(
  context: RunContext,
  loaded: ProjectScripts,
  ran: readonly EngineRan[],
  cutShort: ReadonlySet<string>,
): boolean {
  const starts = ran.flatMap((engine) => engine.printed.started?.seconds ?? []);
  return timesKept(context, loaded, ran, cutShort) && writeStart(context.timesFile, starts);
}

function timesKept(
  context: RunContext,
  loaded: ProjectScripts,
  runs: Parameters<typeof timesAfter>[2],
  cutShort: ReadonlySet<string>,
): boolean {
  const { timesFile } = context;
  return writeJson(
    timesFile,
    timesAfter(readTimes(timesFile), context.wholeSuites, runs, (path) => loaded.suite(path), cutShort),
  );
}
