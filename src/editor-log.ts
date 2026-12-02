/**
 * The editor's own console: where an editor gdharness opened writes it, and how to read it back.
 *
 * Nothing else here can see it. A parse error the editor prints while it loads reaches no plugin,
 * so the addon cannot scrape it. `editor_output` answers about game runs, and an editor in
 * self-contained mode writes no log of its own. A project downstream opened an editor that printed
 * hundreds of `Could not parse global class` lines at startup, and every tool gdharness has agreed
 * the project was fine, because every tool was reading something else. The only way to the wall
 * was a person looking at the window.
 *
 * The engine will write it if asked. `--log-file` takes the whole console, measured against the
 * pinned 4.7.2: a probe printing one line each of `print`, `printerr`, `push_warning` and
 * `push_error` put all four in the file in order, with the same `WARNING:` and `ERROR:` prefixes
 * the console shows, and a second run replaced the file rather than rotating it. So one file is
 * one editor session from its first line, which is the half of this that matters: the interesting
 * output is startup output, printed before any harness has connected.
 *
 * It covers an editor this server opened and nothing else. An editor somebody opened by hand was
 * never asked for a log and has none, which is a refusal rather than an empty answer: an empty
 * console and an uncaptured one read the same, and the first is the reading that sent the project
 * downstream to conclude the wall had gone away.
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

/** Where the editor of [param projectPath] writes its console, beside the other notes gdharness keeps. */
export function editorLogPath(projectPath: string): string {
  return join(projectPath, '.godot', 'gdharness-editor.log');
}

/**
 * Where the desktop helper of a hidden editor writes what it says of the editor's games: the box
 * it ended one on, which the editor's own console never holds.
 */
export function editorHelperOutputPath(projectPath: string): string {
  return join(projectPath, '.godot', 'gdharness-editor-helper.log');
}

/** Where the keeper of the editor of [param projectPath] writes how that editor exited. */
export function editorExitPath(projectPath: string): string {
  return join(projectPath, '.godot', 'gdharness-editor-exit');
}

/** How many bytes of the helper's output are read for a verdict, from the end. */
const HELPER_OUTPUT_READ_BYTES = 256 * 1024;

/** How long the helper's output is now, which a play reads from so an earlier game's box is not its own. */
export function editorHelperOutputSize(projectPath: string): number {
  try {
    return statSync(editorHelperOutputPath(projectPath)).size;
  } catch {
    return 0;
  }
}

/** What the helper of a hidden editor wrote from byte [param from] on, as log entries. */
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

/** Where the server records which editor that log belongs to. */
function editorLogNotePath(projectPath: string): string {
  return join(projectPath, '.godot', 'gdharness-editor.json');
}

/**
 * Which editor the log beside this note was written by.
 *
 * The pid is the whole point of the note. A log left by yesterday's editor is still on disk today,
 * and would otherwise be read as the connected editor's console, which is the one way this can
 * answer with somebody else's output.
 */
export interface EditorLogNote {
  readonly pid: number;
  /**
   * When the process began, as the platform says, which is what tells the editor from a later
   * process given its pid once it has gone. Absent while it is being asked, and when the platform
   * did not answer.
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
 * Takes away what the last editor left, and makes the directory the next one will write into.
 *
 * Before the spawn, and separate from the note below, which cannot be written until the editor
 * has a process id. The engine replaces the file when it opens it, so this is for the editor that
 * never gets that far: one that fails to open its log leaves the previous session's output on
 * disk, and the note written a moment later would say it was this editor's.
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
    // A project that cannot be written into gets the refusal for an uncaptured console, which is
    // the same answer it would get for an editor nothing opened.
  }
}

/** Notes that the editor whose console sits beside this note is [param pid]. */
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
    // As above: no note is the uncaptured answer, which is true of this editor.
  }
}

/** Why there is no console to read, or null when there is one. */
type NoConsole =
  | { readonly kind: 'not ours' }
  | { readonly kind: 'another editor'; readonly notedPid: number | null }
  | { readonly kind: 'not written' };

