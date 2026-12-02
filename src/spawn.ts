import {
  ChildProcess,
  type ChildProcessByStdio,
  type ChildProcessWithoutNullStreams,
  type ExecFileOptions,
  type ExecFileSyncOptionsWithStringEncoding,
  execFile,
  execFileSync,
  type SpawnOptions,
  type SpawnOptionsWithoutStdio,
  type SpawnOptionsWithStdioTuple,
  type SpawnSyncOptions,
  type SpawnSyncOptionsWithStringEncoding,
  type SpawnSyncReturns,
  type StdioNull,
  type StdioPipe,
  spawn,
  spawnSync,
} from 'node:child_process';
import type { Readable, Writable } from 'node:stream';
import { mendBeforeStart, programArgumentsOf } from './uid-cache.js';

/**
 * The one way this package and its tests start a process, so every one starts with no window.
 * A process with no console gives each console program it starts a console window, which
 * `windowsHide` prevents. A regression refuses `child_process` and `Bun.spawn` elsewhere.
 */

export type {
  ChildProcess,
  ChildProcessWithoutNullStreams,
  SpawnOptions,
  SpawnSyncReturns,
} from 'node:child_process';

/** A process some other process started and reports on, filled in by `desktop-process.ts`. */
export class RelayedChild extends ChildProcess {}

export function unstartedChild(): ChildProcess {
  return new ChildProcess();
}

/** Only the arguments before a bare `--` are the program's own. What follows belongs to the game. */
function mendProjectOf(command: string, args: readonly string[], cwd: string | URL | undefined): void {
  const own = programArgumentsOf(command, args);
  const end = own.indexOf('--');
  mendBeforeStart(end < 0 ? own : own.slice(0, end), cwd);
}

type Stdio = StdioNull | StdioPipe;
type Piped<S extends Stdio, Stream> = S extends StdioPipe ? Stream : null;

export function spawnHidden<I extends Stdio, O extends Stdio, E extends Stdio>(
  command: string,
  args: readonly string[],
  options: SpawnOptionsWithStdioTuple<I, O, E>,
): ChildProcessByStdio<Piped<I, Writable>, Piped<O, Readable>, Piped<E, Readable>>;
export function spawnHidden(
  command: string,
  args: readonly string[],
  options?: SpawnOptionsWithoutStdio,
): ChildProcessWithoutNullStreams;
export function spawnHidden(command: string, args: readonly string[], options: SpawnOptions): ChildProcess;
export function spawnHidden(
  command: string,
  args: readonly string[],
  options: SpawnOptions = {},
): ChildProcess {
  mendProjectOf(command, args, options.cwd);
  return spawn(command, [...args], { ...options, windowsHide: true });
}

/**
 * A game, whose window is what it is run for. Windows applies the hiding flag to the first window
 * as well as the console, so hiding would hide the game.
 */
export function spawnShown(
  command: string,
  args: readonly string[],
  options: SpawnOptions = {},
): ChildProcess {
  mendProjectOf(command, args, options.cwd);
  return spawn(command, [...args], { ...options, windowsHide: false });
}

export function runHidden(
  command: string,
  args: readonly string[],
  options: ExecFileOptions = {},
): Promise<{ stdout: string; stderr: string }> {
  mendProjectOf(command, args, options.cwd ?? undefined);
  return new Promise((resolve, reject) => {
    execFile(
      command,
      [...args],
      { ...options, encoding: 'utf8', windowsHide: true },
      (error: Error | null, stdout: string, stderr: string) => {
        if (error !== null) {
          Object.assign(error, { stdout, stderr });
          reject(error);
          return;
        }
        resolve({ stdout, stderr });
      },
    );
  });
}

export function runSyncHidden(
  command: string,
  args: readonly string[],
  options: ExecFileSyncOptionsWithStringEncoding,
): string {
  mendProjectOf(command, args, options.cwd ?? undefined);
  return execFileSync(command, [...args], { ...options, windowsHide: true });
}

export function spawnSyncHidden(
  command: string,
  args: readonly string[],
  options: SpawnSyncOptionsWithStringEncoding,
): SpawnSyncReturns<string>;
export function spawnSyncHidden(
  command: string,
  args: readonly string[],
  options?: SpawnSyncOptions,
): SpawnSyncReturns<Buffer>;
export function spawnSyncHidden(
  command: string,
  args: readonly string[],
  options: SpawnSyncOptions = {},
): SpawnSyncReturns<string | Buffer> {
  mendProjectOf(command, args, options.cwd);
  return spawnSync(command, [...args], { ...options, windowsHide: true });
}
