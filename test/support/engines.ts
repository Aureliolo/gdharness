import { isAbsolute } from 'node:path';
import process from 'node:process';
import { setTimeout as delay } from 'node:timers/promises';
import { alive } from '../../src/alive.js';
import { processTree, whyTheProcessTreeFailed } from '../../src/process-children.js';
import { type SpawnSyncReturns, spawnSyncHidden } from '../../src/spawn.js';

/** One engine ended because it was still holding a fixture's directory, and the directory it held. */
export interface EndedEngine {
  pid: number;
  under: string;
}

/**
 * Ends every process whose command line names one of [param paths] and waits for each to be gone.
 * Asked of the OS because the processes worth ending have no handle: restarted editors, played
 * games, and games handed to a keeper.
 */
export async function endEnginesUnder(...given: string[]): Promise<EndedEngine[]> {
  // A relative path names nothing in particular: "demo" is inside half the command lines on a
  // machine, the other projects' engines among them.
  const paths = given.filter((path) => isAbsolute(path));
  if (paths.length === 0) {
    return [];
  }
  const listed = await listProcesses();

  // A failed listing looks exactly like a machine with nothing to clean up, so it is said out loud.
  if ('failed' in listed || listed.listing.trim() === '') {
    console.warn(
      `could not list processes to clean up engines under ${paths.join(', ')}: ${'failed' in listed ? listed.failed : 'no output'}`,
    );
    return [];
  }

  const ended = endListed(listed.listing, paths);

  // A signal is not an exit, and an engine on its way out still holds its ports, which the next
  // fixture would be handed and then refused by the guard that asks who is listening.
  const deadline = Date.now() + 10_000;
  while (ended.some(({ pid }) => alive(pid)) && Date.now() < deadline) {
    await delay(100);
  }
  const holding = ended.filter(({ pid }) => alive(pid)).map(({ pid }) => pid);
  if (holding.length > 0) {
    console.warn(`engines ${holding.join(', ')} were signalled and are still up; the next case may collide`);
  }
  return ended;
}

/**
 * Waits up to [param withinMs] for every process naming [param path] to have exited, and answers
 * whether none is left. A keeper and helper end themselves a moment after the server stops.
 */
export async function untilNothingRunsUnder(path: string, withinMs: number): Promise<boolean> {
  const spelled = spelledForMatching(path);
  const deadline = Date.now() + withinMs;
  for (;;) {
    const tree = await processTree();
    const running =
      tree === undefined
        ? []
        : [...tree].filter(
            ([pid, { command }]) =>
              pid !== process.pid && names(spelledForMatching(command), spelled) && alive(pid),
          );
    if (running.length === 0) {
      return true;
    }
    if (Date.now() >= deadline) {
      return false;
    }
    await delay(100);
  }
}

/**
 * Every process, matched on its command line alone, since the pinned engine's executable is not
 * called godot.exe. Read from the server's own process table, with a listing of its own where
 * that cannot be read, since a cleanup that sees nothing ends nothing.
 */
async function listProcesses(): Promise<{ listing: string } | { failed: string }> {
  const tree = await processTree();
  if (tree !== undefined) {
    return { listing: [...tree].map(([pid, { command }]) => `${String(pid)} ${command}`).join('\n') };
  }
  if (!saidTheTableFailed) {
    saidTheTableFailed = true;
    console.warn(
      `the process table could not be read, so cleanup lists processes on its own: ${whyTheProcessTreeFailed() ?? 'no answer'}`,
    );
  }
  const own = ownListing();
  return own.status === 0
    ? { listing: own.stdout }
    : { failed: String(own.status ?? own.error?.message ?? 'no output') };
}

/** Whether a cleanup has said that it lists processes on its own, which it says once a run. */
let saidTheTableFailed = false;

function ownListing(): SpawnSyncReturns<string> {
  return process.platform === 'win32'
    ? spawnSyncHidden(
        'powershell',
        [
          '-NoProfile',
          '-Command',
          'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId) $($_.CommandLine)" }',
        ],
        { encoding: 'utf8', timeout: 30_000 },
      )
    : spawnSyncHidden('ps', ['-eo', 'pid=,args='], { encoding: 'utf8', timeout: 30_000 });
}

/** Signals every process of [param listing] whose command line names one of [param paths]. */
function endListed(listing: string, paths: string[]): EndedEngine[] {
  const wanted = paths.map((path) => ({ path, spelled: spelledForMatching(path) }));
  const ended: EndedEngine[] = [];
  for (const line of listing.split('\n')) {
    const [, pid, rest] = /^\s*(\d+)\s+(.*)$/.exec(line.trim()) ?? [];
    if (pid === undefined || rest === undefined || Number(pid) === process.pid) continue;
    const named = spelledForMatching(rest);
    const held = wanted.find(({ spelled }) => names(named, spelled));
    if (held === undefined) continue;
    try {
      process.kill(Number(pid));
      ended.push({ pid: Number(pid), under: held.path });
    } catch {
      // Gone between the listing and here, which is the outcome this is for.
    }
  }
  return ended;
}

function spelledForMatching(path: string): string {
  return path.replaceAll('\\', '/').toLowerCase();
}

/**
 * Whether [param commandLine] names [param path] itself rather than a longer name that begins with
 * it: two directories from one `mkdtemp` prefix differ only in their last characters, and one can be
 * the start of the other.
 */
function names(commandLine: string, path: string): boolean {
  for (let at = commandLine.indexOf(path); at !== -1; at = commandLine.indexOf(path, at + 1)) {
    const after = commandLine[at + path.length];
    if (after === undefined || after === '/' || after === '"' || after === "'" || after === ' ') {
      return true;
    }
  }
  return false;
}
