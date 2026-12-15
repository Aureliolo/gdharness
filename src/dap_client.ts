import { createConnection, type Socket } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { answerJson, type ToolResponse } from './answer-json.js';
import { errorMessage, Refusal } from './errors.js';
import { FrameReader, frame, OversizedStreamError } from './framing.js';
import { EVALUATE_MS, evaluatesWithoutAnInstance } from './game-debugger.js';
import { numbering, PendingRequests } from './pending-requests.js';
import { portFromEnv } from './ports.js';
import { isRecord } from './records.js';

export const DEFAULT_DAP_PORT = 6006;

const DAP_REQUEST_TIMEOUT_MS = 10_000;

/**
 * The dump comes from the stopped game over the editor's debugger, a round trip through two processes.
 * Generous, since too short answers "no variables" about a frame that has them.
 */
const SCOPES_TIMEOUT_MS = 20_000;

/** The wait before saying so, not a limit on the step: a step over a line runs everything the line calls. */
const STEP_LANDS_WITHIN_MS = 10_000;

/**
 * Short, because the adapter answers nothing while the dump is in flight, and a full request timeout would
 * spend the whole budget learning that once.
 */
const VARIABLES_POLL_TIMEOUT_MS = 2_000;

/**
 * Godot's adapter names a file with forward slashes on Windows, and this side with backslashes. Kept as
 * two files, the editor's own lines were dropped from the list the adapter takes as the whole file.
 * Windows compares paths without case as well.
 */
function fileKey(path: string): string {
  return process.platform === 'win32' ? path.replaceAll('\\', '/').toLowerCase() : path;
}

export function withoutBreakpoint(
  held: readonly HeldBreakpoint[],
  scriptPath: string,
  line: number,
): HeldBreakpoint[] | null {
  const key = fileKey(scriptPath);
  const holds = (one: HeldBreakpoint): boolean => fileKey(one.scriptPath) === key && one.lines.includes(line);
  if (!held.some(holds)) {
    return null;
  }
  return held.flatMap((one) => {
    if (!holds(one)) {
      return [one];
    }
    const lines = one.lines.filter((other) => other !== line);
    return lines.length > 0 ? [{ scriptPath: one.scriptPath, lines }] : [];
  });
}

class ReadRefusal extends Refusal {}

/**
 * A request is ended by the socket it went out on, so an earlier socket's late close cannot end one on its
 * successor.
 */
interface Connection {
  readonly socket: Socket;
  readonly reader: FrameReader;
  readonly requests: PendingRequests<number, DAPBody>;
}

interface DAPMessage {
  seq: number;
  type: 'request' | 'response' | 'event';
  command?: string;
  arguments?: unknown;
  request_seq?: number;
  success?: boolean;
  message?: string;
  body?: Record<string, unknown>;
  event?: string;
}

type DAPBody = Record<string, unknown>;

type DAPArrayItem = Record<string, unknown>;

type ReceivedMessage = Omit<DAPMessage, 'seq' | 'arguments'>;

/** Each field is taken only when it has the type the protocol gives it. */
function receivedMessageOf(value: unknown): ReceivedMessage | null {
  if (!isRecord(value)) {
    return null;
  }
  const { type, command, request_seq: requestSeq, success, message, body, event } = value;
  if (type !== 'request' && type !== 'response' && type !== 'event') {
    return null;
  }
  return {
    type,
    ...(typeof command === 'string' ? { command } : {}),
    ...(typeof requestSeq === 'number' ? { request_seq: requestSeq } : {}),
    ...(typeof success === 'boolean' ? { success } : {}),
    ...(typeof message === 'string' ? { message } : {}),
    ...(isRecord(body) ? { body } : {}),
    ...(typeof event === 'string' ? { event } : {}),
  };
}

/**
 * Godot puts the engine's own sentence for an error it broke on in `text`. It is the only place a script
 * error appears, since the adapter prints none.
 */
export interface StoppedAt {
  readonly reason: string;
  readonly description: string;
  readonly text: string;
}

/** Drops the compiler's own locals, such as `@counter_pos`, which no source names. */
function sourceNamed(variables: DAPArrayItem[] | null): DAPArrayItem[] | null {
  return (
    variables?.filter((variable) => {
      const named = variable['name'];
      return typeof named !== 'string' || !named.startsWith('@');
    }) ?? null
  );
}

export interface HeldBreakpoint {
  readonly scriptPath: string;
  readonly lines: readonly number[];
}

interface RefusedBreakpoint {
  readonly scriptPath: string;
  readonly reason: string;
}

function said(body: DAPBody | undefined, field: string): string {
  const value = body?.[field];
  return typeof value === 'string' ? value : '';
}

interface ToolArgs {
  scriptPath?: unknown;
  line?: unknown;
  frameId?: unknown;
  expression?: unknown;
}

