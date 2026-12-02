/**
 * The client side of the runtime addon's protocol: finding a running game and asking it one thing. A game
 * announces itself in a file named by its process id and holding its ephemeral port. Every request carries
 * an id the reply echoes, so no game, a refused connection and a silent game are told apart.
 */

import { existsSync, readdirSync, readFileSync, statSync, unlinkSync } from 'node:fs';
import { createConnection, type Socket } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { alive } from './alive.js';
import { isSameDirectory, realAsFarAsItExists } from './paths.js';
import { startTimesOf } from './process-children.js';
import { runtimeDirectories } from './runtime-directories.js';
import { asParams, readNumber, readParams, readString } from './tool-args.js';

/** Bumped whenever a reply or request changes. */
export const RUNTIME_PROTOCOL = 3;

const ANNOUNCEMENT_PATTERN = /^runtime-(\d+)\.json$/;

export interface RuntimeEndpoint {
  readonly pid: number;
  readonly port: number;
  readonly address: string;
  readonly project: { readonly name: string; readonly path: string };
  readonly file: string;
  /** The editor that played this game: the addon puts its process id in the environment and the game announces what it inherited. */
  readonly editorPid?: number;
  readonly announcedAt?: number;
  /** The engine's resolved user:// directory, where a caller reads a game's saves, since no tool reads outside the project. */
  readonly userDir?: string;
  /** The addon's markers as it started: empty strings when unreadable, as for a copy gdharness did not install. */
  readonly addon: LoadedAddon;
}

interface LoadedAddon {
  readonly version: string;
  readonly digest: string;
}

/** Beside the announcement and named the same way. Kept in step with `ERROR_REPORT_NAME` in the runtime autoload. */
const ERROR_REPORT_PATTERN = /^runtime-(\d+)\.log$/;

export function errorReportOf(
  pid: number,
  directories: readonly string[] = runtimeDirectories(),
): string | null {
  for (const directory of directories) {
    const path = join(directory, `runtime-${pid}.log`);
    if (existsSync(path)) {
      return path;
    }
  }
  return null;
}

/**
 * The line a game's runtime prints once listening. From it on the report carries the game's prints as
 * well as errors, in the engine's order. An older addon prints it to the adapter alone.
 */
export const CONSOLE_BOUNDARY = '[gdharness] runtime listening on ';

export function consoleBoundaryAt(bytes: Buffer): number {
  const wanted = Buffer.from(CONSOLE_BOUNDARY);
  for (let at = bytes.indexOf(wanted); at !== -1; at = bytes.indexOf(wanted, at + 1)) {
    if (at === 0 || bytes[at - 1] === 0x0a) {
      return at;
    }
  }
  return -1;
}

/**
 * How much of [param report] an earlier server already wrote into [param transcript]. A report without
 * the boundary is read again from the start, since an error counted twice leaves the verdict right. A
 * mismatched end takes only what the game writes from now on.
 */
export function reportAlreadyInTranscript(transcript: Buffer, report: Buffer): number {
  const boundary = consoleBoundaryAt(report);
  if (boundary === -1) {
    return 0;
  }
  const inTranscript = consoleBoundaryAt(transcript);
  if (inTranscript === -1) {
    return boundary;
  }
  const copied = transcript.subarray(inTranscript);
  const end = boundary + copied.length;
  return end <= report.length && report.subarray(boundary, end).equals(copied) ? end : report.length;
}

/** Long enough for the reader to take the last errors after the game has gone, short enough not to pile up. */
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
  // A protocol this server does not speak is a running game, not rubbish: deleting it takes the game from the
  // newer server about to replace this one, since `setup.py` upgrades the addon the moment a pin moves.
  // Kept and named, so the answer says which half is behind.
  if (protocol !== RUNTIME_PROTOCOL) {
    return { kind: 'unspoken', unspoken: { pid, protocol: protocol ?? 0, project: named, ...when } };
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
      ...editorPidAndUserDirOf(fields),
      ...when,
      addon: { version: addonVersion, digest: addonDigest },
    },
  };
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

