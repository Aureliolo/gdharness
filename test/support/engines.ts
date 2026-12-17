import { isAbsolute } from 'node:path';
import process from 'node:process';
import { setTimeout as delay } from 'node:timers/promises';
import { alive } from '../../src/alive.js';
import { processTree, whyTheProcessTreeFailed } from '../../src/process-children.js';
import { type SpawnSyncReturns, spawnSyncHidden } from '../../src/spawn.js';

export interface EndedEngine {
  pid: number;
  under: string;
}

export async function endEnginesUnder(...given: string[]): Promise<EndedEngine[]> {
  const paths = given.filter((path) => isAbsolute(path));
  if (paths.length === 0) {
    return [];
  }
  const listed = await listProcesses();

  if ('failed' in listed || listed.listing.trim() === '') {
    console.warn(
      `could not list processes to clean up engines under ${paths.join(', ')}: ${'failed' in listed ? listed.failed : 'no output'}`,
    );
    return [];
  }

  const ended = endListed(listed.listing, paths);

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
      // gone before the signal
    }
  }
  return ended;
}

function spelledForMatching(path: string): string {
  return path.replaceAll('\\', '/').toLowerCase();
}

function names(commandLine: string, path: string): boolean {
  for (let at = commandLine.indexOf(path); at !== -1; at = commandLine.indexOf(path, at + 1)) {
    const after = commandLine[at + path.length];
    if (after === undefined || after === '/' || after === '"' || after === "'" || after === ' ') {
      return true;
    }
  }
  return false;
}
