import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import process from 'node:process';
import { godotNamed, SILENCE_FLOOR_SECONDS } from './command-values.js';
import { watchedEngine } from './engine-launch.js';
import { EngineSlots, machineSlots } from './engine-slots.js';
import type { EngineLaunch } from './engine-spawn.js';
import { EngineUsageError } from './errors.js';
import { wholeFlag } from './launch.js';
import { commandProjectRefusal, isGodotProject } from './paths.js';
import { type PlayPlan, PlayTestError, playPlanFile } from './playtest.js';
import { walkProject } from './project-walk.js';
import { isRecord } from './records.js';
import { sweepRunDirectories } from './run-directories.js';
import { ownLine } from './server-version.js';
import { RUNTIME_SCRIPT } from './setup.js';
import { engineFaults } from './spread-run.js';
import { importEnd, importNeeded, importStartOf, suiteImport } from './suite-import.js';
import { plural } from './words.js';

const SUFFIX = '.play.json';
const DEADLINE_SECONDS = 300;

export interface PlayTestOptions {
  readonly projectPath: string;
  readonly files: readonly string[];
  readonly godotPath: string | null;
  readonly deadlineSeconds: number;
}

export function playTestOptionsOf(args: readonly string[], cwd: string): PlayTestOptions {
  const valued = new Map<string, string>();
  const positional: string[] = [];
  for (let at = 0; at < args.length; at += 1) {
    const arg = args[at] ?? '';
    if (!arg.startsWith('--')) {
      positional.push(arg);
    } else if (arg === '--godot' || arg === '--deadline') {
      valued.set(arg, args[at + 1] ?? '');
      at += 1;
    } else {
      throw new EngineUsageError(`Unknown option ${arg} for gdharness playtest. Run  ${ownLine('help')}.`);
    }
  }
  const [first] = positional;
  const projectNamed = first !== undefined && isGodotProject(resolve(cwd, first));
  const projectPath = resolve(cwd, projectNamed ? first : '.');
  const refused = commandProjectRefusal(projectPath);
  if (refused !== null) {
    throw new EngineUsageError(refused);
  }
  const named = positional.slice(projectNamed ? 1 : 0).map((file) => resolve(cwd, file));
  return {
    projectPath,
    files: named.length > 0 ? named : savedIn(projectPath),
    godotPath: godotNamed(valued.get('--godot'), cwd),
    deadlineSeconds: wholeFlag(valued.get('--deadline'), '--deadline') ?? DEADLINE_SECONDS,
  };
}

function savedIn(projectPath: string): string[] {
  const found: string[] = [];
  for (const folder of walkProject(projectPath).folders) {
    for (const file of folder.files) {
      if (file.name.endsWith(SUFFIX)) {
        found.push(join(folder.path, file.name));
      }
    }
  }
  return found.toSorted();
}

export async function runPlayTests(options: PlayTestOptions, godotPath: string): Promise<number> {
  const { projectPath, files } = options;
  if (files.length === 0) {
    throw new EngineUsageError(
      `No *${SUFFIX} file in ${projectPath}. Write one, {"steps": [...]}, or name the files to run.`,
    );
  }
  const missing = noRuntimeAddon(projectPath);
  if (missing !== null) {
    throw new EngineUsageError(missing);
  }
  const say = (line: string): void => {
    console.log(`[playtest] ${line}`);
  };
  const games = { projectPath, godotPath, deadlineSeconds: options.deadlineSeconds, say, ownsProcess: true };
  const outcome = await withPlayGames(games, async ({ launch, lock, directory: runDirectory }) => {
    let failed = 0;
    for (const [index, file] of files.entries()) {
      const directory = join(runDirectory, String(index));
      const faults = await played(launch, lock, directory, file);
      failed += faults.length > 0 ? 1 : 0;
      console.log(`${faults.length > 0 ? 'FAIL' : 'pass'} ${file}`);
      for (const fault of faults) {
        console.log(`  ${fault}`);
      }
    }
    console.log(`${plural(files.length, 'play test')}, ${failed} failed.`);
    if (failed === 0) {
      rmSync(runDirectory, { recursive: true, force: true });
      return 0;
    }
    console.log(`What each game printed is under ${runDirectory}.`);
    return 1;
  });
  if (!outcome.ok) {
    console.log(outcome.message);
    return 1;
  }
  return outcome.value;
}

export function noRuntimeAddon(projectPath: string): string | null {
  return existsSync(join(projectPath, RUNTIME_SCRIPT))
    ? null
    : `A play test runs through the runtime addon, which is not in the project. Run  ${ownLine('setup')}.`;
}

interface PlayGames {
  readonly projectPath: string;
  readonly godotPath: string;
  readonly deadlineSeconds: number;
  readonly say: (line: string) => void;
  readonly ownsProcess: boolean;
}

export interface PlayRun {
  readonly launch: EngineLaunch;
  readonly lock: string;
  readonly directory: string;
}