// Refused rather than answered empty: no scopes is what a frame with nothing in it says, and a frame that
// is not there has not been read.
function frameToRead(frames: DAPArrayItem[], frameId: number | undefined): DAPArrayItem {
  const stackFrame = frameId === undefined ? frames[0] : frames.find((each) => each['id'] === frameId);
  if (stackFrame !== undefined) {
    return stackFrame;
  }
  throw new ReadRefusal(
    frames.length === 0
      ? 'The adapter gave no stack, so there is no frame to read variables from'
      : `The stack the adapter gives now has no frame ${String(frameId)}. Its frames are ${frames.map((each) => String(each['id'])).join(', ')}. Read the stack again for the frames the game is at now`,
  );
}

export class GodotDAPClient {
  private socket: Socket | null = null;
  private connected = false;
  readonly port: number;
  /** The engine the editor runs, which decides whether a static function's frame can be evaluated in. */
  engineVersion: string | null = null;
  private readonly host: string;
  private readonly nextSeq = numbering();
  private requests = new PendingRequests<number, DAPBody>();
  private dialling: Promise<void> | null = null;
  private outputBuffer: string[] = [];
  private onOutput: ((line: string) => void) | null = null;
  private readonly maxOutputLines = 1000;
  private outputDropped = 0;
  private outputTaken = 0;
  private initialized = false;
  private attached = false;
  private lastThreadId = 1;
  /**
   * Without it every stack question answers an empty array, whether nothing is running, the game runs freely
   * or the stack is empty.
   */
  private halt: StoppedAt | null = null;
  private holdKnown = false;
  private stops = 0;
  private unreadable: { stop: number; why: string } | null = null;
  private readonly breakpoints = new Map<string, Set<number>>();
  private readonly spelled = new Map<string, string>();
  /**
   * The adapter takes a file's whole list and removes what is not in it, so what is sent is the union with
   * this side's lines.
   * Learned per connection: the next one is told again.
   */
  private readonly inEditor = new Map<string, Set<number>>();
  private onBreakpointsChanged: ((held: HeldBreakpoint[]) => void) | null = null;
  private onRemovedNotHeld: ((scriptPath: string, line: number) => void) | null = null;

  readonly scopesPatienceMs: number;
  readonly stepPatienceMs: number;
  readonly evaluatePatienceMs: number;

  constructor(
    port = portFromEnv('GDHARNESS_DAP_PORT', DEFAULT_DAP_PORT),
    host = '127.0.0.1',
    patience: { scopesMs?: number; stepMs?: number; evaluateMs?: number } = {},
  ) {
    this.port = port;
    this.host = host;
    this.scopesPatienceMs = patience.scopesMs ?? SCOPES_TIMEOUT_MS;
    this.stepPatienceMs = patience.stepMs ?? STEP_LANDS_WITHIN_MS;
    this.evaluatePatienceMs = patience.evaluateMs ?? EVALUATE_MS;
  }

  async connect(): Promise<void> {
    if (this.connected) {
      return;
    }

    if (this.dialling === null) {
      const dialling = this.dial().finally(() => {
        if (this.dialling === dialling) {
          this.dialling = null;
        }
      });
      this.dialling = dialling;
    }
    await this.dialling;
  }

