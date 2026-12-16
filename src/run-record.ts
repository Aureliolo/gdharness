/**
 * The run that outlives the server which started it. A reconnect restarts the server, and a game spawned
 * as its child, or a log held in memory, goes with it. So a keeper outside the server's process tree
 * starts the game (see `outside.ts`), its output goes to a file, and this record names the process and
 * file for the next server. One record per project and `user://` folder, since the directory is shared.
 */

import { createHash } from 'node:crypto';
import { mkdirSync, openSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { errorCode, errorMessage } from './errors.js';
import { isSameDirectory, realAsFarAsItExists } from './paths.js';
import { type CommandLineRead, readCommandLine, startTimesOf } from './process-children.js';
import { askProcessTable } from './process-table.js';
import { isRecord } from './records.js';
import { STARTED_AFTER_ANNOUNCING_MS } from './runtime-client.js';
import { runtimeDirectories, runtimeDirectory } from './runtime-directories.js';
import { runHidden } from './spawn.js';
import { tableListener } from './tcp-listeners.js';
import { writeWhole, writeWholeAsync } from './whole-file.js';

export interface RunRecord {
  readonly pid: number;
  readonly transcript: string;
  readonly startedAt: number;
  /**
   * When the pid was handed back, by which time the game had started. A process's own start is held
   * against this, not `startedAt`: a windowed launch on Windows can take longer than the window.
   */
  readonly startedBy: number;
  readonly projectPath: string;
  /** The folder the run's `user://` was moved to, when the start named one. Absent for the project's own. */
  readonly savesIn?: string;
  /**
   * The project the starting server serves, which can differ from the run's: its successor serves the same
   * project, and must not refuse the run as another server's. Absent for a server that names none.
   */
  readonly servedBy?: string;
  /**
   * The process of the server that started the run. Only it answers for the run while it lives, and the
   * next server takes over once it has gone. Absent in a note a keeper wrote for no server.
   */
  readonly serverPid?: number;
  /** Where the keeper listens for a stop: see `keeper-channel.ts`. Absent for a keeper that could not listen. */
  readonly keeper?: string;
  /**
   * The keeper's own process, which writes the game's exit here a moment after the game's. A fixed wait
   * settled a run as ended with no code while the keeper was still writing it.
   */
  readonly keeperPid?: number;
  /** Where the keeper sums the script profile of a profiled run. It outlives the server, so any server reads it. */
  readonly profile?: string;
  /** True for an exported build, which runs with no `--path`, so it is told by its absolute `command` and start. */
  readonly exported?: true;
  readonly arguments: readonly string[];
  /** The engine this run started with: a pid alone is no identity, see `whyNotStillTheRecordedRun`. */
  readonly command: string;
  /** Written by the keeper the moment the game ends. Absent while it runs, and when the keeper ended first. */
  readonly exitCode?: number;
  readonly exitSignal?: string;
  readonly endedAt?: number;
  /** True when the run ended in a process its game restarted itself into and the platform reports no exit code to a non-parent. */
  readonly exitNotTold?: true;
  /**
   * The processes that carried the run before `pid`, oldest first, each restarted into the next
   * (`OS.set_restart_on_exit`). `startedBy` is then the successor's own start.
   */
  readonly restartedFrom?: readonly RestartedFrom[];
  /** When `pid` exited, written while the keeper looks for its successor, so a server asking then does not settle the run as ended with no code. */
  readonly endingAt?: number;
}

export interface RestartedFrom {
  readonly pid: number;
  readonly exitCode?: number;
  readonly exitSignal?: string;
  readonly endedAt: number;
}

function runsDirectory(): string {
  return join(runtimeDirectory(), 'runs');
}

/**
 * One note per project, since the runs directory is every project's. Normalised as `isSameDirectory`
 * compares, so the spelling a server was given and the editor's name the same note.
 */
function projectKey(projectPath: string): string {
  return createHash('sha256').update(comparedSpelling(projectPath)).digest('hex').slice(0, 16);
}

function comparedSpelling(path: string): string {
  const real = realAsFarAsItExists(resolve(path)).replace(/[\\/]+$/, '');
  const folded = process.platform === 'win32' || process.platform === 'darwin' ? real.toLowerCase() : real;
  return folded.replaceAll('\\', '/');
}

/** A run with no folder of its own keeps its project's key, so runs saving in different folders each have a note. */
function placeKey(projectPath: string, savesIn: string | undefined): string {
  if (savesIn === undefined) {
    return projectKey(projectPath);
  }
  return createHash('sha256')
    .update(`${comparedSpelling(projectPath)}\n${comparedSpelling(savesIn)}`)
    .digest('hex')
    .slice(0, 16);
}

export function runRecordPath(projectPath: string, directory = runtimeDirectory(), savesIn?: string): string {
  return join(directory, 'runs', `note-${placeKey(projectPath, savesIn)}.json`);
}

/**
 * The run a server of a project started last, whichever project it is of. A stop takes a note away and a
 * played run leaves none, so the newest note left can be one the predecessor had moved past.
 */
export interface LatestRun {
  readonly projectPath: string;
  readonly pid: number | null;
  readonly startedAt: number;
}

function latestRunPath(servedBy: string, directory = runtimeDirectory()): string {
  return join(directory, 'runs', `latest-${projectKey(servedBy)}.json`);
}

export function writeLatestRun(servedBy: string, latest: LatestRun): void {
  try {
    mkdirSync(runsDirectory(), { recursive: true });
    writeWhole(latestRunPath(servedBy), JSON.stringify(latest, null, 2));
  } catch {
    // Unwritable leaves the successor choosing by age.
  }
}

export async function writeLatestRunAsync(servedBy: string, latest: LatestRun): Promise<void> {
  try {
    mkdirSync(runsDirectory(), { recursive: true });
    await writeWholeAsync(latestRunPath(servedBy), JSON.stringify(latest, null, 2));
  } catch {
    // Unwritable leaves the successor choosing by age.
  }
}

export function readLatestRun(servedBy: string, directory = runtimeDirectory()): LatestRun | null {
  try {
    const fields: unknown = JSON.parse(readFileSync(latestRunPath(servedBy, directory), 'utf8'));
    if (!isRecord(fields)) {
      return null;
    }
    const { projectPath, pid, startedAt } = fields;
    if (typeof projectPath !== 'string' || typeof startedAt !== 'number') {
      return null;
    }
    return { projectPath, pid: typeof pid === 'number' ? pid : null, startedAt };
  } catch {
    return null;
  }
}

/** A name taken already gets a number after the time: servers woken by one gate start in the same millisecond. */
export function openTranscript(startedAt: number): { path: string; fd: number } {
  mkdirSync(runsDirectory(), { recursive: true });
  for (let taken = 0; ; taken += 1) {
    const path = join(
      runsDirectory(),
      taken === 0 ? `run-${startedAt}.log` : `run-${startedAt}-${taken}.log`,
    );
    try {
      return { path, fd: openSync(path, 'wx') };
    } catch (error) {
      if (errorCode(error) !== 'EEXIST') {
        throw error;
      }
    }
  }
}

export function profilePath(transcript: string): string {
  return transcript.replace(/\.log$/, '.profile.json');
}

/** Beside the run's transcript, so a replacement server reads it too. A run with no transcript is named by its start. */
export function profileMarkPath(run: {
  readonly transcript: string | null;
  readonly startedAt: number;
}): string {
  const transcript = run.transcript ?? join(runsDirectory(), `run-${run.startedAt}.log`);
  return transcript.replace(/\.log$/, '.profile-mark.json');
}

export function writeRunRecord(record: RunRecord): void {
  mkdirSync(runsDirectory(), { recursive: true });
  const path = runRecordPath(record.projectPath, undefined, record.savesIn);
  if (!writeWhole(path, JSON.stringify(record, null, 2))) {
    throw new Error(`the run note could not be written at ${path}`);
  }
}

/**
 * Where an editor-played run's console is written. Its own note, not a `RunRecord` field: that names a
 * process and a wrong one ends a stranger's bench, while this names a file only. Each play overwrites it
 * and writes the play's number, since "the editor is playing" does not say which play.
 */
interface EditorRunNote {
  readonly projectPath: string;
  readonly transcript: string;
  readonly startedAt: number;
  readonly play?: EditorPlay;
}

export interface EditorPlay {
  readonly play: number;
  readonly editorPid: number;
}

export function noteIsAbout(note: EditorRunNote, playing: EditorPlay | null): boolean {
  return (
    note.play !== undefined &&
    playing !== null &&
    note.play.play === playing.play &&
    note.play.editorPid === playing.editorPid
  );
}

function editorNotePath(projectPath: string, directory = runtimeDirectory()): string {
  return join(directory, 'runs', `editor-${projectKey(projectPath)}.json`);
}

export function writeEditorRunNote(note: EditorRunNote): void {
  mkdirSync(runsDirectory(), { recursive: true });
  const path = editorNotePath(note.projectPath);
  if (!writeWhole(path, JSON.stringify(note, null, 2))) {
    throw new Error(`the editor run note could not be written at ${path}`);
  }
}

export async function writeEditorRunNoteAsync(note: EditorRunNote): Promise<void> {
  mkdirSync(runsDirectory(), { recursive: true });
  const path = editorNotePath(note.projectPath);
  if (!(await writeWholeAsync(path, JSON.stringify(note, null, 2)))) {
    throw new Error(`the editor run note could not be written at ${path}`);
  }
}

export function readEditorRunNote(projectPath: string): EditorRunNote | null {
  for (const directory of runtimeDirectories()) {
    const note = editorNoteAt(editorNotePath(projectPath, directory));
    if (note !== null && isSameDirectory(note.projectPath, projectPath)) {
      return note;
    }
  }
  return null;
}

function editorNoteAt(path: string): EditorRunNote | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
  if (!isRecord(parsed)) {
    return null;
  }
  const fields = parsed;
  const projectPath = fields['projectPath'];
  const transcript = fields['transcript'];
  const startedAt = fields['startedAt'];
  if (typeof projectPath !== 'string' || typeof transcript !== 'string' || typeof startedAt !== 'number') {
    return null;
  }
  const { play: count, editorPid }: Record<string, unknown> = isRecord(fields['play']) ? fields['play'] : {};
  const which: EditorPlay | undefined =
    typeof count === 'number' && typeof editorPid === 'number' ? { play: count, editorPid } : undefined;
  return { projectPath, transcript, startedAt, ...(which === undefined ? {} : { play: which }) };
}

