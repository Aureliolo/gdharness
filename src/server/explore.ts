import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ToolResponse } from '../answer-json.js';
import { callSignal } from '../call-signal.js';
import { noRuntimeAddon, type PlayRun, playedGame, withPlayGames } from '../playtest-run.js';
import { isRecord } from '../records.js';
import type { GodotServer } from '../server.js';
import { ownLine } from '../server-version.js';
import { engineFaults } from '../spread-run.js';
import { type OperationParams, readNonEmptyString, readPositiveNumber } from '../tool-args.js';
import { checkedProject, chosenEngine } from './project-checks.js';

const DEFAULT_FRAMES = 1800;
const DEFAULT_DEADLINE_MS = 120_000;
const MOST_PAUSED_FRAMES = 600;

interface Game {
  readonly seed: number;
  readonly scene: string | null;
  readonly frames: number;
}

interface Found {
  readonly fault: string;
  readonly seed: number;
  readonly file: string;
  readonly steps: number;
  times: number;
}

interface Ran {
  readonly fault: string | null;
  readonly steps: readonly unknown[];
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
    return await exploredRuns(run, projectPath, { seed, scene, frames }, runs);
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
): Promise<{ found: Found[]; quitEarly: number; logs: string | undefined } | null> {
  const found = new Map<string, Found>();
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
      const file = savedPlayTest(projectPath, game, ran.steps);
      found.set(ran.fault, { fault: ran.fault, seed: game.seed, file, steps: ran.steps.length, times: 1 });
    } else {
      known.times += 1;
    }
  }
  if (found.size === 0) {
    rmSync(run.directory, { recursive: true, force: true });
  }
  return { found: [...found.values()], quitEarly, logs: found.size === 0 ? undefined : run.directory };
}

async function exploredGame(run: PlayRun, directory: string, game: Game): Promise<Ran> {
  const { result, left } = await playedGame(run.launch, run.lock, directory, {
    plan: { explore: { seed: game.seed, frames: game.frames }, maxPausedFrames: MOST_PAUSED_FRAMES },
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
  const taken = Array.isArray(said['taken']) ? said['taken'] : [];
  const steps = Array.isArray(said['steps']) ? said['steps'] : [];
  const last: unknown = steps.at(-1);
  const early = typeof said['early'] === 'string' && said['early'] !== '' ? said['early'] : null;
  const failed = isRecord(last) && last['ok'] === false ? String(last['error']) : early;
  const engine = engineFaults(left, null);
  return {
    fault: failed ?? (engine.length > 0 ? engine.join('; ') : null),
    steps: taken,
    started: answer !== null,
    finished: said['passed'] === true,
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
