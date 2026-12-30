import type { Socket } from 'node:net';
import { type DebugAnswer, READ_MS } from './debug-requests.js';
import { type DebugFrame, framesOf, shownValue } from './debug-values.js';
import {
  type DebuggerMessage,
  DebuggerStream,
  framedCommand,
  type GodotValue,
  MAIN_THREAD,
  type SentValue,
} from './godot-variant.js';

type ObserverSend = (message: string, data: readonly SentValue[], thread?: number) => void;

export interface DebugObserver {
  connected(send: ObserverSend): void;
  message(received: DebuggerMessage, send: ObserverSend): void;
  closed?(): void;
}

const REPLIES: ReadonlySet<string> = new Set([
  'debug_enter',
  'debug_exit',
  'stack_dump',
  'stack_frame_vars',
  'stack_frame_var',
  'evaluation_return',
  'scene:inspect_object',
]);
const INBOX_KEPT = 10_000;
const OUTPUT_KEPT = 1000;
const MESSAGES_KEPT = 200;
// What the engine and gdharness send under a prefix. Any other prefixed message is the game's own.
const ENGINE_PREFIXES: ReadonlySet<string> = new Set([
  'filesystem',
  'game_view',
  'gdharness',
  'multiplayer',
  'performance',
  'scene',
  'servers',
  'visual',
  'window',
]);

export interface Held {
  readonly thread: number;
  readonly canContinue: boolean;
  readonly reason: string;
  readonly hasStack: boolean;
}

interface Waiter {
  readonly wanted: (received: DebuggerMessage) => boolean;
  readonly resolve: (received: DebuggerMessage | null) => void;
  readonly hearsBreaks: boolean;
}

export function named(message: string): (received: DebuggerMessage) => boolean {
  return (received) => 'message' in received && received.message === message;
}

export class DebuggerLink {
  private connection: Socket | null = null;
  held: Held | null = null;
  ended = false;
  private readonly waiters: Waiter[] = [];
  private readonly inbox: DebuggerMessage[] = [];
  private readonly onClosed: (() => void)[] = [];
  private readonly output: string[] = [];
  private outputDropped = 0;
  private readonly custom: { message: string; data: readonly string[] }[] = [];
  private customDropped = 0;
  connectedAt = 0;
  framed = false;
  private readonly inspections = new Map<number, { sent: number; answered: number }>();
  unreadable: string | null = null;
  private readonly onError: (data: readonly GodotValue[]) => void;

  constructor(onError: (data: readonly GodotValue[]) => void) {
    this.onError = onError;
  }

  get isConnected(): boolean {
    return this.connection !== null;
  }

  attach(socket: Socket, observers: readonly DebugObserver[]): void {
    this.connection = socket;
    this.connectedAt = Date.now();
    const send: ObserverSend = (message, data, thread) => {
      this.send(message, data, thread);
    };
    for (const observer of observers) {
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
          for (const observer of observers) {
            observer.message(received, send);
          }
        }
      }
    });
    socket.on('error', () => undefined);
    socket.on('close', () => {
      this.ended = true;
      this.held = null;
      for (const observer of observers) {
        observer.closed?.();
      }
      for (const waiter of this.waiters.splice(0)) {
        waiter.resolve(null);
      }
      for (const done of this.onClosed.splice(0)) {
        done();
      }
    });
  }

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

  printed(): DebugAnswer {
    return {
      output: [...this.output],
      ...(this.outputDropped > 0 ? { notShown: this.outputDropped } : {}),
    };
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
      this.onError(received.data);
    } else if (received.message === 'scene:inspect_object') {
      const counted = this.inspections.get(received.thread) ?? { sent: 0, answered: 0 };
      counted.answered += 1;
      this.inspections.set(received.thread, counted);
    }
    this.keepCustom(received);
    this.deliver(received);
  }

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
      this.inbox.push(received);
      if (this.inbox.length > INBOX_KEPT) {
        this.inbox.shift();
      }
    }
  }

  private keepCustom({ message, data }: Extract<DebuggerMessage, { message: string }>): void {
    const colon = message.indexOf(':');
    if (colon < 1 || ENGINE_PREFIXES.has(message.slice(0, colon))) {
      return;
    }
    this.custom.push({ message, data: data.map((value) => shownValue(value, '', true)) });
    if (this.custom.length > MESSAGES_KEPT) {
      this.custom.shift();
      this.customDropped += 1;
    }
  }

  messages(): DebugAnswer {
    return {
      messages: [...this.custom],
      ...(this.customDropped > 0 ? { dropped: this.customDropped } : {}),
    };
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

  forget(message: string): void {
    for (let at = this.inbox.length - 1; at >= 0; at -= 1) {
      const kept = this.inbox[at];
      if (kept !== undefined && 'message' in kept && kept.message === message) {
        this.inbox.splice(at, 1);
      }
    }
  }

  send(message: string, data: readonly SentValue[], thread = MAIN_THREAD): void {
    this.connection?.write(framedCommand(message, data, thread));
  }

  next(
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

  private leftItsBreak(thread: number): void {
    const counted = this.inspections.get(thread);
    if (thread !== MAIN_THREAD && counted !== undefined) {
      counted.sent = counted.answered;
    }
  }

  inspectionSent(thread: number): number {
    const counted = this.inspections.get(thread) ?? { sent: 0, answered: 0 };
    counted.sent += 1;
    this.inspections.set(thread, counted);
    return counted.sent;
  }

  isInspectionAnswered(from: number, thread: number, number: number): boolean {
    return from === thread && (this.inspections.get(thread)?.answered ?? 0) >= number;
  }

  unreachableRefusal(): DebugAnswer | null {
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

  async taken(): Promise<boolean> {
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

  heldState(): Readonly<Record<string, unknown>> | null {
    if (this.held === null) {
      return null;
    }
    return {
      thread: this.held.thread,
      ...(this.held.reason === '' ? {} : { reason: this.held.reason }),
      ...(this.held.canContinue ? {} : { canContinue: false }),
    };
  }

  notHeld(what: string): DebugAnswer {
    return {
      refused: `The game is running, not held, so it has no ${what}: debug_control pause stops it where it is, and a breakpoint stops it on its line.`,
    };
  }

  async stack(): Promise<DebugFrame[] | null> {
    const until = Date.now() + READ_MS;
    const answers = (received: DebuggerMessage): boolean =>
      named('stack_dump')(received) || named('debug_enter')(received);
    for (let held = this.held; held !== null; held = this.held) {
      this.forget('stack_dump');
      this.forget('debug_enter');
      this.send('get_stack_dump', [], held.thread);
      const heard = await this.next(answers, Math.max(1, until - Date.now()));
      if (heard === null || !('data' in heard)) {
        break;
      }
      // A game that stopped anew while being read may have dropped the request on its way there.
      if (heard.message === 'stack_dump') {
        return framesOf(heard.data);
      }
    }
    return null;
  }

  stoppedBy(cause: 'Paused' | 'Stepped'): void {
    if (this.held !== null) {
      this.held = { ...this.held, reason: cause };
    }
  }

  close(): void {
    this.connection?.destroy();
  }
}