/**
 * A game may bind every interface (`*`, `0.0.0.0` or `::`), and none is somewhere to connect to: `*` is no
 * host and Windows refuses `0.0.0.0`. A game on every interface is on loopback as well.
 */
function dialAddress(address: string): string {
  if (address === '*' || address === '0.0.0.0') {
    return '127.0.0.1';
  }
  return address === '::' ? '::1' : address;
}

interface RuntimesAnnounced {
  readonly running: RuntimeEndpoint[];
  readonly unspoken: UnspokenRuntime[];
}

/**
 * Announcements whose process is gone or unreadable are deleted on the way past, since a crashed game never
 * removed its own. A protocol this server does not speak is kept and reported (see [parseAnnouncement]).
 */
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

/**
 * Held in memory, since the file is what is removed, so a later refusal can tell a crashed game from a
 * project without the addon. Bounded by age and count: a fan-out would add one per worker.
 */
const GONE_WINDOW_MS = 120_000;
const GONE_KEPT = 32;
const gone: WentAway[] = [];

function wentAway(file: string, pid: number): void {
  // Read before the file goes, since the project decides whose game this was. Nothing is kept for an
  // unreadable announcement: the directories are shared, so a crash told to another project's server
  // ends somebody else's bench.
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

/** Only this project's, and only when the caller names one: otherwise a stranger's game is reported. */
function announcedAndGone(projectPath?: string): WentAway[] {
  if (projectPath === undefined) {
    return [];
  }
  const since = Date.now() - GONE_WINDOW_MS;
  return gone.filter((one) => one.noticedAt >= since && isSameDirectory(one.project, projectPath));
}

/**
 * The game starts, boots and writes the announcement, so its start is before the file's time and never after.
 * This absorbs the platforms' one-second rounding. A later process took the number after the game had gone,
 * and answers to a signal as the game did.
 */
export const STARTED_AFTER_ANNOUNCING_MS = 2_000;

/**
 * Once confirmed, a number is the game's until the sweep finds it silent. A stale yes lasts at most this
 * long, and asking is a query on Windows, so not every look.
 */
export const CONFIRMED_FOR_MS = 60_000;

/**
 * Below this age a process is not asked about: the query is slow on Windows and the start's wait sweeps
 * every fifty milliseconds. The cost is a stale yes of at most a minute on a run that short.
 */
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

/**
 * A platform that will not say leaves it believed. [param startTimes] is an argument so a case can supply a
 * disagreement. Answered from past verdicts, the question asked in the background since the Windows query
 * is slow; [method untilJudged] waits for it.
 */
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
        // The platform would not say: each announcement stays believed and is asked about again.
      })
      .finally(() => {
        judging = null;
      });
  }
  // A verdict counts for the file as judged. A rewritten file is a new announcement, and the old verdict
  // would sweep a game that took its number back, whose announcement is never written again.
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
      // Taken by another reader between the listing and this. The parse below says rubbish.
    }
  }
  return { candidates, entries };
}

function sweepDeparted(file: string, pid: number): void {
  // Remembered before the file is removed: afterwards a refusal could only say nothing is running, the
  // same sentence a project with no addon gets.
  wentAway(file, pid);
  try {
    unlinkSync(file);
  } catch {
    // Another reader may have cleaned it first, which is the same outcome.
  }
  verdicts.delete(file);
}

function forgetVanishedVerdicts(directory: string, entries: readonly ListedAnnouncement[]): void {
  // A quitting game removes its own announcement, which is no sweep, so verdicts do not pile up per game.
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
    // A number answering to a signal is not the game unless the process is the one that wrote the file.
    const departed = !running || strangers.has(file);
    const announced: Announced = departed ? { kind: 'rubbish' } : parseAnnouncement(file, pid);
    if (announced.kind !== 'rubbish') {
      found.push(announced);
      continue;
    }
    // A file that will not parse under a live number is being written: the game opens it empty and fills it in
    // the same instant. A sweep here takes an announcement that will not be written again.
    if (departed) {
      sweepDeparted(file, pid);
    }
  }
  forgetVanishedVerdicts(directory, entries);
  return found;
}