  private dial(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const socket = createConnection({ host: this.host, port: this.port });
      this.socket = socket;
      const connection: Connection = {
        socket,
        reader: new FrameReader(),
        requests: new PendingRequests<number, DAPBody>(),
      };

      const connectTimeout = setTimeout(() => {
        socket.destroy();
        this.socket = null;
        reject(
          new Error(
            `Could not connect to Godot DAP server at ${this.host}:${this.port}. ` +
              'Make sure Godot is running with debug/DAP enabled.',
          ),
        );
      }, 3000);

      const handleConnect = (): void => {
        clearTimeout(connectTimeout);
        // The dial's error handler would otherwise clear the held socket on a later error.
        socket.off('error', handleError);
        this.connected = true;
        this.requests = connection.requests;

        socket.on('data', (chunk: Buffer) => {
          this.receiveChunk(connection, chunk);
        });

        socket.on('error', (error: Error) => {
          // A socket that errored is destroyed and its close comes later. A request between must dial anew.
          if (this.socket === socket) {
            this.forgetConnection();
          }
          connection.requests.drop(new Error(`DAP connection error: ${error.message}`));
        });

        socket.on('close', () => {
          if (this.socket === socket) {
            this.forgetConnection();
          }
          connection.requests.drop(new Error('DAP connection closed'));
        });

        resolve();
      };

      const handleError = (error: Error): void => {
        clearTimeout(connectTimeout);
        this.socket = null;
        reject(
          new Error(`Could not connect to Godot DAP server at ${this.host}:${this.port}: ${error.message}`),
        );
      };

      // A socket [abandon] destroys before it connects sees no error, only its close.
      const handleLetGo = (): void => {
        clearTimeout(connectTimeout);
        reject(new Error('The DAP connection was let go before it opened'));
      };

      socket.once('connect', handleConnect);
      socket.once('error', handleError);
      socket.once('close', handleLetGo);
    });
  }

  private receiveChunk(connection: Connection, chunk: Buffer): void {
    const frames = this.framesOf(connection, chunk);
    if (frames === null) {
      return;
    }
    for (const received of frames) {
      if (received.kind === 'malformed') {
        console.error(
          `[GodotDAP] Discarding a ${received.byteLength} byte message that is not JSON: ${received.reason}`,
        );
        continue;
      }
      const message = receivedMessageOf(received.value);
      if (message === null) {
        console.error('[GodotDAP] Discarding a message that is not a request, a response or an event');
        continue;
      }
      this.handleMessage(connection, message);
    }
  }

  private framesOf(connection: Connection, chunk: Buffer): ReturnType<FrameReader['push']> | null {
    try {
      return connection.reader.push(chunk);
    } catch (error) {
      if (error instanceof OversizedStreamError) {
        this.failOversizedStream(connection, error.message);
        return null;
      }
      throw error;
    }
  }

  /**
   * Godot stops the game it plays on `disconnect` and ignores `terminateDebuggee: false`, so an
   * editor-played run would die on every server shutdown. Closing the transport is all this side needs.
   */
  async abandon(): Promise<void> {
    const socket = this.socket;
    if (!socket) {
      this.forgetConnection();
      return;
    }

    // Let go before the wait, so a call made during it dials its own connection.
    const opening = !this.connected;
    this.forgetConnection();
    this.dialling = null;
    if (opening) {
      socket.destroy();
      return;
    }
    await new Promise<void>((resolve) => {
      const forced = setTimeout(() => {
        if (!socket.destroyed) {
          socket.destroy();
        }
        resolve();
      }, 500);
      socket.once('close', () => {
        clearTimeout(forced);
        resolve();
      });
      socket.end();
    });
  }

  /**
   * The adapter repeats nothing to the next connection, so a stop heard here is not one its replacement has
   * heard.
   */
  private forgetConnection(): void {
    this.socket = null;
    this.connected = false;
    this.initialized = false;
    this.attached = false;
    this.halt = null;
    this.holdKnown = false;
    this.inEditor.clear();
  }

  private async ensureConnected(): Promise<void> {
    if (!this.connected) {
      await this.connect();
    }
  }

  private async sendRequest(
    command: string,
    args?: Record<string, unknown>,
    timeoutMs = DAP_REQUEST_TIMEOUT_MS,
  ): Promise<DAPBody> {
    await this.ensureConnected();

    const { socket, requests } = this;
    if (!socket) {
      throw new Refusal('DAP socket is not available');
    }

    const requestSeq = this.nextSeq();
    const request: DAPMessage = {
      seq: requestSeq,
      type: 'request',
      command,
      arguments: args,
    };

    const payload = frame(request);

    const reply = requests.wait(requestSeq, timeoutMs, () => new Error(`DAP request timed out: ${command}`));
    socket.write(payload, (error?: Error | null) => {
      if (error) {
        requests.fail(requestSeq, new Error(`Failed to send DAP request '${command}': ${error.message}`));
      }
    });
    return await reply;
  }

  private handleMessage(connection: Connection, message: ReceivedMessage): void {
    const { requests } = connection;
    if (message.type === 'response') {
      const requestSeq = message.request_seq;
      if (typeof requestSeq !== 'number') {
        return;
      }

      const settled = message.success
        ? requests.answer(requestSeq, message.body ?? {})
        : requests.fail(
            requestSeq,
            new Error(
              typeof message.message === 'string'
                ? message.message
                : `DAP request failed: ${message.command ?? 'unknown command'}`,
            ),
          );
      if (!settled) {
        console.error(`[GodotDAP] Discarding an answer to request ${requestSeq}, which nothing waits for`);
      }
    } else if (message.type === 'event') {
      this.handleEvent(message, this.socket === connection.socket);
    }
  }

  private handleEvent(event: ReceivedMessage, held: boolean): void {
    switch (event.event ?? '') {
      case 'output':
        this.handleOutputEvent(event);
        return;
      case 'stopped':
        // A connection let go of can still speak during its close, and the one dialled next was never told of that
        // stop.
        if (held) {
          this.handleStoppedEvent(event);
        }
        return;
      case 'continued':
        // Sent to every connection when the game is let go, whoever let it go (measured on 4.7.2). Otherwise a
        // session answers held about a running game.
        this.halt = null;
        this.holdKnown = true;
        return;
      case 'breakpoint':
        this.handleBreakpointEvent(event);
        return;
      case 'terminated':
      case 'exited':
        this.attached = false;
        this.halt = null;
        break;
      default:
        break;
    }
  }

  private handleOutputEvent(event: ReceivedMessage): void {
    const body = event.body;
    const outputText = typeof body?.['output'] === 'string' ? body['output'] : '';

    if (outputText.length > 0) {
      const lines = outputText.split(/\r?\n/).filter((line: string) => line.length > 0);
      this.outputBuffer.push(...lines);
      // Handed on as it arrives as well as buffered: the buffer is pulled, so a file written from it cannot be
      // tailed.
      this.passOutputOn(lines);
    }

    if (this.outputBuffer.length > this.maxOutputLines) {
      this.outputDropped += this.outputBuffer.length - this.maxOutputLines;
      this.outputBuffer = this.outputBuffer.slice(this.outputBuffer.length - this.maxOutputLines);
    }
  }

  private passOutputOn(lines: readonly string[]): void {
    if (this.onOutput === null) {
      return;
    }
    for (const line of lines) {
      try {
        this.onOutput(line);
      } catch {
        // A sink that throws is the caller's problem and must not cost the buffer its line.
      }
    }
  }

  private handleStoppedEvent(event: ReceivedMessage): void {
    const body = event.body;
    const threadId = body?.['threadId'];
    if (typeof threadId === 'number') {
      this.lastThreadId = threadId;
    }
    this.halt = {
      reason: said(body, 'reason'),
      description: said(body, 'description'),
      text: said(body, 'text'),
    };
    this.holdKnown = true;
    this.stops += 1;
  }

  // A breakpoint toggled by anybody: the gutter, another client, or this side's request echoed back.
  // What somebody else removes is not held here, since keeping it would put back what the user clicked off.
  private handleBreakpointEvent(event: ReceivedMessage): void {
    const body = event.body;
    const breakpoint = body?.['breakpoint'];
    const source = isRecord(breakpoint) ? breakpoint['source'] : undefined;
    const path = isRecord(source) ? source['path'] : undefined;
    const line = isRecord(breakpoint) ? breakpoint['line'] : undefined;
    if (typeof path !== 'string' || typeof line !== 'number') {
      return;
    }
    const key = fileKey(path);
    if (!this.spelled.has(key)) {
      this.spelled.set(key, path);
    }
    if (said(body, 'reason') === 'removed') {
      this.forgetBreakpointHeld(key, line, path);
      return;
    }
    const known = this.inEditor.get(key) ?? new Set<number>();
    known.add(line);
    this.inEditor.set(key, known);
  }

  private forgetBreakpointHeld(key: string, line: number, path: string): void {
    this.inEditor.get(key)?.delete(line);
    const held = this.breakpoints.get(key);
    if (held?.delete(line) !== true) {
      this.onRemovedNotHeld?.(path, line);
      return;
    }
    if (held.size === 0) {
      this.breakpoints.delete(key);
    }
    this.onBreakpointsChanged?.(this.breakpointsHeld());
  }

  async initialize(): Promise<DAPBody> {
    await this.ensureConnected();

    if (this.initialized) {
      return {};
    }

    const response = await this.sendRequest('initialize', {
      adapterID: 'godot',
      clientID: 'gdharness',
      clientName: 'gdharness',
      locale: 'en',
      linesStartAt1: true,
      columnsStartAt1: true,
      pathFormat: 'path',
      supportsVariableType: true,
      supportsRunInTerminalRequest: false,
      supportsProgressReporting: false,
      supportsInvalidatedEvent: false,
      supportsMemoryReferences: false,
    });

    this.initialized = true;
    return response;
  }

  async attach(): Promise<void> {
    await this.ensureConnected();

    if (this.attached) {
      return;
    }

    await this.initialize();
    await this.sendRequest('attach', {});
    await this.sendRequest('configurationDone', {});
    this.attached = true;
    // A connection open when the game stopped was told, and that names the stop: asking would replace an
    // exception with "held when this session attached".
    if (!this.holdKnown) {
      await this.learnWhetherHeld();
    }
  }

  /**
   * The `stopped` event goes only to clients connected at the halt, so a later session asks through the stack.
   * Once the told client has gone, as after a reconnect, the adapter answers no frames while the game is still
   * held. So no frames is "cannot tell", left unknown rather than null, for a caller that can ask the runtime.
   */
  private async learnWhetherHeld(): Promise<void> {
    try {
      const threads = await this.sendRequest('threads');
      const listed = threads['threads'];
      const top: unknown = Array.isArray(listed) ? listed[0] : undefined;
      const first = isRecord(top) ? top['id'] : undefined;
      if (typeof first !== 'number') {
        return;
      }
      this.lastThreadId = first;
      const response = await this.sendRequest('stackTrace', { threadId: first, startFrame: 0, levels: 1 });
      // A game reaching its breakpoint between question and answer puts frames in the answer and the reason in an
      // event, which is the one to keep (seen on macOS).
      if (this.holdKnown) {
        return;
      }
      const frames = response['stackFrames'];
      if (Array.isArray(frames) && frames.length > 0) {
        this.halt = {
          reason: 'attached',
          description:
            'held when this session attached, and the stop that held it was reported to an earlier one',
          text: '',
        };
        this.holdKnown = true;
      }
    } catch {
      // The adapter declining to answer is no reason to undo an attach.
    }
  }

  /**
   * True once told by a `stopped` event, let go by this session, or frames found on attach. False for a
   * connection opened after a stop the adapter will not repeat to it, where `whereItStopped()` answering
   * null is no answer.
   */
  holdIsKnown(): boolean {
    return this.holdKnown;
  }

  /**
   * Unless the adapter has spoken since the question was put: a stop reported while the ping was in flight is
   * newer than the answer.
   */
  learnedRunning(): void {
    if (this.holdKnown) {
      return;
    }
    this.halt = null;
    this.holdKnown = true;
  }

  /**
   * Set once and left, because it reads the caller's current state: a sink that must be re-pointed gets left
   * on the run before.
   */
  setOutputSink(sink: (line: string) => void): void {
    this.onOutput = sink;
  }

  getOutput(clear = false): string[] {
    const lines = [...this.outputBuffer];
    if (clear) {
      this.outputTaken += lines.length;
      this.outputBuffer = [];
    }
    return lines;
  }

  /**
   * The buffer is the adapter's last lines and a draining read empties it, so a count of what it holds would
   * read as the whole console.
   */
  outputSoFar(): { lines: number; output: string[]; notShown?: number; note?: string } {
    const output = this.getOutput(false);
    const notShown = this.outputDropped + this.outputTaken;
    if (notShown === 0) {
      return { lines: output.length, output };
    }
    const where = [
      this.outputDropped > 0
        ? `${this.outputDropped} fell out of this buffer, which keeps the last ${this.maxOutputLines}`
        : '',
      this.outputTaken > 0 ? `${this.outputTaken} were moved into the run's log by an earlier read` : '',
    ].filter((part) => part !== '');
    return {
      lines: output.length,
      output,
      notShown,
      note: `${notShown} earlier ${notShown === 1 ? 'line is' : 'lines are'} not in this answer: ${where.join(', and ')}. editor_output reads what the server kept of the run's console.`,
    };
  }

  /**
   * Set on the adapter rather than a session, so no game has to run: attach refuses when nothing is playing,
   * and a breakpoint must exist before the game starts.
   */
  async setBreakpoint(filePath: string, line: number): Promise<DAPBody> {
    const wanted = new Set([...(this.breakpoints.get(fileKey(filePath)) ?? []), line]);
    return await this.sendBreakpoints(filePath, wanted);
  }

  /**
   * The editor's own breakpoint on that line goes too: asking for a line to be clear is asking about the
   * line, not its provenance.
   */
  async removeBreakpoint(filePath: string, line: number): Promise<DAPBody> {
    const wanted = new Set(this.breakpoints.get(fileKey(filePath)));
    wanted.delete(line);
    return await this.sendBreakpoints(filePath, wanted, line);
  }

  /**
   * The adapter takes a file's whole list, so it is this side's lines and the editor's, less the one removed.
   * Held only once the adapter took it.
   */
  private async sendBreakpoints(
    filePath: string,
    mine: ReadonlySet<number>,
    clearing?: number,
  ): Promise<DAPBody> {
    await this.ensureConnected();
    await this.initialize();
    const key = fileKey(filePath);
    this.spelled.set(key, filePath);
    const lines = new Set([...mine, ...(this.inEditor.get(key) ?? [])]);
    if (clearing !== undefined) {
      lines.delete(clearing);
    }
    const sorted = Array.from(lines).toSorted((a, b) => a - b);
    const answer = await this.sendRequest('setBreakpoints', {
      source: { path: filePath },
      breakpoints: sorted.map((breakpointLine) => ({ line: breakpointLine })),
    });
    if (mine.size === 0) {
      this.breakpoints.delete(key);
    } else {
      this.breakpoints.set(key, new Set(mine));
    }
    // The adapter echoes each toggle back as an event, and a read between the answer and the echo should not
    // say otherwise.
    if (lines.size === 0) {
      this.inEditor.delete(key);
    } else {
      this.inEditor.set(key, lines);
    }
    return answer;
  }

  setBreakpointsSink(sink: (held: HeldBreakpoint[]) => void): void {
    this.onBreakpointsChanged = sink;
  }

  setRemovedNotHeldSink(sink: (scriptPath: string, line: number) => void): void {
    this.onRemovedNotHeld = sink;
  }

  breakpointsInEditor(): HeldBreakpoint[] {
    const theirs: HeldBreakpoint[] = [];
    for (const [key, lines] of this.inEditor) {
      const mine = this.breakpoints.get(key);
      const rest = Array.from(lines)
        .filter((line) => !mine?.has(line))
        .toSorted((a, b) => a - b);
      if (rest.length > 0) {
        theirs.push({ scriptPath: this.spelled.get(key) ?? key, lines: rest });
      }
    }
    return theirs;
  }

  /**
   * Measured on 4.7.2: a breakpoint set through the adapter stops the next play and not the one after, until
   * set again. The answer says what was sent and what the adapter would not take, since a file the project no
   * longer has should not stop a play.
   */
  async reapplyBreakpoints(): Promise<{ applied: HeldBreakpoint[]; refused: RefusedBreakpoint[] }> {
    const applied: HeldBreakpoint[] = [];
    const refused: RefusedBreakpoint[] = [];
    for (const [key, lines] of Array.from(this.breakpoints)) {
      const filePath = this.spelled.get(key) ?? key;
      try {
        await this.sendBreakpoints(filePath, lines);
        applied.push({ scriptPath: filePath, lines: Array.from(lines).toSorted((a, b) => a - b) });
      } catch (error) {
        this.breakpoints.delete(key);
        refused.push({
          scriptPath: filePath,
          reason: errorMessage(error),
        });
      }
    }
    if (refused.length > 0) {
      this.onBreakpointsChanged?.(this.breakpointsHeld());
    }
    return { applied, refused };
  }

  breakpointsHeld(): HeldBreakpoint[] {
    return Array.from(this.breakpoints, ([key, lines]) => ({
      scriptPath: this.spelled.get(key) ?? key,
      lines: Array.from(lines).toSorted((a, b) => a - b),
    }));
  }

  /** For a server with no editor connected: the editor that connects later is sent the set as it is then. */
  forgetBreakpoint(scriptPath: string, line: number): boolean {
    const key = fileKey(scriptPath);
    const lines = this.breakpoints.get(key);
    if (lines === undefined) {
      return false;
    }
    const held = lines.delete(line);
    if (lines.size === 0) {
      this.breakpoints.delete(key);
      this.spelled.delete(key);
    }
    return held;
  }

  /** Sent before the next play, and a server that has just started has no play to send them for yet. */
  holdBreakpoints(held: readonly HeldBreakpoint[]): void {
    for (const { scriptPath, lines } of held) {
      const key = fileKey(scriptPath);
      const fileBreakpoints = this.breakpoints.get(key) ?? new Set<number>();
      for (const line of lines) {
        fileBreakpoints.add(line);
      }
      if (fileBreakpoints.size > 0) {
        this.breakpoints.set(key, fileBreakpoints);
        this.spelled.set(key, scriptPath);
      }
    }
  }

  async continue(threadId?: number): Promise<void> {
    await this.attach();
    const resolvedThreadId = await this.resolveThreadId(threadId);
    await this.sendRequest('continue', { threadId: resolvedThreadId });
    // Let go by this session, which is the one way it knows the game runs without being told.
    this.halt = null;
    this.holdKnown = true;
  }

  /**
   * The adapter answers at once and the step happens after, so the wait is for the stop the step causes,
   * counted from before the request. There is no stepOut: Godot's adapter implements req_next and req_stepIn
   * only, so the request would wait out its timeout.
   */
  async step(command: 'next' | 'stepIn'): Promise<boolean> {
    await this.attach();
    const resolvedThreadId = await this.resolveThreadId();
    const before = this.stops;
    await this.sendRequest(command, { threadId: resolvedThreadId });
    const deadline = Date.now() + this.stepPatienceMs;
    while (this.stops === before && this.connected && Date.now() < deadline) {
      await delay(50);
    }
    return this.stops !== before;
  }

  async getStackTrace(threadId?: number): Promise<DAPArrayItem[]> {
    await this.attach();
    const resolvedThreadId = await this.resolveThreadId(threadId);
    const response = await this.sendRequest('stackTrace', {
      threadId: resolvedThreadId,
      startFrame: 0,
      levels: 100,
    });

    const stackFrames = response['stackFrames'];
    return Array.isArray(stackFrames) ? stackFrames.filter(isRecord) : [];
  }

  /**
   * `req_variables` refuses a reference not yet given its values with the same "unknown" as any failure, and
   * answers nothing while the dump is in flight.
   * Both mean "not yet", so both are waited out.
   */
  private async variablesWhenReady(
    variablesReference: number,
    deadline: number,
  ): Promise<DAPArrayItem[] | null> {
    while (Date.now() < deadline) {
      const variables = await this.askForVariables(variablesReference);
      if (variables !== null) {
        return variables;
      }
      await delay(200);
    }
    return null;
  }

  private async askForVariables(variablesReference: number): Promise<DAPArrayItem[] | null> {
    try {
      const answered = (
        await this.sendRequest('variables', { variablesReference }, VARIABLES_POLL_TIMEOUT_MS)
      )['variables'];
      return Array.isArray(answered) ? answered.filter(isRecord) : null;
    } catch {
      return null;
    }
  }

  /**
   * `req_scopes` also asks: its first call starts the dump with an empty list, and partway it answers
   * "unknown". Asking again restarts the very dump
   * the values wait on, so the scopes are asked for until they arrive and then only the values are polled.
   */
  async getScopes(frameId?: number): Promise<{ name: string; variables: DAPArrayItem[] | null }[]> {
    this.refuseUnreadable();
    await this.attach();
    const frames = await this.getStackTrace();
    const stackFrame = frameToRead(frames, frameId);

    const deadline = Date.now() + this.scopesPatienceMs;
    const scopes = await this.scopesWhenReady(stackFrame['id'], deadline);
    if (scopes.length === 0) {
      throw new ReadRefusal(
        `The scopes of frame ${String(stackFrame['id'])} did not arrive from the game within ${this.scopesPatienceMs / 1000}s. They come from the game through the editor, so a busy machine can take longer: ask again`,
      );
    }

    const named: { name: string; variables: DAPArrayItem[] | null }[] = [];
    for (const scope of scopes) {
      const reference = scope['variablesReference'];
      named.push({
        name: typeof scope['name'] === 'string' ? scope['name'] : 'scope',
        variables:
          typeof reference === 'number'
            ? sourceNamed(await this.variablesWhenReady(reference, deadline))
            : [],
      });
    }
    return named;
  }

  private async scopesWhenReady(frameId: unknown, deadline: number): Promise<DAPArrayItem[]> {
    while (Date.now() < deadline) {
      try {
        const answered = (await this.sendRequest('scopes', { frameId }))['scopes'];
        const listed = Array.isArray(answered) ? answered.filter(isRecord) : [];
        if (listed.length > 0) {
          return listed;
        }
      } catch {
        // "unknown" is what a half-filled frame answers. Asking again is the whole fix.
      }
      await delay(200);
    }
    return [];
  }

  /**
   * The adapter holds an evaluate until the game replies or its own timeout passes. The value is given once,
   * and a request arriving after sends the expression to the game again. So each request is waited on for
   * the whole patience and asked again only after a timeout.
   */
  async evaluate(
    expression: string,
    frameId?: number,
  ): Promise<{ frame: number; value: string; type?: string }> {
    const scopes = await this.getScopes(frameId);
    const frames = await this.getStackTrace();
    const frameNumber = frameId ?? (typeof frames[0]?.['id'] === 'number' ? frames[0]['id'] : 0);
    // Before 4.8 the game evaluates on the frame's instance and, in a frame with none, leaves its debug loop
    // instead of answering. A frame with an instance lists it as self.
    const members = scopes.find((scope) => scope.name === 'Members');
    if (
      !evaluatesWithoutAnInstance(this.engineVersion) &&
      members?.variables?.some((variable) => variable['name'] === 'self') !== true
    ) {
      throw new ReadRefusal(
        `Frame ${frameNumber} has no instance of its script to evaluate on, as a static function called on its class has none, and this engine (${this.engineVersion ?? 'version not known'}) lets the game go on rather than answer one there, so it was not asked. Godot 4.8 or newer answers it. Evaluate in a frame below it, or read this one's locals with debug_state variables`,
      );
    }
    const deadline = Date.now() + this.evaluatePatienceMs;
    while (Date.now() < deadline) {
      try {
        const answered = await this.sendRequest(
          'evaluate',
          { expression, frameId: frameNumber, context: 'watch' },
          Math.max(1, deadline - Date.now()),
        );
        const value = answered['result'];
        if (typeof value === 'string') {
          const type = answered['type'];
          return { frame: frameNumber, value, ...(typeof type === 'string' ? { type } : {}) };
        }
      } catch {
        // The adapter's own timeout: the game's reply has not reached it yet.
      }
      await delay(200);
    }
    throw new ReadRefusal(
      `What ${expression} comes to did not arrive from the game within ${this.evaluatePatienceMs / 1000}s. It comes from the game through the editor, and the first expression a game evaluates loads the script of every global class in the project first, static initialisers included, so one of those may still be running: ask again`,
    );
  }

  /**
   * After an evaluate loads a global class that does not parse, the engine answers variables with none and
   * the game goes on, while the adapter keeps the stack it was sent, which still reads true.
   */
  markUnreadable(why: string): void {
    this.unreadable = { stop: this.stops, why };
  }

  private refuseUnreadable(): void {
    if (this.unreadable !== null && this.unreadable.stop === this.stops && this.halt !== null) {
      throw new ReadRefusal(this.unreadable.why);
    }
  }

  isConnected(): boolean {
    return this.connected;
  }

  /**
   * A connection is to one accepted process for as long as it lasts, so what was learned about the far end
   * holds until this changes.
   */
  connection(): object | null {
    return this.connected ? this.socket : null;
  }

  isStopped(): boolean {
    return this.halt !== null;
  }

  whereItStopped(): StoppedAt | null {
    return this.halt;
  }

  private async resolveThreadId(threadId?: number): Promise<number> {
    if (typeof threadId === 'number' && threadId > 0) {
      this.lastThreadId = threadId;
      return threadId;
    }

    if (this.lastThreadId > 0) {
      return this.lastThreadId;
    }

    try {
      const response = await this.sendRequest('threads');
      const threads = response['threads'];
      const first: unknown = Array.isArray(threads) ? threads[0] : undefined;
      if (isRecord(first)) {
        const id = first['id'];
        if (typeof id === 'number' && id > 0) {
          this.lastThreadId = id;
          return id;
        }
      }
    } catch {
      // No thread list: fall back to the default thread id.
    }

    return 1;
  }

  /**
   * A stream this far out of step cannot be recovered, and waiting for a body that never comes looks like an
   * idle adapter.
   */
  private failOversizedStream(connection: Connection, detail: string): void {
    if (this.socket === connection.socket) {
      this.forgetConnection();
    }
    connection.socket.destroy();

    connection.requests.drop(new Error(`Godot DAP ${detail}. The connection was dropped.`));
  }
}