/**
 * The exit code kept in the note, written by the keeper as the game ends, since every server reads the
 * note rather than the process. Only while no later run's note is there: a pid comes round again, so a
 * run is told by its transcript.
 */
export function recordRunEnded(
  record: RunRecord,
  ending: {
    readonly exitCode: number | null;
    readonly exitSignal: string | null;
    readonly notTold?: boolean;
  },
): boolean {
  const { endingAt: _looked, ...kept } = record;
  return amendRunRecord({
    ...kept,
    ...(ending.exitCode === null ? {} : { exitCode: ending.exitCode }),
    ...(ending.exitSignal === null ? {} : { exitSignal: ending.exitSignal }),
    ...(ending.notTold === true ? { exitNotTold: true } : {}),
    endedAt: Date.now(),
  });
}

export function sameRun(
  one: { readonly transcript: string | null },
  other: { readonly transcript: string | null },
): boolean {
  return one.transcript !== null && one.transcript === other.transcript;
}

/**
 * Writes [param record] as its project's note unless the note there is another run's, and says whether
 * it wrote. A missing note is written, since a stop can clear it while the game runs. A run is told by
 * its transcript, since a restart changes the pid and a later run can be handed the same pid and start.
 */
export function amendRunRecord(record: RunRecord): boolean {
  const path = runRecordPath(record.projectPath, undefined, record.savesIn);
  const there = recordAt(path);
  if (there !== null && !sameRun(there, record)) {
    return false;
  }
  mkdirSync(runsDirectory(), { recursive: true });
  return writeWhole(path, JSON.stringify(record, null, 2));
}

