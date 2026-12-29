import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { ToolResponse } from '../answer-json.js';
import { autoloadNotCompiled, scriptsAutoloaded } from '../autoload-failure.js';
import { callProgress, callSignal } from '../call-signal.js';
import { desktopBoxEnding } from '../desktop-box.js';
import { HelpedChild } from '../desktop-process.js';
import { diedAtStartOf, startedUntilItRuns } from '../engine-run.js';
import { GameLog, type LogEntry } from '../game-log.js';
import { testProgressMessage } from '../gdunit-console.js';
import type { SpawnedGame } from '../godot-process.js';
import { helperFailure, helperStep } from '../helper-files.js';
import { isHeadless, userDataIn, waitFromEnv } from '../launch.js';
import { logLimitBytes, pastTheLogLimit } from '../log-read.js';
import { keepPipelineCache, type SeededFiles, seedPipelineCache } from '../pipeline-cache.js';
import { named } from '../run-printed.js';
import { discard } from '../scratch.js';
import type { GodotServer } from '../server.js';
import { SuiteCuts } from '../suite-cuts.js';
import { progressRead, TestRunTally } from '../test-tally.js';
import { readNonEmptyString } from '../tool-args.js';
import { spawnGame } from './game-spawn.js';
import { untilGone } from './game-stop.js';
import { GUT_CASES_VARIABLE, gutAnswer, gutCasesFile } from './test-gut.js';
import { testRead } from './test-read.js';
import type { SpawnedTest, TestPrepared } from './test-stages.js';

export async function untilStoppedEngineGone(run: Pick<SpawnedGame, 'process' | 'pid'>): Promise<void> {
  const engine = run.process instanceof HelpedChild ? run.process.engine : (run.pid ?? undefined);
  if (engine !== undefined) {
    await untilGone([engine]);
  }
}

export function whenEnded(run: SpawnedGame, then: () => void): void {
  if (run.exitCode !== null || run.exitSignal !== null) {
    then();
    return;
  }
  run.process.once('exit', then);
  run.process.once('error', then);
}

export function heartbeatMs(): number {
  return waitFromEnv('GDHARNESS_HEARTBEAT_MS', 20_000);
}

const RUNNER_DIRECTORY = 'addons/gdUnit4/';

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

const ENTRIES_HELD = 10_000;

const ERROR_ASSERT = 'GdUnitGodotErrorAssertImpl.gd';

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
    progress(Math.floor((now - began) / 1000), testProgressMessage(suites, now - began));
  }, 1000);
  ticker.unref();
  return ticker;
}

export async function testRunning(server: GodotServer, prepared: TestPrepared): Promise<ToolResponse> {
  const { project, needing, windowed, ours, userData, helperFiles } = prepared;
  const onDesktop = windowed && process.platform === 'win32';
  const seeded = isHeadless(prepared.cmdArgs)
    ? {}
    : await seedPipelineCache(userData, project.value.path, prepared.engine.value);
  const autoloaded = scriptsAutoloaded(project.value.path);
  const attempt = await startedUntilItRuns(
    () => testEngineRan(server, prepared, onDesktop, autoloaded, seeded),
    callSignal(),
    (one) => !one.timedOut && one.stopped.for === null && diedAtStartOf(one.run),
  );
  const { run, tally, timedOut, capped, silentForMs, saidAnything, stopped } = attempt;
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
  const read = prepared.scripts.runner === 'gut' ? gutAnswer : testRead;
  return await read(server, {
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
  const run = await spawnGame(
    server,
    engine.value,
    cmdArgs,
    { ...userDataIn(userData), [GUT_CASES_VARIABLE]: gutCasesFile(userData) },
    onDesktop ? { directory: project.value.path, files: helperFiles } : undefined,
    log,
  );
  const keep = async (): Promise<void> => {
    if (!isHeadless(cmdArgs)) {
      await keepPipelineCache(userData, project.value.path, engine.value, undefined, seeded);
    }
  };
  const keeping = run.settled.then(keep, keep);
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