type DAPToolHandler = (client: GodotDAPClient, args: ToolArgs, toolName: string) => Promise<ToolResponse>;

function textResponse(text: string): ToolResponse {
  return { content: [{ type: 'text', text }] };
}

function frameIdOf(args: ToolArgs): number | undefined {
  return typeof args.frameId === 'number' ? args.frameId : undefined;
}

function breakpointTarget(args: ToolArgs, toolName: string): { scriptPath: string; line: number } {
  if (typeof args.scriptPath !== 'string' || typeof args.line !== 'number') {
    throw new Refusal(`${toolName} requires { scriptPath: string, line: number }`);
  }
  return { scriptPath: args.scriptPath, line: args.line };
}

async function stepAnswer(client: GodotDAPClient, toolName: string): Promise<ToolResponse> {
  const heldAgain = await client.step(toolName === 'dap_step_into' ? 'stepIn' : 'next');
  const answer = heldAgain
    ? { stepped: true, heldAgain, stack: await client.getStackTrace() }
    : {
        stepped: true,
        heldAgain,
        note: `The game had not stopped again ${client.stepPatienceMs / 1000}s after the step: the step is still running, it went on without stopping anywhere, or the game was not held when it was asked. debug_state stack answers once it stops.`,
      };
  return textResponse(answerJson(answer));
}

