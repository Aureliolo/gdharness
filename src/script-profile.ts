import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ClassGraph, type ClassId, declaredIn, fileOf, Script } from './class-graph.js';
import { emptyRecord } from './dictionary.js';
import { type DebugObserver, RUNTIME_ADDON } from './game-debugger.js';
import {
  bodyCallsSuper,
  type CallSite,
  type ClassBody,
  callSitesOf,
  codeOf,
  type DeclarationKind,
  declaredClass,
  enclosingFunction,
  type Lines,
  type Receiver,
  type ReceiverDispatch,
  type ScriptShape,
  type SelfDispatch,
} from './gdscript-source.js';
import { type DebuggerMessage, framedCommand, type GodotValue, type SentValue } from './godot-variant.js';
import { isRecord } from './records.js';
import { parseProjectGodot } from './resources.js';
import { RUNTIME_AUTOLOAD } from './setup.js';
import { writeWhole, writeWholeAsync } from './whole-file.js';

interface FunctionTotals {
  readonly calls: number;
  readonly selfSeconds: number;
  readonly totalSeconds: number;
  readonly engineSeconds?: number;
}

type FunctionSums = { -readonly [Key in keyof FunctionTotals]-?: FunctionTotals[Key] };

export interface ProfileTotals {
  readonly startedAt: number;
  readonly lastFrameAt: number | null;
  readonly frames: number;
  readonly complete: boolean;
  readonly functions: Readonly<Record<string, FunctionTotals>>;
  readonly unreadable: number;
  readonly frameFunctions?: number;
  readonly cappedFrames?: number;
  readonly totalCapped?: boolean;
  readonly engineCalls?: boolean;
  readonly totalEngineMethods?: number;
  readonly dropped?: number;
  readonly firstFrame?: number;
  readonly lastFrame?: number;
}

type ProfileFile =
  | { readonly connected: false; readonly listeningSince: number }
  | (ProfileTotals & { readonly connected: true });

export function writeProfileFile(path: string, file: ProfileFile): boolean {
  return writeWhole(path, JSON.stringify(file));
}

const PROFILE_WRITE_MS = 500;

const LAST_WRITE_TRIES = 5;

interface ProfileFileWriter {
  readonly changed: (totals: ProfileTotals) => void;
  readonly finish: (last: ProfileTotals | null) => void;
}

export function profileFileWriter(path: string): ProfileFileWriter {
  let latest: ProfileTotals | null = null;
  let timer: NodeJS.Timeout | null = null;
  const again = (written: boolean): void => {
    if (!written) {
      timer ??= setTimeout(write, PROFILE_WRITE_MS);
    }
  };
  const write = (): void => {
    timer = null;
    if (latest !== null) {
      void writeWholeAsync(path, JSON.stringify({ ...latest, connected: true })).then(again, () => {
        again(false);
      });
    }
  };
  return {
    changed: (totals) => {
      const first = latest === null;
      latest = totals;
      if (first) {
        write();
      } else {
        timer ??= setTimeout(write, PROFILE_WRITE_MS);
      }
    },
    finish: (last) => {
      if (timer !== null) {
        clearTimeout(timer);
      }
      latest = last ?? latest;
      if (latest === null) {
        return;
      }
      let tries = 0;
      while (!writeProfileFile(path, { ...latest, connected: true }) && tries < LAST_WRITE_TRIES) {
        tries += 1;
      }
    },
  };
}

export function readProfileFile(path: string): ProfileFile | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
    if (!isRecord(parsed)) {
      return null;
    }
    const { connected, listeningSince } = parsed;
    if (connected === false) {
      return typeof listeningSince === 'number' ? { connected, listeningSince } : null;
    }
    const totals = connected === true ? profileTotalsOf(parsed) : null;
    return totals === null ? null : { ...totals, connected: true };
  } catch {
    return null;
  }
}

function functionsSectionAt(data: readonly GodotValue[]): number | null {
  let at = 6;
  const servers = data[at];
  if (typeof servers !== 'number') {
    return null;
  }
  at += 1;
  for (let server = 0; server < servers; server += 1) {
    const fields = data[at + 1];
    if (typeof fields !== 'number') {
      return null;
    }
    at += 2 + fields;
  }
  return at;
}

function isFunctionTotals(value: unknown): value is FunctionTotals {
  return (
    isRecord(value) &&
    typeof value['calls'] === 'number' &&
    typeof value['selfSeconds'] === 'number' &&
    typeof value['totalSeconds'] === 'number' &&
    (value['engineSeconds'] === undefined || typeof value['engineSeconds'] === 'number')
  );
}

