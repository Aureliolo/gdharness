import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ToolResponse } from '../answer-json.js';
import { callSignal } from '../call-signal.js';
import { MOST_FRAMES, playPlanOf } from '../playtest.js';
import { noRuntimeAddon, type PlayRun, playedGame, withPlayGames } from '../playtest-run.js';
import { isRecord } from '../records.js';
import type { GodotServer } from '../server.js';
import { ownLine } from '../server-version.js';
import { engineFaults } from '../spread-run.js';
import {
  type OperationParams,
  readNonEmptyString,
  readNonNegativeNumber,
  readPositiveNumber,
} from '../tool-args.js';
import { checkedProject, chosenEngine } from './project-checks.js';
import { type ShrinkLimits, type Shrunk, shrunkSteps, type Taken } from './shrink.js';

const DEFAULT_FRAMES = 1800;
const DEFAULT_DEADLINE_MS = 120_000;
const MOST_PAUSED_FRAMES = 600;
const DEFAULT_SHRINK_RUNS = 20;
const DEFAULT_SHRINK_MS = 45_000;

interface Game {
  readonly seed: number;
  readonly scene: string | null;
  readonly frames: number;
}

interface Found {
  readonly fault: string;
  readonly seed: number;
  readonly file: string;
  steps: number;
  times: number;
  leftOut?: number;
  atLimit?: boolean;
  repeats?: boolean;
}

interface ToShrink {
  readonly entry: Found;
  readonly game: Game;
  readonly taken: readonly Taken[];
}

interface Ran {
  readonly fault: string | null;
  readonly taken: readonly Taken[];
  readonly started: boolean;
  readonly finished: boolean;
}

export async function handleExplore(server: GodotServer, args: OperationParams): Promise<ToolResponse> {
  const project = checkedProject(server, args);
  if (!project.ok) {
    return project.response;
  }
  const projectPath = project.value.path;
  const missing = noRuntimeAddon(projectPath);
  if (missing !== null) {
    return server.createErrorResponse(missing);
  }
  const engine = await chosenEngine(server, projectPath);
  if (!engine.ok) {
    return engine.response;
  }
  const seed = typeof args['seed'] === 'number' ? args['seed'] : 1;
  const runs = readPositiveNumber(args, 'runs') ?? 1;
  const frames = readPositiveNumber(args, 'frames') ?? DEFAULT_FRAMES;
  const scene = readNonEmptyString(args, 'scene') ?? null;
  const limits = {
    runs: readNonNegativeNumber(args, 'shrinkRuns') ?? DEFAULT_SHRINK_RUNS,
    ms: readPositiveNumber(args, 'shrinkMs') ?? DEFAULT_SHRINK_MS,
  };
  const games = {
    projectPath,
    godotPath: engine.value,
    deadlineSeconds: Math.ceil((readPositiveNumber(args, 'timeoutMs') ?? DEFAULT_DEADLINE_MS) / 1000),
    say: (line: string): void => {
      console.error(`[explore] ${line}`);
    },
    ownsProcess: false,
  };
  const outcome = await withPlayGames(games, async (run) => {
    return await exploredRuns(run, projectPath, { seed, scene, frames }, runs, limits);
  });
  if (!outcome.ok) {
    return server.createErrorResponse(outcome.message);
  }
  if (outcome.value === null) {
    return server.createErrorResponse(
      `The game ran no step: it ended first, or its runtime autoload is off (${ownLine('runtime on')}).`,
    );
  }
  const { found, quitEarly, logs } = outcome.value;
  return server.jsonTextResponse({
    seed,
    runs,
    frames,
    found,
    quitEarly: quitEarly > 0 ? quitEarly : undefined,
    logs,
    note: found.length > 0 ? 'Rerun a file with gdharness playtest, after a fix too.' : undefined,
  });
}

async function exploredRuns(
  run: PlayRun,
  projectPath: string,
  first: Game,
  runs: number,
  limits: ShrinkLimits,
): Promise<{ found: Found[]; quitEarly: number; logs: string | undefined } | null> {
  const found = new Map<string, Found>();
  const toShrink: ToShrink[] = [];
  let quitEarly = 0;
  for (let at = 0; at < runs; at += 1) {
    callSignal()?.throwIfAborted();
    const game = { ...first, seed: first.seed + at };
    const ran = await exploredGame(run, join(run.directory, String(at)), game);
    if (ran.fault === null) {
      if (!ran.started) {
        return null;
      }
      quitEarly += ran.finished ? 0 : 1;
      continue;
    }
    const known = found.get(ran.fault);
    if (known === undefined) {
      const steps = ran.taken.map((one) => one.step);
      const file = savedPlayTest(projectPath, game, steps);
      const entry = { fault: ran.fault, seed: game.seed, file, steps: steps.length, times: 1 };
      found.set(ran.fault, entry);
      toShrink.push({ entry, game, taken: ran.taken });
    } else {
      known.times += 1;
    }
  }
  await shrinkFound(run, projectPath, toShrink, limits);
  if (found.size === 0) {
    rmSync(run.directory, { recursive: true, force: true });
  }
  return { found: [...found.values()], quitEarly, logs: found.size === 0 ? undefined : run.directory };
}