async function variablesAnswer(client: GodotDAPClient, args: ToolArgs): Promise<ToolResponse> {
  const scopes = await client.getScopes(frameIdOf(args));
  const missing = scopes.filter((scope) => scope.variables === null).map((scope) => scope.name);
  const answer =
    missing.length === 0
      ? { scopes }
      : {
          scopes,
          valuesMissing: missing,
          note: `The values of ${missing.join(', ')} did not arrive from the game within ${client.scopesPatienceMs / 1000}s, so they are unknown rather than empty. Ask again.`,
        };
  return textResponse(answerJson(answer));
}

async function evaluateAnswer(client: GodotDAPClient, args: ToolArgs): Promise<ToolResponse> {
  const expression = typeof args.expression === 'string' ? args.expression : '';
  const evaluated = await client.evaluate(expression, frameIdOf(args));
  // The engine says why an expression failed in an error the adapter never passes on, so a failure and a null
  // value answer alike.
  const nil = evaluated.type === 'Nil' || evaluated.value === 'null' || evaluated.value === '<null>';
  return textResponse(
    answerJson({
      frame: evaluated.frame,
      expression,
      value: evaluated.value,
      ...(evaluated.type === undefined ? {} : { type: evaluated.type }),
      ...(nil
        ? {
            note: "null is also what an expression comes to when it does not parse or fails as it runs. For a game the editor plays, why reaches only the editor's Debugger panel, so this cannot say which it was.",
          }
        : {}),
    }),
  );
}