export async function withPlayGames<T>(
  games: PlayGames,
  body: (run: PlayRun) => Promise<T>,
): Promise<{ readonly ok: true; readonly value: T } | { readonly ok: false; readonly message: string }> {
  const { projectPath, godotPath, deadlineSeconds } = games;
  const runs = join(projectPath, '.godot', 'gdharness', 'playtest-runs');
  sweepRunDirectories(runs);
  const runDirectory = join(runs, `${Date.now()}-${process.pid}`);
  mkdirSync(join(runDirectory, 'import', 'user'), { recursive: true });
  const chosen = machineSlots({ directory: null, count: null });
  const slots = new EngineSlots(chosen.directory, chosen.count, games.say);
  const launch: EngineLaunch = { godotPath, projectPath, deadlineSeconds, running: new Set(), cores: null };
  const interrupted = (): void => {
    for (const end of launch.running) {
      end();
    }
    slots.releaseAll();
    process.exit(130);
  };
  if (games.ownsProcess) {
    process.once('SIGINT', interrupted);
    process.once('SIGTERM', interrupted);
  }
  const lock = await slots.take();
  try {
    const unimported = await imported(launch, lock, join(runDirectory, 'import'));
    if (unimported !== null) {
      return { ok: false, message: unimported };
    }
    return { ok: true, value: await body({ launch, lock, directory: runDirectory }) };
  } finally {
    slots.release(lock);
    process.off('SIGINT', interrupted);
    process.off('SIGTERM', interrupted);
  }
}

async function imported(launch: EngineLaunch, lock: string, directory: string): Promise<string | null> {
  if ((await importNeeded(launch.projectPath)) === null) {
    return null;
  }
  const log = join(directory, 'import.log');
  const ended: (string | null)[] = [];
  const outcome = await suiteImport(
    launch.godotPath,
    launch.projectPath,
    importStartOf(async (args) => {
      const end = await watchedEngine(launch, lock, args, directory, log, SILENCE_FLOOR_SECONDS);
      ended.push(importEnd(end));
      return end;
    }, log),
  );
  const last = ended.at(-1) ?? null;
  if (last !== null) {
    return `The project could not be imported: ${last}. See ${log}.`;
  }
  return outcome.ok ? null : `The project could not be imported: ${outcome.message} See ${log}.`;
}

async function played(
  launch: EngineLaunch,
  lock: string,
  directory: string,
  file: string,
): Promise<string[]> {
  let plan: PlayPlan;
  try {
    plan = playPlanFile(file);
  } catch (error) {
    if (error instanceof PlayTestError) {
      return [error.message];
    }
    throw error;
  }
  const { result, left } = await playedGame(launch, lock, directory, {
    plan: { steps: plan.steps, watch: plan.watch, maxPausedFrames: plan.maxPausedFrames ?? 0 },
    scene: plan.scene,
    seed: plan.seed,
  });
  return [...stepFaults(result, plan), ...engineFaults(left, null)];
}

export async function playedGame(
  launch: EngineLaunch,
  lock: string,
  directory: string,
  game: { readonly plan: object; readonly scene: string | null; readonly seed: number | null },
): Promise<{ readonly result: string | null; readonly left: Parameters<typeof engineFaults>[0] }> {
  mkdirSync(join(directory, 'user'), { recursive: true });
  const handed = join(directory, 'plan.json');
  const result = join(directory, 'result.json');
  writeFileSync(handed, JSON.stringify({ ...game.plan, result }));
  const log = join(directory, 'engine.log');
  const args = [
    '--headless',
    '--audio-driver',
    'Dummy',
    '--fixed-fps',
    '60',
    '--path',
    launch.projectPath,
    ...(game.scene === null ? [] : [game.scene]),
  ];
  const env = {
    GDHARNESS_PLAYTEST: handed,
    GDHARNESS_RUNTIME_DIR: join(directory, 'runtime'),
    ...(game.seed === null ? {} : { GDHARNESS_SEED: String(game.seed) }),
  };
  const end = await watchedEngine({ ...launch, env }, lock, args, directory, log, SILENCE_FLOOR_SECONDS);
  return {
    result: existsSync(result) ? readFileSync(result, 'utf8') : null,
    left: { name: 'the game', log, end, seconds: 0 },
  };
}

function stepFaults(written: string | null, plan: PlayPlan): string[] {
  let answer: unknown = null;
  try {
    answer = JSON.parse(written ?? 'null');
  } catch {
    // Cut off as the game was ended.
  }
  if (!isRecord(answer)) {
    return [`no step ran: the game ended first, or its runtime autoload is off (${ownLine('runtime on')})`];
  }
  const running = answer['running'];
  if (isRecord(running)) {
    return [
      `the game ended or hung at step ${String(running['step'])}, ${String(running['did'])}, with ${String(answer['not_run'])} of ${plan.steps.length} steps unfinished`,
    ];
  }
  if (answer['passed'] === true) {
    return [];
  }
  const steps = Array.isArray(answer['steps']) ? answer['steps'] : [];
  const last: unknown = steps.at(-1);
  const failed = isRecord(last) ? last : {};
  const error = typeof failed['error'] === 'string' ? failed['error'] : 'not met';
  const why = 'seen' in failed ? `saw ${JSON.stringify(failed['seen'])}` : error;
  return [`step ${String(failed['step'])}, ${String(failed['did'])}: ${why}`];
}
