import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { commandLineWords } from './launch.js';
import { isSameDirectory } from './paths.js';
import { askProcessTable, ProcessTableUnbuilt } from './process-table.js';
import { runHidden as run } from './spawn.js';
import { WindowsAskFailure } from './windows-ask.js';

export async function startTimesOf(pids: readonly number[]): Promise<Map<number, number>> {
  const began = new Map<number, number>();
  if (pids.length === 0) {
    return began;
  }
  try {
    if (process.platform === 'win32') {
      const said = await askProcessTable(`Starts('${pids.join(',')}')`, ASK_TIMEOUT_MS);
      for (const line of said.split('\n')) {
        const found = /^\s*(\d+)\s+(\d+)\s*$/.exec(line);
        if (found?.[1] !== undefined && found[2] !== undefined) {
          began.set(Number(found[1]), Number(found[2]));
        }
      }
      return began;
    }
    if (process.platform === 'linux') {
      return await linuxStartTimes(pids);
    }
    // A pid that has gone makes ps exit non-zero after printing the rest, so read the output. C locale,
    // since lstart is a date in words Date.parse reads.
    const said = await printedBy('ps', ['-p', pids.join(','), '-o', 'pid=,lstart='], {
      ...process.env,
      LC_ALL: 'C',
    });
    for (const line of said.split('\n')) {
      const found = /^\s*(\d+)\s+(.+)$/.exec(line);
      const at = Date.parse(found?.[2]?.trim() ?? '');
      if (found?.[1] !== undefined && !Number.isNaN(at)) {
        began.set(Number(found[1]), at);
      }
    }
  } catch {
    // The platform would not say.
  }
  return began;
}

async function linuxStartTimes(pids: readonly number[]): Promise<Map<number, number>> {
  const began = new Map<number, number>();
  const hertz = await ticksPerSecond();
  let booted: number;
  try {
    booted = Number(/^btime\s+(\d+)$/m.exec(readFileSync('/proc/stat', 'utf8'))?.[1] ?? Number.NaN) * 1000;
  } catch {
    return began;
  }
  if (hertz === null || Number.isNaN(booted)) {
    return began;
  }
  for (const pid of pids) {
    let stat: string;
    try {
      stat = readFileSync(`/proc/${String(pid)}/stat`, 'utf8');
    } catch {
      continue;
    }
    const ticks = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]);
    if (Number.isInteger(ticks) && ticks >= 0) {
      began.set(pid, booted + Math.round((ticks * 1000) / hertz));
    }
  }
  return began;
}

export async function linuxStartEarliest(): Promise<number> {
  return 1000 + Math.ceil(1000 / ((await ticksPerSecond()) ?? 100));
}

let ticksAnswered: number | undefined;

async function ticksPerSecond(): Promise<number | null> {
  if (ticksAnswered !== undefined) {
    return ticksAnswered;
  }
  try {
    const hertz = Number((await run('getconf', ['CLK_TCK'], { timeout: ASK_TIMEOUT_MS })).stdout.trim());
    if (Number.isInteger(hertz) && hertz > 0) {
      ticksAnswered = hertz;
      return hertz;
    }
  } catch {
    // The platform would not say.
  }
  return null;
}

function printedBy(command: string, args: readonly string[], env: NodeJS.ProcessEnv): Promise<string> {
  return run(command, args, { timeout: ASK_TIMEOUT_MS, env }).then(
    ({ stdout }) => stdout,
    (error: unknown) => {
      const printed = error instanceof Error && 'stdout' in error ? error.stdout : undefined;
      return typeof printed === 'string' ? printed : '';
    },
  );
}

export const ASK_TIMEOUT_MS = 15_000;

// The first listing also starts PowerShell, which on a loaded machine takes far longer than later ones.
const WINDOWS_LISTING_TIMEOUT_MS = 45_000;

interface ListedProcess {
  readonly parent: number;
  readonly command: string;
  readonly startedAt?: number;
}

export type ProcessTree = ReadonlyMap<number, ListedProcess>;

