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

const SCOPES_TIMEOUT_MS = 20_000;

const STEP_LANDS_WITHIN_MS = 10_000;

const VARIABLES_POLL_TIMEOUT_MS = 2_000;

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

export interface StoppedAt {
  readonly reason: string;
  readonly description: string;
  readonly text: string;
}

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
  private halt: StoppedAt | null = null;
  private holdKnown = false;
  private stops = 0;
  private unreadable: { stop: number; why: string } | null = null;
  private readonly breakpoints = new Map<string, Set<number>>();
  private readonly spelled = new Map<string, string>();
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
        socket.off('error', handleError);
        this.connected = true;
        this.requests = connection.requests;

        socket.on('data', (chunk: Buffer) => {
          this.receiveChunk(connection, chunk);
        });

        socket.on('error', (error: Error) => {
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

  /** Godot stops the game on `disconnect` and ignores `terminateDebuggee: false`, so closing the transport is all that is done. */
  async abandon(): Promise<void> {
    const socket = this.socket;
    if (!socket) {
      this.forgetConnection();
      return;
    }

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
        if (held) {
          this.handleStoppedEvent(event);
        }
        return;
      case 'continued':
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
        // A throwing sink must not cost the buffer its line.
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
    if (!this.holdKnown) {
      await this.learnWhetherHeld();
    }
  }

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
      // Keep the attach.
    }
  }

  holdIsKnown(): boolean {
    return this.holdKnown;
  }

  learnedRunning(): void {
    if (this.holdKnown) {
      return;
    }
    this.halt = null;
    this.holdKnown = true;
  }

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

  async setBreakpoint(filePath: string, line: number): Promise<DAPBody> {
    const wanted = new Set([...(this.breakpoints.get(fileKey(filePath)) ?? []), line]);
    return await this.sendBreakpoints(filePath, wanted);
  }

  async removeBreakpoint(filePath: string, line: number): Promise<DAPBody> {
    const wanted = new Set(this.breakpoints.get(fileKey(filePath)));
    wanted.delete(line);
    return await this.sendBreakpoints(filePath, wanted, line);
  }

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
    this.halt = null;
    this.holdKnown = true;
  }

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
        // Half-filled frame: ask again.
      }
      await delay(200);
    }
    return [];
  }

  async evaluate(
    expression: string,
    frameId?: number,
  ): Promise<{ frame: number; value: string; type?: string }> {
    const scopes = await this.getScopes(frameId);
    const frames = await this.getStackTrace();
    const frameNumber = frameId ?? (typeof frames[0]?.['id'] === 'number' ? frames[0]['id'] : 0);
    // Before 4.8 the game evaluates on the frame's instance and, in a frame with none, leaves its debug loop
    // instead of answering.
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
        // Adapter timeout: the game has not replied yet.
      }
      await delay(200);
    }
    throw new ReadRefusal(
      `What ${expression} comes to did not arrive from the game within ${this.evaluatePatienceMs / 1000}s. It comes from the game through the editor, and the first expression a game evaluates loads the script of every global class in the project first, static initialisers included, so one of those may still be running: ask again`,
    );
  }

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
      // Keep the attach.
    }

    return 1;
  }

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
      throw new Error(`Unknown DAP tool: ${toolName}`);
    }
    return await handler(client, safeArgs, toolName);
  } catch (error) {
    const message = errorMessage(error);
    const cure = refusalCure(error, toolName);
    return {
      isError: true,
      content: [
        { type: 'text', text: `DAP tool '${toolName}' failed: ${message}.${cure === '' ? '' : ` ${cure}`}` },
      ],
    };
  }
}
