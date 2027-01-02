import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { promisify } from 'node:util';
import { gunzipSync, gzip } from 'node:zlib';
import { owned } from './log-read.js';

export type Severity = 'error' | 'warning' | 'info';

type Source = 'stdout' | 'stderr' | 'debugger' | 'transcript';

export interface LogEntry {
  readonly index: number;
  readonly severity: Severity;
  readonly source: Source;
  readonly text: string;
  readonly detail: readonly string[];
  readonly raisedBy?: RaisedBy;
}

export const RAISED_FROM = {
  'debug_state evaluate': 'core/math/expression.cpp',
  'debug_control pause': 'core/debugger/remote_debugger.cpp',
} as const;

const RAISERS = [
  'debug_state evaluate',
  'debug_control pause',
  'debug_control step_out',
  'path read',
] as const;
export type RaisedBy = (typeof RAISERS)[number];

export const ALREADY_HELD = 'Got break when already broke!';

const RAISED_MARK = /^gdharness: (.+?) raised from (.+?): (.*)$/;

export function raisedMark(by: RaisedBy, text: string, file: string): string {
  return `gdharness: ${by} raised from ${file}: ${text.split(/\r?\n/, 1)[0] ?? ''}\n`;
}

const REPORTED_ERROR =
  /^(?:USER )?(?:SCRIPT ERROR|SHADER ERROR|ERROR): (.*)\r?\n {3}at: .* \((.+):\d+\)\r?$/gm;

export function errorsInReport(text: string): { text: string; file: string }[] {
  return [...text.matchAll(REPORTED_ERROR)].map((found) => ({ text: found[1] ?? '', file: found[2] ?? '' }));
}

function raisedBy(named: string): RaisedBy | null {
  return RAISERS.find((by) => by === named) ?? null;
}

const HEADLINE = /^(USER )?(SCRIPT ERROR|SHADER ERROR|ERROR|WARNING):\s?(.*)$/;

export const CRASH_HEADER =
  /^(?:CrashHandlerException|handle_crash): Program crashed(?: with signal (\d+))?\s*$/;

export const GDUNIT_TIME = String.raw`(?:\d+h )?(?:\d+min )?(?:\d+s )?\d+ms`;

export function gdunitSeconds(printed: string): number {
  const units: Readonly<Record<string, number>> = { h: 3600, min: 60, s: 1, ms: 0.001 };
  return [...printed.matchAll(/(\d+)(h|min|ms|s)/g)].reduce(
    (sum, [, count, unit = '']) => sum + Number(count) * (units[unit] ?? 0),
    0,
  );
}

const SUITE_OPENED = /Run Test Suite:\s*(res:\/\/.+?\.gd)(?=\s|$)/;

export function suiteOpenedBy(line: string): string | null {
  return SUITE_OPENED.exec(line)?.[1] ?? null;
}

const CASE_HEAD = /^\s*res:\/\/.+?\.gd > (.+)$/;
const CASE_TAIL = new RegExp(
  String.raw` (STARTED|PASSED|FAILED|FLAKY|SKIPPED|WARNING)(?: \((?:retry \d+|\d+ retries)\))?(?: (${GDUNIT_TIME}))?$`,
);
const CASE_TAIL_MOST = 96;

export function caseLineOf(line: string): { name: string; verdict: string; time: string } | null {
  const trimmed = line.trimEnd();
  const tail = CASE_TAIL.exec(trimmed.slice(-CASE_TAIL_MOST));
  const name =
    tail === null ? undefined : CASE_HEAD.exec(trimmed.slice(0, trimmed.length - tail[0].length))?.[1];
  return tail === null || name === undefined ? null : { name, verdict: tail[1] ?? '', time: tail[2] ?? '' };
}

const CRASH_FILLER = /^(?:=+|-- END OF .* BACKTRACE --|\[\d+\] .* - no debug info in .*)$/;

export const CONTROL_SEQUENCE = new RegExp(`${String.fromCharCode(0x1b)}\\[[0-9;?]*[A-Za-z]`, 'g');