/**
 * Looked for in every runtime directory, since the servers either side of a reconnect need not agree
 * where the temporary directory is.
 */
export function readRunRecord(
  projectPath: string,
  directories: readonly string[] = runtimeDirectories(),
  savesIn?: string,
): RunRecord | null {
  for (const directory of directories) {
    const own = recordAt(runRecordPath(projectPath, directory, savesIn));
    if (own !== null) {
      return own;
    }
  }
  return null;
}

interface NotesRead {
  readonly directoryMtimeMs: number;
  readonly records: readonly RunRecord[];
}

interface NoteRead {
  readonly mtimeMs: number;
  readonly size: number;
  readonly record: RunRecord | null;
}

/** The runs folder is shared by every session and grows without bound, so a whole read per call cost seconds. */
const notesOf = new Map<string, NotesRead>();
const noteReads = new Map<string, NoteRead>();

/**
 * A folder untouched for this long before it was read has not changed since, because notes are written
 * by renaming a file into place and that moves the folder's time. A closer time could hide a write
 * landing in the same clock tick as the read.
 */
const QUIET_BEFORE_READ_MS = 2_000;

function noteSignature(path: string): { mtimeMs: number; size: number } | null {
  try {
    const { mtimeMs, size } = statSync(path);
    return { mtimeMs, size };
  } catch {
    return null;
  }
}