const DAP_TOOL_HANDLERS = new Map<string, DAPToolHandler>([
  // JSON like every other answer, so a caller with a parser needs no regex.
  [
    'dap_get_output',
    (client) => Promise.resolve(textResponse(JSON.stringify(client.outputSoFar(), null, 2))),
  ],
  [
    'dap_set_breakpoint',
    async (client, args, toolName) => {
      const target = breakpointTarget(args, toolName);
      return textResponse(answerJson(await client.setBreakpoint(target.scriptPath, target.line)));
    },
  ],
  [
    'dap_remove_breakpoint',
    async (client, args, toolName) => {
      const target = breakpointTarget(args, toolName);
      return textResponse(answerJson(await client.removeBreakpoint(target.scriptPath, target.line)));
    },
  ],
  // JSON, with the stack after the step: where the game is now decides the next call.
  [
    'dap_continue',
    async (client) => {
      await client.continue();
      return textResponse(JSON.stringify({ continued: true }, null, 2));
    },
  ],
  ['dap_step_over', (client, _args, toolName) => stepAnswer(client, toolName)],
  ['dap_step_into', (client, _args, toolName) => stepAnswer(client, toolName)],
  ['dap_get_stack_trace', async (client) => textResponse(answerJson(await client.getStackTrace()))],
  ['dap_get_variables', (client, args) => variablesAnswer(client, args)],
  ['dap_evaluate', (client, args) => evaluateAnswer(client, args)],
]);