function profileTotalsOf(value: unknown): ProfileTotals | null {
  if (!isRecord(value)) {
    return null;
  }
  const { startedAt, lastFrameAt, frames, complete, functions, unreadable } = value;
  if (
    typeof startedAt !== 'number' ||
    (typeof lastFrameAt !== 'number' && lastFrameAt !== null) ||
    typeof frames !== 'number' ||
    typeof complete !== 'boolean' ||
    !isRecord(functions) ||
    typeof unreadable !== 'number'
  ) {
    return null;
  }
  const summed = emptyRecord<FunctionTotals>();
  for (const [signature, totals] of Object.entries(functions)) {
    if (!isFunctionTotals(totals)) {
      return null;
    }
    summed[signature] = totals;
  }
  return {
    startedAt,
    lastFrameAt,
    frames,
    complete,
    functions: summed,
    unreadable,
    ...optionalTotalsOf(value),
  };
}

function optionalTotalsOf(
  value: Readonly<Record<string, unknown>>,
): Pick<
  ProfileTotals,
  | 'frameFunctions'
  | 'cappedFrames'
  | 'totalCapped'
  | 'engineCalls'
  | 'totalEngineMethods'
  | 'dropped'
  | 'firstFrame'
  | 'lastFrame'
> {
  const {
    frameFunctions,
    cappedFrames,
    totalCapped,
    engineCalls,
    totalEngineMethods,
    dropped,
    firstFrame,
    lastFrame,
  } = value;
  return {
    ...(typeof frameFunctions === 'number' ? { frameFunctions } : {}),
    ...(typeof cappedFrames === 'number' ? { cappedFrames } : {}),
    ...(typeof totalCapped === 'boolean' ? { totalCapped } : {}),
    ...(typeof engineCalls === 'boolean' ? { engineCalls } : {}),
    ...(typeof totalEngineMethods === 'number' ? { totalEngineMethods } : {}),
    ...(typeof dropped === 'number' ? { dropped } : {}),
    ...(typeof firstFrame === 'number' ? { firstFrame } : {}),
    ...(typeof lastFrame === 'number' ? { lastFrame } : {}),
  };
}

const QUEUE_SETTING = 'limits/debugger/max_queued_messages';
const QUEUE_DEFAULT = 2048;

const QUEUE_HEADROOM = 512;

export function frameFunctionsFor(queued: number): number {
  return Math.max(64, queued - QUEUE_HEADROOM);
}

export function queuedMessagesOf(projectGodot: string | null): number {
  const set = projectGodot === null ? undefined : parseProjectGodot(projectGodot)['network']?.[QUEUE_SETTING];
  return typeof set === 'number' && Number.isInteger(set) && set > 0 ? set : QUEUE_DEFAULT;
}

export function profileFrameFunctions(projectPath: string | null): number {
  let projectGodot: string | null = null;
  if (projectPath !== null) {
    try {
      projectGodot = readFileSync(join(projectPath, 'project.godot'), 'utf8');
    } catch {
      // The engine's default queue
    }
  }
  return frameFunctionsFor(queuedMessagesOf(projectGodot));
}

const PROFILE_SENT = 'gdharness:profile_sent';
const PROFILE_RECEIVED = 'gdharness:profile_received';

export const UNNAMED_PREFIX = '#';

export const PROFILE_FROM_START = 'GDHARNESS_PROFILE_FROM_START';

const PROFILER_SWITCH = 'profiler:servers';

export function profilerOn(frameFunctions: number, engineCalls = false): Uint8Array {
  return framedCommand(PROFILER_SWITCH, profilerOnData(frameFunctions, engineCalls));
}

function profilerOnData(frameFunctions: number, engineCalls: boolean): SentValue[] {
  return [true, [frameFunctions, engineCalls]];
}

export function isEngineMethod(signature: string): boolean {
  const { line, function: name } = signatureParts(signature);
  return line === 0 && signature.split('::').length >= 3 && !bareName(name).startsWith('@');
}

export function withEngineArguments(args: readonly string[], extra: readonly string[]): string[] {
  const user = args.indexOf('--');
  return user < 0 ? [...args, ...extra] : [...args.slice(0, user), ...extra, ...args.slice(user)];
}

const QUEUE_OVERFLOW = 'TOO_MANY_MESSAGES';
const DROPPED_COUNT = /(\d+) messages were dropped/;

export class ProfileAggregate {
  private readonly names = new Map<number, string>();
  private totals = new Map<string, FunctionSums>();
  private complete = false;
  private frames = 0;
  private lastFrameAt: number | null = null;
  private firstFrame: number | null = null;
  private lastFrame: number | null = null;
  private unreadable = 0;
  private cappedFrames = 0;
  private totalCapped = false;
  private totalEngineMethods = 0;
  private dropped = 0;
  private readonly startedAt: number;
  private readonly frameFunctions: number;
  private readonly engineCalls: boolean;

  constructor(startedAt: number, frameFunctions: number, engineCalls = false) {
    this.startedAt = startedAt;
    this.frameFunctions = frameFunctions;
    this.engineCalls = engineCalls;
  }

