/**
 * The editor's own console: where an editor gdharness opened writes it, and how to read it back.
 * `--log-file` takes the whole console and a second run replaces the file, so one file is one editor
 * session. One opened by hand has no log, which is a refusal rather than an empty answer, since an empty
 * console and an uncaptured one read the same.
 */

import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { CONTROL_SEQUENCE, GameLog, type LogEntry, type Severity } from './game-log.js';
import { asParams, readNumber } from './tool-args.js';

export function editorLogPath(projectPath: string): string {
  return join(projectPath, '.godot', 'gdharness-editor.log');
}

/** The box it ended a game on, which the editor's own console never holds. */
export function editorHelperOutputPath(projectPath: string): string {
  return join(projectPath, '.godot', 'gdharness-editor-helper.log');
}

export function editorExitPath(projectPath: string): string {
  return join(projectPath, '.godot', 'gdharness-editor-exit');
}

const HELPER_OUTPUT_READ_BYTES = 256 * 1024;

/** A play reads it so an earlier game's box is not its own. */
export function editorHelperOutputSize(projectPath: string): number {
  try {
    return statSync(editorHelperOutputPath(projectPath)).size;
  } catch {
    return 0;
  }
}

export function editorHelperEntries(projectPath: string, from: number): readonly LogEntry[] {
  const log = new GameLog();
  try {
    const path = editorHelperOutputPath(projectPath);
    const size = statSync(path).size;
    const start = Math.max(from, size - HELPER_OUTPUT_READ_BYTES);
    const bytes = Buffer.alloc(Math.max(0, size - start));
    const fd = openSync(path, 'r');
    try {
      readSync(fd, bytes, 0, bytes.length, start);
    } finally {
      closeSync(fd);
    }
    log.append('stdout', bytes);
    log.finish();
  } catch {
    // No helper output, so nothing was ended.
  }
  return log.all;
}

function editorLogNotePath(projectPath: string): string {
  return join(projectPath, '.godot', 'gdharness-editor.json');
}

/**
 * The pid is the whole point: a log left by an earlier editor is still on disk and would otherwise be read
 * as the connected editor's.
 */
export interface EditorLogNote {
  readonly pid: number;
  /**
   * Tells the editor from a later process given its pid once it has gone. Absent while being asked, and when
   * the platform did not answer.
   */
  readonly processStartedAt?: number;
}

export function readEditorLogNote(projectPath: string): EditorLogNote | null {
  try {
    const fields = asParams(JSON.parse(readFileSync(editorLogNotePath(projectPath), 'utf8')));
    const pid = readNumber(fields, 'pid');
    const processStartedAt = readNumber(fields, 'processStartedAt');
    return pid !== undefined && Number.isInteger(pid) && pid > 0
      ? { pid, ...(processStartedAt === undefined ? {} : { processStartedAt }) }
      : null;
  } catch {
    return null;
  }
}

/**
 * Separate from the note, which cannot be written until the editor has a pid. An editor that fails to open its log
 * would otherwise leave the previous session's output, and the note would call it this editor's.
 */
export function clearEditorLog(projectPath: string): void {
  try {
    const path = editorLogPath(projectPath);
    mkdirSync(dirname(path), { recursive: true });
    rmSync(path, { force: true });
    rmSync(editorHelperOutputPath(projectPath), { force: true });
    rmSync(editorExitPath(projectPath), { force: true });
    rmSync(editorLogNotePath(projectPath), { force: true });
  } catch {
    // A project that cannot be written into gets the refusal for an uncaptured console.
  }
}

export function writeEditorLogNote(projectPath: string, pid: number, processStartedAt?: number): void {
  try {
    const path = editorLogNotePath(projectPath);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(
      path,
      JSON.stringify(
        {
          pid,
          ...(processStartedAt === undefined ? {} : { processStartedAt }),
        },
        null,
        2,
      ),
      'utf8',
    );
  } catch {
    // No note is the uncaptured answer, which is true of this editor.
  }
}

type NoConsole =
  | { readonly kind: 'not ours' }
  | { readonly kind: 'another editor'; readonly notedPid: number | null }
  | { readonly kind: 'not written' };