/** The note at [param path], parsed again only when its size or time moved since it was last read. */
function noteAt(path: string, readAt: number): RunRecord | null {
  const signature = noteSignature(path);
  if (signature === null) {
    return null;
  }
  let read = noteReads.get(path);
  if (read?.mtimeMs !== signature.mtimeMs || read.size !== signature.size) {
    read = { ...signature, record: recordAt(path) };
    if (signature.mtimeMs < readAt - QUIET_BEFORE_READ_MS) {
      noteReads.set(path, read);
    } else {
      noteReads.delete(path);
    }
  }
  return read.record;
}

function recordsIn(directory: string): readonly RunRecord[] {
  const runs = join(directory, 'runs');
  const directoryMtimeMs = noteSignature(runs)?.mtimeMs;
  const known = notesOf.get(runs);
  if (directoryMtimeMs !== undefined && known?.directoryMtimeMs === directoryMtimeMs) {
    return known.records;
  }
  const readAt = Date.now();
  let entries: string[];
  try {
    entries = readdirSync(runs);
  } catch {
    notesOf.delete(runs);
    return [];
  }
  const records: RunRecord[] = [];
  const listed = new Set<string>();
  for (const entry of entries) {
    if (entry.startsWith('note-') && entry.endsWith('.json')) {
      const path = join(runs, entry);
      listed.add(path);
      const record = noteAt(path, readAt);
      if (record !== null) {
        records.push(record);
      }
    }
  }
  forgetNotesNotIn(runs, listed);
  if (directoryMtimeMs !== undefined && directoryMtimeMs < readAt - QUIET_BEFORE_READ_MS) {
    notesOf.set(runs, { directoryMtimeMs, records });
  } else {
    notesOf.delete(runs);
  }
  return records;
}

function forgetNotesNotIn(runs: string, listed: ReadonlySet<string>): void {
  for (const path of noteReads.keys()) {
    if (dirname(path) === runs && !listed.has(path)) {
      noteReads.delete(path);
    }
  }
}

export function everyRunRecord(directories: readonly string[] = runtimeDirectories()): RunRecord[] {
  return directories
    .flatMap((directory) => recordsIn(directory))
    .toSorted((one, other) => other.startedAt - one.startedAt);
}

function recordAt(path: string): RunRecord | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
  if (!isRecord(parsed)) {
    return null;
  }
  const fields = parsed;
  const pid = fields['pid'];
  const transcript = fields['transcript'];
  const startedAt = fields['startedAt'];
  if (typeof pid !== 'number' || typeof transcript !== 'string' || typeof startedAt !== 'number') {
    return null;
  }
  const args = fields['arguments'];
  const startedBy = fields['startedBy'];
  const projectPath = fields['projectPath'];
  const command = fields['command'];
  if (
    typeof startedBy !== 'number' ||
    typeof projectPath !== 'string' ||
    projectPath === '' ||
    typeof command !== 'string' ||
    !Array.isArray(args)
  ) {
    return null;
  }
  return {
    pid,
    transcript,
    startedAt,
    startedBy,
    projectPath,
    ...namedFields(fields),
    arguments: args.filter((value): value is string => typeof value === 'string'),
    command,
    ...endFields(fields),
  };
}

