import { readlinkSync, realpathSync } from 'node:fs';
import { basename } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { alive } from './alive.js';
import { linuxStartEarliest, processTree, startTimesOf } from './process-children.js';
import { loadingTheTable } from './process-table.js';
import { runHidden, spawnHidden } from './spawn.js';

/**
 * The process a game restarts itself into with `OS.set_restart_on_exit`. The keeper follows it
 * once the game exits, so the restart stays one run to whoever started it.
 */

/**
 * How long before a game's exit its successor is started. The engine starts it late in teardown,
 * measured 25 to 50ms before the exit on 4.7.2, while the keeper may see the exit up to two seconds
 * later. The rest is room for a loaded machine.
 */
export const RESTARTED_WITHIN_MS = 2000;

const LIST_WITHIN_MS = 15_000;

const EXIT_TIME_WITHIN_MS = 5000;

export interface ExitWatch {
  /** The kernel's exit time, or `seenAt` where not told in time. A loaded machine sees exits seconds late. Windows only. */
  endedBy(seenAt: number): Promise<number>;
}

/** The kernel's exit time when it comes in time and falls between spawn and sighting, else `seenAt`. Others are a reused pid's. */
export async function exitDateOf(
  told: Promise<number | null>,
  spawnedAt: number,
  seenAt: number,
  withinMs = EXIT_TIME_WITHIN_MS,
): Promise<number> {
  const at = await Promise.race([told, delay(withinMs, null, { ref: false })]);
  return at !== null && at >= spawnedAt && at <= seenAt ? at : seenAt;
}

/** Holds the game's process to read its exit time. A game that ended before the holder is up keeps its sighting. */
export function watchExit(pid: number, spawnedAt: number): ExitWatch {
  if (process.platform !== 'win32') {
    return { endedBy: (seenAt) => Promise.resolve(seenAt) };
  }
  const told = (async (): Promise<number | null> => {
    let loading: string;
    try {
      loading = await loadingTheTable();
    } catch {
      return null;
    }
    const script = [
      '[Console]::OutputEncoding = [Text.Encoding]::UTF8',
      loading,
      `[Console]::Out.Write([GdhProcessTable]::ExitTimeOf(${String(pid)}, ${String(spawnedAt - 1000)}))`,
    ].join('\n');
    const started = spawnHidden(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-EncodedCommand',
        Buffer.from(script, 'utf16le').toString('base64'),
      ],
      { stdio: ['ignore', 'pipe', 'ignore'] },
    );
    let said = '';
    started.stdout.on('data', (chunk: Buffer) => {
      said += chunk.toString('utf8');
    });
    await new Promise<void>((resolve) => {
      started.once('close', () => {
        resolve();
      });
      started.once('error', () => {
        resolve();
      });
    });
    return /^\d+$/.test(said.trim()) ? Number(said.trim()) : null;
  })();
  return { endedBy: (seenAt) => exitDateOf(told, spawnedAt, seenAt) };
}

const POLL_MS = 250;

interface ListedSuccessor {
  readonly pid: number;
  /** Up to a second early on POSIX, which dates no finer. */
  readonly startedAt: number;
  readonly command: string;
}

export interface Followed {
  readonly successor: ListedSuccessor;
  readonly ended: Promise<{ readonly code: number | null }>;
}

/** `ps` prints no quotes, so a folder with a space, as Steam's `Godot Engine` is, runs to the first option. */
function executableOf(command: string): string {
  const quoted = /^"([^"]*)"/.exec(command);
  const program = quoted?.[1] ?? command.split(/\s+-/, 1)[0] ?? command;
  return basename(program.trim().replaceAll('\\', '/'));
}

/**
 * The one listed process the exited game restarted into, or null when there is not exactly one.
 * `early` is how many milliseconds the listing can date a start before it happened.
 */
export function successorAmong(
  listed: readonly ListedSuccessor[],
  exitedPid: number,
  engine: string,
  notBefore: number,
  exitedAt: number,
  early: number,
): ListedSuccessor | null {
  const fold = (name: string): string => (process.platform === 'win32' ? name.toLowerCase() : name);
  const wanted = fold(basename(engine.replaceAll('\\', '/')));
  const found = listed.filter(
    (one) =>
      one.pid !== exitedPid &&
      fold(executableOf(one.command)) === wanted &&
      one.startedAt + early >= notBefore &&
      one.startedAt + early >= exitedAt - RESTARTED_WITHIN_MS,
  );
  return found.length === 1 ? (found[0] ?? null) : null;
}

/**
 * The process the exited game restarted into, followed until it ends, or null when there is none.
 * Windows: one PowerShell holds a handle to each child as listed, which pins the pid and the exit
 * code. POSIX: init adopts it, so only the inherited `transcript` ties it to this run.
 */
