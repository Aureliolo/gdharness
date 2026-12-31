import type { ToolResponse } from '../answer-json.js';
import { callSignal } from '../call-signal.js';
import { diedAtStartOf, startedUntilItRuns } from '../engine-run.js';
import { foldedRepeats, type Severity } from '../game-log.js';
import { environmentFor, runArguments, SAVES_NOT_MOVED_NOTE, savesStayPut } from '../launch.js';
import { runtimeDirectory } from '../runtime-directories.js';
import type { GodotServer } from '../server.js';
import { type OperationParams, readPositiveNumber } from '../tool-args.js';
import { needsItsOwnProcess } from './game-run.js';
import { spawnGame } from './game-spawn.js';
import { engineFlagsNote } from './game-start-answer.js';
import type { RunEnvironment } from './project-checks.js';
import { foldedEntriesAnswer } from './run-output.js';
import { type ScanWait, scanWaitAnswer } from './scan-wait.js';
import { whenEnded } from './test-engine.js';

export function bootLimits(args: OperationParams): { readonly frames: number; readonly timeoutMs: number } {
  return {
    frames: readPositiveNumber(args, 'frames') ?? 3,
    timeoutMs: readPositiveNumber(args, 'timeoutMs') ?? 60000,
  };
}

const MOST_PRINTED_LINES = 50;

export async function bootOnce(
  server: GodotServer,
  godotPath: string,
  cmdArgs: string[],
  env: NodeJS.ProcessEnv | undefined,
  timeoutMs: number,
): Promise<{
  readonly boot: Awaited<ReturnType<typeof spawnGame>>;
  readonly hung: boolean;
  readonly crashedStarts?: number;
}> {
  const started = await spawnGame(server, godotPath, cmdArgs, env, undefined, undefined);
  const hungUp = await new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => {
      started.process.kill();
      resolve(true);
    }, timeoutMs);
    whenEnded(started, () => {
      clearTimeout(timer);
      resolve(false);
    });
  });
  await started.settled;
  return { boot: started, hung: hungUp };
}

export async function checkBoot(
  server: GodotServer,
  godotPath: string,
  projectPath: string,
  scene: string | null,
  args: OperationParams,
  userArgs: readonly string[],
  scanned: ScanWait,
  asked: RunEnvironment,
  engineArgs: readonly string[],
  engineNote: string | null,
): Promise<ToolResponse> {
  const { frames, timeoutMs } = bootLimits(args);
  // A script ends itself, and a frame count would cut it off with exit code 0.
  const quitAfter = scene?.endsWith('.gd') === true && args['frames'] === undefined ? null : frames;
  const cmdArgs = runArguments({
    projectPath,
    headless: true,
    scene,
    quitAfter,
    userArgs,
    engineArgs,
  });
  const env = needsItsOwnProcess(asked)
    ? environmentFor({ ...asked, runtimeDirectory: runtimeDirectory() })
    : undefined;
  const { boot, hung } = await startedUntilItRuns(
    () => bootOnce(server, godotPath, cmdArgs, env, timeoutMs),
    callSignal(),
    (one) => !one.hung && diedAtStartOf(one.boot),
  );

  const errors = boot.log.count('error');
  const warnings = boot.log.count('warning');
  const floor: Severity = engineArgs.includes('--verbose') ? 'info' : 'warning';
  const ordinary = boot.log.all.filter((entry) => entry.severity === 'info');
  const printed = floor === 'warning' ? foldedRepeats(ordinary).slice(-MOST_PRINTED_LINES) : [];
  const shown = printed.reduce((sum, entry) => sum + (entry.times ?? 1), 0);
  server.checks.lastCheckAt = Date.now();
  return server.jsonTextResponse({
    booted: !hung && boot.exitCode === 0 && errors === 0,
    hung,
    engineNote: engineNote ?? undefined,
    exitCode: boot.neverStarted === true ? null : boot.exitCode,
    exitSignal: boot.exitSignal ?? undefined,
    durationMs: Date.now() - boot.startedAt,
    frames: quitAfter ?? undefined,
    errors,
    warnings,
    arguments: cmdArgs,
    argsNote: engineFlagsNote(userArgs),
    ...scanWaitAnswer(scanned),
    savesNote: asked.savesIn !== undefined && savesStayPut() ? SAVES_NOT_MOVED_NOTE : undefined,
    printed: printed.length > 0 ? printed : undefined,
    printedLinesNotShown:
      floor === 'warning' && ordinary.length > shown ? ordinary.length - shown : undefined,
    ...foldedEntriesAnswer(boot.log, floor),
  });
}