  take(received: DebuggerMessage, now: number): void {
    if ('unreadable' in received) {
      this.unreadable += 1;
      return;
    }
    if (received.message === 'error' && received.data[7] === QUEUE_OVERFLOW) {
      this.takeOverflow(received.data);
    } else if (received.message === 'servers:function_signature') {
      this.takeSignature(received.data);
    } else if (received.message === 'servers:profile_frame') {
      this.takeFrame(received.data, now);
    } else if (received.message === 'servers:profile_total') {
      this.takeTotal(received.data, now);
    }
  }

  private takeOverflow(data: readonly GodotValue[]): void {
    const said = typeof data[8] === 'string' ? DROPPED_COUNT.exec(data[8]) : null;
    this.dropped += said === null ? 1 : Number(said[1]);
  }

  private takeSignature(data: readonly GodotValue[]): void {
    const [name, id] = data;
    if (typeof name === 'string' && typeof id === 'number') {
      this.names.set(id, name);
    }
  }

  private takeFrame(data: readonly GodotValue[], now: number): void {
    const added = this.addFrame(data, this.totals);
    if (added === null) {
      this.unreadable += 1;
      return;
    }
    this.frames += 1;
    this.lastFrameAt = now;
    this.cappedFrames += added.carried >= this.frameFunctions ? 1 : 0;
    const numbered = data[0];
    if (typeof numbered === 'number') {
      this.firstFrame ??= numbered;
      this.lastFrame = numbered;
    }
  }

  private takeTotal(data: readonly GodotValue[], now: number): void {
    const whole = new Map<string, FunctionSums>();
    const added = this.addFrame(data, whole);
    if (added === null) {
      this.unreadable += 1;
      return;
    }
    for (const [name, sum] of whole) {
      sum.engineSeconds += this.totals.get(name)?.engineSeconds ?? 0;
    }
    this.totals = whole;
    this.complete = true;
    this.lastFrameAt = now;
    this.totalCapped = added.carried >= this.frameFunctions;
    this.totalEngineMethods = added.engineMethods;
  }

  private addFrame(
    data: readonly GodotValue[],
    into: Map<string, FunctionSums>,
  ): { readonly carried: number; readonly engineMethods: number } | null {
    const at = functionsSectionAt(data);
    if (at === null) {
      return null;
    }
    const values = data[at];
    if (typeof values !== 'number' || values % 5 !== 0) {
      return null;
    }
    const read = this.frameRowsOf(data, at + 1, values);
    if (read === null) {
      return null;
    }
    let engineMethods = 0;
    for (const [name, calls, self, total, internal] of read) {
      if (isEngineMethod(name)) {
        engineMethods += 1;
        continue;
      }
      const sum = into.get(name) ?? { calls: 0, selfSeconds: 0, totalSeconds: 0, engineSeconds: 0 };
      sum.calls += calls;
      sum.selfSeconds += self;
      sum.totalSeconds += total;
      sum.engineSeconds += internal;
      into.set(name, sum);
    }
    return { carried: values / 5, engineMethods };
  }

  private frameRowsOf(
    data: readonly GodotValue[],
    at: number,
    values: number,
  ): [string, number, number, number, number][] | null {
    const read: [string, number, number, number, number][] = [];
    for (let index = 0; index < values; index += 5) {
      const [id, calls, self, total, internal] = data.slice(at + index, at + index + 5);
      if (
        typeof id !== 'number' ||
        typeof calls !== 'number' ||
        typeof self !== 'number' ||
        typeof total !== 'number' ||
        typeof internal !== 'number'
      ) {
        return null;
      }
      read.push([this.names.get(id) ?? `${UNNAMED_PREFIX}${id}`, calls, self, total, internal]);
    }
    return read;
  }

  snapshot(): ProfileTotals {
    return {
      startedAt: this.startedAt,
      lastFrameAt: this.lastFrameAt,
      frames: this.frames,
      complete: this.complete,
      functions: Object.fromEntries(this.totals),
      unreadable: this.unreadable,
      frameFunctions: this.frameFunctions,
      cappedFrames: this.cappedFrames,
      totalCapped: this.totalCapped,
      engineCalls: this.engineCalls,
      ...(this.totalEngineMethods > 0 ? { totalEngineMethods: this.totalEngineMethods } : {}),
      ...(this.dropped > 0 ? { dropped: this.dropped } : {}),
      ...(this.firstFrame === null || this.lastFrame === null
        ? {}
        : { firstFrame: this.firstFrame, lastFrame: this.lastFrame }),
    };
  }
}

interface ProfiledFunction {
  readonly script: string;
  readonly function: string;
  readonly line: number;
  readonly within?: string;
  readonly calls: number;
  readonly selfMs: number;
  readonly totalMs: number;
  readonly engineMs?: number;
  readonly selfIncludesSuper?: true;
  readonly overheadMs?: number;
  readonly property?: string;
}

export function propertyOf(fn: string): string | null {
  return /^@(.+)_(?:getter|setter)$/.exec(bareName(fn))?.[1] ?? null;
}

