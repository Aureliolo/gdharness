import { readlinkSync, realpathSync } from 'node:fs';
import { basename } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { alive } from './alive.js';
import { linuxStartEarliest, processTree, startTimesOf } from './process-children.js';
import { loadingTheTable, type TableSession, tableSession } from './process-table.js';
import { runHidden, spawnHidden } from './spawn.js';

export const RESTARTED_WITHIN_MS = 2000;

const LIST_WITHIN_MS = 15_000;

const EXIT_TIME_WITHIN_MS = 5000;

export interface ExitWatch {
  endedBy(seenAt: number): Promise<number>;
}

export async function exitDateOf(
  told: Promise<number | null>,
  spawnedAt: number,
  seenAt: number,
  withinMs = EXIT_TIME_WITHIN_MS,
): Promise<number> {
  const at = await Promise.race([told, delay(withinMs, null, { ref: false })]);
  return at !== null && at >= spawnedAt && at <= seenAt ? at : seenAt;
}

export function watchExit(pid: number, spawnedAt: number): ExitWatch {
  if (process.platform !== 'win32') {
    return { endedBy: (seenAt) => Promise.resolve(seenAt) };
  }
  const told = (async (): Promise<number | null> => {
    const call = `ExitTimeOf(${String(pid)}, ${String(spawnedAt - 1000)})`;
    const session = await tableSession();
    let said: string;
    if (session === null) {
      said = await exitTimeThroughPowerShell(call);
    } else {
      said = (await session.ask(call)) ?? '';
      session.end();
    }
    return /^\d+$/.test(said.trim()) ? Number(said.trim()) : null;
  })();
  return { endedBy: (seenAt) => exitDateOf(told, spawnedAt, seenAt) };
}

async function exitTimeThroughPowerShell(call: string): Promise<string> {
  let loading: string;
  try {
    loading = await loadingTheTable();
  } catch {
    return '';
  }
  const script = [
    '[Console]::OutputEncoding = [Text.Encoding]::UTF8',
    loading,
    `[Console]::Out.Write([GdhProcessTable]::${call})`,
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
  return said;
}

const POLL_MS = 250;

interface ListedSuccessor {
  readonly pid: number;
  readonly startedAt: number;
  readonly command: string;
}

export interface Followed {
  readonly successor: ListedSuccessor;
  readonly ended: Promise<{ readonly code: number | null }>;
}

function executableOf(command: string): string {
  const quoted = /^"([^"]*)"/.exec(command);
  const program = quoted?.[1] ?? command.split(/\s+-/, 1)[0] ?? command;
  return basename(program.trim().replaceAll('\\', '/'));
}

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

interface HeldChildren {
  readonly listed: string;
  choose(pid: number | null): Promise<string>;
}

async function heldByTheProgram(session: TableSession, exitedPid: number): Promise<HeldChildren | null> {
  const listed = await Promise.race([
    session.ask(`HoldChildren(${String(exitedPid)})`),
    delay(LIST_WITHIN_MS, null, { ref: false }),
  ]);
  if (listed === null) {
    session.kill();
    return null;
  }
  return {
    listed,
    async choose(pid) {
      const said = pid === null ? null : await session.ask(`WaitFor(${String(pid)})`);
      session.end();
      return said ?? '';
    },
  };
}

async function heldByPowerShell(exitedPid: number): Promise<HeldChildren | null> {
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
  return {
    listed: said,
    async choose(pid) {
      holder.stdin.end(pid === null ? '\n' : `${String(pid)}\n`);
      if (pid !== null) {
        await closed;
      }
      return said;
    },
  };
}

async function followOnWindows(
  exitedPid: number,
  engine: string,
  notBefore: number,
  exitedAt: number,
): Promise<Followed | null> {
  const session = await tableSession();
  const held =
    session === null ? await heldByPowerShell(exitedPid) : await heldByTheProgram(session, exitedPid);
  if (held === null) {
    return null;
  }
  const candidates: ListedSuccessor[] = [];
  for (const line of held.listed.split(/\r?\n/)) {
    const fields = /^(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (fields?.[1] !== undefined && fields[2] !== undefined && fields[3] !== undefined) {
      candidates.push({ pid: Number(fields[1]), startedAt: Number(fields[2]), command: fields[3].trim() });
    }
  }
  const successor = successorAmong(candidates, exitedPid, engine, notBefore, exitedAt, 0);
  const waited = held.choose(successor?.pid ?? null);
  if (successor === null) {
    return null;
  }
  const ended = waited.then((said) => {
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