/** The editor ends a game with a kill and the OS reaps it inside a second. A process still there is not one the stop ended. */
const ENDED_WITHIN_MS = 3_000;

/**
 * Taken down by the server that ended the game, once the process has gone: a number handed out again
 * before the next sweep answers to a signal as the game did, and the file reads as a game "still starting".
 * Only once the process has gone, since a stop the editor did not carry out is a game still running.
 */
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
  // Once however many directories held it: a game writes one file, and the refusal counts games.
  wentAway(first, pid);
  for (const file of files) {
    try {
      unlinkSync(file);
    } catch {
      // A sweep took it between the look and this, which is the same outcome.
    }
    verdicts.delete(file);
  }
}

/** Not removed with the announcement: the run's last errors are read from the report, perhaps after the game has gone. */
function sweepErrorReport(path: string, pid: number): void {
  if (alive(pid)) {
    return;
  }
  try {
    if (Date.now() - statSync(path).mtimeMs >= ERROR_REPORT_KEEP_MS) {
      unlinkSync(path);
    }
  } catch {
    // Taken by another reader first, or still held open, which the next sweep gets.
  }
}

const LOOK_EVERY_MS = 50;
export const ANNOUNCE_BUDGET_MS = 5_000;

interface WaitingForRuntime {
  readonly budgetMs?: number;
  readonly directories?: readonly string[];
  readonly giveUp?: () => boolean;
  /** Everything is, unless this says otherwise: a game naming another editor than the one asked to play is somebody else's. */
  readonly accept?: (endpoint: RuntimeEndpoint) => boolean;
}

/**
 * The editor answers `play_scene` once it has asked the engine to play, and the game announces later, so
 * a call straight after a start would say no game runs. By process id, not by counting: the game just
 * stopped can still be dying with its announcement on disk.
 */
