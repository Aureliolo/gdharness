/**
 * The debugger of a game this server started itself, held by the game's keeper. The game is started with
 * `--remote-debug` pointed here and this speaks the engine's debugger protocol (remote_debugger.cpp). It lives
 * in the keeper because the game dials once, at startup, and the keeper lives exactly as long as the game.
 * A thread held at a break reads only commands addressed to it, so commands to a held game go to that thread.
 */

import { readFileSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { join } from 'node:path';
import { ALREADY_HELD, RAISED_FROM, type RaisedBy } from './game-log.js';
import {
  containerTypeOf,
  type DebuggerMessage,
  DebuggerStream,
  framedCommand,
  type GodotValue,
  MAIN_THREAD,
  type SentValue,
  TYPE_NAMES,
} from './godot-variant.js';
import { countSnapshot, SNAPSHOT_SLICE_BYTES, SPAWNING_START } from './object-snapshot.js';
import { isRecord } from './records.js';
import { shippedAddonsDirectory } from './setup.js';
import { Turns } from './turns.js';

interface DebugFrame {
  readonly id: number;
  readonly name: string;
  readonly line: number;
  readonly script: string;
}

interface DebugVariable {
  readonly name: string;
  readonly value: string;
  readonly type: string;
}

interface DebugScope {
  readonly name: 'Locals' | 'Members' | 'Globals';
  readonly variables: readonly DebugVariable[];
}

/**
 * Each request the debugger takes, with each field's type. The wire check reads it as a value and
 * `DebugRequest` as a type, so the two cannot disagree.
 */
export const DEBUG_REQUESTS = {
  breakpoint: { script: 'string', line: 'number', set: 'boolean' },
  pause: {},
  resume: { how: ['continue', 'next', 'step', 'out'] },
  stack: {},
  variables: { frame: 'number' },
  evaluate: { frame: 'number', expression: 'string' },
  output: {},
  snapshot: {},
} as const;

type FieldValue<Field> = Field extends 'string'
  ? string
  : Field extends 'number'
    ? number
    : Field extends 'boolean'
      ? boolean
      : Field extends readonly (infer One)[]
        ? One
        : never;

export type DebugRequest = {
  [Op in keyof typeof DEBUG_REQUESTS]: { readonly op: Op } & {
    readonly [Field in keyof (typeof DEBUG_REQUESTS)[Op]]: FieldValue<(typeof DEBUG_REQUESTS)[Op][Field]>;
  };
}[keyof typeof DEBUG_REQUESTS];

function isDebugOp(op: unknown): op is keyof typeof DEBUG_REQUESTS {
  return typeof op === 'string' && Object.hasOwn(DEBUG_REQUESTS, op);
}

function isFieldOf(field: string | readonly string[], value: unknown): boolean {
  return typeof field === 'string'
    ? typeof value === field
    : typeof value === 'string' && field.includes(value);
}

function isDebugRequest(request: Readonly<Record<string, unknown>>): request is DebugRequest {
  const { op } = request;
  if (!isDebugOp(op)) {
    return false;
  }
  const fields: Readonly<Record<string, string | readonly string[]>> = DEBUG_REQUESTS[op];
  return Object.entries(fields).every(([name, field]) => isFieldOf(field, request[name]));
}

export function debugRequestOf(asked: unknown): DebugRequest | null {
  if (!isRecord(asked) || !isDebugOp(asked['op'])) {
    return null;
  }
  const fields: Readonly<Record<string, string | readonly string[]>> = DEBUG_REQUESTS[asked['op']];
  const request: Record<string, unknown> = { op: asked['op'] };
  for (const name of Object.keys(fields)) {
    request[name] = asked[name];
  }
  return isDebugRequest(request) ? request : null;
}

/** An answer as it crosses the keeper's channel: a refusal says why under `refused`. */
export type DebugAnswer = Readonly<Record<string, unknown>>;

type ObserverSend = (message: string, data: readonly SentValue[], thread?: number) => void;

export interface DebugObserver {
  connected(send: ObserverSend): void;
  message(received: DebuggerMessage, send: ObserverSend): void;
}

/**
 * The engine takes a pause between frames, and in script only every 2048 lines, so a loop sleeping between
 * lines gets there slowly: a one-millisecond sleeper took over five seconds on a macOS runner.
 */
export const PAUSE_MS = 30_000;
const PAUSE_TRIES = 3;
export const STEP_MS = 10_000;
/** Counted in frames rather than time: stepping a frame a line at a time took under a second here and over five on a macOS runner. */
const ADDON_FRAMES = 5;
/** Nothing the addon runs outside its _process comes near this, since it has no other per-frame code. */
const ADDON_LINES = 200;
export const RUNTIME_ADDON = 'res://addons/gdharness_runtime/';
const RUNTIME_AUTOLOAD = `${RUNTIME_ADDON}runtime_autoload.gd`;
let frameEnd: number | null = null;

/** A caller with a deadline is bound by the time alone, so only one without is bound by counts. */
function spentAddonBudget(
  left: { frames: number; lines: number },
  kind: 'frames' | 'lines',
  until: number | undefined,
): 'frames' | 'lines' | 'time' | null {
  if (until !== undefined && Date.now() >= until) {
    return 'time';
  }
  if (until === undefined && left[kind] === 0) {
    return kind;
  }
  left[kind] -= 1;
  return null;
}

function topIsTheAddon(frames: readonly DebugFrame[]): boolean {
  return frames[0]?.script.startsWith(RUNTIME_ADDON) ?? false;
}

/** Read off the shipped copy, since a game is started only on this release's addon. */
function frameEndLine(): number {
  if (frameEnd === null) {
    const lines = readFileSync(
      join(shippedAddonsDirectory(), 'gdharness_runtime', 'runtime_autoload.gd'),
      'utf8',
    ).split('\n');
    const declared = lines.findIndex((line) => line.startsWith('func _notification('));
    if (declared === -1) {
      throw new Error(`The shipped ${RUNTIME_AUTOLOAD} declares no _notification.`);
    }
    frameEnd = declared + 2;
  }
  return frameEnd;
}
export const READ_MS = 5000;
/**
 * The first expression loads every global class's script, static initialisers included: 9.5 s for 681
 * classes, where every later one took a tenth of a second.
 */
export const EVALUATE_MS = 60_000;

/** Godot 4.8 evaluates in a static function's frame. An engine whose version is not known is asked as 4.7 is. */
export function evaluatesWithoutAnInstance(version: string | null): boolean {
  const parts = /^(\d+)\.(\d+)/u.exec(version ?? '');
  return parts !== null && (Number(parts[1]) > 4 || (Number(parts[1]) === 4 && Number(parts[2]) >= 8));
}
const SNAPSHOT_PREPARE_MS = 20_000;
/**
 * The main thread reads snapshot messages in its loop and its own break and never drops them, while a
 * worker drops unread ones as it leaves its break.
 */
const SNAPSHOT_THREAD = MAIN_THREAD;
const SNAPSHOT_SLICE_MS = 10_000;
/** Frames the game sent before it read the prepare can still be unread as the prepare goes out, and arrive together. */
const FRAMES_COUNT_AFTER_MS = 1500;
/** A game prepares a snapshot on its main loop, so it sends no frame while it does. */
const FRAMES_PAST_A_PREPARE = 3;
/**
 * The engine turns the profiler on as its debugger starts, and its tick at the end of each main loop pass
 * sends a frame once 1000 ms have passed, so the first pass sends one (remote_debugger.cpp, main.cpp).
 */
const FIRST_FRAME_WITHIN_MS = 3000;
const NO_SNAPSHOT = `The game answered a question asked after the snapshot request and not the request, so its engine has no snapshot. Only an engine built with debug features has it, as the editor and the debug export templates are.`;
const NO_SNAPSHOT_NOR_FRAME = `${NO_SNAPSHOT} It sent no frame in the ${SNAPSHOT_PREPARE_MS / 1000} s after that answer either, which a game still preparing a snapshot that large does too.`;
const NO_SNAPSHOT_UNFRAMED = `${NO_SNAPSHOT} It has sent no performance frame since its debugger connected either, so a snapshot still being prepared cannot be told apart from a missing one.`;
const PROFILER_ON = 'EngineDebugger.profiler_enable("performance", true) in the game';
const FRAMES_AGAIN = `${PROFILER_ON} sends its performance frames again, then debug_objects snapshot asks again`;
const FRAMES_MAYBE = `debug_objects snapshot asks again, after ${PROFILER_ON} if it turned its performance profiler off`;
const MAIN_STOPPED =
  "The game's main thread stopped at a breakpoint as it was asked for the snapshot, and a held main thread finishes no snapshot until it goes on.";
const RESUME_THEN_ASK =
  'debug_control resume lets the held thread go, then debug_objects snapshot asks again';
const NO_DEBUG_FEATURES = `The game answered neither the snapshot request nor the inspection asked after it within ${SNAPSHOT_PREPARE_MS / 1000} s, while its frames went on, which is what an engine without debug features does, as a release template is.`;
const SNAPSHOT_STALLED = `The game answered no object snapshot within ${SNAPSHOT_PREPARE_MS / 1000} s, and the frames a running game sends each second stopped meanwhile, so it was busy.`;
const ASK_AGAIN = 'debug_objects snapshot asks again, which the game answers once its frames go on';
const DEBUG_ENGINE =
  'editor_run start with godot naming an editor build or a debug export template runs a game that has the snapshot';
const START_AGAIN = SPAWNING_START;
const REPLIES: ReadonlySet<string> = new Set([
  'debug_enter',
  'debug_exit',
  'stack_dump',
  'stack_frame_vars',
  'stack_frame_var',
  'evaluation_return',
  'scene:inspect_object',
]);
/** Above what a frame of a few thousand globals sends. */
const INBOX_KEPT = 10_000;
const OUTPUT_KEPT = 1000;

const SCOPES: readonly DebugScope['name'][] = ['Locals', 'Members', 'Globals'];

const ELEMENTS_SHOWN = 20;

// A type guard, because Array.isArray does not narrow a union holding a readonly array.
function isList(value: GodotValue): value is readonly GodotValue[] {
  return Array.isArray(value);
}

/** A float as GDScript prints one: a whole one with `.0`, so it is not read as an int. */
function shownFloat(float: number): string {
  if (Number.isNaN(float)) {
    return 'nan';
  }
  if (!Number.isFinite(float)) {
    return float > 0 ? 'inf' : '-inf';
  }
  if (Object.is(float, -0)) {
    return '-0.0';
  }
  const text = String(float);
  // Past 1e21 the text is already in exponent form, which `.0` would spoil.
  return Number.isInteger(float) && !text.includes('e') ? `${text}.0` : text;
}

/**
 * Inside an array or dictionary, text is quoted as the engine prints it (`"a"`, `&"a"`, `^"a/b"`), since bare,
 * the key `"4"` read as the key `4`.
 */
export function shownValue(value: GodotValue, typeHint = '', inside = false): string {
  if (value === null) {
    return 'null';
  }
  if (typeof value === 'string') {
    return inside ? JSON.stringify(value) : value;
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  if (isList(value)) {
    return shownList(value, inside);
  }
  if (value.kind === 'dictionary' && 'entries' in value) {
    return shownDictionary(value.entries);
  }
  if (!('values' in value)) {
    return value.kind;
  }
  return shownParts(value, typeHint, inside);
}

function shownList(value: readonly GodotValue[], inside: boolean): string {
  const shown = value.slice(0, ELEMENTS_SHOWN).map((each) => shownValue(each, '', true));
  const more = value.length - shown.length;
  const text = `[${shown.join(', ')}${more > 0 ? `, and ${more} more` : ''}]`;
  // Inside another container a packed array reads like any list unless it says what it is.
  const packed = inside ? containerTypeOf(value) : undefined;
  return packed?.startsWith('Packed') === true ? `${packed}(${text})` : text;
}

function shownDictionary(entries: readonly (readonly [GodotValue, GodotValue])[]): string {
  const shown = entries
    .slice(0, ELEMENTS_SHOWN)
    .map(([key, each]) => `${shownValue(key, '', true)}: ${shownValue(each, '', true)}`);
  const more = entries.length - shown.length;
  return `{${shown.join(', ')}${more > 0 ? `, and ${more} more` : ''}}`;
}

function shownParts(
  value: { readonly kind: string; readonly values: readonly (number | string)[] },
  typeHint: string,
  inside: boolean,
): string {
  const [first] = value.values;
  switch (value.kind) {
    case 'Object':
      return `<${typeHint === '' ? 'Object' : typeHint}#${String(first)}>`;
    case 'float':
      return shownFloat(Number(first));
    case 'int':
      return String(first);
    case 'StringName':
      return inside ? `&${JSON.stringify(String(first))}` : String(first);
    case 'NodePath':
      return inside ? `^${JSON.stringify(String(first))}` : String(first);
    default:
      return `${value.kind}(${value.values.join(', ')})`;
  }
}

function typeNamed(
  type: GodotValue | undefined,
  hint: GodotValue | undefined,
  value: GodotValue = null,
): string {
  if (typeof hint === 'string' && hint !== '') {
    return hint;
  }
  return (
    containerTypeOf(value) ?? (typeof type === 'number' ? (TYPE_NAMES[type] ?? String(type)) : 'Variant')
  );
}

interface ScopeBuilder {
  readonly name: DebugScope['name'];
  readonly variables: DebugVariable[];
}

function addFrameValue(scopes: readonly ScopeBuilder[], data: readonly GodotValue[]): void {
  const [name, scope, type, value, hint] = data;
  const named = typeof name === 'string' ? name : shownValue(name ?? null);
  // The compiler's own locals, such as the position a for loop keeps as @counter_pos, which no
  // source names and no expression can read.
  if (named.startsWith('@')) {
    return;
  }
  scopes[typeof scope === 'number' ? scope : 0]?.variables.push({
    name: named,
    value: shownValue(value ?? null, typeof hint === 'string' ? hint : ''),
    type: typeNamed(type, hint, value),
  });
}

export function framesOf(data: readonly GodotValue[]): DebugFrame[] {
  const frames: DebugFrame[] = [];
  for (let at = 1; at + 2 < data.length; at += 3) {
    const [script, line, name] = [data[at], data[at + 1], data[at + 2]];
    if (typeof script !== 'string' || typeof line !== 'number' || typeof name !== 'string') {
      break;
    }
    frames.push({ id: frames.length, name, line, script });
  }
  return frames;
}

interface Held {
  readonly thread: number;
  readonly canContinue: boolean;
  /** The error that stopped it, or `Breakpoint`, or empty for a stop that was asked for. */
  readonly reason: string;
  readonly hasStack: boolean;
}

interface Waiter {
  readonly wanted: (received: DebuggerMessage) => boolean;
  readonly resolve: (received: DebuggerMessage | null) => void;
  readonly hearsBreaks: boolean;
}

export class GameDebugger {
  private connection: Socket | null = null;
  private held: Held | null = null;
  private ended = false;
  private readonly waiters: Waiter[] = [];
  private readonly inbox: DebuggerMessage[] = [];
  private readonly onClosed: (() => void)[] = [];
  private readonly output: string[] = [];
  private outputDropped = 0;
  private snapshotsAsked = 0;
  private connectedAt = 0;
  private framed = false;
  /** A thread answers inspections in order with nothing that names which, so the count says whose answer is whose. */
  private readonly inspections = new Map<number, { sent: number; answered: number }>();
  private readonly expressionErrors: string[] = [];
  /** The call an expression is evaluated for, so what it raises is that call's: the held game runs nothing meanwhile. */
  private evaluating: RaisedBy | null = null;
  private readonly loadedScripts = new Set<string>();
  /** Why the held stack reads untrue, from an evaluate that loaded a global class that does not parse, until the game stops again. */
  private unreadable: string | null = null;
  private readonly raised: (by: RaisedBy, text: string, file: string) => void;
  private readonly engineVersion: string | null;
  private readonly queue = new Turns();
  private readonly server: Server;
  readonly port: number;
  private readonly breakpoints: readonly string[];
  private readonly breakpointLines: Set<string>;
  private readonly observers: readonly DebugObserver[];

  private constructor(
    server: Server,
    port: number,
    breakpoints: readonly string[],
    observers: readonly DebugObserver[],
    raised: (by: RaisedBy, text: string, file: string) => void,
    engineVersion: string | null,
  ) {
    this.engineVersion = engineVersion;
    this.server = server;
    this.port = port;
    this.breakpoints = breakpoints;
    this.breakpointLines = new Set(breakpoints);
    this.observers = observers;
    this.raised = raised;
  }

  /** [param breakpoints] are set as the game starts, so a line in its first frame stops it. */
  static async open(
    breakpoints: readonly string[],
    observers: readonly DebugObserver[] = [],
    raised: (by: RaisedBy, text: string, file: string) => void = () => undefined,
    engineVersion: string | null = null,
  ): Promise<GameDebugger> {
    const server = createServer();
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        resolve();
      });
    });
    const address = server.address();
    if (address === null || typeof address === 'string') {
      server.close();
      throw new Error('the debugger has no port');
    }
    const peer = new GameDebugger(server, address.port, breakpoints, observers, raised, engineVersion);
    server.on('connection', (socket) => {
      peer.accept(socket);
    });
    return peer;
  }

  /** An error does not stop the game, so a bench that met one does not sit at it. */
  get engineArguments(): readonly string[] {
    // The engine splits the list at commas and a breakpoint at its last colon, and reads %20 as a space.
    const listed = this.breakpoints.map((one) => one.replaceAll(' ', '%20')).join(',');
    return [
      '--remote-debug',
      `tcp://127.0.0.1:${this.port}`,
      '--ignore-error-breaks',
      ...(listed === '' ? [] : ['--breakpoints', listed]),
    ];
  }

  private accept(socket: Socket): void {
    if (this.connection !== null) {
      socket.destroy();
      return;
    }
    this.connection = socket;
    this.connectedAt = Date.now();
    // Only the one game ever dials it, and it dials once.
    this.server.close();
    const send: ObserverSend = (message, data, thread) => {
      this.send(message, data, thread);
    };
    for (const observer of this.observers) {
      observer.connected(send);
    }
    const stream = new DebuggerStream();
    socket.on('data', (chunk: Buffer) => {
      let messages: DebuggerMessage[];
      try {
        messages = stream.push(chunk);
      } catch {
        socket.destroy();
        return;
      }
      for (const received of messages) {
        if ('message' in received) {
          this.take(received);
          for (const observer of this.observers) {
            observer.message(received, send);
          }
        }
      }
    });
    socket.on('error', () => undefined);
    socket.on('close', () => {
      this.ended = true;
      this.held = null;
      for (const waiter of this.waiters.splice(0)) {
        waiter.resolve(null);
      }
      for (const done of this.onClosed.splice(0)) {
        done();
      }
    });
  }

  /**
   * Settles once the connection has closed or after [param ms]. The process exit is reported before the
   * socket's last reads, so waiting on the exit alone loses the frames still on their way.
   */
  drained(ms: number): Promise<void> {
    if (this.connection === null || this.ended) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, ms);
      this.onClosed.push(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  private take(received: Extract<DebuggerMessage, { message: string }>): void {
    if (received.message === 'debug_enter') {
      const [canContinue, reason, hasStack] = received.data;
      this.held = {
        thread: received.thread,
        canContinue: canContinue === true,
        reason: typeof reason === 'string' ? reason : '',
        hasStack: hasStack === true,
      };
      this.unreadable = null;
    } else if (received.message === 'debug_exit') {
      if (this.held?.thread === received.thread) {
        this.held = null;
        this.unreadable = null;
      }
      this.leftItsBreak(received.thread);
    } else if (received.message === 'performance:profile_frame') {
      this.framed = true;
    } else if (received.message === 'output') {
      this.takeOutput(received.data);
    } else if (received.message === 'error') {
      this.takeError(received.data);
    } else if (received.message === 'scene:inspect_object') {
      const counted = this.inspections.get(received.thread) ?? { sent: 0, answered: 0 };
      counted.answered += 1;
      this.inspections.set(received.thread, counted);
    }
    this.deliver(received);
  }

  /** A break is first shown to every request that hears breaks and still reaches the one reading it, such as a pause beside a snapshot. */
  private deliver(received: Extract<DebuggerMessage, { message: string }>): void {
    const isBreak = received.message === 'debug_enter';
    if (isBreak) {
      for (const waiter of this.waiters.filter((one) => one.hearsBreaks)) {
        if (waiter.wanted(received)) {
          this.waiters.splice(this.waiters.indexOf(waiter), 1);
          waiter.resolve(received);
        }
      }
    }
    const at = this.waiters.findIndex(
      (waiter) => !(isBreak && waiter.hearsBreaks) && waiter.wanted(received),
    );
    if (at !== -1) {
      this.waiters.splice(at, 1)[0]?.resolve(received);
    } else if (REPLIES.has(received.message)) {
      // Kept for the request reading it: a frame's values arrive several to a read, and the request
      // asks for the next one only after the last has been handed to it.
      this.inbox.push(received);
      if (this.inbox.length > INBOX_KEPT) {
        this.inbox.shift();
      }
    }
  }

  private takeOutput(data: readonly GodotValue[]): void {
    const [strings] = data;
    if (!Array.isArray(strings)) {
      return;
    }
    for (const each of strings) {
      if (typeof each === 'string') {
        this.output.push(...each.split('\n'));
      }
    }
    const over = this.output.length - OUTPUT_KEPT;
    if (over > 0) {
      this.output.splice(0, over);
      this.outputDropped += over;
    }
  }

  private takeError(data: readonly GodotValue[]): void {
    // An expression that does not parse or fails as it runs comes back as null, and the engine
    // says why in an error raised from its Expression class, sent after the null.
    const [, , , , file, , , error, described] = data;
    const why = typeof described === 'string' && described !== '' ? described : error;
    if (this.evaluating !== null && typeof why === 'string' && typeof file === 'string') {
      this.raised(this.evaluating, why, file);
      if (file.startsWith('res://')) {
        this.loadedScripts.add(file);
      }
    }
    if (file === RAISED_FROM['debug_state evaluate'] && typeof why === 'string') {
      if (this.expressionErrors.length < 10) {
        this.expressionErrors.push(why);
      }
    } else if (file === RAISED_FROM['debug_control pause'] && why === ALREADY_HELD) {
      // A pause sent as the game stopped on a breakpoint reaches it held, and only a debugger
      // sends one, so the error is this one's.
      this.raised('debug_control pause', why, file);
    }
  }

  private forget(message: string): void {
    for (let at = this.inbox.length - 1; at >= 0; at -= 1) {
      const kept = this.inbox[at];
      if (kept !== undefined && 'message' in kept && kept.message === message) {
        this.inbox.splice(at, 1);
      }
    }
  }

  private send(message: string, data: readonly SentValue[], thread = MAIN_THREAD): void {
    this.connection?.write(framedCommand(message, data, thread));
  }

  /** With [param hearsBreaks], every break the game sends is shown to it first. */
  private next(
    wanted: (received: DebuggerMessage) => boolean,
    ms: number,
    hearsBreaks = false,
  ): Promise<DebuggerMessage | null> {
    const kept = this.inbox.findIndex(wanted);
    if (kept !== -1) {
      return Promise.resolve(this.inbox.splice(kept, 1)[0] ?? null);
    }
    if (this.ended) {
      return Promise.resolve(null);
    }
    return new Promise((resolve) => {
      const waiter: Waiter = {
        wanted,
        resolve: (received) => {
          clearTimeout(timer);
          resolve(received);
        },
        hearsBreaks,
      };
      const timer = setTimeout(() => {
        const at = this.waiters.indexOf(waiter);
        if (at !== -1) {
          this.waiters.splice(at, 1);
        }
        resolve(null);
      }, ms);
      this.waiters.push(waiter);
    });
  }

  private static named(message: string): (received: DebuggerMessage) => boolean {
    return (received) => 'message' in received && received.message === message;
  }

  ask(request: DebugRequest): Promise<DebugAnswer> {
    // A snapshot reads only replies carrying its own id, so one asked beside another, or beside a
    // stack read, waits for nothing but the game.
    if (request.op === 'snapshot') {
      return this.snapshot();
    }
    return this.queue.run(() => this.answer(request));
  }

  private async answer(request: Exclude<DebugRequest, { readonly op: 'snapshot' }>): Promise<DebugAnswer> {
    if (request.op === 'output') {
      return {
        output: [...this.output],
        ...(this.outputDropped > 0 ? { notShown: this.outputDropped } : {}),
      };
    }
    const unreachable = this.unreachableRefusal();
    if (unreachable !== null) {
      return unreachable;
    }
    switch (request.op) {
      case 'breakpoint':
        return await this.setBreakpoint(request);
      case 'pause':
        return await this.pause();
      case 'resume':
        return await this.resume(request.how);
      case 'stack':
        return await this.stackAnswer();
      case 'variables':
        return await this.variables(request.frame);
      case 'evaluate':
        return await this.evaluate(request.frame, request.expression);
      default:
        return { refused: `Nothing here answers ${JSON.stringify(request)}.` };
    }
  }

  /** Each request has an id of its own and the game answers every message with it, so two never share replies. */
  private async snapshot(): Promise<DebugAnswer> {
    const unreachable = this.unreachableRefusal();
    if (unreachable !== null) {
      return { ...unreachable, next: START_AGAIN };
    }
    this.snapshotsAsked += 1;
    const id = this.snapshotsAsked;
    const total = await this.prepare(id);
    if (typeof total !== 'number') {
      return total;
    }
    const bytes = new Uint8Array(total);
    for (let have = 0; have < total; ) {
      const slice = await this.slice(id, have);
      if (slice === undefined || !isList(slice) || slice.length === 0 || have + slice.length > total) {
        return {
          refused: `The game stopped sending its snapshot after ${have} of ${total} bytes${this.ended ? ', as it exited' : ''}.`,
          next: this.ended ? START_AGAIN : 'debug_objects snapshot asks for a fresh one',
        };
      }
      bytes.set(slice.map(Number), have);
      have += slice.length;
    }
    return { ...countSnapshot(bytes) };
  }

  /**
   * The game prepares inside the request's handler on its main loop. An answered inspection followed by a
   * performance frame with no size between shows an engine without snapshots. A main thread that stopped at a
   * breakpoint after the request may be inside the prepare, so it is told to go on first.
   */
  private async prepare(id: number): Promise<number | DebugAnswer> {
    const sent = Date.now();
    const inspection = this.inspectionSent(MAIN_THREAD);
    const seen = { frames: 0, inspected: false, stopped: false, listening: false };
    const answered = this.next(
      (received) => {
        if (!('message' in received)) {
          return false;
        }
        switch (received.message) {
          case 'performance:profile_frame':
            seen.frames += Date.now() - sent >= FRAMES_COUNT_AFTER_MS ? 1 : 0;
            return seen.inspected;
          case 'scene:inspect_object':
            seen.inspected ||= this.isInspectionAnswered(received.thread, MAIN_THREAD, inspection);
            return seen.inspected && (this.held?.thread === MAIN_THREAD || this.neverFramed());
          case 'debug_enter':
            seen.stopped ||= seen.listening && received.thread === MAIN_THREAD;
            return seen.stopped && seen.inspected;
          default:
            return received.message === 'snapshot:snapshot_prepared' && received.data[0] === id;
        }
      },
      SNAPSHOT_PREPARE_MS,
      true,
    );
    seen.listening = true;
    this.send('snapshot:request_prepare_snapshot', [id, 'gdharness'], SNAPSHOT_THREAD);
    this.send('scene:inspect_object', [0], SNAPSHOT_THREAD);
    const got = await answered;
    if (got !== null && 'message' in got) {
      return this.prepared(got, seen.stopped);
    }
    const gone = this.unreachableRefusal();
    if (gone !== null) {
      return { ...gone, next: START_AGAIN };
    }
    if (seen.inspected) {
      return { refused: NO_SNAPSHOT_NOR_FRAME, next: FRAMES_MAYBE };
    }
    if (seen.frames >= FRAMES_PAST_A_PREPARE) {
      return { refused: NO_DEBUG_FEATURES, next: DEBUG_ENGINE };
    }
    const worker = this.held !== null && this.held.thread !== MAIN_THREAD ? this.held.thread : null;
    return worker === null
      ? { refused: SNAPSHOT_STALLED, next: ASK_AGAIN }
      : {
          refused: `${SNAPSHOT_STALLED} Thread ${worker} is held at a breakpoint, and a main loop that waits on it stops too, while the main loop is what answers a snapshot.`,
          next: RESUME_THEN_ASK,
        };
  }

  private neverFramed(): boolean {
    return !this.framed && Date.now() - this.connectedAt > FIRST_FRAME_WITHIN_MS;
  }

  /** [param stopped] says whether the main thread stopped at a breakpoint after the request went out. */
  private prepared(
    got: Extract<DebuggerMessage, { message: string }>,
    stopped: boolean,
  ): number | DebugAnswer {
    const size = got.data[1];
    if (got.message === 'snapshot:snapshot_prepared' && typeof size === 'number') {
      return size;
    }
    const heldHere = this.held?.thread === MAIN_THREAD;
    if (stopped && heldHere) {
      return { refused: MAIN_STOPPED, next: RESUME_THEN_ASK };
    }
    return got.message === 'scene:inspect_object' && !heldHere
      ? { refused: NO_SNAPSHOT_UNFRAMED, next: FRAMES_AGAIN }
      : { refused: NO_SNAPSHOT, next: DEBUG_ENGINE };
  }

  private async slice(id: number, from: number): Promise<GodotValue | undefined> {
    const answered = this.next(
      (received) =>
        'message' in received && received.message === 'snapshot:snapshot_chunk' && received.data[0] === id,
      SNAPSHOT_SLICE_MS,
    );
    this.send('snapshot:request_snapshot_chunk', [id, from, from + SNAPSHOT_SLICE_BYTES], SNAPSHOT_THREAD);
    const got = await answered;
    return got !== null && 'message' in got ? got.data[1] : undefined;
  }

  /** A worker drops what it has not read as it leaves its break, so its unanswered inspections never will be. */
  private leftItsBreak(thread: number): void {
    const counted = this.inspections.get(thread);
    if (thread !== MAIN_THREAD && counted !== undefined) {
      counted.sent = counted.answered;
    }
  }

  private inspectionSent(thread: number): number {
    const counted = this.inspections.get(thread) ?? { sent: 0, answered: 0 };
    counted.sent += 1;
    this.inspections.set(thread, counted);
    return counted.sent;
  }

  /** A thread answers its own inspections in the order sent and threads do not wait on each other, so only the asked thread counts. */
  private isInspectionAnswered(from: number, thread: number, number: number): boolean {
    return from === thread && (this.inspections.get(thread)?.answered ?? 0) >= number;
  }

  private unreachableRefusal(): DebugAnswer | null {
    if (this.connection === null) {
      return {
        refused:
          'The game never connected to its debugger: it dials once as it starts, and a game that has not got that far, or that was started without a debugger, has none.',
      };
    }
    if (this.ended) {
      return { refused: 'The game has closed its debugger connection, which it does as it exits.' };
    }
    return null;
  }

  private async setBreakpoint(
    request: Extract<DebugRequest, { readonly op: 'breakpoint' }>,
  ): Promise<DebugAnswer> {
    if (request.set) {
      this.breakpointLines.add(`${request.script}:${String(request.line)}`);
    } else {
      this.breakpointLines.delete(`${request.script}:${String(request.line)}`);
    }
    this.send('breakpoint', [request.script, request.line, request.set], this.held?.thread ?? MAIN_THREAD);
    return { sent: true, taken: await this.taken() };
  }

  private async stackAnswer(): Promise<DebugAnswer> {
    if (this.held !== null && this.unreadable !== null) {
      return { refused: this.unreadable };
    }
    const frames = await this.stack();
    if (frames === null) {
      return this.notHeld('stack to read');
    }
    return {
      held: this.heldState(),
      stack: frames,
      ...(frames.length === 0
        ? {
            note: 'The game is held between frames, where no script runs, so there is no stack: debug_control step_over takes it to the next line of script it runs.',
          }
        : {}),
    };
  }

  private heldState(): Readonly<Record<string, unknown>> | null {
    if (this.held === null) {
      return null;
    }
    return {
      thread: this.held.thread,
      ...(this.held.reason === '' ? {} : { reason: this.held.reason }),
      ...(this.held.canContinue ? {} : { canContinue: false }),
    };
  }

  private notHeld(what: string): DebugAnswer {
    return {
      refused: `The game is running, not held, so it has no ${what}: debug_control pause stops it where it is, and a breakpoint stops it on its line.`,
    };
  }

  private async stack(): Promise<DebugFrame[] | null> {
    const held = this.held;
    if (held === null) {
      return null;
    }
    this.forget('stack_dump');
    this.send('get_stack_dump', [], held.thread);
    const dumped = await this.next(GameDebugger.named('stack_dump'), READ_MS);
    return dumped !== null && 'data' in dumped ? framesOf(dumped.data) : null;
  }

  /**
   * The engine takes the request between frames or every 2048 lines of script. A stop between frames holds
   * no script, so the game is then stepped to the next line of script.
   */
  private async pause(): Promise<DebugAnswer> {
    // A break sent to a game a breakpoint had just stopped makes the engine's debug loop log "Got
    // break when already broke!" and leave, so the game is let go with the request spent. A game
    // running a breakpoint's line again stops there anew, and one that does not is asked again.
    for (let tries = 0; this.held === null && tries < PAUSE_TRIES; tries += 1) {
      this.forget('debug_enter');
      this.send('break', []);
      const entered = await this.next(GameDebugger.named('debug_enter'), PAUSE_MS);
      if (entered === null) {
        return {
          paused: false,
          note: `The game has been asked to stop and had not within ${PAUSE_MS / 1000}s. It takes the request between frames, and in a script every 2048 lines it runs, so its main thread is in a loop that sleeps between few lines, or inside one long engine call or a native extension's own loop. The request stays with the game, which stops when it next reaches that point. debug_state stack reads where once it has.`,
        };
      }
    }
    const held = this.held;
    if (held === null) {
      return { refused: 'The game stopped and was let go again before its stack could be read.' };
    }
    if (!held.hasStack) {
      this.forget('debug_enter');
      // A step into, not over: over counts lines only at the depth it starts from, which outside any
      // script is none, and every function the game runs after it is a level below, so an idle game
      // let go that way ran on for good.
      this.send('step', [], held.thread);
      const again = await this.next(GameDebugger.named('debug_enter'), STEP_MS);
      if (again === null) {
        return {
          paused: false,
          note: `The game stopped between frames, where no script runs, so it was let go to stop at the next line of script it runs, and none ran within ${STEP_MS / 1000}s. It stops there when one does, and debug_state stack reads it then.`,
        };
      }
    }
    // The runtime addon is an autoload, so its _process runs first in every frame, and a pause taken
    // every 2048 lines falls wherever they do: an idle game stopped in gdharness's code, not its own.
    const past = await this.pastTheAddon();
    if (past === 'lost') {
      return {
        paused: false,
        note: `The game stopped in gdharness's runtime addon and was let go on to reach its own script, and did not stop again within ${STEP_MS / 1000}s. It stops at the next line of script it runs, and debug_state stack reads it then.`,
      };
    }
    this.stoppedBy('Paused');
    const stack = past.frames ?? [];
    return {
      paused: true,
      held: this.heldState(),
      stack,
      ...(past.gaveUp === 'frames'
        ? {
            note: `The game is held in gdharness's runtime addon, whose _process runs first in every frame: ${ADDON_FRAMES} frames went by without a line of the game's own script, so it runs none from frame to frame. A breakpoint in the game's script stops it there.`,
          }
        : past.gaveUp === 'lines'
          ? {
              note: `The game is held in gdharness's runtime addon, which ran ${ADDON_LINES} lines outside its _process without reaching a line of the game's own script. debug_control step_over goes on from here, and a breakpoint in the game's script stops it there.`,
            }
          : {}),
    };
  }

  /**
   * `lost` when the game did not stop again, `gaveUp` naming the budget that ran out. Let go to a breakpoint on
   * the autoload's _notification, then stepped once, since stepping the frame costs two round trips a line.
   */
  private async pastTheAddon(
    until?: number,
  ): Promise<
    { readonly frames: DebugFrame[] | null; readonly gaveUp?: 'frames' | 'lines' | 'time' } | 'lost'
  > {
    let frames = await this.stack();
    const left = { frames: ADDON_FRAMES, lines: ADDON_LINES };
    while (frames !== null && this.held !== null && topIsTheAddon(frames)) {
      const inProcess = frames.some(
        (frame) => frame.script === RUNTIME_AUTOLOAD && frame.name === '_process',
      );
      const kind = inProcess ? 'frames' : 'lines';
      const gaveUp = spentAddonBudget(left, kind, until);
      if (gaveUp !== null) {
        return { frames, gaveUp };
      }
      if (inProcess) {
        // Where it stops is looked at again: the frame end is stepped from, and a stop short of it,
        // on a breakpoint or an error in what the frame ran, is where the game is.
        const reached = await this.toTheFrameEnd();
        if (reached === 'lost') {
          return 'lost';
        }
        frames = reached;
        continue;
      }
      this.forget('debug_enter');
      this.send('step', [], this.held.thread);
      if ((await this.next(GameDebugger.named('debug_enter'), STEP_MS)) === null) {
        return 'lost';
      }
      frames = await this.stack();
    }
    return { frames };
  }

  private async toTheFrameEnd(): Promise<DebugFrame[] | null | 'lost'> {
    const held = this.held;
    if (held === null) {
      return null;
    }
    const line = frameEndLine();
    const theirs = this.breakpointLines.has(`${RUNTIME_AUTOLOAD}:${String(line)}`);
    if (!theirs) {
      this.send('breakpoint', [RUNTIME_AUTOLOAD, line, true], held.thread);
    }
    this.forget('debug_enter');
    this.send('continue', [], held.thread);
    const stopped = await this.next(GameDebugger.named('debug_enter'), STEP_MS);
    if (!theirs) {
      this.send('breakpoint', [RUNTIME_AUTOLOAD, line, false], this.held?.thread ?? MAIN_THREAD);
    }
    return stopped === null ? 'lost' : await this.stack();
  }

  /** The engine reports a stop after a step as `Breakpoint`, which read after a pause as a breakpoint the caller had removed. */
  private stoppedBy(cause: 'Paused' | 'Stepped'): void {
    if (this.held !== null) {
      this.held = { ...this.held, reason: cause };
    }
  }

  private async resume(how: 'continue' | 'next' | 'step' | 'out'): Promise<DebugAnswer> {
    const held = this.held;
    if (held === null) {
      return {
        refused:
          'The game is running, not held, so there is nothing to continue or step from: debug_control pause stops it, and a breakpoint stops it on its line.',
      };
    }
    if (how === 'continue') {
      return await this.continueFrom(held);
    }
    const out = how === 'out' && held.hasStack ? await this.outOfAnEngineCall(held.thread) : 'called';
    if (out === 'inside') {
      return await this.steppedInside();
    }
    const entered = out === 'called' ? await this.stepOnce(held, how) : out === 'stepped';
    if (!entered) {
      return {
        stepped: true,
        heldAgain: false,
        note: `The game had not stopped again ${STEP_MS / 1000}s after the step: the step is still running, as one out of a function that never returns does, or it went on without reaching another line. debug_state stack answers once it stops, and debug_control pause stops it wherever it is.`,
      };
    }
    // The step into a function's last line goes on into the addon's _process, the first thing every frame runs.
    // Taken on for as long as the step may wait, since the next script line can be a timer's second away.
    const past = await this.pastTheAddon(Date.now() + STEP_MS);
    if (past === 'lost') {
      return {
        stepped: true,
        heldAgain: false,
        note: `The step stopped in gdharness's runtime addon and was let go on to reach the game's own script, and did not stop again within ${STEP_MS / 1000}s. It stops at the next line of script the game runs, and debug_state stack reads it then.`,
      };
    }
    this.stoppedBy('Stepped');
    const stack = past.frames ?? [];
    const top = stack[0];
    // The engine names every stop Breakpoint, so a step that ran into one cannot be told from a step
    // that ended on its line. The line is what can be said.
    const onBreakpoint = top !== undefined && this.breakpointLines.has(`${top.script}:${String(top.line)}`);
    return {
      stepped: true,
      heldAgain: true,
      held: { ...this.heldState(), ...(onBreakpoint ? { onBreakpoint: true } : {}) },
      stack,
      ...(past.gaveUp === undefined
        ? {}
        : {
            note: `The step went on through gdharness's runtime addon, whose _process runs first in every frame, for ${STEP_MS / 1000}s without the game running a line of its own script, and is held in the addon. debug_control continue lets the game go, and a breakpoint in its script stops it there.`,
          }),
    };
  }

  private async continueFrom(held: Held): Promise<DebugAnswer> {
    this.forget('debug_exit');
    const exited = this.next(
      (received) =>
        'message' in received && received.message === 'debug_exit' && received.thread === held.thread,
      READ_MS,
    );
    this.send('continue', [], held.thread);
    return (await exited) === null
      ? { refused: `The game did not say it had gone on within ${READ_MS / 1000}s.` }
      : { continued: true };
  }

  private async steppedInside(): Promise<DebugAnswer> {
    this.stoppedBy('Stepped');
    return {
      stepped: true,
      heldAgain: true,
      held: this.heldState(),
      stack: (await this.stack()) ?? [],
      note: `The function the engine called was stepped through for ${STEP_MS / 1000}s without returning, so the step out stopped inside it. debug_control step_out goes on from here.`,
    };
  }

  private async stepOnce(held: Held, how: 'next' | 'step' | 'out'): Promise<boolean> {
    this.forget('debug_enter');
    // Over and out count lines only at the depth they start from, which held where no script runs
    // is none, so either would let the game run on for good. A step into stops at its next line.
    this.send(held.hasStack ? how : 'step', [], held.thread);
    return (await this.next(GameDebugger.named('debug_enter'), STEP_MS)) !== null;
  }

  /**
   * `called` when a script called the held function, else steps over until the stop is in another function or
   * call (`stepped`), `inside` when time ran out, `lost` when the game did not stop again. The engine's own
   * step out would let the game run on for good.
   */
  private async outOfAnEngineCall(thread: number): Promise<'called' | 'stepped' | 'inside' | 'lost'> {
    const frames = await this.stack();
    const start = frames?.[0];
    if (frames === null || start === undefined || frames.length > 1) {
      return 'called';
    }
    // Before 4.8 a static function has no instance to ask, and the engine lets the game go rather than
    // evaluate in it, so each call of one reads as the same call.
    const asked = evaluatesWithoutAnInstance(this.engineVersion) || (await this.frameHasInstance(0));
    // Where a global class does not parse, the first evaluate of a run leaves the stack unreadable
    // until the next stop, which the first step below is, and the engine keeps the script it could
    // not load, so no later one does.
    const began = asked ? await this.whichCall(thread) : null;
    const until = Date.now() + STEP_MS;
    for (;;) {
      const now = await this.stepOverLine(thread, until);
      if (now === 'lost') {
        return 'lost';
      }
      const [top] = now;
      if (now.length > 1 || top?.script !== start.script || top.name !== start.name) {
        return 'stepped';
      }
      if (asked && (await this.whichCall(thread)) !== began) {
        return 'stepped';
      }
      if (Date.now() >= until) {
        return 'inside';
      }
    }
  }

  private async stepOverLine(thread: number, until: number): Promise<DebugFrame[] | 'lost'> {
    this.forget('debug_enter');
    this.send('next', [], thread);
    if ((await this.next(GameDebugger.named('debug_enter'), Math.max(1, until - Date.now()))) === null) {
      return 'lost';
    }
    const now = await this.stack();
    return now?.[0] === undefined ? 'lost' : now;
  }

  private async frameHasInstance(frame: number): Promise<boolean> {
    const read = await this.variables(frame);
    const members = Array.isArray(read['scopes'])
      ? (read['scopes'] as readonly DebugScope[]).find((scope) => scope.name === 'Members')
      : undefined;
    return members?.variables.some((variable) => variable.name === 'self') === true;
  }

  private async whichCall(thread: number): Promise<string | null> {
    this.forget('evaluation_return');
    this.loadedScripts.clear();
    this.evaluating = 'debug_control step_out';
    try {
      this.send(
        'evaluate',
        ['[get_instance_id(), Engine.get_process_frames(), Engine.get_physics_frames()]', 0],
        thread,
      );
      const answered = await this.next(GameDebugger.named('evaluation_return'), EVALUATE_MS);
      await this.afterTheGlobalClasses();
      return answered !== null && 'data' in answered ? JSON.stringify(answered.data[3] ?? null) : null;
    } finally {
      this.evaluating = null;
    }
  }

  private async variables(frame: number): Promise<DebugAnswer> {
    const held = this.held;
    if (held === null) {
      return this.notHeld('frame whose variables could be read');
    }
    if (this.unreadable !== null) {
      return { refused: this.unreadable };
    }
    const frames = await this.stack();
    if (frames === null) {
      return { refused: `The game did not send its stack within ${READ_MS / 1000}s.` };
    }
    const missing = GameDebugger.noFrame(frames, frame);
    if (missing !== null) {
      return missing;
    }
    this.forget('stack_frame_vars');
    this.forget('stack_frame_var');
    this.send('get_stack_frame_vars', [frame], held.thread);
    const counted = await this.next(GameDebugger.named('stack_frame_vars'), READ_MS);
    const count = counted !== null && 'data' in counted ? counted.data[0] : undefined;
    if (typeof count !== 'number') {
      return { refused: `The game did not send the frame's values within ${READ_MS / 1000}s.` };
    }
    const scopes: ScopeBuilder[] = SCOPES.map((name) => ({ name, variables: [] }));
    for (let index = 0; index < count; index += 1) {
      const one = await this.next(GameDebugger.named('stack_frame_var'), READ_MS);
      if (one === null || !('data' in one)) {
        return {
          scopes,
          valuesMissing: count - index,
          note: `${count - index} of the frame's ${count} values did not arrive within ${READ_MS / 1000}s, so the scopes are not whole. Ask again.`,
        };
      }
      addFrameValue(scopes, one.data);
    }
    return { held: this.heldState(), frame, scopes };
  }

  /**
   * Worked out by the game with the frame's locals, globals, global classes and instance as self. An object comes
   * back as class and instance id only, so `wave.spawned` reads into one.
   */
  private async evaluate(frame: number, expression: string): Promise<DebugAnswer> {
    const held = this.held;
    if (held === null) {
      return this.notHeld('frame to work an expression out in');
    }
    if (this.unreadable !== null) {
      return { refused: this.unreadable };
    }
    // Before 4.8 the engine evaluates on the frame's instance, and in a frame with none, a static
    // function's, it leaves its debug loop instead of answering, which lets the game go on. A frame
    // with an instance lists it as self among its members, so that is asked first.
    if (!evaluatesWithoutAnInstance(this.engineVersion)) {
      const read = await this.variables(frame);
      if (!Array.isArray(read['scopes'])) {
        return read;
      }
      const members = (read['scopes'] as readonly DebugScope[]).find((scope) => scope.name === 'Members');
      if (members?.variables.some((variable) => variable.name === 'self') !== true) {
        return {
          refused: `Frame ${frame} has no instance of its script to evaluate on, as a static function called on its class has none, and this engine (${this.engineVersion ?? 'version not known'}) lets the game go on rather than answer one there, so it was not asked. Godot 4.8 or newer answers it. Evaluate in a frame below it, or read this one's locals with debug_state variables.`,
        };
      }
    }
    this.forget('evaluation_return');
    this.expressionErrors.length = 0;
    this.loadedScripts.clear();
    this.evaluating = 'debug_state evaluate';
    try {
      const answer = await this.evaluated(frame, expression, held.thread);
      const unparsed = await this.afterTheGlobalClasses();
      if (unparsed === null) {
        return answer;
      }
      const said = answer['note'];
      return { ...answer, note: typeof said === 'string' ? `${said} ${unparsed}` : unparsed };
    } finally {
      this.evaluating = null;
    }
  }

  /**
   * Read after every evaluate, which also takes in the errors it raised. An evaluate loads every global class,
   * and one that does not parse leaves the stack unreadable until the game next stops (remote_debugger.cpp).
   */
  private async afterTheGlobalClasses(): Promise<string | null> {
    const frames = await this.stack();
    if (frames?.length !== 1 || frames[0]?.script !== '') {
      return null;
    }
    const scripts = [...this.loadedScripts];
    const which =
      scripts.length === 0
        ? 'a global class whose script does not parse'
        : `${scripts.join(' and ')}, which ${scripts.length === 1 ? 'does' : 'do'} not parse`;
    this.unreadable = `An evaluate loads the script of every global class in the project first, and so loaded ${which}. Since then the engine reports that parse error as this held game's stack, with no variables in any frame, until the game next stops: debug_control step_over stops it at the next line, where the stack reads true again. script_diagnostics on the script gives its errors, and once it parses an evaluate leaves the stack alone.`;
    return this.unreadable;
  }

  private async evaluated(frame: number, expression: string, thread: number): Promise<DebugAnswer> {
    this.send('evaluate', [expression, frame], thread);
    const answered = await this.next(GameDebugger.named('evaluation_return'), EVALUATE_MS);
    if (answered === null || !('data' in answered)) {
      return {
        refused: `The game worked out nothing for ${expression} within ${EVALUATE_MS / 1000}s. The first expression a game evaluates loads the script of every global class in the project first, static initialisers included, so one of those may still be running. Ask again.`,
      };
    }
    const [, , type, value, hint] = answered.data;
    const answer = {
      held: this.heldState(),
      frame,
      expression,
      value: shownValue(value ?? null, typeof hint === 'string' ? hint : ''),
      type: typeNamed(type, hint, value),
    };
    if (value !== null && value !== undefined) {
      return answer;
    }
    // The held game sends the errors it raised on its next pass, before it answers anything asked
    // after them, so one answered question means every error the expression raised is in.
    if (!(await this.taken())) {
      return {
        ...answer,
        note: 'null is also what an expression comes to when it does not parse or fails as it runs, and the game did not answer the question asked after it to say whether this one failed. editor_output has any error it printed.',
      };
    }
    const why = this.expressionErrors.join(' ');
    return why === '' ? answer : { ...answer, failed: why };
  }

  /**
   * A running game reads its debugger when it next polls and answers nothing for a breakpoint, so a call sent
   * at once ran past the line. An inspection of no object is answered, after everything sent before it.
   */
  private async taken(): Promise<boolean> {
    this.forget('scene:inspect_object');
    const thread = this.held?.thread ?? MAIN_THREAD;
    const inspection = this.inspectionSent(thread);
    this.send('scene:inspect_object', [0], thread);
    const answered = await this.next(
      (received) =>
        'message' in received &&
        received.message === 'scene:inspect_object' &&
        this.isInspectionAnswered(received.thread, thread, inspection),
      READ_MS,
    );
    return answered !== null;
  }

  private static noFrame(frames: readonly DebugFrame[], frame: number): DebugAnswer | null {
    if (frames.some((each) => each.id === frame)) {
      return null;
    }
    return {
      refused:
        frames.length === 0
          ? 'The game is held where no script runs, so it has no frames: debug_control step_over takes it to the next line of script.'
          : `The stack has no frame ${frame}. Its frames are ${frames.map((each) => each.id).join(', ')}.`,
    };
  }

  close(): void {
    this.connection?.destroy();
    this.server.close();
  }
}