/** An empty console and an uncaptured one look the same, and the first would read as the problem having gone away. */
export function theConsoleWasNotCaptured(why: NoConsole, projectPath: string): string {
  if (why.kind === 'not ours') {
    return (
      'This editor was not opened by gdharness, so its console was never captured and nothing ' +
      'here has it: an editor prints to a console no plugin can read, and the addon cannot get ' +
      'at it from inside. This is not an editor that printed nothing.'
    );
  }
  if (why.kind === 'another editor') {
    return (
      `This editor was opened by a gdharness server, but the console beside ${projectPath} belongs ` +
      `to editor ${why.notedPid ?? 'none recorded'} rather than to this one, so it holds an ` +
      'earlier session and is not offered as this one.'
    );
  }
  return (
    'This editor was opened by gdharness and has written nothing to its console file yet, not ' +
    'even the engine version it prints first, so the file is missing rather than empty. An ' +
    'editor that could not open the file for writing leaves this.'
  );
}

/**
 * [param openedByAServer] is asked first: an editor opened by hand cannot have a console here whatever is
 * on disk.
 */
export function editorConsole(
  projectPath: string,
  editorPid: number | null,
  openedByAServer: boolean,
):
  | { readonly log: GameLog; readonly path: string; readonly readBytes?: number; readonly of?: number }
  | NoConsole {
  if (!openedByAServer) {
    return { kind: 'not ours' };
  }
  const noted = readEditorLogNote(projectPath);
  if (noted === null || editorPid === null || noted.pid !== editorPid) {
    return { kind: 'another editor', notedPid: noted?.pid ?? null };
  }
  const path = editorLogPath(projectPath);
  if (!existsSync(path)) {
    return { kind: 'not written' };
  }
  const log = new GameLog();
  const { text, bytes, of } = theFirstOf(path);
  log.append('transcript', foldProgress(withoutLooksElsewhere(text)));
  log.finish();
  return { log, path, ...(of === undefined ? {} : { readBytes: bytes, of }) };
}

/**
 * Godot prints this when the addon loads a scene holding a ViewportTexture: the editor looks the path up in
 * the open tab and fails. The write is right either way. Matched by the engine function and an addon frame
 * on top, so a game's own script error stays.
 */
const LOOKED_ELSEWHERE =
  /^ERROR: Path to node is invalid: '[^'\n]*'\.\r?\n[ \t]+at: _setup_local_to_scene \([^\n]*\)\r?\n[ \t]+GDScript backtrace \(most recent call first\):\r?\n[ \t]+\[0\] \w+ \(res:\/\/addons\/gdharness_editor\/[^\n]*\)\r?\n(?:[ \t]+\[\d+\] [^\n]*\r?\n)*/gm;

export function withoutLooksElsewhere(text: string): string {
  return text.replace(LOOKED_ELSEWHERE, '');
}

const PROGRESS_STEP = /^\[\s*(\d+)% \] (\S+) \| (.*)$/;
const PROGRESS_DONE = /^\[ DONE \] (\S+)\s*$/;

interface Task {
  readonly name: string;
  readonly label: string;
  percent: string;
  last?: string;
  done: boolean;
}

/**
 * A headless editor prints a line for every step of every task, mostly bare percentages. A finished task
 * keeps only its label, an unfinished one how far it got and its last step. Anything printed during a task
 * stays after its line. A step or finish for a task whose start was not seen is left as printed.
 */
function foldProgress(text: string): string {
  const out: (string | Task)[] = [];
  const open = new Map<string, Task>();
  for (const raw of text.split('\n')) {
    const line = raw.replace(/\r$/, '').replace(CONTROL_SEQUENCE, '');
    if (!takesProgressStep(line, open, out) && !takesProgressDone(line, open)) {
      out.push(raw);
    }
  }
  return out.map(progressLine).join('\n');
}

function takesProgressStep(line: string, open: Map<string, Task>, out: (string | Task)[]): boolean {
  const step = PROGRESS_STEP.exec(line);
  if (step === null) {
    return false;
  }
  const [, percent = '', name = '', said = ''] = step;
  const started = /^Started (.*)$/.exec(said);
  if (started !== null) {
    const task: Task = { name, label: started[1] ?? '', percent, done: false };
    open.set(name, task);
    out.push(task);
    return true;
  }
  const task = open.get(name);
  if (task === undefined) {
    return false;
  }
  task.percent = percent;
  if (said.trim() !== '') {
    task.last = said.trim();
  }
  return true;
}

function takesProgressDone(line: string, open: Map<string, Task>): boolean {
  const finished = PROGRESS_DONE.exec(line);
  const task = finished === null ? undefined : open.get(finished[1] ?? '');
  if (task === undefined) {
    return false;
  }
  task.done = true;
  open.delete(task.name);
  return true;
}