export type SourceOf = (script: string) => string | null;

export function signatureParts(signature: string): { script: string; line: number; function: string } {
  const parts = signature.split('::');
  if (parts.length < 3) {
    return { script: '', line: 0, function: signature };
  }
  const name = parts.at(-1) ?? '';
  const line = Number(parts.at(-2));
  return { script: parts.slice(0, -2).join('::'), line: Number.isFinite(line) ? line : 0, function: name };
}

const ms = (seconds: number): number => Math.round(seconds * 1_000_000) / 1000;

export function profiledFunctions(
  totals: ProfileTotals,
  limit: number,
  sourceOf: SourceOf = () => null,
): {
  functions: readonly ProfiledFunction[];
  omitted: number;
  scriptMs: number;
  counted: number;
  addonMs: number;
  addonFunctions: number;
  superCallers: number;
  perCallUs: number | null;
  overheadDominated: number;
  overheadNamed: readonly string[];
  overheadReach: number;
} {
  const perCallUs = perCallCostOf(totals);
  const rows = rowsOf(totals, sourceOf).map((row) => withOverhead(row, perCallUs));
  const called = Object.entries(totals.functions).filter(
    ([signature, one]) => one.calls > 0 && !isCalibration(signature),
  );
  const addon = called.filter(([signature]) => isRuntimeAddon(signature));
  const selfOf = (entries: typeof called): number =>
    ms(entries.reduce((sum, [, one]) => sum + one.selfSeconds, 0));
  return {
    functions: rows.slice(0, limit).map((row) => placedLambda(row, sourceOf)),
    omitted: Math.max(0, rows.length - limit),
    scriptMs: selfOf(called.filter(([signature]) => !isRuntimeAddon(signature))),
    counted: rows.length,
    addonMs: selfOf(addon),
    addonFunctions: addon.length,
    superCallers: rows.filter((row) => row.selfIncludesSuper === true).length,
    perCallUs,
    overheadDominated: rows.filter((row) => row.overheadMs !== undefined).length,
    overheadNamed: rows.filter((row) => row.overheadMs !== undefined).map((row) => row.function),
    overheadReach: rows.findLastIndex((row) => row.overheadMs !== undefined) + 1,
  };
}

const RUNTIME_SCRIPT = 'gdharness_runtime/runtime_autoload.gd';
const PROFILER_PROBE = '_profiler_probe';
const PROFILER_CALIBRATOR = '_calibrate_the_profiler';

const RUNTIME_LOADER = `res://${RUNTIME_AUTOLOAD.path}`;

function isRuntimeAddon(signature: string): boolean {
  const { script } = signatureParts(signature);
  return script.startsWith(RUNTIME_ADDON) || script === RUNTIME_LOADER;
}

function isCalibration(signature: string): boolean {
  const parts = signatureParts(signature);
  return (
    parts.script.endsWith(RUNTIME_SCRIPT) &&
    (parts.function === PROFILER_PROBE || parts.function === PROFILER_CALIBRATOR)
  );
}

export interface ProfileMark {
  readonly takenAt: number;
  readonly projectPath: string | null;
  readonly runStartedAt: number;
  readonly coveredMs: number;
  readonly totals: ProfileTotals;
}

export function writeProfileMark(path: string, mark: ProfileMark): boolean {
  return writeWhole(path, JSON.stringify(mark));
}

export async function writeProfileMarkAsync(path: string, mark: ProfileMark): Promise<boolean> {
  return await writeWholeAsync(path, JSON.stringify(mark));
}

export function readProfileMark(path: string): ProfileMark | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
    if (!isRecord(parsed)) {
      return null;
    }
    const { takenAt, projectPath, runStartedAt, coveredMs } = parsed;
    const totals = profileTotalsOf(parsed['totals']);
    if (
      typeof takenAt !== 'number' ||
      (typeof projectPath !== 'string' && projectPath !== null) ||
      typeof runStartedAt !== 'number' ||
      typeof coveredMs !== 'number' ||
      totals === null
    ) {
      return null;
    }
    return { takenAt, projectPath, runStartedAt, coveredMs, totals };
  } catch {
    return null;
  }
}

export function totalsSince(
  now: ProfileTotals,
  mark: ProfileTotals,
): { readonly totals: ProfileTotals; readonly shrunk: number } | null {
  if (now.frames < mark.frames || now.startedAt !== mark.startedAt) {
    return null;
  }
  const { functions, shrunk } = functionsSince(now.functions, mark.functions);
  const { dropped: droppedInAll, firstFrame: _first, lastFrame: _last, ...kept } = now;
  const dropped = (droppedInAll ?? 0) - (mark.dropped ?? 0);
  return {
    totals: {
      ...kept,
      frames: now.frames - mark.frames,
      unreadable: Math.max(0, now.unreadable - mark.unreadable),
      ...(now.cappedFrames === undefined
        ? {}
        : { cappedFrames: Math.max(0, now.cappedFrames - (mark.cappedFrames ?? 0)) }),
      ...(dropped > 0 ? { dropped } : {}),
      functions,
    },
    shrunk,
  };
}