async function shrinkFound(
  run: PlayRun,
  projectPath: string,
  faults: readonly ToShrink[],
  limits: ShrinkLimits,
): Promise<void> {
  for (const { entry, game, taken } of limits.runs > 0 ? faults : []) {
    if (taken.length === 0) {
      continue;
    }
    const shrunk = await shrunkGame(run, game, entry.fault, taken, limits);
    savedPlayTest(projectPath, game, shrunk.steps);
    entry.steps = shrunk.steps.length;
    if (shrunk.repeats) {
      entry.leftOut = shrunk.leftOut;
      entry.atLimit = shrunk.atLimit;
    } else {
      entry.repeats = false;
    }
  }
}

async function exploredGame(run: PlayRun, directory: string, game: Game): Promise<Ran> {
  const { said, fault } = await faultedGame(run, directory, game, {
    explore: { seed: game.seed, frames: game.frames },
  });
  const taken = Array.isArray(said?.['taken']) ? said['taken'] : [];
  const began: unknown[] = Array.isArray(said?.['began']) ? said['began'] : [];
  const spent = (at: number): number => {
    const from = began[at];
    const to = began[at + 1] ?? said?.['ended'];
    return typeof from === 'number' && typeof to === 'number' ? to - from : 1;
  };
  return {
    fault,
    taken: taken.map((step: unknown, at) => ({ step, frames: spent(at) })),
    started: said !== null,
    finished: said?.['passed'] === true,
  };
}

async function shrunkGame(
  run: PlayRun,
  game: Game,
  fault: string,
  taken: readonly Taken[],
  limits: ShrinkLimits,
): Promise<Shrunk> {
  const directory = join(run.directory, 'shrink');
  return await shrunkSteps(taken, MOST_FRAMES, limits, async (steps) => {
    callSignal()?.throwIfAborted();
    rmSync(directory, { recursive: true, force: true });
    // frames 0 adds no input, but listens for script errors as the exploring game did.
    const ran = await faultedGame(run, directory, game, {
      steps: playPlanOf({ steps }, null).steps,
      explore: { seed: game.seed, frames: 0 },
    });
    if (uncounted(ran.fault) !== uncounted(fault)) {
      return null;
    }
    const done = ran.said?.['steps'];
    // A game that died or hung was still on the step after the last one done.
    const running = ran.said?.['running'] === undefined ? 0 : 1;
    return Array.isArray(done) ? done.length + running : steps.length;
  });
}

// How often an error was printed changes with the input, and is not which fault it is.
function uncounted(fault: string | null): string | undefined {
  return fault?.replace(/printed (an engine error|\d+ engine errors)/, 'printed');
}

async function faultedGame(
  run: PlayRun,
  directory: string,
  game: Game,
  plan: object,
): Promise<{ said: Record<string, unknown> | null; fault: string | null }> {
  const { result, left } = await playedGame(run.launch, run.lock, directory, {
    plan: { ...plan, maxPausedFrames: MOST_PAUSED_FRAMES },
    scene: game.scene,
    seed: game.seed,
  });
  let answer: unknown = null;
  try {
    answer = JSON.parse(result ?? 'null');
  } catch {
    // Cut off as the game was ended.
  }
  const said = isRecord(answer) ? answer : {};
  const steps = Array.isArray(said['steps']) ? said['steps'] : [];
  const last: unknown = steps.at(-1);
  const early = typeof said['early'] === 'string' && said['early'] !== '' ? said['early'] : null;
  const failed = isRecord(last) && last['ok'] === false ? String(last['error']) : early;
  const engine = engineFaults(left, null);
  return {
    said: isRecord(answer) ? answer : null,
    fault: failed ?? (engine.length > 0 ? engine.join('; ') : null),
  };
}

function savedPlayTest(projectPath: string, game: Game, steps: readonly unknown[]): string {
  const folder = join(projectPath, 'playtests');
  mkdirSync(folder, { recursive: true });
  const file = join(folder, `explore-${game.seed}.play.json`);
  const plan = {
    ...(game.scene === null ? {} : { scene: game.scene }),
    seed: game.seed,
    maxPausedFrames: MOST_PAUSED_FRAMES,
    steps: steps.length > 0 ? steps : [{ frames: 1 }],
  };
  writeFileSync(file, `${JSON.stringify(plan, null, 2)}\n`);
  return file;
}
