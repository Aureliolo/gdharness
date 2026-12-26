import { setTimeout as delay } from 'node:timers/promises';
import { DapBreakpoints } from './dap-breakpoints.js';
import { DEFAULT_DAP_PORT, type ReceivedMessage, said } from './dap-wire.js';
import { EVALUATE_MS, evaluatesWithoutAnInstance } from './debug-requests.js';
import { Refusal } from './errors.js';
import { portFromEnv } from './ports.js';
import { isRecord } from './records.js';

const SCOPES_TIMEOUT_MS = 20_000;

const STEP_LANDS_WITHIN_MS = 10_000;

const VARIABLES_POLL_TIMEOUT_MS = 2_000;

export class ReadRefusal extends Refusal {}

type DAPArrayItem = Record<string, unknown>;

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

export class GodotDAPClient extends DapBreakpoints {
  engineVersion: string | null = null;
  private outputBuffer: string[] = [];
  private onOutput: ((line: string) => void) | null = null;
  private readonly maxOutputLines = 1000;
  private outputDropped = 0;
  private outputTaken = 0;
  private attached = false;
  private lastThreadId = 1;
  private halt: StoppedAt | null = null;
  private holdKnown = false;
  private stops = 0;
  private unreadable: { stop: number; why: string } | null = null;

  readonly scopesPatienceMs: number;
  readonly stepPatienceMs: number;
  readonly evaluatePatienceMs: number;

  constructor(
    port = portFromEnv('GDHARNESS_DAP_PORT', DEFAULT_DAP_PORT),
    host = '127.0.0.1',
    patience: { scopesMs?: number; stepMs?: number; evaluateMs?: number } = {},
  ) {
    super(port, host);
    this.scopesPatienceMs = patience.scopesMs ?? SCOPES_TIMEOUT_MS;
    this.stepPatienceMs = patience.stepMs ?? STEP_LANDS_WITHIN_MS;
    this.evaluatePatienceMs = patience.evaluateMs ?? EVALUATE_MS;
  }

  protected override forgetSession(): void {
    super.forgetSession();
    this.attached = false;
    this.halt = null;
    this.holdKnown = false;
  }

  protected override handleEvent(event: ReceivedMessage, held: boolean): void {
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
}