export function announced(line: string): { severity: Severity; text: string; byScript: boolean } | null {
  const match = HEADLINE.exec(line);
  if (!match) {
    return null;
  }
  return {
    severity: match[2] === 'WARNING' ? 'warning' : 'error',
    text: match[3] ?? '',
    byScript: match[2] === 'SCRIPT ERROR',
  };
}

interface Headed {
  index: number;
  readonly detail: string[];
  continues: boolean;
  loose: LogEntry[];
}

type Stream = 'stdout' | 'stderr' | 'transcript';

const STREAMS: readonly Stream[] = ['stdout', 'stderr', 'transcript'];

const SEVERITIES: readonly Severity[] = ['error', 'warning', 'info'];

const ADMITTED: Record<Severity, ReadonlySet<Severity>> = {
  error: new Set(['error']),
  warning: new Set(['error', 'warning']),
  info: new Set(['error', 'warning', 'info']),
};

export function forAnswer(entries: readonly LogEntry[]): readonly ReportedEntry[] {
  return entries.map(reported);
}

function reported(entry: LogEntry): ReportedEntry {
  return entry.detail.length === 0
    ? {
        index: entry.index,
        severity: entry.severity,
        source: entry.source,
        text: entry.text,
        ...(entry.raisedBy === undefined ? {} : { raisedBy: entry.raisedBy }),
      }
    : { ...entry, ...scriptRaising(entry.detail), detail: framesCollapsed(entry.detail) };
}

const LOCATION = /^(?:at: |\[\d+\] )(.+) \((res:\/\/.+):(\d+)\)$/;

// A frame of an exception as .NET prints it, which names the file by its path on disk.
const DOTNET_FRAME = /^at (.+) in (.+\.cs):line (\d+)$/;

function projectScript(path: string): string | null {
  const file = path.replaceAll('\\', '/');
  if (file.includes('/.godot/')) return null;
  for (let at = dirname(file); at !== dirname(at); at = dirname(at)) {
    if (existsSync(join(at, 'project.godot'))) return `res://${file.slice(at.length + 1)}`;
  }
  return null;
}

function scriptRaising(detail: readonly string[]): Pick<ReportedEntry, 'script' | 'line' | 'function'> {
  for (const line of detail) {
    const thrown = DOTNET_FRAME.exec(line);
    const script = thrown === null ? null : projectScript(thrown[2] ?? '');
    if (script !== null) {
      return { script, line: Number(thrown?.[3]), function: thrown?.[1] ?? '' };
    }
    const match = LOCATION.exec(line);
    if (match?.[1] !== undefined && match[2] !== undefined && match[3] !== undefined) {
      return { script: match[2], line: Number(match[3]), function: match[1] };
    }
  }
  return {};
}

const FRAME = /^\[(\d+)\] (.+)$/;

const LONGEST_CYCLE = 64;

function framesCollapsed(detail: readonly string[]): readonly string[] {
  const out: string[] = [];
  let at = 0;
  while (at < detail.length) {
    const frames = consecutiveFrames(detail, at);
    if (frames.length === 0) {
      out.push(detail[at] ?? '');
      at += 1;
      continue;
    }
    collapseRun(frames, out);
    at += frames.length;
  }
  return out;
}

function collapseRun(frames: readonly Frame[], out: string[]): void {
  let index = 0;
  while (index < frames.length) {
    const cycle = repeatedCycle(frames, index);
    const first = frames[index];
    if (cycle === null || first === undefined) {
      out.push(`[${first?.number ?? ''}] ${first?.frame ?? ''}`);
      index += 1;
      continue;
    }
    const last = frames[index + cycle.period * cycle.times - 1];
    const span = `[${first.number}-${last?.number ?? first.number}]`;
    if (cycle.period === 1) {
      out.push(`${span} ${first.frame}`);
    } else {
      out.push(`${span} these ${cycle.period} frames, ${cycle.times} times over:`);
      for (const frame of frames.slice(index, index + cycle.period)) {
        out.push(`  ${frame.frame}`);
      }
    }
    index += cycle.period * cycle.times;
  }
}