export async function followSuccessor(
  exitedPid: number,
  engine: string,
  notBefore: number,
  exitedAt: number,
  transcript: string | undefined,
  watch?: ExitWatch,
): Promise<Followed | null> {
  if (process.platform === 'win32') {
    return await followOnWindows(
      exitedPid,
      engine,
      notBefore,
      watch === undefined ? exitedAt : await watch.endedBy(exitedAt),
    );
  }
  return transcript === undefined
    ? null
    : await followOnPosix(exitedPid, engine, notBefore, exitedAt, transcript);
}

async function followOnWindows(
  exitedPid: number,
  engine: string,
  notBefore: number,
  exitedAt: number,
): Promise<Followed | null> {
  let loading: string;
  try {
    loading = await loadingTheTable();
  } catch {
    return null;
  }
  const script = [
    '[Console]::OutputEncoding = [Text.Encoding]::UTF8',
    loading,
    `[Console]::Out.Write([GdhProcessTable]::HoldChildren(${exitedPid}))`,
    "'listed'",
    '$chosen = [Console]::In.ReadLine()',
    'if ($chosen) { [GdhProcessTable]::WaitFor([int]$chosen) }',
  ].join('\n');
  const holder = spawnHidden(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-EncodedCommand',
      Buffer.from(script, 'utf16le').toString('base64'),
    ],
    { stdio: ['pipe', 'pipe', 'ignore'] },
  );
  let said = '';
  const closed = new Promise<void>((resolve) => {
    holder.once('close', () => {
      resolve();
    });
    holder.once('error', () => {
      resolve();
    });
  });
  const listed = await new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => {
      resolve(false);
    }, LIST_WITHIN_MS);
    holder.stdout.on('data', (chunk: Buffer) => {
      said += chunk.toString('utf8');
      if (/^listed\r?$/m.test(said)) {
        clearTimeout(timer);
        resolve(true);
      }
    });
    void closed.then(() => {
      clearTimeout(timer);
      resolve(/^listed\r?$/m.test(said));
    });
  });
  if (!listed) {
    holder.kill();
    return null;
  }
  const candidates: ListedSuccessor[] = [];
  for (const line of said.split(/\r?\n/)) {
    const fields = /^(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (fields?.[1] !== undefined && fields[2] !== undefined && fields[3] !== undefined) {
      candidates.push({ pid: Number(fields[1]), startedAt: Number(fields[2]), command: fields[3].trim() });
    }
  }
  const successor = successorAmong(candidates, exitedPid, engine, notBefore, exitedAt, 0);
  holder.stdin.end(successor === null ? '\n' : `${String(successor.pid)}\n`);
  if (successor === null) {
    return null;
  }
  const ended = closed.then(() => {
    const told = /^exit (-?\d+)\r?$/m.exec(said);
    return { code: told?.[1] === undefined ? null : Number(told[1]) };
  });
  return { successor, ended };
}

async function followOnPosix(
  exitedPid: number,
  engine: string,
  notBefore: number,
  exitedAt: number,
  transcript: string,
): Promise<Followed | null> {
  // Linux dates a start from /proc, up to a second and a tick early. macOS's ps cuts to the second.
  const linux = process.platform === 'linux';
  const early = linux ? await linuxStartEarliest() : 1000;
  const tree = await processTree();
  if (tree === undefined) {
    return null;
  }
  const wanted = basename(engine.replaceAll('\\', '/'));
  const runningEngine = [...tree].filter(([, one]) => executableOf(one.command) === wanted);
  const dated = await startTimesOf(runningEngine.map(([pid]) => pid));
  const listed: ListedSuccessor[] = [];
  for (const [pid, one] of runningEngine) {
    const startedAt = dated.get(pid);
    if (startedAt !== undefined) {
      listed.push({ pid, startedAt, command: one.command });
    }
  }
  const timely = listed.filter(
    (one) => successorAmong([one], exitedPid, engine, notBefore, exitedAt, early) !== null,
  );
  const ours = canonical(transcript);
  const candidates: ListedSuccessor[] = [];
  for (const one of timely) {
    const writing = await outputOf(one.pid);
    if (writing !== null && canonical(writing) === ours) {
      candidates.push(one);
    }
  }
  const successor = successorAmong(candidates, exitedPid, engine, notBefore, exitedAt, early);
  if (successor === null) {
    return null;
  }
  const ended = (async () => {
    while (alive(successor.pid)) {
      await delay(POLL_MS);
    }
    return { code: null };
  })();
  return { successor, ended };
}

async function outputOf(pid: number): Promise<string | null> {
  if (process.platform === 'linux') {
    try {
      return readlinkSync(`/proc/${String(pid)}/fd/1`);
    } catch {
      return null;
    }
  }
  try {
    const { stdout } = await runHidden('lsof', ['-a', '-p', String(pid), '-d', '1', '-Fn'], {
      timeout: LIST_WITHIN_MS,
    });
    const named = stdout.split('\n').find((line) => line.startsWith('n'));
    return named === undefined ? null : named.slice(1);
  } catch {
    return null;
  }
}

function canonical(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}
