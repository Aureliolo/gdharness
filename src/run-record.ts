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
  readonly startedBy: number;
  readonly projectPath: string;
  readonly savesIn?: string;
  readonly servedBy?: string;
  readonly serverPid?: number;
  readonly keeper?: string;
  readonly keeperPid?: number;
  readonly profile?: string;
  readonly exported?: true;
  readonly arguments: readonly string[];
  readonly command: string;
  readonly exitCode?: number;
  readonly exitSignal?: string;
  readonly endedAt?: number;
  readonly exitNotTold?: true;
  readonly restartedFrom?: readonly RestartedFrom[];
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

function projectKey(projectPath: string): string {
  return createHash('sha256').update(comparedSpelling(projectPath)).digest('hex').slice(0, 16);
}

function comparedSpelling(path: string): string {
  const real = realAsFarAsItExists(resolve(path)).replace(/[\\/]+$/, '');
  const folded = process.platform === 'win32' || process.platform === 'darwin' ? real.toLowerCase() : real;
  return folded.replaceAll('\\', '/');
}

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
    // The successor chooses by age.
  }
}

export async function writeLatestRunAsync(servedBy: string, latest: LatestRun): Promise<void> {
  try {
    mkdirSync(runsDirectory(), { recursive: true });
    await writeWholeAsync(latestRunPath(servedBy), JSON.stringify(latest, null, 2));
  } catch {
    // The successor chooses by age.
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

export function amendRunRecord(record: RunRecord): boolean {
  const path = runRecordPath(record.projectPath, undefined, record.savesIn);
  const there = recordAt(path);
  if (there !== null && !sameRun(there, record)) {
    return false;
  }
  mkdirSync(runsDirectory(), { recursive: true });
  return writeWhole(path, JSON.stringify(record, null, 2));
}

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

const notesOf = new Map<string, NotesRead>();
const noteReads = new Map<string, NoteRead>();

const QUIET_BEFORE_READ_MS = 2_000;

function noteSignature(path: string): { mtimeMs: number; size: number } | null {
  try {
    const { mtimeMs, size } = statSync(path);
    return { mtimeMs, size };
  } catch {
    return null;
  }
}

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
  const [, ...rest] = answer.split('\n');
  const line = rest.join('\n').trim();
  const began = await processStartOf(pid, answer);
  if (line === '') {
    return null;
  }
  return { kind: 'commandLine', text: line, ...(began === null ? {} : { startedAt: began }) };
}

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
        // The note stays as it was.
      }
    }
    return null;
  } catch {
    return null;
  }
}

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

export async function whyNotStillTheRecordedRun(record: RunRecord): Promise<string | null> {
  return whyNotTheRun(record, await runningAs(record.pid), 'confirmed');
}

export async function couldStillBeTheRecordedRun(record: RunRecord): Promise<boolean> {
  return judgeRun(record, await runningAs(record.pid), 'possible');
}

interface RunningAs {
  readonly kind: 'image' | 'commandLine' | 'none';
  readonly text: string;
  readonly startedAt?: number;
  readonly unread?: string;
}

const SAME_RUN_WINDOW_MS = 10_000;

export function judgeRun(
  record: RunRecord,
  running: RunningAs | null,
  needed: 'confirmed' | 'possible',
): boolean {
  return whyNotTheRun(record, running, needed) === null;
}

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

export function clearRunRecord(
  projectPath: string,
  directories: readonly string[] = runtimeDirectories(),
  savesIn?: string,
): void {
  for (const directory of directories) {
    try {
      rmSync(runRecordPath(projectPath, directory, savesIn), { force: true });
    } catch {
      // Left for the next clear.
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

export function sweepTranscripts(keepMs = 24 * 60 * 60 * 1000, now = Date.now()): void {
  const directory = runsDirectory();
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
      // Left for the next sweep.
    }
  }
}