interface Frame {
  readonly number: number;
  readonly frame: string;
}

function consecutiveFrames(detail: readonly string[], at: number): Frame[] {
  const frames: Frame[] = [];
  for (const line of detail.slice(at)) {
    const match = FRAME.exec(line);
    const number = Number(match?.[1]);
    const frame = match?.[2];
    const before = frames.at(-1);
    if (frame === undefined || (before !== undefined && number !== before.number + 1)) {
      break;
    }
    frames.push({ number, frame });
  }
  return frames;
}

function repeatedCycle(frames: readonly Frame[], from: number): { period: number; times: number } | null {
  let best: { period: number; times: number } | null = null;
  for (let period = 1; period <= LONGEST_CYCLE && from + 2 * period <= frames.length; period += 1) {
    let length = period;
    while (
      from + length < frames.length &&
      frames[from + length]?.frame === frames[from + length - period]?.frame
    ) {
      length += 1;
    }
    const times = Math.floor(length / period);
    if (times >= 2 && (best === null || period * times > best.period * best.times)) {
      best = { period, times };
    }
  }
  return best;
}

type ReportedEntry = Omit<LogEntry, 'detail'> & {
  readonly detail?: readonly string[];
  readonly script?: string;
  readonly line?: number;
  readonly function?: string;
};

export type FoldedEntry = ReportedEntry & { readonly times?: number };

export function foldedRepeats(entries: readonly LogEntry[]): readonly FoldedEntry[] {
  const folded = new FoldedRepeats();
  for (const entry of entries) {
    folded.take(entry);
  }
  return folded.result();
}

export class FoldedRepeats {
  private readonly first = new Map<string, { entry: LogEntry; times: number }>();
  leftOut = 0;

  private readonly most: number;
  private readonly keeps: 'newest' | 'oldest';

  constructor(most = Number.POSITIVE_INFINITY, keeps: 'newest' | 'oldest' = 'newest') {
    this.most = most;
    this.keeps = keeps;
  }

  take(entry: LogEntry, times = 1): void {
    const key = JSON.stringify([entry.severity, entry.source, entry.text, entry.detail]);
    const seen = this.first.get(key);
    if (seen !== undefined) {
      seen.times += times;
      return;
    }
    if (this.first.size >= this.most) {
      if (this.keeps === 'oldest') {
        this.leftOut += times;
        return;
      }
      const oldest = this.first.entries().next();
      if (oldest.done !== true) {
        this.first.delete(oldest.value[0]);
        this.leftOut += oldest.value[1].times;
      }
    }
    const kept = Number.isFinite(this.most)
      ? { ...entry, text: owned(entry.text), detail: entry.detail.map(owned) }
      : entry;
    this.first.set(key, { entry: kept, times });
  }

  result(): FoldedEntry[] {
    return [...this.first.values()].map(({ entry, times }) =>
      times === 1 ? reported(entry) : { ...reported(entry), times },
    );
  }
}

interface LogBound {
  readonly most: number;
  readonly retired: (entry: LogEntry, byScript: boolean) => void;
}

type Held = LogEntry & { index: number };

const PACKED_TOGETHER = 10_000;

const compressed = promisify(gzip);

interface Packed {
  readonly parts: readonly Buffer[];
  readonly length: number;
  readonly counts: Readonly<Record<Severity, number>>;
  readonly crash: LogEntry | undefined;
}

function crashIn(entries: readonly LogEntry[]): LogEntry | undefined {
  return entries.find((entry) => CRASH_HEADER.test(entry.text));
}

export class GameLog {
  private unpacked: Held[] = [];
  private packed: Packed | null = null;
  private packing = false;
  private uses = 0;
  private usedAt = Date.now();
  private gone = 0;
  private readonly goneSeen: Record<Severity, number> = { error: 0, warning: 0, info: 0 };
  private readonly crashIndex: Record<Stream, number | null> = {
    stdout: null,
    stderr: null,
    transcript: null,
  };