export async function processTree(): Promise<ProcessTree | undefined> {
  try {
    const tree =
      process.platform === 'win32'
        ? parseProcessTable(await listWindows(), true)
        : parseProcessTable(await askPosix());
    lastListingFailure = undefined;
    return tree;
  } catch (error) {
    lastListingFailure = listingFailure(error);
    return undefined;
  }
}

let lastListingFailure: string | undefined;

function howTheListingEnded(failed: {
  readonly killed?: boolean;
  readonly signal?: string | null;
  readonly code?: string | number | null;
}): string {
  if (failed.killed === true) {
    return `was killed after the ${ASK_TIMEOUT_MS}ms budget${failed.signal ? ` (${failed.signal})` : ''}`;
  }
  if (failed.signal) {
    return `was ended by ${failed.signal}`;
  }
  return failed.code !== undefined && failed.code !== null ? `exited with ${failed.code}` : 'failed';
}

export function listingFailure(error: unknown): string {
  if (error instanceof WindowsAskFailure || error instanceof ProcessTableUnbuilt) {
    return error.message;
  }
  if (!(error instanceof Error)) {
    return String(error);
  }
  const failed = error as Error & {
    cmd?: string;
    killed?: boolean;
    signal?: string | null;
    code?: string | number | null;
    stderr?: unknown;
  };
  const how = howTheListingEnded(failed);
  const said = typeof failed.stderr === 'string' ? failed.stderr.trim() : '';
  const asked = basename((failed.cmd ?? '').split(' ')[0] ?? '') || 'the listing';
  return `${asked} ${how}${said === '' ? ', with nothing on stderr' : `, and stderr held: ${said.slice(0, 400)}`}`;
}

export function whyTheProcessTreeFailed(): string | undefined {
  return lastListingFailure;
}

export function parseProcessTable(printed: string, started = false): ProcessTree {
  const tree = new Map<number, ListedProcess>();
  for (const line of printed.split(/\r?\n/)) {
    const fields = /^\s*(\d+)\s+(\d+)(?:\s+(.*))?$/.exec(line);
    if (fields === null) {
      continue;
    }
    const pid = Number(fields[1]);
    const parent = Number(fields[2]);
    const rest = (fields[3] ?? '').trim();
    if (pid <= 0) {
      continue;
    }
    if (!started) {
      tree.set(pid, { parent, command: rest });
      continue;
    }
    const timed = /^(\d+)(?:\s+(.*))?$/.exec(rest);
    if (timed === null) {
      continue;
    }
    const began = Number(timed[1]);
    tree.set(pid, { parent, command: (timed[2] ?? '').trim(), ...(began > 0 ? { startedAt: began } : {}) });
  }
  return tree;
}

function linked(tree: ProcessTree, child: number, parent: number, since?: number): boolean {
  const from = tree.get(child);
  const began = tree.get(parent)?.startedAt ?? since;
  if (from === undefined || from.parent !== parent) {
    return false;
  }
  if (from.startedAt === undefined || began === undefined) {
    return true;
  }
  return from.startedAt >= began;
}

function isConsoleHost(listed: ListedProcess): boolean {
  const executable = commandLineWords(listed.command)[0];
  if (executable === undefined) {
    return false;
  }
  const host = `${process.env['SystemRoot'] ?? 'C:\\Windows'}\\System32\\conhost.exe`;
  return (
    executable
      .replace(/^\\\?\?\\/, '')
      .replaceAll('/', '\\')
      .toLowerCase() === host.toLowerCase()
  );
}

function childrenIn(tree: ProcessTree, pid: number, since?: number): number[] {
  const children: number[] = [];
  for (const [child, listed] of tree) {
    if (linked(tree, child, pid, since) && !isConsoleHost(listed)) {
      children.push(child);
    }
  }
  return children;
}

export function descendantsIn(tree: ProcessTree, pid: number, since?: number): number[] {
  const found: number[] = [];
  const queue = [pid];
  const seen = new Set<number>([pid]);
  while (queue.length > 0) {
    const next = queue.shift();
    if (next === undefined) {
      break;
    }
    for (const child of childrenIn(tree, next, next === pid ? since : undefined)) {
      if (!seen.has(child)) {
        seen.add(child);
        found.push(child);
        queue.push(child);
      }
    }
  }
  return found;
}