function progressLine(entry: string | Task): string {
  if (typeof entry === 'string') {
    return entry;
  }
  if (entry.done) {
    return `[ DONE ] ${entry.name} | ${entry.label}`;
  }
  const last = entry.last === undefined ? '' : `, and the last step it named was "${entry.last}"`;
  return `[ ${entry.percent}% ] ${entry.name} | ${entry.label}, which has not finished${last}`;
}

/**
 * An editor left open for days has an unbounded file, and reading it whole would take the session down.
 * The start rather than the end is kept, since startup is where the output worth reading is.
 */
const MOST_CONSOLE_BYTES = 8 * 1024 * 1024;

function theFirstOf(path: string): { text: string; bytes: number; of?: number } {
  const whole = statSync(path).size;
  const handle = openSync(path, 'r');
  try {
    const buffer = Buffer.alloc(Math.min(whole, MOST_CONSOLE_BYTES));
    const read = readSync(handle, buffer, 0, buffer.length, 0);
    // To the last newline, so the answer does not end on half a line that would be parsed as a whole one.
    const lastLine = buffer.subarray(0, read).lastIndexOf(0x0a);
    const kept = buffer.subarray(0, lastLine === -1 ? read : lastLine + 1);
    return {
      text: kept.toString('utf8'),
      bytes: kept.length,
      ...(whole > MOST_CONSOLE_BYTES ? { of: whole } : {}),
    };
  } finally {
    closeSync(handle);
  }
}

/**
 * The values are half the diagnosis, so they are not normalised away. `allDifferent` is the slot that says nothing
 * (a number never the same twice), named rather than inferred from two equal numbers, and its sample is left out.
 */
interface Slot {
  readonly distinct: number;
  readonly allDifferent?: true;
  readonly some?: readonly string[];
  readonly more?: number;
  readonly movesWith?: number;
}

interface Repeated {
  readonly shape: string;
  readonly count: number;
  readonly severity: Severity;
  readonly first: { readonly index: number; readonly text: string };
  readonly slots: readonly Slot[];
  readonly before: readonly string[];
}

const NAMED_VALUES = 6;

const WALK_BACK_LIMIT = 500;

/**
 * Conservative on purpose: over-normalising merges messages that mean different things,
 * such as a class whose script would not parse and a class whose name resolved to nothing.
 */
const SLOTS = [/"[^"]*"/g, /'[^']*'/g, /\b(?:res|user):\/\/\S+/g, /(?<=\.gd|\.tscn|\.cs):\d+(?::\d+)?/g];

function literal(text: string): string {
  return text.replace(/[\\…]/g, '\\$&');
}

/**
 * Left to right across all the patterns at once, because a reader matches the nth value to the nth `…`.
 * A pattern at a time reports values in the order the patterns are written, not as they appear.
 */
export function shapeOf(text: string): { shape: string; values: string[] } {
  const values: string[] = [];
  let shape = '';
  let at = 0;
  while (at < text.length) {
    let earliest: { index: number; value: string } | null = null;
    for (const pattern of SLOTS) {
      pattern.lastIndex = at;
      const found = pattern.exec(text);
      // The longer of two starting together, so a quoted path is one value: the patterns overlap by design.
      if (
        found !== null &&
        (earliest === null ||
          found.index < earliest.index ||
          (found.index === earliest.index && found[0].length > earliest.value.length))
      ) {
        earliest = { index: found.index, value: found[0] };
      }
    }
    if (earliest === null) {
      shape += literal(text.slice(at));
      break;
    }
    shape += `${literal(text.slice(at, earliest.index))}…`;
    values.push(earliest.value);
    at = earliest.index + earliest.value.length;
  }
  return { shape, values };
}

/**
 * A group of one is the entry itself. The rest carry their count, first occurrence, slot values and the
 * ordinary lines above the burst. [param keep] reports only groups with a member it accepts, but groups form
 * over every entry, so counts stay true.
 */