  constructor(kept?: LogBound) {
    this.kept = kept;
  }
  private readonly kept: LogBound | undefined;
  private readonly decoders: Record<Stream, StringDecoder> = {
    stdout: new StringDecoder('utf8'),
    stderr: new StringDecoder('utf8'),
    transcript: new StringDecoder('utf8'),
  };
  private readonly partial: Record<Stream, string[]> = { stdout: [], stderr: [], transcript: [] };
  private readonly lastHeadline: Record<Stream, Headed | null> = {
    stdout: null,
    stderr: null,
    transcript: null,
  };
  private readonly seen: Record<Severity, number> = { error: 0, warning: 0, info: 0 };
  private readonly crashed: Record<Stream, string[] | null> = {
    stdout: null,
    stderr: null,
    transcript: null,
  };
  private readonly byScript = new Set<number>();
  private readonly awaitedRaised: { readonly by: RaisedBy; readonly text: string; readonly file: string }[] =
    [];

  private use(): void {
    this.uses += 1;
    this.usedAt = Date.now();
  }

  get unusedForMs(): number {
    return Date.now() - this.usedAt;
  }

  private get entries(): Held[] {
    this.use();
    if (this.packed !== null) {
      this.unpacked = this.packed.parts.flatMap(
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- these are the bytes pack wrote
        (part) => JSON.parse(gunzipSync(part).toString('utf8')) as Held[],
      );
      this.packed = null;
    }
    return this.unpacked;
  }

  async pack(): Promise<boolean> {
    const held = this.unpacked;
    const uses = this.uses;
    if (this.packing || this.packed !== null || held.length === 0) {
      return false;
    }
    this.packing = true;
    const parts: Buffer[] = [];
    try {
      for (let from = 0; from < held.length && this.uses === uses; from += PACKED_TOGETHER) {
        parts.push(await compressed(JSON.stringify(held.slice(from, from + PACKED_TOGETHER)), { level: 1 }));
      }
    } finally {
      this.packing = false;
    }
    if (this.uses !== uses) {
      return false;
    }
    const counts = { error: 0, warning: 0, info: 0 };
    for (const entry of held) {
      counts[entry.severity] += 1;
    }
    for (const source of STREAMS) {
      this.lastHeadline[source] = null;
      this.crashed[source] = null;
    }
    this.packed = { parts, length: held.length, counts, crash: crashIn(held) };
    this.unpacked = [];
    return true;
  }

  append(source: Stream, chunk: Buffer | string): void {
    const decoded = typeof chunk === 'string' ? chunk : this.decoders[source].write(chunk);
    const newline = decoded.lastIndexOf('\n');
    if (newline === -1) {
      this.partial[source].push(decoded);
      return;
    }
    const lines = [...this.partial[source], decoded.slice(0, newline)].join('').split('\n');
    this.partial[source] = [decoded.slice(newline + 1)];
    for (const raw of lines) {
      this.line(source, raw.replace(/\r$/, ''));
    }
    this.retire();
  }

  private retire(): void {
    if (this.kept === undefined) {
      return;
    }
    const { most, retired } = this.kept;
    if (this.entries.length <= 2 * most) {
      return;
    }
    let pinned = this.gone + this.entries.length;
    for (const source of STREAMS) {
      const owner = this.lastHeadline[source];
      pinned = Math.min(pinned, owner?.index ?? pinned, owner?.loose[0]?.index ?? pinned);
      pinned = Math.min(pinned, this.crashIndex[source] ?? pinned);
    }
    const count =
      this.entries.length > 4 * most
        ? this.entries.length - most
        : Math.min(this.entries.length - most, pinned - this.gone);
    if (count <= 0) {
      return;
    }
    for (const entry of this.entries.splice(0, count)) {
      retired(entry, this.byScript.delete(entry.index));
      this.goneSeen[entry.severity] += 1;
    }
    this.gone += count;
  }

  handOverHeld(): void {
    const { kept } = this;
    for (const entry of kept === undefined ? [] : this.entries) {
      kept?.retired(entry, this.byScript.has(entry.index));
    }
  }