function namedFields(
  fields: Record<string, unknown>,
): Pick<RunRecord, 'servedBy' | 'serverPid' | 'savesIn' | 'keeper' | 'keeperPid' | 'profile' | 'exported'> {
  return {
    ...(typeof fields['serverPid'] === 'number' &&
    Number.isInteger(fields['serverPid']) &&
    fields['serverPid'] > 0
      ? { serverPid: fields['serverPid'] }
      : {}),
    ...(fields['exported'] === true ? { exported: true as const } : {}),
    ...(typeof fields['savesIn'] === 'string' && fields['savesIn'] !== ''
      ? { savesIn: fields['savesIn'] }
      : {}),
    ...(typeof fields['servedBy'] === 'string' && fields['servedBy'] !== ''
      ? { servedBy: fields['servedBy'] }
      : {}),
    ...(typeof fields['keeper'] === 'string' && fields['keeper'] !== '' ? { keeper: fields['keeper'] } : {}),
    ...(typeof fields['keeperPid'] === 'number' &&
    Number.isInteger(fields['keeperPid']) &&
    fields['keeperPid'] > 0
      ? { keeperPid: fields['keeperPid'] }
      : {}),
    ...(typeof fields['profile'] === 'string' && fields['profile'] !== ''
      ? { profile: fields['profile'] }
      : {}),
  };
}

function endFields(
  fields: Record<string, unknown>,
): Pick<RunRecord, 'exitCode' | 'exitSignal' | 'endedAt' | 'exitNotTold' | 'restartedFrom' | 'endingAt'> {
  return {
    ...(typeof fields['exitCode'] === 'number' ? { exitCode: fields['exitCode'] } : {}),
    ...(typeof fields['exitSignal'] === 'string' ? { exitSignal: fields['exitSignal'] } : {}),
    ...(typeof fields['endedAt'] === 'number' ? { endedAt: fields['endedAt'] } : {}),
    ...(fields['exitNotTold'] === true ? { exitNotTold: true } : {}),
    ...(Array.isArray(fields['restartedFrom'])
      ? { restartedFrom: fields['restartedFrom'].flatMap(restartedFromAt) }
      : {}),
    ...(typeof fields['endingAt'] === 'number' ? { endingAt: fields['endingAt'] } : {}),
  };
}

function restartedFromAt(value: unknown): RestartedFrom[] {
  if (!isRecord(value)) {
    return [];
  }
  const { pid, endedAt, exitCode, exitSignal } = value;
  if (typeof pid !== 'number' || typeof endedAt !== 'number') {
    return [];
  }
  return [
    {
      pid,
      endedAt,
      ...(typeof exitCode === 'number' ? { exitCode } : {}),
      ...(typeof exitSignal === 'string' ? { exitSignal } : {}),
    },
  ];
}

async function runningAsOnWindows(pid: number): Promise<RunningAs> {
  const read = await readWindowsCommandLine(pid);
  const answer = 'answer' in read ? read.answer : null;
  const withLine = answer === null ? null : await commandLineOfAnswer(pid, answer);
  if (withLine !== null) {
    return withLine;
  }
  // An empty answer is not "nothing is there": a process owned by another user keeps its command line
  // hidden. tasklist still names the executable, which is a weaker check rather than none.
  const image = await windowsImage(pid);
  const unread = 'unread' in read ? read.unread : 'Windows gave an empty command line';
  return 'image' in image
    ? { kind: 'image', text: image.image, unread }
    : { kind: 'none', text: '', unread: `${unread}, and tasklist ${image.why}` };
}

async function commandLineOfAnswer(pid: number, answer: string): Promise<RunningAs | null> {
  // The creation time is the first line and the command line the rest, since one query reads both.
  const [, ...rest] = answer.split('\n');
  const line = rest.join('\n').trim();
  const began = await processStartOf(pid, answer);
  if (line === '') {
    return null;
  }
  return { kind: 'commandLine', text: line, ...(began === null ? {} : { startedAt: began }) };
}