export function bursts(
  entries: readonly LogEntry[],
  before: number,
  keep?: (entry: LogEntry) => boolean,
): readonly Repeated[] {
  const shapes = groupedByShape(entries);
  const collapsed = new Set<number>();
  for (const group of shapes.values()) {
    if (group.indices.length > 1) {
      for (const at of group.indices) {
        collapsed.add(at);
      }
    }
  }
  const repeated: Repeated[] = [];
  for (const [key, group] of shapes) {
    const first = group.indices[0];
    if (group.indices.length < 2 || first === undefined) {
      continue;
    }
    const entry = entries[first];
    if (entry === undefined || !hasKept(entries, group.indices, keep)) {
      continue;
    }
    repeated.push({
      shape: key.slice(key.indexOf('\u0000') + 1),
      count: group.indices.length,
      severity: entry.severity,
      first: { index: entry.index, text: entry.text },
      slots: slotsOf(group.values, group.indices.length),
      before: linesBefore(entries, first, collapsed, before),
    });
  }
  return repeated.toSorted((one, other) => other.count - one.count);
}

function groupedByShape(
  entries: readonly LogEntry[],
): Map<string, { readonly indices: number[]; readonly values: string[][] }> {
  const shapes = new Map<string, { readonly indices: number[]; readonly values: string[][] }>();
  const shaped = entries.map((entry) => shapeOf(entry.text));
  for (const [at, entry] of entries.entries()) {
    const key = `${entry.severity}\u0000${shaped[at]?.shape ?? entry.text}`;
    const group = shapes.get(key) ?? { indices: [], values: [] };
    group.indices.push(at);
    group.values.push(shaped[at]?.values ?? []);
    shapes.set(key, group);
  }
  return shapes;
}

function hasKept(
  entries: readonly LogEntry[],
  indices: readonly number[],
  keep: ((entry: LogEntry) => boolean) | undefined,
): boolean {
  return keep === undefined || indices.some((at) => entries[at] !== undefined && keep(entries[at]));
}

function slotsOf(values: readonly (readonly string[])[], count: number): readonly Slot[] {
  const width = Math.max(0, ...values.map((row) => row.length));
  const distinct: string[][] = [];
  for (let at = 0; at < width; at += 1) {
    distinct.push([...new Set(values.map((row) => row[at]).filter((one) => one !== undefined))]);
  }
  const slots: Slot[] = [];
  for (let at = 0; at < width; at += 1) {
    const partner = theSlotItMovesWith(values, distinct, at);
    slots.push(slotOf(distinct[at] ?? [], count, partner === undefined ? {} : { movesWith: partner }));
  }
  return slots;
}

function slotOf(seen: readonly string[], count: number, paired: { readonly movesWith?: number }): Slot {
  if (seen.length === count) {
    return { distinct: seen.length, allDifferent: true, ...paired };
  }
  const some = seen.slice(0, NAMED_VALUES);
  return {
    distinct: seen.length,
    some,
    ...(seen.length > some.length ? { more: seen.length - some.length } : {}),
    ...paired,
  };
}

/**
 * Worth more than either count alone, because it is the finding: names and paths that move together say
 * every unresolved name belongs to one directory and every file naming it to another.
 */
function theSlotItMovesWith(
  values: readonly (readonly string[])[],
  distinct: readonly (readonly string[])[],
  at: number,
): number | undefined {
  const mine = distinct[at] ?? [];
  if (mine.length < 2) {
    return undefined;
  }
  for (let other = 0; other < at; other += 1) {
    if ((distinct[other] ?? []).length !== mine.length) {
      continue;
    }
    if (goesOneForOne(values, other, at)) {
      return other;
    }
  }
  return undefined;
}

function goesOneForOne(values: readonly (readonly string[])[], other: number, at: number): boolean {
  const goesWith = new Map<string, string>();
  for (const row of values) {
    const theirs = row[other];
    const ours = row[at];
    if (theirs === undefined || ours === undefined) {
      return false;
    }
    const already = goesWith.get(theirs);
    if (already === undefined) {
      goesWith.set(theirs, ours);
    } else if (already !== ours) {
      return false;
    }
  }
  return true;
}

/**
 * By what they are rather than how far back they sit, so a long wall does not push the explaining line out
 * of a fixed count.
 */
function linesBefore(
  entries: readonly LogEntry[],
  at: number,
  collapsed: ReadonlySet<number>,
  wanted: number,
): readonly string[] {
  const found: string[] = [];
  for (let back = at - 1; back >= 0 && at - back <= WALK_BACK_LIMIT && found.length < wanted; back -= 1) {
    const entry = entries[back];
    if (entry !== undefined && !collapsed.has(back)) {
      found.push(entry.text);
    }
  }
  return found.toReversed();
}