  finish(): void {
    for (const source of STREAMS) {
      const tail = (this.partial[source].join('') + this.decoders[source].end()).replace(/\r$/, '');
      this.partial[source] = [];
      if (tail !== '') {
        this.line(source, tail);
      }
    }
  }

  private line(source: Stream, raw: string): void {
    this.use();
    const line = raw.replace(CONTROL_SEQUENCE, '');
    if (line.trim() === '') {
      return;
    }
    if (this.takenAsMarkOrCrash(source, line)) {
      return;
    }
    const owner = this.lastHeadline[source];
    if (owner !== null && /^\s/.test(line) && caseLineOf(line) === null) {
      this.takeLooseLines(owner);
      owner.detail.push(line.trim());
      owner.continues = false;
      this.claimedByCall(owner.index);
      return;
    }
    const headline = announced(line);
    if (owner?.continues === true && headline === null) {
      owner.detail.push(line.trim());
      return;
    }
    this.recordEntry(source, line, headline, owner);
  }

  private takenAsMarkOrCrash(source: Stream, line: string): boolean {
    const mark = RAISED_MARK.exec(line);
    const by = mark === null ? null : raisedBy(mark[1] ?? '');
    if (by !== null) {
      this.raisedByCall(by, mark?.[3] ?? '', mark?.[2] ?? '');
      return true;
    }
    const report = this.crashed[source];
    if (report !== null) {
      const said = line.trim();
      if (!CRASH_FILLER.test(said)) {
        report.push(said);
      }
      return true;
    }
    if (CRASH_HEADER.test(line)) {
      const detail: string[] = [];
      const index = this.gone + this.entries.length;
      this.entries.push({ index, severity: 'error', source, text: line.trim(), detail });
      this.crashIndex[source] = index;
      this.crashed[source] = detail;
      this.lastHeadline[source] = null;
      return true;
    }
    return false;
  }

  private recordEntry(
    source: Stream,
    line: string,
    headline: ReturnType<typeof announced>,
    owner: Headed | null,
  ): void {
    const detail: string[] = [];
    const entry: LogEntry = {
      index: this.gone + this.entries.length,
      severity: headline?.severity ?? 'info',
      source,
      text: headline?.text ?? line,
      detail,
    };
    this.entries.push(entry);
    if (headline?.byScript === true) {
      this.byScript.add(entry.index);
    }
    if (headline) {
      this.lastHeadline[source] = {
        index: entry.index,
        detail,
        continues: source === 'stderr' && headline.text.endsWith(':'),
        loose: [],
      };
    } else if (owner?.detail.length === 0 && source !== 'stdout' && !/^\s/.test(line)) {
      owner.loose.push(entry);
    } else {
      this.lastHeadline[source] = null;
    }
  }

  private takeLooseLines(owner: Headed): void {
    const taken = owner.loose.filter((entry) => this.entries[entry.index - this.gone] === entry);
    owner.loose = [];
    if (taken.length === 0) {
      return;
    }
    for (const entry of taken) {
      owner.detail.push(entry.text.trim());
    }
    this.removeEntries(taken);
  }

  private removeEntries(gone: readonly LogEntry[]): void {
    const dropped = new Set(gone.map((entry) => entry.index));
    const before = [...dropped].toSorted((a, b) => a - b);
    const first = before[0] ?? this.entries.length;
    const shifted = (position: number): number =>
      position - before.filter((index) => index < position).length;
    const moved = this.entries.splice(first - this.gone);
    const kept = moved.filter((entry) => !dropped.has(entry.index));
    const scripts = kept.filter((entry) => this.byScript.has(entry.index));
    for (const entry of moved) {
      this.byScript.delete(entry.index);
    }
    for (const source of STREAMS) {
      const headline = this.lastHeadline[source];
      if (headline !== null) {
        headline.index = shifted(headline.index);
      }
    }
    for (const severity of SEVERITIES) {
      this.seen[severity] = shifted(this.seen[severity]);
    }
    for (const source of STREAMS) {
      const crash = this.crashIndex[source];
      this.crashIndex[source] = crash === null ? null : shifted(crash);
    }
    for (const entry of kept) {
      entry.index = this.gone + this.entries.length;
      this.entries.push(entry);
    }
    for (const entry of scripts) {
      this.byScript.add(entry.index);
    }
  }