// A breakpoint is set with no game running, so a refusal is about the editor or the file, and never cured
// by starting a game.
function refusalCure(error: unknown, toolName: string): string {
  if (error instanceof ReadRefusal) {
    return '';
  }
  if (toolName === 'dap_set_breakpoint' || toolName === 'dap_remove_breakpoint') {
    return 'Breakpoints need the editor open, not a running game: editor_status says whether one is connected, and the path is the script as the project spells it.';
  }
  return 'The debug tools answer for a game the editor is playing: start one with editor_run.';
}

export async function handleDAPTool(
  client: GodotDAPClient,
  toolName: string,
  args: unknown,
): Promise<ToolResponse> {
  const safeArgs: ToolArgs = args && typeof args === 'object' ? args : {};

  try {
    const handler = DAP_TOOL_HANDLERS.get(toolName);
    if (handler === undefined) {
      // Not a refusal: the caller never names a DAP tool, this server does.
      throw new Error(`Unknown DAP tool: ${toolName}`);
    }
    return await handler(client, safeArgs, toolName);
  } catch (error) {
    const message = errorMessage(error);
    const cure = refusalCure(error, toolName);
    return {
      // Marked as the failure it is, so a caller does not read a sentence about what went wrong as the answer.
      isError: true,
      content: [
        { type: 'text', text: `DAP tool '${toolName}' failed: ${message}.${cure === '' ? '' : ` ${cure}`}` },
      ],
    };
  }
}
