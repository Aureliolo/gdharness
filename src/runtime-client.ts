/**
 * The client side of the runtime addon's protocol: finding a running game, and asking it one
 * thing.
 *
 * A game announces itself by writing one file into a directory both sides derive the same way,
 * named by its process id and holding the port it chose. The port is ephemeral, so two games
 * can run at once and a headless operation never takes the port a game wanted. The server reads
 * the directory, drops entries whose process is gone, and connects to what is left.
 *
 * Every request carries an id and the reply echoes it, so a reply is matched rather than
 * assumed, and the three ways a request can fail are told apart: no game, a game that refused
 * the connection, and a game that accepted it and then said nothing.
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

/** The protocol version the addon has to speak. Bumped whenever a reply or request changes. */
export const RUNTIME_PROTOCOL = 3;

const ANNOUNCEMENT_PATTERN = /^runtime-(\d+)\.json$/;

export interface RuntimeEndpoint {
  readonly pid: number;
  readonly port: number;
  readonly address: string;
  readonly project: { readonly name: string; readonly path: string };
  readonly file: string;
  /**
   * The editor that played this game, when the game was played by one running the editor addon:
   * the addon puts its process id into its environment and the game announces what it inherited.
   * Absent for a game started any other way.
   */
  readonly editorPid?: number;
  /** When the announcement was written, which is what `judgeAnnouncedGame` holds the process to. */
  readonly announcedAt?: number;
  /**
   * The directory the game's user:// is, as the engine resolved it: no tool reads a user:// path,
   * since it is outside the project, so this is where a caller reads a game's saves and settings.
   */
  readonly userDir?: string;
  /**
   * The runtime addon the game loaded, as its markers said when it started: empty strings when it
   * could not read them, as for a copy gdharness did not install.
   */
  readonly addon: LoadedAddon;
}

interface LoadedAddon {
  readonly version: string;
  readonly digest: string;
}

/**
 * The file a game the editor plays writes the engine's error reports to, beside its announcement
 * and named the same way. Kept in step with `ERROR_REPORT_NAME` in the runtime autoload.
 */
const ERROR_REPORT_PATTERN = /^runtime-(\d+)\.log$/;

/** The error report of the game with [param pid], in whichever directory it announced in. */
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
 * The line a game's runtime prints once it is listening, which is also where its report starts to
 * carry the game's prints as well as its errors: the prints before it reach the server only over
 * the debug adapter, and everything from it on is in the report in the engine's own order. An
 * addon older than that prints the line to the adapter alone and never writes it to the report.
 */
export const CONSOLE_BOUNDARY = '[gdharness] runtime listening on ';

/** Where in [param bytes] a line starting with the boundary begins, or -1. */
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
 * How much of [param report] a server before this one already wrote into [param transcript], for a
 * run picked up after a reconnect, so the report is read on from there rather than put in twice.
 *
 * That server took the adapter's lines up to the boundary and the report's bytes from it on,
 * copied as they are, so the transcript ends with the report's bytes from the boundary on and
 * holds the boundary line once. Before the boundary the report holds only errors, taken as they
 * came, which that server had read by the time it reached the boundary. A transcript without the
 * boundary is one whose server never reached it, and has at most the errors before it.
 *
 * A report without the boundary is from a game not listening yet, which has written errors alone,
 * taken by that server at moments nothing recorded, so it is read again from the start: an error counted twice leaves
 * the verdict right, and one missed can make a failing run read clean. When the transcript's end
 * does not match the report from the boundary on, which copying bytes as they are does not
 * produce, only what the game writes from now on is taken, rather than the whole console twice.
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

/**
 * How long a report outlives its game before the sweep takes it. Long enough for the server that
 * was reading the run to take the last of it after the game has gone, which is when the last
 * errors matter most, and short enough that a machine playing games all day does not keep them.
 */
const ERROR_REPORT_KEEP_MS = 60 * 60 * 1000;

/**
 * What one announcement turned out to be: a game to talk to, a game speaking a protocol this
 * server does not, or nothing worth keeping.
 */
type Announced =
  | { readonly kind: 'runtime'; readonly endpoint: RuntimeEndpoint }
  | { readonly kind: 'unspoken'; readonly unspoken: UnspokenRuntime }
  | { readonly kind: 'rubbish' };

/** A game that is running and announcing, in a protocol this server was not built to speak. */
export interface UnspokenRuntime {
  readonly pid: number;
  readonly protocol: number;
  readonly project: { readonly name: string; readonly path: string };
  readonly announcedAt?: number;
}