/**
 * Why there is nothing to read, said as the thing that is true rather than as an empty answer.
 *
 * An empty console and an uncaptured one look the same, and the first is the reading that matters:
 * a session downstream that had been shown a wall of parse errors would take an empty answer for
 * the wall having gone away. Each of these is a different editor and a different thing to do.
 */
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
 * The console of the editor with [param editorPid], or why there is none.
 *
 * [param openedByAServer] is what the addon reports about its own environment, and it is the first
 * question rather than the last: an editor somebody opened by hand cannot have a console here
 * whatever is on disk, and saying so is a different answer from a session that printed nothing.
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
 * The error Godot prints when the addon loads a scene holding a ViewportTexture, with its location
 * and backtrace. Loading sets the texture's viewport path before the texture has a scene of its
 * own. In the editor, Godot then looks the path up in the scene open in the current tab, and fails.
 * The editor's own open switches to an empty tab first, which the addon cannot do without changing
 * the user's tabs. The write is right either way.
 *
 * Matched by the engine function and an addon frame on top, so the same error raised from a game's
 * own script stays.
 */
const LOOKED_ELSEWHERE =
  /^ERROR: Path to node is invalid: '[^'\n]*'\.\r?\n[ \t]+at: _setup_local_to_scene \([^\n]*\)\r?\n[ \t]+GDScript backtrace \(most recent call first\):\r?\n[ \t]+\[0\] \w+ \(res:\/\/addons\/gdharness_editor\/[^\n]*\)\r?\n(?:[ \t]+\[\d+\] [^\n]*\r?\n)*/gm;

/** [param text] without the errors the addon's own scene loads made Godot print about another scene. */
export function withoutLooksElsewhere(text: string): string {
  return text.replace(LOOKED_ELSEWHERE, '');
}

/** A step of a task a headless editor reports progress on, as `[  16% ] task | label`. */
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
 * [param text] with each task the editor reported progress on as one line where it started.
 *
 * A headless editor prints a line for every step of every task, and most of them carry nothing but
 * a percentage: an editor opening a two-scene project wrote 55 lines, 50 of them progress and 35
 * of those blank after the bar, so the answer was mostly bar, and the grouping could not fold them
 * because no two percentages are the same. A finished task keeps only its label. One that never finished
 * keeps how far it got and the last step it named, because an editor stuck mid-import is exactly
 * what that line is for. Anything printed during a task stays where it was, after the task's line.
 * A step or a finish for a task whose start was not seen is left as printed.
 */
function foldProgress(text: string): string {
  const out: (string | Task)[] = [];
  const open = new Map<string, Task>();
  for (const raw of text.split('\n')) {
    // The engine colours the task name on its standard output, and the bar is the same line under it.
    const line = raw.replace(/\r$/, '').replace(CONTROL_SEQUENCE, '');
    if (!takesProgressStep(line, open, out) && !takesProgressDone(line, open)) {
      out.push(raw);
    }
  }
  return out.map(progressLine).join('\n');
}

/** Whether [param line] started a task or stepped one that is open, which it then records. */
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

/** Whether [param line] finished a task that is open, which it then closes. */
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
 * The most of an editor's console that is read into one answer.
 *
 * An editor left open for days printing warnings writes a file with no bound on it, and reading
 * one whole would be this server allocating it, which takes the session down rather than answering
 * badly. The start rather than the end, because the promise this makes is the session from the
 * editor's first line, and startup is where the output worth reading is.
 */
const MOST_CONSOLE_BYTES = 8 * 1024 * 1024;

