import { createServer, type Server, type Socket } from 'node:net';
import { DebugEvaluation } from './debug-evaluation.js';
import { type DebugAnswer, type DebugRequest, PAUSE_MS } from './debug-requests.js';
import { DebugSnapshots } from './debug-snapshot.js';
import { DebugStepping } from './debug-stepping.js';
import { DebuggerLink, type DebugObserver, named } from './debugger-link.js';
import type { RaisedBy } from './game-log.js';
import type { GodotValue } from './godot-variant.js';
import { Turns } from './turns.js';

export class GameDebugger {
  private readonly link: DebuggerLink;
  private readonly evaluation: DebugEvaluation;
  private readonly stepping: DebugStepping;
  private readonly snapshots: DebugSnapshots;
  private readonly queue = new Turns();
  private readonly server: Server;
  readonly port: number;
  private readonly breakpoints: readonly string[];
  private readonly stopOnError: boolean;
  private readonly observers: readonly DebugObserver[];

  private constructor(
    server: Server,
    port: number,
    breakpoints: readonly string[],
    observers: readonly DebugObserver[],
    raised: (by: RaisedBy, text: string, file: string) => void,
    engineVersion: string | null,
    stopOnError: boolean,
    threw: (data: readonly GodotValue[]) => string | null,
  ) {
    this.stopOnError = stopOnError;
    this.server = server;
    this.port = port;
    this.breakpoints = breakpoints;
    this.observers = observers;
    this.link = new DebuggerLink((data) => {
      const said = threw(data);
      this.evaluation.takeError(data);
      if (said !== null && stopOnError) {
        this.holdAfter(said);
      }
    });
    this.evaluation = new DebugEvaluation(this.link, raised, engineVersion, stopOnError);
    this.stepping = new DebugStepping(this.link, this.evaluation, breakpoints, engineVersion);
    this.snapshots = new DebugSnapshots(this.link);
  }

  static async open(
    breakpoints: readonly string[],
    observers: readonly DebugObserver[] = [],
    raised: (by: RaisedBy, text: string, file: string) => void = () => undefined,
    engineVersion: string | null = null,
    stopOnError = false,
    threw: (data: readonly GodotValue[]) => string | null = () => null,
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
    const peer = new GameDebugger(
      server,
      address.port,
      breakpoints,
      observers,
      raised,
      engineVersion,
      stopOnError,
      threw,
    );
    server.on('connection', (socket) => {
      peer.accept(socket);
    });
    return peer;
  }

  // The engine does not break on a C# exception, so the game is asked to, and stops between frames.
  private holdAfter(said: string): void {
    void this.queue.run(async () => {
      if (this.link.held !== null) {
        return;
      }
      this.link.forget('debug_enter');
      this.link.send('break', []);
      if ((await this.link.next(named('debug_enter'), PAUSE_MS)) !== null) {
        this.link.stoppedBy(said);
        this.link.unreadable =
          'The game is held after the frame that threw a C# exception, where no script runs, so it has no stack or values: editor_output has the backtrace, and debug_control continue lets the game go on.';
      }
    });
  }

  get engineArguments(): readonly string[] {
    // The engine splits the list at commas and a breakpoint at its last colon, and reads %20 as a space.
    const listed = this.breakpoints.map((one) => one.replaceAll(' ', '%20')).join(',');
    return [
      '--remote-debug',
      `tcp://127.0.0.1:${this.port}`,
      ...(this.stopOnError ? [] : ['--ignore-error-breaks']),
      ...(listed === '' ? [] : ['--breakpoints', listed]),
    ];
  }

  private accept(socket: Socket): void {
    if (this.link.isConnected) {
      socket.destroy();
      return;
    }
    this.server.close();
    this.link.attach(socket, this.observers);
  }

  drained(ms: number): Promise<void> {
    return this.link.drained(ms);
  }

  ask(request: DebugRequest): Promise<DebugAnswer> {
    if (request.op === 'snapshot') {
      return this.snapshots.snapshot();
    }
    return this.queue.run(() => this.answer(request));
  }

  private async answer(request: Exclude<DebugRequest, { readonly op: 'snapshot' }>): Promise<DebugAnswer> {
    if (request.op === 'output') {
      return this.link.printed();
    }
    if (request.op === 'messages') {
      return this.link.messages();
    }
    const unreachable = this.link.unreachableRefusal();
    if (unreachable !== null) {
      return unreachable;
    }
    switch (request.op) {
      case 'breakpoint':
        return await this.stepping.setBreakpoint(request);
      case 'pause':
        return await this.stepping.pause();
      case 'resume':
        return await this.stepping.resume(request.how);
      case 'stack':
        return await this.stackAnswer();
      case 'variables':
        return await this.evaluation.variables(request.frame);
      case 'evaluate':
        return await this.evaluation.evaluate(request.frame, request.expression);
      default:
        return { refused: `Nothing here answers ${JSON.stringify(request)}.` };
    }
  }

  private async stackAnswer(): Promise<DebugAnswer> {
    if (this.link.held !== null && this.link.unreadable !== null) {
      return { refused: this.link.unreadable };
    }
    const frames = await this.link.stack();
    if (frames === null) {
      return this.link.notHeld('stack to read');
    }
    return {
      held: this.link.heldState(),
      stack: frames,
      ...(frames.length === 0
        ? {
            note: 'The game is held between frames, where no script runs, so there is no stack: debug_control step_over takes it to the next line of script it runs.',
          }
        : {}),
    };
  }

  close(): void {
    this.link.close();
    this.server.close();
  }
}