/** The fields of the announcement file, or null when it cannot be read as an object. */
function announcedFields(file: string): Record<string, unknown> | null {
  try {
    return asParams(JSON.parse(readFileSync(file, 'utf8')));
  } catch {
    return null;
  }
}

/** When the file was written, as the field an endpoint carries, and nothing when it cannot be told. */
function announcedAtOf(file: string): { readonly announcedAt?: number } {
  try {
    return { announcedAt: statSync(file).mtimeMs };
  } catch {
    // Taken by another reader since it was read, and then nothing is held to its time.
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
  // A protocol this server does not speak is a running game, not rubbish, and the difference
  // decides whether its announcement survives. Deleting it takes the game away from the newer
  // server that is about to replace this one as well: `setup.py` upgrades the addon on disk the
  // moment a pin moves while the server a session already spawned stays as it was, so an upgrade
  // that moves this number leaves the game ahead of the server until the reconnect. Only one that
  // moves it, which is the minority of them. Kept and named instead, so the answer is which half is
  // behind rather than that nobody is playing anything.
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

/** The editor that started the game and the game's user folder, each only where the file names one. */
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
 * Where to connect to a game announced at [param address], which is the address it bound.
 *
 * A project may bind every interface, as `*`, `0.0.0.0` or `::`, and none of those is somewhere to
 * connect to: `*` is no host at all and Windows refuses `0.0.0.0`. Dialled as announced, a game that
 * was listening was answered "may still be starting", and waiting changed nothing. A game on every
 * interface is on loopback as well.
 */
function dialAddress(address: string): string {
  if (address === '*' || address === '0.0.0.0') {
    return '127.0.0.1';
  }
  return address === '::' ? '::1' : address;
}

/** What a sweep of the announcement directories found: games to talk to, and games too new. */
interface RuntimesAnnounced {
  readonly running: RuntimeEndpoint[];
  readonly unspoken: UnspokenRuntime[];
}

/**
 * Every game announced anywhere one could have announced itself, whose process still exists.
 *
 * An announcement whose process is gone, or that cannot be read as one, is deleted on the way
 * past: a game that crashed never removed its own, and nothing else will. One whose protocol this
 * server does not speak is kept and reported, for the reason written on [parseAnnouncement]. The
 * same process id found in two directories is one game, since a game writes one file and only its
 * own.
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

/** Only the games this server can talk to, for a caller with nothing to say about the rest. */
export function discoverRuntimes(directories: readonly string[] = runtimeDirectories()): RuntimeEndpoint[] {
  return runtimesAnnounced(directories).running;
}

/** A game that announced itself and whose process was gone by the time anything looked. */
interface WentAway {
  readonly pid: number;
  readonly project: string;
  /** When the sweep noticed, which is an upper bound on when the game went rather than the moment. */
  readonly noticedAt: number;
}

/**
 * The games this server has watched go, newest first.
 *
 * Held in memory rather than on disk because the file is the thing being removed, and because what
 * it is for is the next sentence this server says: a refusal a minute later that can tell a game
 * that crashed from a project that never had the addon. A server that restarts has nothing to add
 * and says the ordinary thing, which is honest.
 *
 * Bounded both ways. Older than the window is not evidence about a call happening now, and a machine
 * running a fan-out would otherwise accumulate one of these per worker for as long as the process
 * lives.
 */
const GONE_WINDOW_MS = 120_000;
const GONE_KEPT = 32;
const gone: WentAway[] = [];

function wentAway(file: string, pid: number): void {
  // Read before the file goes, because the project is what decides whose game this was and
  // afterwards there is nowhere to get it.
  //
  // Nothing is kept for an announcement that cannot be read. "A game was here" without a project is
  // a fact that can only be reported to somebody it may not belong to, and these directories are
  // shared by every server on the machine: a crash in one project told to another is the right
  // shape about the wrong game, which is the mistake that once had a suite ending somebody else's
  // bench six times in fifty minutes.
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

/**
 * The games seen to go within the window, for the caller deciding what a refusal should say.
 *
 * Only this project's, and only when the caller says which project it is asking about. Without one
 * there is nothing to compare against, and answering anyway is how a shared directory turns into a
 * report about a stranger's game.
 */
function announcedAndGone(projectPath?: string): WentAway[] {
  if (projectPath === undefined) {
    return [];
  }
  const since = Date.now() - GONE_WINDOW_MS;
  return gone.filter((one) => one.noticedAt >= since && isSameDirectory(one.project, projectPath));
}

/**
 * How long after an announcement was written a process may have started and still be the game
 * that wrote it.
 *
 * The game starts, boots, and writes the announcement in its first frames, so its start is before
 * the file's time by the boot and never after it. What this absorbs is the second the platforms
 * round a start time to and the granularity of a file time, and nothing else. A process that
 * began later than that is one that took the number after the game had gone, which is what a
 * shell did downstream: an announcement of a game ended an hour before read as a game "still
 * starting, or shutting down" for as long as the shell lived, because a number the operating
 * system has handed out again answers to a signal exactly as the game did.
 */
export const STARTED_AFTER_ANNOUNCING_MS = 2_000;

/**
 * How long a process confirmed as its announcement's game is believed before it is asked again.
 *
 * Confirmed once, the number is the game's until the game goes, and the sweep takes the file the
 * moment the number answers to nobody. A game that goes and has its number taken between two
 * sweeps is the gap this bounds: a stale yes lasts at most this long, and asking the operating
 * system is a query on Windows, so it is not asked on every look.
 */
export const CONFIRMED_FOR_MS = 60_000;

/**
 * How old an announcement has to be before the process behind it is asked about at all.
 *
 * The question is a query on Windows, and the sweep that asks it is the one the start's wait runs
 * every fifty milliseconds while a game boots, so a game that has just announced is not worth it. A
 * number taken over inside a minute of the game announcing needs the game to have died and the
 * number to have come round again within that minute, and the sweep after the minute asks anyway,
 * so what this costs is a stale yes of at most a minute on a run that short.
 */
export const JUDGED_AFTER_MS = 60_000;

/** What was decided about the process behind one announcement, and when the file said it. */
interface Verdict {
  readonly writtenAt: number;
  readonly judgedAt: number;
  readonly stranger: boolean;
}

const verdicts = new Map<string, Verdict>();

/** The judgement being made now, if one is. See [method strangersAmong]. */
let judging: Promise<void> | null = null;

/** Resolves once the judgement being made, if any, has landed. */
export async function untilJudged(): Promise<void> {
  await judging;
}

/**
 * Whether each announced process is the game that wrote its announcement, from when it started.
 *
 * Asked of the operating system once per file, and again once the confirmation has aged, in one
 * question for all of them. A platform that will not say leaves the announcement believed, which
 * is what it was before anything asked. [param startTimes] is the operating system's answer, an
 * argument so a case can supply the disagreement rather than wait to meet one.
 *
 * Answered from what has been decided so far, with the question asked in the background: on Windows
 * it is a query, and every discovery of the running games waited on it, the start between ending
 * one game and playing the next among them. An announcement not yet judged is believed until the
 * answer lands, as a fresh one already is; [method untilJudged] waits for it.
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
        // The platform would not say, which leaves each announcement believed and asked about again.
      })
      .finally(() => {
        judging = null;
      });
  }
  // A verdict counts for the file as it was when judged. A file written again is a new announcement,
  // and the old one's verdict on it, until the new one lands, would sweep a game that took its number
  // back: the sweep deletes a stranger's announcement, and the game does not write it again.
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

/** The announcement files of a directory, with the running ones also timed for judging. */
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
  // A game that announced and whose process has since gone, remembered before the file naming
  // it is removed. The sweep is what destroys the evidence: afterwards a refusal can only say
  // nothing is running, which is the same sentence a project with no addon gets and a project
  // nobody started gets. The one that matters is the game that was there and died, and it is
  // the only one of the three the caller has to act on.
  wentAway(file, pid);
  try {
    unlinkSync(file);
  } catch {
    // Another reader may have cleaned it first, which is the same outcome.
  }
  verdicts.delete(file);
}

/** A verdict about a file this directory no longer holds goes with the file. */
function forgetVanishedVerdicts(directory: string, entries: readonly ListedAnnouncement[]): void {
  // A machine playing games all day does not keep one verdict per game it ever saw: a game that
  // quits removes its own announcement, and that removal is not a sweep.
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
    // A number answering to a signal is not the game unless the process behind it is the one that
    // wrote the file. One that is not is swept as a game that has gone, which is what it is.
    const departed = !running || strangers.has(file);
    const announced: Announced = departed ? { kind: 'rubbish' } : parseAnnouncement(file, pid);
    if (announced.kind !== 'rubbish') {
      found.push(announced);
      continue;
    }
    // A file that will not parse under a live number is one being written: the game opens it
    // empty and fills it in the same instant, and a look between the two reads nothing. The
    // next look reads it whole, and a sweep here takes an announcement the game has made and
    // will not make again, so its run is never found under any wait.
    if (departed) {
      sweepDeparted(file, pid);
    }
  }
  forgetVanishedVerdicts(directory, entries);
  return found;
}

/**
 * The longest a stop waits for the game it ended to go before taking its announcement down. The
 * editor ends a game with a kill and the operating system reaps it inside a second. A process
 * still there after this is one the stop did not end, and its announcement stays with it.
 */
const ENDED_WITHIN_MS = 3_000;

/**
 * The announcement of the game [param pid] taken down by the server that ended it, once the
 * process has gone, wherever the game announced.
 *
 * The next sweep would take it the same way, and what this closes is the gap before that sweep.
 * A number the operating system hands out again inside the gap answers to a signal as the game
 * did, and the file then reads as a game "still starting, or shutting down" for as long as the
 * newcomer lives: a shell downstream held one for an hour after a stop, through two further runs
 * and a restart of the editor. The server that ended the game is the one place that knows both
 * the number and that ending it was meant, so it takes the file the moment the number falls
 * silent rather than leaving it for whatever looks next. Only once the process has gone, because
 * a stop the editor did not carry out is a game still running, and the sweep judges that one by
 * when it started.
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
  // Remembered once however many directories held it: a game writes one file, and the refusal
  // this feeds counts games rather than copies.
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

/**
 * A report whose game is gone and that has sat for longer than the keep is removed. Not with the
 * announcement, which goes the moment the game does: the report is what the run's last errors are
 * read from, and the server reading the run may not look until after the game has gone.
 */
function sweepErrorReport(path: string, pid: number): void {
  if (alive(pid)) {
    return;
  }
  try {
    if (Date.now() - statSync(path).mtimeMs >= ERROR_REPORT_KEEP_MS) {
      unlinkSync(path);
    }
  } catch {
    // Taken by another reader first, or still held open, which the next sweep will get.
  }
}

/** How often the wait below looks, and the longest it will wait at all. */
const LOOK_EVERY_MS = 50;
export const ANNOUNCE_BUDGET_MS = 5_000;

/** How the wait below is bounded: how long, where to look, and when to stop early. */
interface WaitingForRuntime {
  readonly budgetMs?: number;
  readonly directories?: readonly string[];
  /** Answered on every look. True ends the wait: a game held at a breakpoint is not booting. */
  readonly giveUp?: () => boolean;
  /**
   * Whether a fresh announcement of the project is the game waited for. Everything is, unless
   * this says otherwise: a game that names an editor other than the one that was asked to play
   * is somebody else's, however fresh.
   */
  readonly accept?: (endpoint: RuntimeEndpoint) => boolean;
}

/**
 * The games from [projectPath] that had announced themselves by the look that first found one while
 * this waited, or none.
 *
 * Starting a game and being able to talk to it are two moments, and everything treated them as
 * one. The editor answers `play_scene` as soon as it has asked the engine to play. The engine
 * then boots, and the runtime binds a port and writes its announcement somewhere inside that. So
 * the call straight after a start was answered "No game with the runtime addon is running", about
 * a game that was starting, and the way through was to make the same call again a moment later.
 *
 * By process id rather than by counting, because the game that was just stopped can still be
 * dying with its announcement on disk: what this waits for is a game nobody had seen before.
 */
export async function announcedSince(
  projectPath: string,
  before: ReadonlySet<number>,
  waiting: WaitingForRuntime = {},
): Promise<readonly RuntimeEndpoint[]> {
  const directories = waiting.directories ?? runtimeDirectories();
  const until = Date.now() + Math.max(waiting.budgetMs ?? ANNOUNCE_BUDGET_MS, 0);
  for (;;) {
    // Through links, because the engine announces the path it resolved and a caller names the
    // one they typed: on macOS the temporary directory is a link into /private, and a project
    // under it announced a path this compared unequal to, so its game was never found.
    //
    // Every one found in the look rather than the first: a game and a worker it started both
    // announce, and the first in the directory's order was taken as the game whichever it was.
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

/** The same, for a list whose project the sentence around it has already named. */
function describeWithin(endpoint: RuntimeEndpoint): string {
  return `pid ${endpoint.pid} on ${endpoint.address}:${endpoint.port}`;
}

/**
 * The one project every one of [param endpoints] is running, when they are running one.
 *
 * Which argument can settle a choice depends on this and on nothing else, so it is asked before
 * the refusal is written rather than left to the reader to work out from a list.
 */
function theOneProject(endpoints: readonly RuntimeEndpoint[]): string | undefined {
  // An announcement carrying no project path is allowed through the parser as an empty one, and
  // `resolve('')` is this server's working directory: two of those would agree on a path neither
  // game has ever heard of and put it in the answer as the project both are running.
  if (endpoints.some((endpoint) => endpoint.project.path === '')) {
    return undefined;
  }
  const paths = new Set(endpoints.map((endpoint) => realAsFarAsItExists(resolve(endpoint.project.path))));
  const only = [...paths][0];
  return paths.size === 1 ? only : undefined;
}

/**
 * Several games, all of one project, and the argument that tells them apart.
 *
 * Said the same way whether the caller named the project or not, because the situation is the
 * same either way: naming it again narrows nothing. The project is in the sentence, so each game
 * carries only what differs, which for a bench of thirty-one workers is the difference between a
 * line and three kilobytes of the same path.
 */
function severalFrom(project: string, games: readonly RuntimeEndpoint[]): string {
  return (
    `${games.length} games are running from ${project}: ${games.map(describeWithin).join('; ')}. ` +
    'Pass pid to choose one. projectPath cannot, because every one of them has this one. ' +
    'editor_status lists them under runtimes.'
  );
}

/**
 * Which half is behind, and what to do about it, for games announcing [param unspoken].
 *
 * One function because the sentence is said in two places, here and in the refusal `editor_run`
 * gives for a game of this server's project it cannot read, and a remedy written twice is a
 * remedy that ends up said two ways.
 *
 * Both halves at once is a real state rather than a tidy-up: an editor-played game from an older
 * addon outlives an upgrade that moves this number, while a game started after it is ahead of the
 * server. One remedy cannot serve both, and naming only one leaves the other game unmentioned in
 * the answer that is about it.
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

/**
 * What to say when the only games running speak a protocol this server was not built for.
 *
 * Which half is behind, and what to do about it, because "no game is running" is the one answer
 * that is certainly false here and it sends the reader to start a second game.
 */
function tooNew(unspoken: readonly UnspokenRuntime[]): string {
  const named = unspoken
    .map(
      (game) =>
        `pid ${game.pid} speaks ${game.protocol} (${game.project.name || 'unnamed'} at ${game.project.path})`,
    )
    .join('; ');
  const count = unspoken.length === 1 ? 'A game is running' : `${unspoken.length} games are running`;
  // Two games on either side of this server announce two different protocols, and calling that
  // "a protocol" reads as one number the reader could go and look up.
  const spoken = new Set(unspoken.map((game) => game.protocol)).size === 1 ? 'a protocol' : 'protocols';
  return `${count}, in ${spoken} this server does not speak: ${named}. This server speaks ${RUNTIME_PROTOCOL}, so ${whichHalfIsBehind(unspoken)}.`;
}

/**
 * The one game to talk to. With a process id, that game. With a project path, the game running
 * that project. Without either, the only game running. Two games and nothing to tell them apart
 * is a question this cannot answer, and the answer names both so the caller can.
 *
 * The process id is for a project running several games at once, which a bench fanning out to
 * thirty-one workers does: "stop all but one" was the only advice, and it is not advice a bench
 * can take. `editor_status` lists every game under `runtimes` with the number to pass.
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
  // A pid nobody is running, with games announcing a protocol this server cannot read, is not
  // "no game is running": that sentence is certainly false here and sends the reader to start a
  // second game beside the ones already going. The pid is gone either way, and what to do about
  // the games that are there is the same thing it is when no pid was named.
  if (unspoken.length > 0) {
    return { problem: `No game reachable from here has pid ${pid}. ${tooNew(unspoken)}` };
  }
  return {
    problem: `No game with the runtime addon is running, so there is none with pid ${pid}. Start one with editor_run, or play the project from the editor with the addon enabled.`,
  };
}

function nothingRunning(projectPath: string | undefined): RuntimeChoice {
  // A game that was here and went is a different answer from one that never started, and the
  // caller can only act on the first: the game crashed or was ended, and its output is worth
  // reading. Without this both are the same sentence, which is what a downstream run hit on a
  // game that announced on a port and died seconds later.
  const went = announcedAndGone(projectPath);
  const first = went[0];
  if (first === undefined) {
    return {
      problem:
        'No game with the runtime addon is running. Start one with editor_run, or play the project from the editor with the addon enabled.',
    };
  }
  const ago = Math.max(1, Math.round((Date.now() - first.noticedAt) / 1000));
  // The most recent is the one whose output is worth reading, and the rest are counted so that
  // a game which has crashed three times this minute is not reported as one that crashed once.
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
  // A bench and its workers are several games and one project, and the refusal used to lead with
  // `projectPath`, which lands on the refusal above rather than on a game: the one argument that
  // works came second and behind a condition the reader had to check for themselves.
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
      /** For a request the wait ran out on: the id its answer is kept under when it comes. */
      readonly requestId?: number;
      /** For a request the wait ran out on that is handed to a function rather than kept. */
      readonly stillWithTheGame?: true;
    };

/**
 * What a request does once its wait runs out. `drop` stops listening. `keep` keeps the reply under
 * the request's id for `lateAnswer`. A function is called with the reply when it comes, or with the
 * failure once the late wait ends, for work that has to outlive the wait without being collected.
 */
type AfterTheWait = 'drop' | 'keep' | ((reply: RuntimeReply) => void);

let nextRequestId = 1;

/**
 * How long a request the wait ran out on is still listened for.
 *
 * Long enough for any call somebody would make in one go, a year of play in a single frame
 * included, and short enough that a game that never answers does not hold a socket for the rest of
 * the session.
 */
const LATE_ANSWER_MS = 30 * 60_000;

/** How many late answers are kept, the oldest going first. */
const LATE_KEPT = 50;

/** What became of a request the wait ran out on, kept under its id for `lateAnswer`. */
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

/** What became of request [param id] after its wait ran out, or undefined for an id not kept. */
export function lateAnswer(id: number): LateAnswer | undefined {
  return lateAnswers.get(id);
}

/**
 * How many connections from this server may wait for one game to take them.
 *
 * The engine queues eight connections a game has not taken and refuses the rest, and a game takes
 * them between frames, so fourteen calls sent together lost four to a refusal that read as a game
 * starting or stopping. Under eight, to leave the rest of the queue to other servers.
 */
const UNTAKEN_PER_GAME = 4;

/**
 * How long after a refusal a connection is dialled again. Windows refuses at once while a game's
 * queue is full, where Linux and macOS leave the connection to be retried, and a game empties the
 * queue every frame.
 */
const REDIAL_MS = 50;

/**
 * The answer for a request whose wait ended before it reached [param game]: after [param refusals]
 * refused dials, and with one still [param dialling], neither accepted nor refused, or with none
 * open because no place came free.
 *
 * Nothing listening and a full queue are refused alike on Windows, so the refusal names both.
 * Linux and macOS hold a dial to a full queue instead, which is the dial still open.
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

/** Per game, by where it is dialled: the places held, and the requests waiting for one. */
const untaken = new Map<string, { held: number; readonly waiting: (() => void)[] }>();

function placeOf(endpoint: RuntimeEndpoint): string {
  return `${dialAddress(endpoint.address)}:${endpoint.port}`;
}

/**
 * Calls [param granted] once a connection to [param game] may be opened, with what gives the place
 * back. A request that has given up by then gives it straight back.
 */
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

/** The answer for a request whose wait ran out on a game that has it, and which stays listened for. */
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

/** The failure for a first line that is not a welcome in the protocol this server speaks. */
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

/** The reply a line carries for request [param id], or undefined for one that is somebody else's. */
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

/** The failure for a socket error that is not a refusal to be dialled again. */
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
 * One request to one game, answered by the reply that carries its id.
 *
 * The first line a game sends is its welcome, which names the protocol it speaks, and a game
 * whose first line is anything else does not speak this one. After it, anything on the wire that
 * does not carry the id is somebody else's business and is skipped.
 *
 * A request the wait runs out on is not cancelled, and nothing could cancel it: the game has it,
 * and a call that takes longer than the wait goes on and does everything it was asked. The answer
 * used to call that a failure, a game "paused at a breakpoint or stuck in a long frame", and a
 * caller who believed it repeated calls that had already run. Unless [param afterTheWait] is
 * `drop`, the socket stays open after the wait, unreferenced, for the reply.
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
        // A dial the system has neither accepted nor refused is abandoned rather than left to send
        // the request later, so that "nothing ran" stays true.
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
      // Answered now, and still listened for: the reply is kept when it comes.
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

    // True once the rest of the buffer is not to be read.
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
        // Answered, and not listening on for a late reply: nothing more that arrives is read. Every
        // change to either comes with an answer, after which this returns.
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