export async function announcedSince(
  projectPath: string,
  before: ReadonlySet<number>,
  waiting: WaitingForRuntime = {},
): Promise<readonly RuntimeEndpoint[]> {
  const directories = waiting.directories ?? runtimeDirectories();
  const until = Date.now() + Math.max(waiting.budgetMs ?? ANNOUNCE_BUDGET_MS, 0);
  for (;;) {
    // Through links, since the engine announces the path it resolved (macOS temporary folders are links into
    // /private). Every one found in the look: a game and a worker it started both announce.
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

type RuntimeChoice = { endpoint: RuntimeEndpoint } | { problem: string };

function describe(endpoint: RuntimeEndpoint): string {
  return `pid ${endpoint.pid} on ${endpoint.address}:${endpoint.port} (${endpoint.project.name || 'unnamed'} at ${endpoint.project.path})`;
}

function describeWithin(endpoint: RuntimeEndpoint): string {
  return `pid ${endpoint.pid} on ${endpoint.address}:${endpoint.port}`;
}

function theOneProject(endpoints: readonly RuntimeEndpoint[]): string | undefined {
  // An announcement with no project path parses as an empty one, and `resolve('')` is the working directory:
  // two of those would agree on a path neither game has heard of.
  if (endpoints.some((endpoint) => endpoint.project.path === '')) {
    return undefined;
  }
  const paths = new Set(endpoints.map((endpoint) => realAsFarAsItExists(resolve(endpoint.project.path))));
  const only = [...paths][0];
  return paths.size === 1 ? only : undefined;
}

/**
 * Said the same way whether or not the caller named the project, since naming it again narrows nothing.
 * The project is in the sentence, so each game carries only what differs.
 */
function severalFrom(project: string, games: readonly RuntimeEndpoint[]): string {
  return (
    `${games.length} games are running from ${project}: ${games.map(describeWithin).join('; ')}. ` +
    'Pass pid to choose one. projectPath cannot, because every one of them has this one. ' +
    'editor_status lists them under runtimes.'
  );
}

/**
 * One function for the two places the sentence is said, so the remedy is not said two ways. Both halves can
 * be behind at once: an editor-played game from an older addon outlives an upgrade, while a later game is
 * ahead. Naming only one leaves the other game unmentioned.
 */
export function whichHalfIsBehind(unspoken: readonly UnspokenRuntime[]): string {
  const pids = (games: readonly UnspokenRuntime[]): string =>
    games.map((game) => `pid ${game.pid}`).join(', ');
  const ahead = unspoken.filter((game) => game.protocol > RUNTIME_PROTOCOL);
  const behind = unspoken.filter((game) => game.protocol < RUNTIME_PROTOCOL);
  if (ahead.length > 0 && behind.length > 0) {
    return (
      `they are on both sides of it: reconnect this server for ${pids(ahead)}, and reinstall the ` +
      `addon and restart ${pids(behind)}`
    );
  }
  if (ahead.length > 0) {
    return 'this server is the older half: reconnect it so it spawns the installed version';
  }
  return `the addon is the older half: reinstall it and restart ${behind.length === 1 ? 'the game' : 'those games'}`;
}

/** "No game is running" is certainly false here and sends the reader to start a second game. */
function tooNew(unspoken: readonly UnspokenRuntime[]): string {
  const named = unspoken
    .map(
      (game) =>
        `pid ${game.pid} speaks ${game.protocol} (${game.project.name || 'unnamed'} at ${game.project.path})`,
    )
    .join('; ');
  const count = unspoken.length === 1 ? 'A game is running' : `${unspoken.length} games are running`;
  // Two games on either side of this server announce two protocols, which "a protocol" would read as one.
  const spoken = new Set(unspoken.map((game) => game.protocol)).size === 1 ? 'a protocol' : 'protocols';
  return `${count}, in ${spoken} this server does not speak: ${named}. This server speaks ${RUNTIME_PROTOCOL}, so ${whichHalfIsBehind(unspoken)}.`;
}

/**
 * With a process id, that game. With a project path, the game running that project. Without either, the
 * only game. Two games and nothing to tell them apart is refused naming both. `editor_status` lists every
 * game under `runtimes` with the number to pass.
 */
export function chooseRuntime(
  endpoints: readonly RuntimeEndpoint[],
  projectPath?: string,
  unspoken: readonly UnspokenRuntime[] = [],
  pid?: number,
): RuntimeChoice {
  if (pid !== undefined) {
    return chooseByPid(endpoints, pid, projectPath, unspoken);
  }
  if (endpoints.length === 0) {
    return unspoken.length > 0 ? { problem: tooNew(unspoken) } : nothingRunning(projectPath);
  }
  if (projectPath !== undefined) {
    return chooseByProject(endpoints, resolve(projectPath));
  }
  if (endpoints.length === 1 && endpoints[0]) {
    return { endpoint: endpoints[0] };
  }
  return chooseAmongSeveral(endpoints);
}

function chooseByPid(
  endpoints: readonly RuntimeEndpoint[],
  pid: number,
  projectPath: string | undefined,
  unspoken: readonly UnspokenRuntime[],
): RuntimeChoice {
  const named = endpoints.find((endpoint) => endpoint.pid === pid);
  if (named !== undefined) {
    if (projectPath !== undefined && !isSameDirectory(named.project.path, projectPath)) {
      const running =
        named.project.path === '' ? 'announced no project path' : `is running ${named.project.path}`;
      return {
        problem: `The game with pid ${pid} ${running}, not ${resolve(projectPath)}. Running: ${endpoints.map(describe).join('; ')}.`,
      };
    }
    return { endpoint: named };
  }
  const tooNewToo = unspoken.find((game) => game.pid === pid);
  if (tooNewToo !== undefined) {
    return { problem: tooNew([tooNewToo]) };
  }
  if (endpoints.length > 0) {
    return {
      problem: `No running game has pid ${pid}. Running: ${endpoints.map(describe).join('; ')}. editor_status lists them under runtimes as they come and go.`,
    };
  }
  // A pid nobody runs, with games announcing an unreadable protocol, is not "no game is running": that sends
  // the reader to start a second game. What to do about the games there is the same as with no pid named.
  if (unspoken.length > 0) {
    return { problem: `No game reachable from here has pid ${pid}. ${tooNew(unspoken)}` };
  }
  return {
    problem: `No game with the runtime addon is running, so there is none with pid ${pid}. Start one with editor_run, or play the project from the editor with the addon enabled.`,
  };
}

function nothingRunning(projectPath: string | undefined): RuntimeChoice {
  // A game that went differs from one that never started: the caller can read its output.
  const went = announcedAndGone(projectPath);
  const first = went[0];
  if (first === undefined) {
    return {
      problem:
        'No game with the runtime addon is running. Start one with editor_run, or play the project from the editor with the addon enabled.',
    };
  }
  const ago = Math.max(1, Math.round((Date.now() - first.noticedAt) / 1000));
  // The most recent is the one worth reading, and the rest are counted so repeated crashes are not one.
  const others = went.length - 1;
  const earlier =
    others === 0 ? '' : ` ${others} earlier ${others === 1 ? 'one' : 'ones'} went the same way.`;
  return {
    problem:
      `A game with the runtime addon announced itself and its process is gone: pid ${first.pid}` +
      `${first.project === '' ? '' : ` for ${first.project}`}, noticed ${ago}s ago.${earlier}` +
      ' It quit or was ended rather than never starting, so editor_output has what it printed' +
      ' on the way, including whatever it broke on. Start another with editor_run once you have read it.',
  };
}

function chooseByProject(endpoints: readonly RuntimeEndpoint[], wanted: string): RuntimeChoice {
  const matching = endpoints.filter((endpoint) => isSameDirectory(endpoint.project.path, wanted));
  if (matching.length === 0) {
    return {
      problem: `No running game is from ${wanted}. Running: ${endpoints.map(describe).join('; ')}.`,
    };
  }
  if (matching.length === 1 && matching[0]) {
    return { endpoint: matching[0] };
  }
  return { problem: severalFrom(wanted, matching) };
}

function chooseAmongSeveral(endpoints: readonly RuntimeEndpoint[]): RuntimeChoice {
  // A bench and its workers are several games of one project, so the argument that works leads, not
  // `projectPath`, which lands on the refusal above.
  const shared = theOneProject(endpoints);
  if (shared !== undefined) {
    return { problem: severalFrom(shared, endpoints) };
  }
  return {
    problem: `Several games are running: ${endpoints.map(describe).join('; ')}. Pass pid to choose one, or projectPath when the project you mean is running only one.`,
  };
}

type RuntimeReply =
  | { readonly ok: true; readonly payload: Record<string, unknown>; readonly endpoint: RuntimeEndpoint }
  | {
      readonly ok: false;
      readonly reason: 'refused' | 'busy' | 'protocol' | 'error';
      readonly message: string;
      readonly requestId?: number;
      readonly stillWithTheGame?: true;
    };

/**
 * `drop` stops listening. `keep` keeps the reply under the request's id for `lateAnswer`. A function is called
 * with the reply or, once the late wait ends, the failure, for work that must outlive the wait.
 */
type AfterTheWait = 'drop' | 'keep' | ((reply: RuntimeReply) => void);

let nextRequestId = 1;

/** Long enough for any call in one go, short enough that a game that never answers does not hold a socket. */
const LATE_ANSWER_MS = 30 * 60_000;

const LATE_KEPT = 50;

type LateAnswer =
  | { readonly state: 'waiting'; readonly command: string; readonly sentAt: number }
  | {
      readonly state: 'answered';
      readonly command: string;
      readonly sentAt: number;
      readonly answeredAt: number;
      readonly reply: RuntimeReply;
    }
  | { readonly state: 'never'; readonly command: string; readonly sentAt: number; readonly why: string };

const lateAnswers = new Map<number, LateAnswer>();

function keepLate(id: number, answer: LateAnswer): void {
  lateAnswers.delete(id);
  lateAnswers.set(id, answer);
  while (lateAnswers.size > LATE_KEPT) {
    const oldest = lateAnswers.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    lateAnswers.delete(oldest);
  }
}

export function lateAnswer(id: number): LateAnswer | undefined {
  return lateAnswers.get(id);
}

/**
 * The engine queues eight connections a game has not taken and refuses the rest, and a game takes them
 * between frames. Under eight, to leave the rest to other servers.
 */
const UNTAKEN_PER_GAME = 4;

/** Windows refuses at once while a game's queue is full, where Linux and macOS leave it to retry. */
const REDIAL_MS = 50;

/**
 * Nothing listening and a full queue are refused alike on Windows, so the refusal names both. Linux and
 * macOS hold a dial to a full queue, which is the dial still open.
 */
export function notSent(
  game: string,
  command: string,
  timeoutMs: number,
  refusals: number,
  dialling: boolean,
): Extract<RuntimeReply, { ok: false }> {
  if (refusals > 0) {
    const refused = dialling
      ? `it refused ${refusals === 1 ? 'one connection' : `${refusals} connections`} and had not accepted the next when the wait ended, after ${timeoutMs}ms`
      : `it refused ${refusals === 1 ? 'the connection' : `all ${refusals} connections tried`} within ${timeoutMs}ms`;
    return {
      ok: false,
      reason: 'refused',
      message: `The game (${game}) is running but nothing answered on its port: ${refused}. Nothing listens there while a game is starting or shutting down, and the engine refuses connections while more are waiting for the game than the eight it queues, which several servers calling one game at once, or a long frame or a breakpoint holding it, can make it do. Nothing was sent, so nothing ran.`,
    };
  }
  const why = dialling
    ? "its port had not accepted the connection, which is how Linux and macOS hold one while the game's queue is full, as it is when the game has not taken the connections before it during a long frame or at a breakpoint"
    : `${UNTAKEN_PER_GAME} connections from this server were already waiting for the game to take them, which it does between frames, so a long frame or a breakpoint holds them`;
  return {
    ok: false,
    reason: 'busy',
    message: `'${command}' was not sent to the game (${game}) within ${timeoutMs}ms: ${why}. Nothing was sent, so nothing ran.`,
  };
}

const untaken = new Map<string, { held: number; readonly waiting: (() => void)[] }>();

function placeOf(endpoint: RuntimeEndpoint): string {
  return `${dialAddress(endpoint.address)}:${endpoint.port}`;
}

function waitForAPlace(game: string, granted: (giveBack: () => void) => void): void {
  const line = untaken.get(game) ?? { held: 0, waiting: [] };
  untaken.set(game, line);
  const grant = (): void => {
    line.held += 1;
    let given = false;
    granted(() => {
      if (given) {
        return;
      }
      given = true;
      line.held -= 1;
      const next = line.waiting.shift();
      if (next !== undefined) {
        next();
      } else if (line.held === 0 && untaken.get(game) === line) {
        untaken.delete(game);
      }
    });
  };
  if (line.held < UNTAKEN_PER_GAME) {
    grant();
  } else {
    line.waiting.push(grant);
  }
}

function lateRecordOf(command: string, sentAt: number, reply: RuntimeReply): LateAnswer {
  return reply.ok || reply.reason === 'error'
    ? { state: 'answered', command, sentAt, answeredAt: Date.now(), reply }
    : { state: 'never', command, sentAt, why: reply.message };
}

function unansweredMessage(game: string, command: string, timeoutMs: number, welcomed: boolean): string {
  return welcomed
    ? `The game (${game}) has the request and did not answer '${command}' within ${timeoutMs}ms.`
    : `The game (${game}) did not answer '${command}' within ${timeoutMs}ms and had not taken the request: its frame has not ended since it was sent, which a long frame or a breakpoint does, and the request runs when it does.`;
}

function stillRunningReply(kept: boolean, id: number, still: string): RuntimeReply {
  if (!kept) {
    return {
      ok: false,
      reason: 'busy',
      stillWithTheGame: true,
      message: `${still} Nothing was cancelled: the game runs it when it gets to it, and what it answers then is not kept, so ask again once the game answers. A game held at a breakpoint instead is one debug_state stack answers about.`,
    };
  }
  return {
    ok: false,
    reason: 'busy',
    requestId: id,
    message: `${still} Nothing was cancelled: a call that takes longer than the wait goes on and does everything it was asked, so read the state back rather than repeating it. runtime_invoke op result with requestId ${id} answers with its reply once it comes. A game held at a breakpoint instead is one debug_state stack answers about.`,
  };
}

function parseMessage(line: string): Record<string, unknown> | undefined {
  try {
    return asParams(JSON.parse(line));
  } catch {
    return undefined;
  }
}

function protocolRefusal(
  message: Record<string, unknown>,
  game: string,
): Extract<RuntimeReply, { ok: false }> | undefined {
  const spoken = readString(message, 'type') === 'welcome' ? readNumber(message, 'protocol') : undefined;
  if (spoken === RUNTIME_PROTOCOL) {
    return undefined;
  }
  return {
    ok: false,
    reason: 'protocol',
    message: `The game (${game}) speaks runtime protocol ${spoken ?? 'unknown'} and this server speaks ${RUNTIME_PROTOCOL}. Reinstall the runtime addon into the project.`,
  };
}

function replyTo(
  message: Record<string, unknown>,
  id: number,
  endpoint: RuntimeEndpoint,
): RuntimeReply | undefined {
  if (message['id'] !== id) {
    return undefined;
  }
  if (readString(message, 'type') === 'error') {
    return { ok: false, reason: 'error', message: readString(message, 'message') ?? 'unknown error' };
  }
  return { ok: true, payload: message, endpoint };
}

function connectionFailure(
  error: NodeJS.ErrnoException,
  game: string,
  answered: boolean,
): Extract<RuntimeReply, { ok: false }> {
  if (error.code === 'ECONNREFUSED' && !answered) {
    return {
      ok: false,
      reason: 'refused',
      message: `The game (${game}) has ended: its port refused the connection and its process is gone.`,
    };
  }
  return {
    ok: false,
    reason: 'refused',
    message: `The game (${game}) is running but nothing answered on its port: ${error.code ?? error.message}. It may still be starting or be shutting down.`,
  };
}

/**
 * The first line a game sends is its welcome naming its protocol. A request the wait runs out on is not
 * cancelled: the game has it and does everything asked, so unless [param afterTheWait] is `drop` the
 * socket stays open, unreferenced, for the reply.
 */
export function runtimeRequest(
  endpoint: RuntimeEndpoint,
  command: string,
  params: Record<string, unknown>,
  timeoutMs: number,
  afterTheWait: AfterTheWait = 'drop',
): Promise<RuntimeReply> {
  const id = nextRequestId++;
  const sentAt = Date.now();
  return new Promise((settle) => {
    let done = false;
    let late = false;
    let buffered = '';
    let welcomed = false;

    let socket: Socket | null = null;
    // The request is written on connect, so a dial still open when the wait ends has sent nothing.
    let connected = false;
    let refusals = 0;
    let redial: NodeJS.Timeout | null = null;
    // Held from the dial until the game takes the connection, which its welcome says.
    let giveBackThePlace: (() => void) | null = null;
    const taken = (): void => {
      giveBackThePlace?.();
      giveBackThePlace = null;
    };
    let lateTimer: NodeJS.Timeout | null = null;
    const finishLate = (reply: RuntimeReply): void => {
      if (lateTimer !== null) {
        clearTimeout(lateTimer);
      }
      socket?.destroy();
      late = false;
      if (typeof afterTheWait === 'function') {
        afterTheWait(reply);
        return;
      }
      keepLate(id, lateRecordOf(command, sentAt, reply));
    };
    const finish = (reply: RuntimeReply): void => {
      taken();
      if (redial !== null) {
        clearTimeout(redial);
        redial = null;
      }
      if (late) {
        finishLate(reply);
        return;
      }
      if (done) {
        return;
      }
      done = true;
      clearTimeout(timer);
      socket?.destroy();
      settle(reply);
    };
    const timer = setTimeout(() => {
      if (socket === null || !connected) {
        // A dial neither accepted nor refused is abandoned, so "nothing ran" stays true.
        finish(notSent(describe(endpoint), command, timeoutMs, refusals, socket !== null));
        return;
      }
      const still = unansweredMessage(describe(endpoint), command, timeoutMs, welcomed);
      if (afterTheWait === 'drop') {
        finish({
          ok: false,
          reason: 'busy',
          message: `${still} It is either working through something long or held at a breakpoint.`,
        });
        return;
      }
      done = true;
      late = true;
      if (afterTheWait === 'keep') {
        keepLate(id, { state: 'waiting', command, sentAt });
      }
      lateTimer = setTimeout(() => {
        finish({
          ok: false,
          reason: 'busy',
          message: `No answer came within ${LATE_ANSWER_MS / 60_000} minutes.`,
        });
      }, LATE_ANSWER_MS);
      lateTimer.unref();
      socket.unref();
      settle(stillRunningReply(afterTheWait === 'keep', id, still));
    }, timeoutMs);

    const handleLine = (line: string): boolean => {
      const message = parseMessage(line);
      if (message === undefined) {
        return false;
      }
      if (!welcomed) {
        welcomed = true;
        taken();
        const refusal = protocolRefusal(message, describe(endpoint));
        if (refusal === undefined) {
          return false;
        }
        finish(refusal);
        return true;
      }
      const reply = replyTo(message, id, endpoint);
      if (reply === undefined) {
        return false;
      }
      finish(reply);
      return !reply.ok;
    };

    const open = (): void => {
      const opened = createConnection({ port: endpoint.port, host: dialAddress(endpoint.address) });
      socket = opened;
      opened.setEncoding('utf8');
      opened.on('connect', () => {
        connected = true;
        opened.write(`${JSON.stringify({ id, command, params })}\n`);
      });
      opened.on('data', (chunk: string) => {
        buffered += chunk;
        // Answered and not listening on: nothing more that arrives is read.
        if (done && !late) {
          return;
        }
        let newline = buffered.indexOf('\n');
        while (newline !== -1) {
          const line = buffered.slice(0, newline).trim();
          buffered = buffered.slice(newline + 1);
          newline = buffered.indexOf('\n');
          if (handleLine(line)) {
            return;
          }
        }
      });
      opened.on('error', (error: NodeJS.ErrnoException) => {
        if (socket !== opened) {
          return;
        }
        if (error.code === 'ECONNREFUSED' && !done && alive(endpoint.pid)) {
          // A refused connection carried nothing, so dialling again cannot run anything twice.
          refusals += 1;
          socket = null;
          opened.destroy();
          redial = setTimeout(() => {
            redial = null;
            open();
          }, REDIAL_MS);
          return;
        }
        finish(connectionFailure(error, describe(endpoint), done));
      });
      opened.on('close', () => {
        if (socket !== opened) {
          return;
        }
        finish({
          ok: false,
          reason: 'refused',
          message: `The game (${describe(endpoint)}) closed the connection before answering '${command}'.`,
        });
      });
    };
    waitForAPlace(placeOf(endpoint), (giveBack) => {
      if (done) {
        giveBack();
        return;
      }
      giveBackThePlace = giveBack;
      open();
    });
  });
}