/** Null is the operating system declining to answer, never nothing running there. */
export async function runningAs(pid: number): Promise<RunningAs | null> {
  if (process.platform === 'win32') {
    return await runningAsOnWindows(pid);
  }
  try {
    const began = await processStartOf(pid, null);
    const when = began === null ? {} : { startedAt: began };
    if (process.platform === 'linux') {
      const raw = readFileSync(`/proc/${pid}/cmdline`, 'utf8').replaceAll('\0', ' ').trim();
      return raw === '' ? null : { kind: 'commandLine', text: raw, ...when };
    }
    const args = (
      await runHidden('ps', ['-p', String(pid), '-o', 'args='], { timeout: 15_000 })
    ).stdout.trim();
    return args === '' ? null : { kind: 'commandLine', text: args, ...when };
  } catch {
    return null;
  }
}

/**
 * Two editors both answer the debug adapter's default port 6006, so a server could read another project's
 * console. Null is the OS declining, never grounds to refuse. netstat, not Get-NetTCPConnection, which loads
 * a module (seconds on a loaded runner), and asynchronous so it holds no other request.
 */
export async function listeningPid(port: number): Promise<number | null> {
  try {
    if (process.platform === 'win32') {
      const listed = await tableListener(port);
      if (listed !== null) {
        return listed;
      }
      const { stdout } = await runHidden('netstat', ['-ano'], { timeout: 15_000 });
      return listeningPidInNetstat(stdout, port);
    }
    // `lsof` is on macOS, `ss` is the Linux answer and not on macOS: both are asked, since what decides is
    // which is installed. A process owned by another user hides its pid from both.
    for (const [command, args, pattern] of [
      ['lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t'], /^(\d+)/],
      ['ss', ['-ltnpH', `sport = :${port}`], /pid=(\d+)/],
    ] as const) {
      try {
        const said = (await runHidden(command, [...args], { timeout: 15_000 })).stdout.trim();
        const found = pattern.exec(said);
        if (found?.[1] !== undefined) {
          return Number(found[1]);
        }
      } catch {
        // Unwritable leaves the note as it was, which every reader handles.
      }
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * The pid listening on [param port] in `netstat -ano` output, IPv4 or IPv6. Only an address a loopback
 * client reaches counts. Null when no line says so, or when two processes do.
 */
export function listeningPidInNetstat(printed: string, port: number): number | null {
  const holders = new Set<number>();
  for (const line of printed.split(/\r?\n/)) {
    const fields = /^\s*TCP\s+(\S+)\s+\S+\s+LISTENING\s+(\d+)\s*$/i.exec(line);
    if (fields === null) {
      continue;
    }
    const local = fields[1] ?? '';
    const at = local.lastIndexOf(':');
    const host = local.slice(0, at).replace(/^\[(.*)\]$/, '$1');
    const reached = host.startsWith('127.') || host === '::1' || host === '0.0.0.0' || host === '::';
    if (reached && Number(local.slice(at + 1)) === port) {
      holders.add(Number(fields[2]));
    }
  }
  const [only] = holders;
  return holders.size === 1 ? (only ?? null) : null;
}

/**
 * The start and whole command line of a Windows process, or why it did not give them. Asked again with a
 * longer budget when PowerShell does not answer, since the interpreter starting can use up the first.
 * An empty answer is not asked again: that is Windows answering for a process gone or not this user's.
 */
export async function readWindowsCommandLine(
  pid: number,
  ask: (call: string, withinMs: number) => Promise<string> = askProcessTable,
): Promise<{ answer: string } | { unread: string }> {
  let unread = '';
  for (const withinMs of [15_000, 45_000]) {
    try {
      const answer = (await ask(`One(${pid})`, withinMs)).trim();
      return answer === '' ? { unread: 'Windows gave no command line for it' } : { answer };
    } catch (error) {
      unread = errorMessage(error);
    }
  }
  return { unread };
}

/**
 * The one thing a recycled number cannot carry over: a fan-out has dozens of processes sharing the
 * engine and project, and none that started when this run did. Null where the platform will not say.
 */
async function processStartOf(pid: number, windowsAnswer: string | null): Promise<number | null> {
  if (process.platform === 'win32') {
    const first = windowsAnswer?.split('\n')[0]?.trim() ?? '';
    const when = first === '' ? Number.NaN : Number(first);
    return Number.isInteger(when) && when > 0 ? when : null;
  }
  return (await startTimesOf([pid])).get(pid) ?? null;
}

async function windowsImage(pid: number): Promise<{ image: string } | { why: string }> {
  try {
    const { stdout: csv } = await runHidden('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], {
      timeout: 15_000,
    });
    const image = /^"([^"]+)"/.exec(csv.trim())?.[1];
    return image === undefined ? { why: 'named no process under that number' } : { image };
  } catch (error) {
    const killed = error instanceof Error && 'killed' in error && error.killed === true;
    return { why: killed ? 'did not answer within 15000 ms' : errorMessage(error) };
  }
}