function functionsSince(
  now: Readonly<Record<string, FunctionTotals>>,
  before: Readonly<Record<string, FunctionTotals>>,
): { functions: Record<string, FunctionTotals>; shrunk: number } {
  let shrunk = 0;
  const functions: Record<string, FunctionTotals> = {};
  for (const [signature, sum] of Object.entries(now)) {
    const marked = before[signature];
    if (isCalibration(signature) || marked === undefined) {
      functions[signature] = sum;
      continue;
    }
    const added = {
      calls: sum.calls - marked.calls,
      selfSeconds: sum.selfSeconds - marked.selfSeconds,
      totalSeconds: sum.totalSeconds - marked.totalSeconds,
      engineSeconds: (sum.engineSeconds ?? 0) - (marked.engineSeconds ?? 0),
    };
    if (added.calls < 0 || added.selfSeconds < 0 || added.totalSeconds < 0 || added.engineSeconds < 0) {
      shrunk += 1;
    } else if (added.calls > 0) {
      functions[signature] = added;
    }
  }
  shrunk += Object.keys(before).filter(
    (signature) => now[signature] === undefined && (before[signature]?.calls ?? 0) > 0,
  ).length;
  return { functions, shrunk };
}

function perCallCostOf(totals: ProfileTotals): number | null {
  for (const [signature, sum] of Object.entries(totals.functions)) {
    const parts = signatureParts(signature);
    if (parts.script.endsWith(RUNTIME_SCRIPT) && parts.function === PROFILER_PROBE && sum.calls > 0) {
      return Math.round((sum.selfSeconds / sum.calls) * 1e9) / 1000;
    }
  }
  return null;
}

function withOverhead(row: ProfiledFunction, perCallUs: number | null): ProfiledFunction {
  if (perCallUs === null || row.selfMs <= 0) {
    return row;
  }
  const overheadMs = Math.round(row.calls * perCallUs) / 1000;
  return overheadMs >= row.selfMs / 2 ? { ...row, overheadMs: Math.min(overheadMs, row.selfMs) } : row;
}

function rowsOf(totals: ProfileTotals, sourceOf: SourceOf): ProfiledFunction[] {
  const codes = new Map<string, string | null>();
  const codeOfScript = (script: string): string | null => {
    if (!codes.has(script)) {
      const source = sourceOf(script);
      codes.set(script, source === null ? null : codeOf(source));
    }
    return codes.get(script) ?? null;
  };
  return Object.entries(totals.functions)
    .filter(([signature, sum]) => sum.calls > 0 && !isRuntimeAddon(signature) && !isCalibration(signature))
    .map(([signature, sum]): ProfiledFunction => {
      const parts = signatureParts(signature);
      const code = codeOfScript(parts.script);
      const property = propertyOf(parts.function);
      const engineMs = ms(Math.min(sum.engineSeconds ?? 0, Math.max(0, sum.totalSeconds - sum.selfSeconds)));
      return {
        script: parts.script,
        function: parts.function,
        line: parts.line,
        calls: sum.calls,
        selfMs: ms(sum.selfSeconds),
        totalMs: ms(sum.totalSeconds),
        ...(engineMs > 0 ? { engineMs } : {}),
        ...(code !== null && bodyCallsSuper(code, parts.line, parts.function.endsWith('(lambda)'))
          ? { selfIncludesSuper: true as const }
          : {}),
        ...(property === null ? {} : { property }),
      };
    })
    .toSorted((a, b) => b.selfMs - a.selfMs || b.totalMs - a.totalMs || a.function.localeCompare(b.function));
}

function bareName(fn: string): string {
  return fn.slice(fn.lastIndexOf('.') + 1);
}

function placedLambda(row: ProfiledFunction, sourceOf: SourceOf): ProfiledFunction {
  if (!row.function.endsWith('(lambda)')) {
    return row;
  }
  const source = sourceOf(row.script);
  const within = source === null ? null : enclosingFunction(source, row.line);
  return within === null ? row : { ...row, within };
}

interface ProfiledCallSite extends CallSite {
  readonly script: string;
  readonly withinCalls?: number;
  readonly withinSelfMs?: number;
  readonly withinTotalMs?: number;
  readonly withinSelfIncludesSuper?: true;
}

function classNamesOf(shape: ScriptShape): string[] {
  const inner = (body: ClassBody): string[] =>
    body.inner.flatMap((one) => [...(one.name === null ? [] : [one.name]), ...inner(one)]);
  return [...(shape.className === null ? [] : [shape.className.name]), ...inner(shape.body)];
}

function sameScript(a: string, b: string): boolean {
  return a === b || a.toLowerCase() === b.toLowerCase();
}