  private claimedByCall(index: number): void {
    const entry = this.entries[index - this.gone];
    if (entry?.severity !== 'error') {
      return;
    }
    const at = this.awaitedRaised.findIndex(
      (one) => one.text === entry.text && entry.detail.some((line) => line.includes(one.file)),
    );
    const mark = at === -1 ? undefined : this.awaitedRaised.splice(at, 1)[0];
    if (mark !== undefined) {
      this.entries[index - this.gone] = { ...entry, severity: 'info', raisedBy: mark.by };
    }
  }

  private raisedByCall(by: RaisedBy, text: string, file: string): void {
    for (let at = this.entries.length - 1; at >= 0; at -= 1) {
      const entry = this.entries[at];
      if (
        entry?.severity === 'error' &&
        entry.text === text &&
        entry.detail.some((line) => line.includes(file))
      ) {
        this.entries[at] = { ...entry, severity: 'info', raisedBy: by };
        return;
      }
    }
    this.awaitedRaised.push({ by, text, file });
  }

  raisedByScript(entry: LogEntry): boolean {
    return this.byScript.has(entry.index);
  }

  record(severity: Severity, text: string): void {
    this.entries.push({
      index: this.entries.length,
      severity,
      source: 'debugger',
      text,
      detail: [],
    });
  }

  get all(): readonly LogEntry[] {
    return this.entries;
  }

  get retiredCount(): number {
    return this.gone;
  }

  heldFrom(read: number): { readonly entries: readonly LogEntry[]; readonly next: number } {
    if (this.packed !== null && read - this.gone >= this.packed.length) {
      return { entries: [], next: this.gone + this.packed.length };
    }
    return {
      entries: this.entries.slice(Math.max(0, read - this.gone)),
      next: this.gone + this.entries.length,
    };
  }

  count(severity: Severity): number {
    const held =
      this.packed?.counts[severity] ?? this.entries.filter((entry) => entry.severity === severity).length;
    return this.goneSeen[severity] + held;
  }

  /** An engine can exit 0 after crashing, so the exit code alone does not say a run crashed. */
  crashReport(): LogEntry | undefined {
    return this.packed === null ? crashIn(this.entries) : this.packed.crash;
  }

  everything(): readonly LogEntry[] {
    return this.entries;
  }

  select(options: {
    severity: Severity;
    sinceLastCall: boolean;
    contains?: string | undefined;
    limit: number;
  }): { entries: LogEntry[]; omitted: number } {
    const floor = options.sinceLastCall ? this.seen[options.severity] : 0;
    const wanted = ADMITTED[options.severity];
    const needle = options.contains?.toLowerCase();
    if (needle === undefined) {
      for (const severity of wanted) {
        this.seen[severity] = this.entries.length;
      }
    }
    const matching = this.entries
      .slice(floor)
      .filter((entry) => answersTo(entry, options.severity, options.contains));
    const omitted = Math.max(0, matching.length - options.limit);
    return { entries: matching.slice(omitted), omitted };
  }

  selectFolded(options: Parameters<GameLog['select']>[0]): {
    entries: readonly FoldedEntry[];
    omitted: number;
  } {
    const folded = foldedRepeats(this.select({ ...options, limit: Number.POSITIVE_INFINITY }).entries);
    const omitted = Math.max(0, folded.length - options.limit);
    return { entries: folded.slice(omitted), omitted };
  }
}

export function answersTo(entry: LogEntry, severity: Severity, contains: string | undefined): boolean {
  if (!ADMITTED[severity].has(entry.severity)) {
    return false;
  }
  if (contains === undefined) {
    return true;
  }
  const needle = contains.toLowerCase();
  return [entry.text, ...entry.detail].some((line) => line.toLowerCase().includes(needle));
}