/**
 * Why the pid cannot be confirmed as the run the record describes, or null when it can. Signalling a
 * recycled pid kills a stranger's process. Compares the engine's path and, where the command line can
 * be read, the project. False when the operating system will not say: not knowing is not knowing it is ours.
 */
export async function whyNotStillTheRecordedRun(record: RunRecord): Promise<string | null> {
  return whyNotTheRun(record, await runningAs(record.pid), 'confirmed');
}

/**
 * The weaker question, for picking a run back up rather than ending it: where only the executable's name
 * can be had, that is enough to call a bench running but not to signal one.
 */
export async function couldStillBeTheRecordedRun(record: RunRecord): Promise<boolean> {
  return judgeRun(record, await runningAs(record.pid), 'possible');
}

interface RunningAs {
  readonly kind: 'image' | 'commandLine' | 'none';
  readonly text: string;
  readonly startedAt?: number;
  readonly unread?: string;
}

/**
 * How far after a record's start a process may have begun and still be that run. Wide is the dangerous
 * direction: a recycled number waits for the first process to exit, so a wide window is blind to every
 * run shorter than it, which is the busy-machine case this is for.
 */
const SAME_RUN_WINDOW_MS = 10_000;

/** The comparison apart from asking the operating system. `confirmed` is for the killer: no project in the answer is no confirmation. */
export function judgeRun(
  record: RunRecord,
  running: RunningAs | null,
  needed: 'confirmed' | 'possible',
): boolean {
  return whyNotTheRun(record, running, needed) === null;
}

/** Says which property disagreed, or null, so a refusal can tell a start too late from an unreadable command line. */
export function whyNotTheRun(
  record: RunRecord,
  running: RunningAs | null,
  needed: 'confirmed' | 'possible',
): string | null {
  if (running === null) {
    return 'the operating system would not describe that process';
  }
  if (running.kind === 'none') {
    return `the operating system would not describe that process (${running.unread ?? 'no reason given'})`;
  }
  // The start is the one thing a recycled number cannot carry over, and only one direction counts: a process
  // that began after the record cannot be the run. A clock stepped back past the window reads a live run
  // as finished.
  const after = running.startedAt === undefined ? 0 : running.startedAt - record.startedBy;
  if (after > SAME_RUN_WINDOW_MS) {
    return `that process started ${Math.round(after / 1000)} seconds after the run had`;
  }
  const engine = basename(record.command);
  const said = process.platform === 'win32' ? running.text.toLowerCase() : running.text;
  const wanted = process.platform === 'win32' ? engine.toLowerCase() : engine;
  if (!said.includes(wanted)) {
    return `that process is not ${engine}, which the run was started with`;
  }
  // An editor is not a run, and the same binary on the same directory looks like one. The pid that came
  // round again is routinely an editor's, since a restart frees the game's number. Only where the flags can
  // be read, as the engine reads them, so a game given `-e` as its own argument is not taken for an editor.
  if (running.kind === 'commandLine' && readCommandLine(running.text).editor) {
    return 'that process is an editor';
  }
  if (running.kind === 'image') {
    return needed === 'possible'
      ? null
      : `the operating system named only its executable and not its command line (${running.unread ?? 'no reason given'}), which is not enough to signal it on`;
  }
  return namesTheRun(running.text, record)
    ? null
    : `that process's command line does not name ${record.projectPath}`;
}

