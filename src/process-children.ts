import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { commandLineWords } from './launch.js';
import { isSameDirectory } from './paths.js';
import { askProcessTable, ProcessTableUnbuilt } from './process-table.js';
import { runHidden as run } from './spawn.js';
import { WindowsAskFailure } from './windows-ask.js';

/**
 * When each of [param pids] started, as milliseconds, for the ones the platform will say. One
 * question for all of them, since on Windows each is a query of its own. A pid left out is one the
 * platform would not say about, never read as gone.
 */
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
    // Read whatever ps printed rather than its exit status: a pid that has gone makes ps exit
    // non-zero after printing the rest. In the C locale, since lstart is a date in words Date.parse
    // reads.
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
    // The platform would not say, which the empty map is.
  }
  return began;
}

/**
 * When each of [param pids] started, from /proc: boot time in whole seconds plus the start in
 * ticks, as psutil reads it. Never late, early by up to a second plus a tick ([method
 * linuxStartEarliest]). `ps -o lstart` cuts again, up to two seconds early.
 */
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
    // After the name, which is in brackets and can hold spaces and brackets. The start is the
    // twenty-second field, and the state after the name the third.
    const ticks = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]);
    if (Number.isInteger(ticks) && ticks >= 0) {
      began.set(pid, booted + Math.round((ticks * 1000) / hertz));
    }
  }
  return began;
}

/**
 * The most [method linuxStartTimes] can date a start early, in milliseconds: just under a second
 * for the boot time and just under a tick for the start.
 */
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
    // Not answered, which is asked again next time.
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

/**
 * Long enough for the operating system to list every process on a busy machine. A stop that asked
 * for the children waits on this once.
 */
export const ASK_TIMEOUT_MS = 15_000;

interface ListedProcess {
  readonly parent: number;
  readonly command: string;
  readonly startedAt?: number;
}

export type ProcessTree = ReadonlyMap<number, ListedProcess>;

/**
 * The whole process table in one ask: parent links and command lines. Asked of the OS because being
 * under this run's process is something a stranger's bench cannot have. One ask, since on Windows
 * each is a query. Undefined when the platform will not say.
 */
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

/**
 * What stopped a listing, as one clause naming what was asked and how it failed. The error's own
 * message is "Command failed:" and the command, which a timeout and a refusal both produce.
 */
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

/**
 * Why the last [method processTree] came back empty, or undefined when it did not. Kept so a
 * failure on a loaded runner shows a timeout from a refusal.
 */
export function whyTheProcessTreeFailed(): string | undefined {
  return lastListingFailure;
}

/**
 * [param printed] as `pid ppid command...` per line into a tree, or `pid ppid started command...`
 * when [param started] says so. Other lines are skipped.
 */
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
    // Zero is a process the system would not date, which is judged as if no time were listed.
    const began = Number(timed[1]);
    tree.set(pid, { parent, command: (timed[2] ?? '').trim(), ...(began > 0 ? { startedAt: began } : {}) });
  }
  return tree;
}

/**
 * Whether [param child]'s link to [param parent] is to the process that started it. Windows keeps a
 * dead parent's number on its orphans and reuses it, and a child cannot start before its parent.
 * Judged only where start times are listed. A gone parent's start is [param since].
 */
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

/**
 * Whether [param listed] is the console host Windows starts for a console program. It is the
 * program's console, not something it started, and ends with the last user of it. Known by its
 * system-directory path, since anything can be called conhost.exe.
 */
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

/**
 * Every process under [param pid], to any depth, nearest first. Ending a game reparents its
 * workers, so read the tree while the parent is there. A Windows console wrapper starts the engine
 * as its child. [param since] is when [param pid] began, for when it may have gone.
 */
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

/**
 * The processes between [param pid] and [param root] in [param tree], nearest first, [param root]
 * included when reached. A chain that leaves the tree or loops ends where it does.
 */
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
  /**
   * The option that makes this run one job that quits, such as `--import`, or null. Such a run
   * loads the editor and plugins, plays nothing and is nobody's editor.
   */
  readonly oneShot: string | null;
}

/**
 * The engine's options that make a run do one job and quit. An editor plugin is handed none of them
 * (`OS.get_cmdline_args()` answered ["--editor"] under --import and --quit-after alike, measured on
 * 4.7.2), so whether a connecting run is an editor is read from its command line.
 */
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

/**
 * Godot's Windows console build: `X_console.exe` starts `X.exe` beside it as its child and forwards
 * the console, so the wrapper is never the game.
 */
export const CONSOLE_WRAPPER = /_console(\.exe)?$/i;

export function plainEngineOf(executable: string): string {
  return executable.replace(CONSOLE_WRAPPER, '$1');
}

/**
 * The editors of [param projectPath] in [param tree], read off their command lines: a Godot
 * executable with `--path` and the editor flag, not one-shot, not the console wrapper. Read from
 * the table because an editor not yet at the bridge is known to nothing else.
 */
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

/**
 * [param command] read as the engine reads its own: executable, then `--path` and its directory,
 * which runs to the next argument-shaped word where the platform does not quote (not Windows). Only
 * up to `--` or `++`, which the engine passes to the game. `%20` is a space.
 */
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
    // A line with a quote is Windows's own, where the directory ends at the quote or next space.
    // Elsewhere an unquoted directory with spaces runs on to the next argument-shaped word.
    if (command.includes('"')) {
      break;
    }
  }
  const named = taken.join(' ').replaceAll('%20', ' ');
  // A relative directory is relative to the process's start folder, which no command line holds.
  return /^(?:[\\/]|[A-Za-z]:[\\/])/.test(named) ? named : null;
}

/**
 * The option that makes process [param pid] one job that quits, null when it has none, or undefined
 * when the platform would not say. Read when an editor connects without a server's mark, to tell a
 * gate's import from somebody's editor.
 */
export async function oneShotOptionOf(pid: number): Promise<string | null | undefined> {
  const tree = await processTree();
  const listed = tree?.get(pid);
  if (listed === undefined || listed.command === '') {
    return undefined;
  }
  return readCommandLine(listed.command).oneShot;
}

function listWindows(): Promise<string> {
  // The start beside the parent link, because the link alone is not to be believed on Windows: see
  // `linked`.
  return askProcessTable('Table()', ASK_TIMEOUT_MS);
}

async function askPosix(): Promise<string> {
  const { stdout } = await run('ps', ['-e', '-o', 'pid=,ppid=,args='], {
    timeout: ASK_TIMEOUT_MS,
    maxBuffer: 16 * 1024 * 1024,
  });
  return stdout;
}