function rowOfSite(
  rows: readonly ProfiledFunction[],
  script: string,
  read: { readonly shape: ScriptShape; readonly lines: Lines },
  line: number,
  within: string,
): ProfiledFunction | undefined {
  const { shape } = read;
  const offset = read.lines.offsetOf({ line: line - 1, character: 0 }) ?? 0;
  let body = shape.body;
  for (
    let inner = body.inner.find((one) => one.start <= offset && offset < one.end);
    inner !== undefined;
    inner = body.inner.find((one) => one.start <= offset && offset < one.end)
  ) {
    body = inner;
  }
  const innerNames = classNamesOf(shape).filter((name) => name !== shape.className?.name);
  const endsWith = (owner: string, name: string): boolean => owner === name || owner.endsWith(`.${name}`);
  return rows.find((row) => {
    if (!sameScript(row.script, script) || bareName(row.function) !== within) {
      return false;
    }
    const owner = row.function.includes('.') ? row.function.slice(0, row.function.lastIndexOf('.')) : '';
    return body.name === null
      ? !innerNames.some((name) => endsWith(owner, name))
      : endsWith(owner, body.name);
  });
}

function withinNumbersOf(
  within: ProfiledFunction | undefined,
): Pick<ProfiledCallSite, 'withinCalls' | 'withinSelfMs' | 'withinTotalMs' | 'withinSelfIncludesSuper'> {
  if (within === undefined) {
    return {};
  }
  return {
    withinCalls: within.calls,
    withinSelfMs: within.selfMs,
    withinTotalMs: within.totalMs,
    ...(within.selfIncludesSuper === true ? { withinSelfIncludesSuper: true as const } : {}),
  };
}

const CALL_SITES = 40;

interface Named {
  readonly id: ClassId;
  readonly object: boolean;
  readonly exact?: boolean;
}

const SEEN_FROM_INSIDE: ReadonlySet<DeclarationKind> = new Set(['const', 'enum', 'enumValue', 'class']);

class ClassScope {
  private readonly graph: ClassGraph;
  private readonly scripts: ReadonlyMap<string, Script>;
  private readonly scopes = new Map<ClassId, readonly { readonly id: ClassId; readonly whole: boolean }[]>();
  private readonly codeLines = new Map<string, string[]>();
  private readonly lookups = new Map<string, Named | null>();
  private readonly reading = new Set<string>();

  constructor(graph: ClassGraph, scripts: ReadonlyMap<string, Script>) {
    this.graph = graph;
    this.scripts = scripts;
  }

  named(at: ClassId, receiver: Receiver): Named | null {
    let named = this.start(at, receiver);
    for (const name of receiver.start === 'name' ? receiver.names.slice(1) : receiver.names) {
      named = named === null ? null : this.member(named.id, name);
    }
    if (named === null || !receiver.made) {
      return named;
    }
    return named.object ? null : { id: named.id, object: true, exact: true };
  }

  private start(at: ClassId, receiver: Receiver): Named | null {
    if (receiver.start === 'self') {
      return { id: at, object: true };
    }
    return this.looked(at, receiver.names[0] ?? '');
  }

  private looked(at: ClassId, name: string): Named | null {
    const key = `${at}\n${name}`;
    let named = this.lookups.get(key);
    if (named === undefined) {
      named = this.lookedUp(at, name);
      this.lookups.set(key, named);
    }
    return named;
  }

  private lookedUp(at: ClassId, name: string): Named | null {
    const global = this.graph.named(name);
    const owner = this.scopeOf(at).find(({ id, whole }) => {
      const kind = this.graph.declaration(id, name)?.kind;
      return id === global || (kind !== undefined && (whole || SEEN_FROM_INSIDE.has(kind)));
    });
    if (owner === undefined || owner.id === global) {
      return global === null ? null : { id: global, object: false };
    }
    return this.declared(owner.id, name);
  }

  private member(id: ClassId, name: string): Named | null {
    const owner = [id, ...this.graph.ancestors(id)].find(
      (one) => this.graph.declaration(one, name) !== undefined,
    );
    return owner === undefined ? null : this.declared(owner, name);
  }

  private typed(at: ClassId, text: string): Named | null {
    const [first = '', ...rest] = text.split('.');
    let named = this.looked(at, first);
    for (const part of rest) {
      named = named === null || named.object ? null : this.member(named.id, part);
    }
    return named === null || named.object ? null : { id: named.id, object: true };
  }

