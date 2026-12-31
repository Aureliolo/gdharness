import { existsSync, readdirSync, readFileSync, statSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { alive } from './alive.js';
import { isSameDirectory } from './paths.js';
import { startTimesOf } from './process-children.js';
import { runtimeDirectories } from './runtime-directories.js';
import { asParams, readNumber, readParams, readString } from './tool-args.js';

export const RUNTIME_PROTOCOL = 3;

const ANNOUNCEMENT_PATTERN = /^runtime-(\d+)\.json$/;

export interface RuntimeEndpoint {
  readonly pid: number;
  readonly port: number;
  readonly address: string;
  readonly project: { readonly name: string; readonly path: string };
  readonly file: string;
  readonly key?: string;
  readonly editorPid?: number;
  readonly announcedAt?: number;
  readonly userDir?: string;
  readonly exported?: true;
  readonly addon: LoadedAddon;
}

interface LoadedAddon {
  readonly version: string;
  readonly digest: string;
}

const ERROR_REPORT_PATTERN = /^runtime-(\d+)\.log$/;

const ERROR_REPORT_KEEP_MS = 60 * 60 * 1000;

type Announced =
  | { readonly kind: 'runtime'; readonly endpoint: RuntimeEndpoint }
  | { readonly kind: 'unspoken'; readonly unspoken: UnspokenRuntime }
  | { readonly kind: 'rubbish' };

export interface UnspokenRuntime {
  readonly pid: number;
  readonly protocol: number;
  readonly project: { readonly name: string; readonly path: string };
  readonly announcedAt?: number;
  readonly exported?: true;
}

function announcedFields(file: string): Record<string, unknown> | null {
  try {
    return asParams(JSON.parse(readFileSync(file, 'utf8')));
  } catch {
    return null;
  }
}

function announcedAtOf(file: string): { readonly announcedAt?: number } {
  try {
    return { announcedAt: statSync(file).mtimeMs };
  } catch {
    return {};
  }
}

function parseAnnouncement(file: string, pid: number): Announced {
  const fields = announcedFields(file);
  if (fields === null) {
    return { kind: 'rubbish' };
  }
  const project = readParams(fields, 'project');
  const port = readNumber(fields, 'port');
  const address = readString(fields, 'address');
  const protocol = readNumber(fields, 'protocol');
  if (
    readNumber(fields, 'pid') !== pid ||
    port === undefined ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535 ||
    address === undefined ||
    project === undefined
  ) {
    return { kind: 'rubbish' };
  }
  const named = {
    name: readString(project, 'name') ?? '',
    path: readString(project, 'path') ?? '',
  };
  const when = announcedAtOf(file);
  const exported = fields['exported'] === true ? { exported: true as const } : {};
  if (protocol !== RUNTIME_PROTOCOL) {
    return {
      kind: 'unspoken',
      unspoken: { pid, protocol: protocol ?? 0, project: named, ...when, ...exported },
    };
  }
  const addonVersion = readString(fields, 'addon_version');
  const addonDigest = readString(fields, 'addon_digest');
  if (addonVersion === undefined || addonDigest === undefined) {
    return { kind: 'rubbish' };
  }
  return {
    kind: 'runtime',
    endpoint: {
      pid,
      port,
      address,
      project: named,
      file,
      ...keyOf(fields),
      ...editorPidAndUserDirOf(fields),
      ...when,
      ...exported,
      addon: { version: addonVersion, digest: addonDigest },
    },
  };
}

function keyOf(fields: Record<string, unknown>): Pick<RuntimeEndpoint, 'key'> {
  const key = readString(fields, 'key');
  return key === undefined ? {} : { key };
}

function editorPidAndUserDirOf(
  fields: Record<string, unknown>,
): Pick<RuntimeEndpoint, 'editorPid' | 'userDir'> {
  const editorPid = readNumber(fields, 'editor_pid');
  const userDir = readString(fields, 'user_dir');
  return {
    ...(editorPid !== undefined && Number.isInteger(editorPid) && editorPid > 0 ? { editorPid } : {}),
    ...(userDir === undefined || userDir === '' ? {} : { userDir }),
  };
}

interface RuntimesAnnounced {
  readonly running: RuntimeEndpoint[];
  readonly unspoken: UnspokenRuntime[];
}

export function runtimesAnnounced(directories: readonly string[] = runtimeDirectories()): RuntimesAnnounced {
  const running = new Map<number, RuntimeEndpoint>();
  const unspoken = new Map<number, UnspokenRuntime>();
  for (const directory of directories) {
    for (const found of announcedIn(directory)) {
      if (found.kind === 'runtime' && !running.has(found.endpoint.pid)) {
        running.set(found.endpoint.pid, found.endpoint);
      } else if (found.kind === 'unspoken' && !unspoken.has(found.unspoken.pid)) {
        unspoken.set(found.unspoken.pid, found.unspoken);
      }
    }
  }
  const newest = (a: { pid: number }, b: { pid: number }): number => b.pid - a.pid;
  return {
    running: [...running.values()].toSorted(newest),
    unspoken: [...unspoken.values()].toSorted(newest),
  };
}

export function discoverRuntimes(directories: readonly string[] = runtimeDirectories()): RuntimeEndpoint[] {
  return runtimesAnnounced(directories).running;
}

interface WentAway {
  readonly pid: number;
  readonly project: string;
  readonly noticedAt: number;
}

const GONE_WINDOW_MS = 120_000;
const GONE_KEPT = 32;
const gone: WentAway[] = [];

function wentAway(file: string, pid: number): void {
  let project: string;
  try {
    const fields = asParams(JSON.parse(readFileSync(file, 'utf8')));
    project = readString(readParams(fields, 'project') ?? {}, 'path') ?? '';
  } catch {
    return;
  }
  if (project === '') {
    return;
  }
  gone.unshift({ pid, project, noticedAt: Date.now() });
  gone.length = Math.min(gone.length, GONE_KEPT);
}

export function announcedAndGone(projectPath?: string): WentAway[] {
  if (projectPath === undefined) {
    return [];
  }
  const since = Date.now() - GONE_WINDOW_MS;
  return gone.filter((one) => one.noticedAt >= since && isSameDirectory(one.project, projectPath));
}

export const STARTED_AFTER_ANNOUNCING_MS = 2_000;

export const CONFIRMED_FOR_MS = 60_000;

export const JUDGED_AFTER_MS = 60_000;

interface Verdict {
  readonly writtenAt: number;
  readonly judgedAt: number;
  readonly stranger: boolean;
}

const verdicts = new Map<string, Verdict>();

let judging: Promise<void> | null = null;

export async function untilJudged(): Promise<void> {
  await judging;
}

export function strangersAmong(
  candidates: readonly { file: string; pid: number; writtenAt: number }[],
  now: number,
  startTimes: (pids: readonly number[]) => Promise<Map<number, number>> = startTimesOf,
): Set<string> {
  const toJudge = candidates.filter((one) => {
    if (now - one.writtenAt < JUDGED_AFTER_MS) {
      return false;
    }
    const known = verdicts.get(one.file);
    return (
      known === undefined ||
      known.writtenAt !== one.writtenAt ||
      (!known.stranger && now - known.judgedAt > CONFIRMED_FOR_MS)
    );
  });
  if (toJudge.length > 0 && judging === null) {
    judging = startTimes(toJudge.map((one) => one.pid))
      .then((began) => {
        for (const one of toJudge) {
          const at = began.get(one.pid);
          const stranger = at !== undefined && at - one.writtenAt > STARTED_AFTER_ANNOUNCING_MS;
          verdicts.set(one.file, { writtenAt: one.writtenAt, judgedAt: now, stranger });
        }
      })
      .catch(() => {
        // Asked again next time
      })
      .finally(() => {
        judging = null;
      });
  }
  return new Set(
    candidates
      .filter((one) => {
        const known = verdicts.get(one.file);
        return known?.stranger === true && known.writtenAt === one.writtenAt;
      })
      .map((one) => one.file),
  );
}

interface ListedAnnouncement {
  file: string;
  pid: number;
  running: boolean;
}

function listAnnouncements(directory: string): {
  candidates: { file: string; pid: number; writtenAt: number }[];
  entries: ListedAnnouncement[];
} {
  const candidates: { file: string; pid: number; writtenAt: number }[] = [];
  const entries: ListedAnnouncement[] = [];
  for (const entry of readdirSync(directory)) {
    const report = ERROR_REPORT_PATTERN.exec(entry);
    if (report) {
      sweepErrorReport(join(directory, entry), Number.parseInt(report[1] ?? '', 10));
      continue;
    }
    const match = ANNOUNCEMENT_PATTERN.exec(entry);
    if (!match) {
      continue;
    }
    const file = join(directory, entry);
    const pid = Number.parseInt(match[1] ?? '', 10);
    const running = alive(pid);
    entries.push({ file, pid, running });
    if (!running) {
      continue;
    }
    try {
      candidates.push({ file, pid, writtenAt: statSync(file).mtimeMs });
    } catch {
      // Another reader took it
    }
  }
  return { candidates, entries };
}

function sweepDeparted(file: string, pid: number): void {
  wentAway(file, pid);
  try {
    unlinkSync(file);
  } catch {
    // Another reader cleaned it
  }
  verdicts.delete(file);
}

function forgetVanishedVerdicts(directory: string, entries: readonly ListedAnnouncement[]): void {
  const held = new Set(entries.map((one) => one.file));
  const here = join(directory, '.');
  for (const file of verdicts.keys()) {
    if (dirname(file) === here && !held.has(file)) {
      verdicts.delete(file);
    }
  }
}

function announcedIn(directory: string): Announced[] {
  if (!existsSync(directory)) {
    return [];
  }
  const found: Announced[] = [];
  const { candidates, entries } = listAnnouncements(directory);
  const strangers = strangersAmong(candidates, Date.now());
  for (const { file, pid, running } of entries) {
    const departed = !running || strangers.has(file);
    const announced: Announced = departed ? { kind: 'rubbish' } : parseAnnouncement(file, pid);
    if (announced.kind !== 'rubbish') {
      found.push(announced);
      continue;
    }
    if (departed) {
      sweepDeparted(file, pid);
    }
  }
  forgetVanishedVerdicts(directory, entries);
  return found;
}

const ENDED_WITHIN_MS = 3_000;

export async function announcementEnded(
  pid: number,
  directories: readonly string[] = runtimeDirectories(),
): Promise<void> {
  const files = directories
    .map((directory) => join(directory, `runtime-${pid}.json`))
    .filter((file) => existsSync(file));
  const first = files[0];
  if (first === undefined) {
    return;
  }
  const until = Date.now() + ENDED_WITHIN_MS;
  while (alive(pid)) {
    const left = until - Date.now();
    if (left <= 0) {
      return;
    }
    await delay(Math.min(LOOK_EVERY_MS, left));
  }
  wentAway(first, pid);
  for (const file of files) {
    try {
      unlinkSync(file);
    } catch {
      // A sweep took it
    }
    verdicts.delete(file);
  }
}

function sweepErrorReport(path: string, pid: number): void {
  if (alive(pid)) {
    return;
  }
  try {
    if (Date.now() - statSync(path).mtimeMs >= ERROR_REPORT_KEEP_MS) {
      unlinkSync(path);
    }
  } catch {
    // Another reader took it
  }
}

const LOOK_EVERY_MS = 50;
export const ANNOUNCE_BUDGET_MS = 5_000;

interface WaitingForRuntime {
  readonly budgetMs?: number;
  readonly directories?: readonly string[];
  readonly giveUp?: () => boolean;
  readonly accept?: (endpoint: RuntimeEndpoint) => boolean;
}

export async function announcedSince(
  projectPath: string,
  before: ReadonlySet<number>,
  waiting: WaitingForRuntime = {},
): Promise<readonly RuntimeEndpoint[]> {
  const directories = waiting.directories ?? runtimeDirectories();
  const until = Date.now() + Math.max(waiting.budgetMs ?? ANNOUNCE_BUDGET_MS, 0);
  for (;;) {
    // Through links: the engine announces the path it resolved, and macOS temporary folders are links into /private.
    const fresh = discoverRuntimes(directories).filter(
      (endpoint) =>
        !before.has(endpoint.pid) &&
        isSameDirectory(endpoint.project.path, projectPath) &&
        (waiting.accept?.(endpoint) ?? true),
    );
    if (fresh.length > 0) {
      return fresh;
    }
    const left = until - Date.now();
    if (left <= 0 || waiting.giveUp?.() === true) {
      return [];
    }
    await delay(Math.min(LOOK_EVERY_MS, left));
  }
}