export function ancestorsIn(tree: ProcessTree, pid: number, root: number): number[] {
  const chain: number[] = [];
  const seen = new Set<number>([pid]);
  let child = pid;
  let parent = tree.get(pid)?.parent;
  while (parent !== undefined && !seen.has(parent) && linked(tree, child, parent)) {
    chain.push(parent);
    if (parent === root) {
      break;
    }
    seen.add(parent);
    child = parent;
    parent = tree.get(parent)?.parent;
  }
  return chain;
}

export interface CommandLineRead {
  readonly executable: string;
  readonly projectPath: string | null;
  readonly editor: boolean;
  readonly oneShot: string | null;
}

// An editor plugin sees only ["--editor"] under --import and --quit-after alike, so a connecting
// run is told an editor from its command line.
const ONE_SHOT_OPTIONS: ReadonlySet<string> = new Set([
  '--import',
  '--quit',
  '--quit-after',
  '--export-release',
  '--export-debug',
  '--export-pack',
  '--export-patch',
  '--doctool',
  '--gdscript-docs',
  '--script',
  '-s',
  '--check-only',
  '--build-solutions',
  '--dump-gdextension-interface',
  '--dump-extension-api',
  '--dump-extension-api-with-docs',
  '--validate-extension-api',
  '--convert-3to4',
  '--validate-conversion-3to4',
]);

export const CONSOLE_WRAPPER = /_console(\.exe)?$/i;

export function plainEngineOf(executable: string): string {
  return executable.replace(CONSOLE_WRAPPER, '$1');
}

export function editorsOfProjectIn(tree: ProcessTree, projectPath: string): number[] {
  const found: number[] = [];
  for (const [pid, listed] of tree) {
    const read = readCommandLine(listed.command);
    if (
      read.editor &&
      read.oneShot === null &&
      read.projectPath !== null &&
      /godot/i.test(read.executable) &&
      !CONSOLE_WRAPPER.test(read.executable) &&
      isSameDirectory(read.projectPath, projectPath)
    ) {
      found.push(pid);
    }
  }
  return found.toSorted((a, b) => a - b);
}

const RESOURCE_FILE = /\.(?:tscn|scn|gd|tres|res)$/i;

export function readCommandLine(command: string): CommandLineRead {
  const all = commandLineWords(command);
  const separator = all.findIndex((word) => word === '--' || word === '++');
  const words = separator === -1 ? all : all.slice(0, separator);
  const executable = words[0] === undefined ? '' : basename(words[0].replaceAll('\\', '/'));
  const at = words.indexOf('--path');
  const projectPath = at !== -1 && at + 1 < words.length ? pathAfter(words.slice(at + 1), command) : null;
  return {
    executable,
    projectPath,
    editor: words.some((word) => word === '-e' || word === '--editor'),
    oneShot: words.find((word) => ONE_SHOT_OPTIONS.has(word)) ?? null,
  };
}

function pathAfter(words: readonly string[], command: string): string | null {
  const taken: string[] = [];
  for (const word of words) {
    if (taken.length > 0 && (word.startsWith('-') || /^[a-z]+:\/\//.test(word) || RESOURCE_FILE.test(word))) {
      break;
    }
    taken.push(word);
    if (command.includes('"')) {
      break;
    }
  }
  const named = taken.join(' ').replaceAll('%20', ' ');
  return /^(?:[\\/]|[A-Za-z]:[\\/])/.test(named) ? named : null;
}

export async function oneShotOptionOf(pid: number): Promise<string | null | undefined> {
  const tree = await processTree();
  const listed = tree?.get(pid);
  if (listed === undefined || listed.command === '') {
    return undefined;
  }
  return readCommandLine(listed.command).oneShot;
}

function listWindows(): Promise<string> {
  return askProcessTable('Table()', WINDOWS_LISTING_TIMEOUT_MS);
}

async function askPosix(): Promise<string> {
  const { stdout } = await run('ps', ['-e', '-o', 'pid=,ppid=,args='], {
    timeout: ASK_TIMEOUT_MS,
    maxBuffer: 16 * 1024 * 1024,
  });
  return stdout;
}