  private declared(owner: ClassId, name: string): Named | null {
    const declared = this.graph.declaration(owner, name);
    if (declared?.kind === 'class') {
      const inner = this.graph.innerOf(owner, name);
      return inner === null ? null : { id: inner, object: false };
    }
    const script = this.scripts.get(fileOf(owner));
    const key = `${owner}:${name}`;
    if (declared === undefined || script === undefined || this.reading.has(key)) {
      return null;
    }
    if (declared.kind !== 'var' && declared.kind !== 'const') {
      return null;
    }
    this.reading.add(key);
    try {
      const line = script.lines.positionOf(declared.offset).line;
      const code = this.codeOf(script)[line] ?? '';
      const typed = declaredClass(code, name);
      if (typed !== null) {
        return this.typed(owner, typed);
      }
      return declared.kind === 'const'
        ? this.constant(owner, name, script.lines.lineAt(declared.offset), code)
        : null;
    } finally {
      this.reading.delete(key);
    }
  }

  private constant(owner: ClassId, name: string, text: string, code: string): Named | null {
    const value = (line: string): string =>
      new RegExp(`(?<![\\p{L}\\p{N}_.])${name}\\s*:?=\\s*(.*)$`, 'u').exec(line)?.[1] ?? '';
    const loaded = /^preload\s*\(\s*(["'])(.+?)\1\s*\)/u.exec(value(text))?.[2];
    if (loaded !== undefined) {
      const id = this.graph.scriptAt(loaded, owner);
      return id === null ? null : { id, object: false };
    }
    const alias = /^([\p{L}_][\p{L}\p{N}_]*(?:\s*\.\s*[\p{L}_][\p{L}\p{N}_]*)*)\s*$/u.exec(value(code))?.[1];
    const named = alias === undefined ? null : this.typed(owner, alias.replace(/\s/g, ''));
    return named === null ? null : { id: named.id, object: false };
  }

  private codeOf(script: Script): string[] {
    let lines = this.codeLines.get(script.path);
    if (lines === undefined) {
      lines = codeOf(script.text, script.regions).split('\n');
      this.codeLines.set(script.path, lines);
    }
    return lines;
  }

  private scopeOf(at: ClassId): readonly { readonly id: ClassId; readonly whole: boolean }[] {
    const cached = this.scopes.get(at);
    if (cached !== undefined) {
      return cached;
    }
    const chain = new Set([at, ...this.graph.ancestors(at)]);
    const found: { id: ClassId; whole: boolean }[] = [];
    const visit = (id: ClassId | null): void => {
      if (id === null || found.some((one) => one.id === id)) {
        return;
      }
      found.push({ id, whole: chain.has(id) });
      visit(this.graph.parentOf(id));
      visit(this.graph.outerOf(id));
    };
    visit(at);
    this.scopes.set(at, found);
    return found;
  }
}

interface ScriptDispatch {
  readonly onSelf?: SelfDispatch;
  readonly onReceiver?: ReceiverDispatch;
}

class Dispatch {
  private readonly above = new Set<ClassId>();
  private readonly graph: ClassGraph;
  private readonly target: ClassId;
  private readonly reached: ClassId;
  private readonly name: string;
  private readonly kind: DeclarationKind;

  constructor(graph: ClassGraph, target: ClassId, reached: ClassId, name: string, kind: DeclarationKind) {
    this.graph = graph;
    this.target = target;
    this.reached = reached;
    this.name = name;
    this.kind = kind;
    for (const id of graph.nodes.keys()) {
      if (graph.resolvedFrom(id, name, kind) === reached) {
        for (const one of [id, ...graph.ancestors(id)]) {
          this.above.add(one);
        }
      }
    }
  }

  forScript(script: string, scope: ClassScope): ScriptDispatch {
    return {
      onSelf: (offset, how) => this.reaches(this.graph.bodyAt(script, offset), how),
      onReceiver: (offset, receiver) => {
        const named = scope.named(this.graph.bodyAt(script, offset), receiver);
        return named === null || this.from(named.id, !named.object || named.exact === true);
      },
    };
  }

  private reaches(at: ClassId, how: 'bare' | 'self' | 'super'): boolean {
    if (how === 'super') {
      const parent = this.graph.parentOf(at);
      return parent === null ? this.graph.nativeBase(at) === null : this.from(parent, true);
    }
    const resolved = this.graph.resolvedFrom(at, this.name, this.kind);
    const bound =
      how === 'bare' && typeof resolved === 'string' && this.graph.declaresStatic(resolved, this.name);
    return this.from(at, bound);
  }

  private from(at: ClassId, bound: boolean): boolean {
    const own = this.graph.resolvedFrom(at, this.name, this.kind);
    if (own === null) {
      return true;
    }
    if (bound) {
      return own === this.reached;
    }
    return this.above.has(at) || this.graph.nativeBase(this.target) === null;
  }
}

function related(graph: ClassGraph, one: ClassId, other: ClassId): boolean {
  return (
    one === other ||
    graph.ancestors(one).includes(other) ||
    graph.ancestors(other).includes(one) ||
    graph.nativeBase(one) === null ||
    graph.nativeBase(other) === null
  );
}

function dispatchOf(
  scripts: ReadonlyMap<string, Script>,
  asked: string | null,
  name: string,
  rowsSayProperty: boolean,
): { property: boolean; forScript: (script: string) => ScriptDispatch } {
  if (asked === null) {
    return { property: rowsSayProperty, forScript: () => ({}) };
  }
  const graph = new ClassGraph(scripts, declaredIn(scripts));
  const scope = new ClassScope(graph, scripts);
  const target = graph.named(asked);
  const declaredVar =
    target !== null &&
    typeof graph.resolvedFrom(target, name, 'var') === 'string' &&
    typeof graph.resolvedFrom(target, name, 'func') !== 'string';
  const property = rowsSayProperty || declaredVar;
  const kind: DeclarationKind = property ? 'var' : 'func';
  const reached = target === null ? null : graph.resolvedFrom(target, name, kind);
  if (target === null || reached === null || reached === undefined) {
    const onReceiver =
      (script: string): ReceiverDispatch =>
      (offset, receiver) => {
        const named = scope.named(graph.bodyAt(script, offset), receiver);
        return named === null || (target !== null && related(graph, named.id, target));
      };
    return { property, forScript: (script) => ({ onReceiver: onReceiver(script) }) };
  }
  const dispatch = new Dispatch(graph, target, reached, name, kind);
  return { property, forScript: (script) => dispatch.forScript(script, scope) };
}

export function callersOf(
  totals: ProfileTotals,
  name: string,
  scripts: Iterable<readonly [script: string, source: string]>,
): {
  target: readonly ProfiledFunction[];
  sites: readonly ProfiledCallSite[];
  omitted: number;
  property: boolean;
} {
  const listed = [...scripts];
  const sources = new Map(listed);
  const perCallUs = perCallCostOf(totals);
  const folded = new Map(listed.map(([script, source]) => [script.toLowerCase(), source] as const));
  const rows = rowsOf(
    totals,
    (script) => sources.get(script) ?? folded.get(script.toLowerCase()) ?? null,
  ).map((row) => withOverhead(row, perCallUs));
  const asked = name.includes('.') ? name.slice(0, name.lastIndexOf('.')) : null;
  const bare = propertyOf(name) ?? bareName(name);
  const ownerOf = (fn: string): string | null => (fn.includes('.') ? fn.slice(0, fn.lastIndexOf('.')) : null);
  const target = rows.filter(
    (row) =>
      (bareName(row.function) === bare || row.property === bare) &&
      (asked === null || ownerOf(row.function) === asked),
  );
  const reads =
    asked === null
      ? new Map<string, Script>()
      : new Map(listed.map(([script, source]) => [script, new Script(script, source)]));
  const { property, forScript } = dispatchOf(
    reads,
    asked,
    bare,
    propertyOf(name) !== null || target.some((row) => row.property === bare),
  );
  const sites = listed.flatMap(([script, source]) => {
    if (!source.includes(bare)) {
      return [];
    }
    const known = reads.get(script);
    const read = known?.text === source ? known : new Script(script, source);
    return callSitesOf(source, bare, property, forScript(script), read).map((site) => {
      const within = site.within === null ? undefined : rowOfSite(rows, script, read, site.line, site.within);
      return { script, ...site, ...withinNumbersOf(within) };
    });
  });
  sites.sort(
    (a, b) =>
      (b.withinTotalMs ?? -1) - (a.withinTotalMs ?? -1) ||
      a.script.localeCompare(b.script) ||
      a.line - b.line,
  );
  return {
    target,
    sites: sites.slice(0, CALL_SITES),
    omitted: Math.max(0, sites.length - CALL_SITES),
    property,
  };
}

export class ProfileObserver implements DebugObserver {
  private aggregate: ProfileAggregate | null = null;
  private readonly changed: (totals: ProfileTotals) => void;
  private readonly frameFunctions: number;
  private readonly engineCalls: boolean;

  constructor(changed: (totals: ProfileTotals) => void, frameFunctions: number, engineCalls = false) {
    this.changed = changed;
    this.frameFunctions = frameFunctions;
    this.engineCalls = engineCalls;
  }

  connected(send: (message: string, data: readonly SentValue[]) => void): void {
    const aggregate = new ProfileAggregate(Date.now(), this.frameFunctions, this.engineCalls);
    this.aggregate = aggregate;
    send(PROFILER_SWITCH, profilerOnData(this.frameFunctions, this.engineCalls));
    this.changed(aggregate.snapshot());
  }

  message(received: DebuggerMessage, send: (message: string, data: readonly SentValue[]) => void): void {
    const aggregate = this.aggregate;
    if (aggregate === null) {
      return;
    }
    if ('message' in received && received.message === PROFILE_SENT) {
      send(PROFILE_RECEIVED, []);
    }
    aggregate.take(received, Date.now());
    if (
      'message' in received &&
      (received.message === 'servers:profile_frame' || received.message === 'servers:profile_total')
    ) {
      this.changed(aggregate.snapshot());
    }
  }

  totals(): ProfileTotals | null {
    return this.aggregate?.snapshot() ?? null;
  }
}