function namesTheRun(commandLine: string, record: RunRecord): boolean {
  return namesTheProject(commandLine, record.projectPath) || isTheRecordedBuild(commandLine, record);
}

/** An export runs with no `--path`, so it is told by its absolute path, tied to the one run by the start time. */
function isTheRecordedBuild(commandLine: string, record: RunRecord): boolean {
  return (
    record.exported === true &&
    readCommandLine(commandLine).projectPath === null &&
    spelt(commandLine).includes(spelt(record.command))
  );
}

function spelt(path: string): string {
  const forward = path.replaceAll('\\', '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? forward.toLowerCase() : forward;
}

/**
 * Compared as a path where the line names one, not searched as text: a restarted game names the project
 * with forward slashes and a trailing one, and text search finds a path inside every longer project name.
 */
function namesTheProject(commandLine: string, projectPath: string): boolean {
  const named = readCommandLine(commandLine).projectPath;
  return named === null
    ? spelt(commandLine).includes(spelt(projectPath))
    : spelt(named) === spelt(projectPath);
}

export async function stillTheAnnouncedGame(
  pid: number,
  projectPath: string,
  announcedAt: number,
): Promise<CommandLineRead | null> {
  return judgeAnnouncedGame(await runningAs(pid), projectPath, announcedAt);
}

/**
 * For a game no note names. Stricter than `judgeRun`, with no record to hold it to: the whole command line
 * must be this project's engine run, read as the engine reads it. The process must have started before
 * its announcement, and a platform that will not say when it started is not taken as having said yes.
 */
export function judgeAnnouncedGame(
  running: RunningAs | null,
  projectPath: string,
  announcedAt: number,
): CommandLineRead | null {
  if (running?.kind !== 'commandLine' || running.startedAt === undefined) {
    return null;
  }
  if (running.startedAt - announcedAt > STARTED_AFTER_ANNOUNCING_MS) {
    return null;
  }
  const read = readCommandLine(running.text);
  if (read.editor || read.projectPath === null || !isSameDirectory(read.projectPath, projectPath)) {
    return null;
  }
  return read;
}

/** Looked for in every candidate directory, for the same reason they are read. */
export function clearRunRecord(
  projectPath: string,
  directories: readonly string[] = runtimeDirectories(),
  savesIn?: string,
): void {
  for (const directory of directories) {
    try {
      rmSync(runRecordPath(projectPath, directory, savesIn), { force: true });
    } catch {
      // Held open for a moment, which leaves it for the next clear.
    }
  }
}

function ageMs(path: string, now: number): number {
  try {
    return now - statSync(path).mtimeMs;
  } catch {
    return 0;
  }
}

/**
 * A file per run in a directory nothing empties is a leak. Whatever any project's note names is left
 * alone whatever its age, since a running run cannot be deleted.
 */
export function sweepTranscripts(keepMs = 24 * 60 * 60 * 1000, now = Date.now()): void {
  const directory = runsDirectory();
  // Compared as files: a note can spell the runs folder through a link or in another case.
  const kept = new Set(
    everyRunRecord().flatMap((record) =>
      [
        record.transcript,
        profileMarkPath(record),
        ...(record.profile === undefined ? [] : [record.profile]),
      ].map((file) => realAsFarAsItExists(resolve(file))),
    ),
  );
  let entries: string[];
  try {
    entries = readdirSync(directory);
  } catch {
    return;
  }
  for (const entry of entries) {
    // A `.partial` file is what a writer that died between writing and renaming left behind.
    const transcript =
      entry.startsWith('run-') &&
      (entry.endsWith('.log') || entry.endsWith('.profile.json') || entry.endsWith('.profile-mark.json'));
    if (!transcript && !entry.endsWith('.partial')) {
      continue;
    }
    const path = join(directory, entry);
    if (kept.has(realAsFarAsItExists(resolve(path))) || ageMs(path, now) < keepMs) {
      continue;
    }
    try {
      rmSync(path);
    } catch {
      // Held open somewhere, which the next sweep gets.
    }
  }
}