function theFirstOf(path: string): { text: string; bytes: number; of?: number } {
  const whole = statSync(path).size;
  const handle = openSync(path, 'r');
  try {
    const buffer = Buffer.alloc(Math.min(whole, MOST_CONSOLE_BYTES));
    const read = readSync(handle, buffer, 0, buffer.length, 0);
    // To the last newline, so the answer does not end on half a line that would be parsed as a
    // whole one and reported as something the editor never printed. An editor still writing
    // leaves one under the cap as much as past it.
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
 * One value the shape below replaced, and how many different ones stood there.
 *
 * The values are half the diagnosis and normalising them away loses it. Four hundred lines of one
 * shape is a wall. Four hundred lines whose class names are twenty-three `core/` classes and whose
 * files are fifty-eight tests is a finding, and the second is what a reader goes on to ask about.
 *
 * `allDifferent` is the slot that says nothing: a line number that is never the same twice tells
 * the reader only that the lines were different, which they knew from the count. Named rather than
 * left to be inferred from two equal numbers, and its sample is left out.
 */
interface Slot {
  readonly distinct: number;
  readonly allDifferent?: true;
  readonly some?: readonly string[];
  readonly more?: number;
  /** An earlier slot whose value decides this one, when there is one. */
  readonly movesWith?: number;
}

/** A message shape several lines share, with what stood in its slots and what came before it. */
interface Repeated {
  readonly shape: string;
  readonly count: number;
  readonly severity: Severity;
  readonly first: { readonly index: number; readonly text: string };
  readonly slots: readonly Slot[];
  readonly before: readonly string[];
}

/** At most this many values of a slot are named, and the rest are counted. */
const NAMED_VALUES = 6;

/** How far back the search for a line that is not part of a burst will walk before giving up. */
const WALK_BACK_LIMIT = 500;

/**
 * A quoted string, a resource path, or a line and column stuck to the end of one.
 *
 * Conservative on purpose. Over-normalising merges messages that mean different things, and a
 * project downstream has two shapes one letter apart in effect: a class whose script would not
 * parse and a class whose name resolved to nothing. Collapsing those into one would answer the
 * wrong question with a bigger number.
 */
const SLOTS = [/"[^"]*"/g, /'[^']*'/g, /\b(?:res|user):\/\/\S+/g, /(?<=\.gd|\.tscn|\.cs):\d+(?::\d+)?/g];

/** Text kept in a shape as written, with the placeholder's own character escaped so it stays apart. */
function literal(text: string): string {
  return text.replace(/[\\…]/g, '\\$&');
}

/**
 * The shape of [param text], and the values that were taken out of it, left to right.
 *
 * Left to right across all the patterns at once rather than one pattern at a time, because the
 * values are reported alongside the shape and a reader matches the nth value to the nth `…` in it.
 * A pattern at a time puts them in the order the patterns are written: an engine line reading
 * `res://tests/x.gd:26 - ... global class "Run" from "res://core/run.gd"` renders three
 * placeholders and returned the two quoted values first and the location last, so the file the
 * error was found in was reported as though it were the script that would not parse.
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
      // The longer of two starting together, so a quoted path is one value rather than a quote
      // around a path: the patterns overlap by design and the widest reading is the honest one.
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
 * The bursts in [param entries]: a message shape several lines share, collapsed.
 *
 * A group of one is the entry itself and is left where it is. Everything else carries its count,
 * its first occurrence, what stood in each slot, and the lines above the burst that are not
 * themselves part of one: the only evidence of cause in the case this was built for was a plugin
 * announcing itself on the line before the wall began, which a severity filter would have thrown
 * away and a fixed count of lines would have missed as soon as the wall was longer.
 *
 * [param keep], when given, reports only the groups with a member it accepts. The groups are still
 * formed over every entry, so a count and the lines above a burst say what the console holds. What
 * a filtered read leaves out is the shapes it was not asking about. A read for one class's name
 * came back with twenty shapes that had nothing to do with it, three times over for three reads.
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

/** The entries that share a severity and a shape, with where each stands and what filled its slots. */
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

/** Whether [param keep] is absent or accepts one of the entries at [param indices]. */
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
 * The earlier slot this one goes one for one with, when there is one.
 *
 * Worth more than either count on its own, because it is the finding rather than a measurement of
 * it. A wall whose class names and source paths move together says that every name that would not
 * resolve belongs to one directory and every file it is named in belongs to another, which is the
 * sentence a reader is trying to arrive at. Two slots each reading "23 distinct" leaves them to
 * guess whether that is one correspondence or two independent spreads.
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

/** Whether every row has a value in both slots and the value at [param other] fixes the one at [param at]. */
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
 * The [param wanted] lines above [param at] that are not themselves part of a burst.
 *
 * By what they are rather than by how far back they sit. The line that explains a wall is the last
 * ordinary line above it, and counting backwards a fixed number of lines finds it only while the
 * wall is shorter than the count.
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
