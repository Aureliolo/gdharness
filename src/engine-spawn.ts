import { closeSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import type { Readable } from 'node:stream';
import { ensureHelperCompiled, HIDDEN_DESKTOP, spawnOnDesktop, windowedDesktop } from './desktop.js';
import { HelperRefused } from './desktop-process.js';
import type { EngineEnd } from './engine-end.js';
import { LANE_FILE } from './engine-lanes.js';
import { type Sample, watching } from './engine-spent.js';
import { helperPid } from './helper-files.js';
import { type ChildProcess, runHidden, spawnHidden } from './spawn.js';

export interface EngineLaunch {
  readonly godotPath: string;
  readonly projectPath: string;
  readonly deadlineSeconds: number | null;
  readonly running: Set<() => void>;
  readonly cores: number | null;
  readonly sample?: () => Promise<Sample>;
  readonly memoryBudgetBytes?: number | null;
  readonly lane?: number;
  readonly windowed?: boolean;
  readonly spawned?: (seedMs: number) => void;
  readonly env?: NodeJS.ProcessEnv;
}

export function heldToCores(
  cores: number | null,
  command: string,
  args: readonly string[],
  platform: NodeJS.Platform = process.platform,
): { command: string; args: string[] } {
  return cores === null || platform !== 'linux'
    ? { command, args: [...args] }
    : { command: 'taskset', args: ['-c', `0-${String(cores - 1)}`, command, ...args] };
}

const SETPRIV_PATHS = ['/usr/bin/setpriv', '/bin/setpriv'];

export function endingWithRunner(
  command: string,
  args: readonly string[],
  platform: NodeJS.Platform = process.platform,
  setpriv: string | null = SETPRIV_PATHS.find((path) => existsSync(path)) ?? null,
): { command: string; args: string[] } {
  return platform !== 'linux' || setpriv === null
    ? { command, args: [...args] }
    : { command: setpriv, args: ['--pdeathsig', 'KILL', '--', command, ...args] };
}

interface HelperFiles {
  readonly error: string;
  readonly how: string;
  readonly pid: string;
  readonly step: string;
  readonly exit: string;
}

export interface StartedEngine {
  readonly kind: 'started';
  readonly child: ChildProcess;
  readonly stop: () => void;
  readonly piped: readonly Readable[] | null;
  readonly helper: HelperFiles | null;
}

type Started = StartedEngine | { readonly kind: 'refused'; readonly end: EngineEnd };

interface EngineStart {
  readonly launch: EngineLaunch;
  readonly args: readonly string[];
  readonly directory: string;
  readonly lane: number;
  readonly output: number;
  readonly env: NodeJS.ProcessEnv;
}

export async function startEngine(start: EngineStart): Promise<Started> {
  let started: Started | undefined;
  try {
    // Every engine on a desktop of its own, headless too: a failed start shows a modal alert even with --headless.
    started = process.platform === 'win32' ? await startOnHiddenDesktop(start) : startOnThisDesktop(start);
    return started;
  } finally {
    if (started?.kind !== 'started' || started.piped === null) {
      closeSync(start.output);
    }
  }
}

async function startOnHiddenDesktop(start: EngineStart): Promise<Started> {
  const { launch, args, directory, lane, env } = start;
  const where = 'on a desktop of its own';
  const compiled = await ensureHelperCompiled();
  if (compiled !== null) {
    return {
      kind: 'refused',
      end: { code: null, signal: null, ended: `the engine could not be started ${where}: ${compiled}` },
    };
  }
  const how = {
    desktop: launch.windowed === true ? windowedDesktop(lane) : HIDDEN_DESKTOP,
    directory: launch.projectPath,
    endsWithHelper: true,
    scratch: directory,
    stop: join(directory, 'stop'),
    exit: join(directory, 'exit'),
    lane: { file: join(directory, LANE_FILE), number: lane },
    ...(launch.cores === null ? {} : { affinity: (1n << BigInt(launch.cores)) - 1n }),
  };
  // A pipe, not a file: on Windows an engine spends 1.5 to 4 ms a line writing to a file and 0.04 ms to a pipe.
  let onDesktop: ReturnType<typeof spawnOnDesktop>;
  try {
    onDesktop = spawnOnDesktop(how, launch.godotPath, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      env,
      cwd: directory,
    });
  } catch (error) {
    if (error instanceof HelperRefused) {
      return { kind: 'refused', end: { code: null, signal: null, ended: error.message } };
    }
    throw error;
  }
  const helped = onDesktop.child;
  return {
    kind: 'started',
    child: helped,
    stop: () => {
      onDesktop.stop();
    },
    piped: [helped.stdout, helped.stderr].filter((stream): stream is Readable => stream !== null),
    helper: {
      error: onDesktop.files.error,
      how: where,
      pid: onDesktop.files.pid,
      step: onDesktop.files.step,
      exit: onDesktop.files.exit,
    },
  };
}

function startOnThisDesktop(start: EngineStart): StartedEngine {
  const { launch, args, output, env } = start;
  const ending = endingWithRunner(launch.godotPath, args);
  const held = heldToCores(launch.cores, ending.command, ending.args);
  const child = spawnHidden(held.command, held.args, {
    stdio: ['ignore', output, output],
    env,
    cwd: launch.projectPath,
    detached: true,
  });
  return {
    kind: 'started',
    child,
    stop: () => {
      endTree(child);
    },
    piped: null,
    helper: null,
  };
}

export function engineAt(started: StartedEngine): number | undefined {
  return started.helper === null ? started.child.pid : helperPid(started.helper.pid);
}

export function foundEngine(engine: number): void {
  watching(engine, true);
}

function endTree(child: ChildProcess): void {
  if (child.pid === undefined) {
    return;
  }
  if (process.platform === 'win32') {
    runHidden('taskkill', ['/T', '/F', '/PID', String(child.pid)]).catch(() => {
      // gone
    });
    return;
  }
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    // gone
  }
}
