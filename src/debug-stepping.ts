import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DebugEvaluation } from './debug-evaluation.js';
import {
  type DebugAnswer,
  type DebugRequest,
  evaluatesWithoutAnInstance,
  PAUSE_MS,
  READ_MS,
  STEP_MS,
} from './debug-requests.js';
import type { DebugFrame } from './debug-values.js';
import { type DebuggerLink, type Held, named } from './debugger-link.js';
import { MAIN_THREAD } from './godot-variant.js';
import { shippedAddonsDirectory } from './setup.js';

const PAUSE_TRIES = 3;
const ADDON_FRAMES = 5;
const ADDON_LINES = 200;
const LET_GO = 'The game was let go again before its stack could be read.';
const UNANSWERED = `The stack could not be read: the game did not answer within ${READ_MS / 1000}s. debug_state stack asks again.`;
const RUNTIME_ADDON = 'res://addons/gdharness_runtime/';
const RUNTIME_AUTOLOAD = `${RUNTIME_ADDON}runtime_autoload.gd`;
let frameEnd: number | null = null;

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

export function isRuntimeScript(script: string): boolean {
  const shipped = `${join(shippedAddonsDirectory(), 'gdharness_runtime').replaceAll('\\', '/')}/`;
  return script.startsWith(RUNTIME_ADDON) || script.startsWith(shipped);
}

function topIsTheAddon(frames: readonly DebugFrame[]): boolean {
  const top = frames[0];
  return top !== undefined && isRuntimeScript(top.script);
}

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

export class DebugStepping {
  private readonly link: DebuggerLink;
  private readonly evaluation: DebugEvaluation;
  private readonly breakpointLines: Set<string>;
  private readonly engineVersion: string | null;

  constructor(
    link: DebuggerLink,
    evaluation: DebugEvaluation,
    breakpoints: readonly string[],
    engineVersion: string | null,
  ) {
    this.link = link;
    this.evaluation = evaluation;
    this.breakpointLines = new Set(breakpoints);
    this.engineVersion = engineVersion;
  }

  async setBreakpoint(request: Extract<DebugRequest, { readonly op: 'breakpoint' }>): Promise<DebugAnswer> {
    if (request.set) {
      this.breakpointLines.add(`${request.script}:${String(request.line)}`);
    } else {
      this.breakpointLines.delete(`${request.script}:${String(request.line)}`);
    }
    this.link.send(
      'breakpoint',
      [request.script, request.line, request.set],
      this.link.held?.thread ?? MAIN_THREAD,
    );
    return { sent: true, taken: await this.link.taken() };
  }

  async pause(attempt = 1): Promise<DebugAnswer> {
    // A break sent to a game a breakpoint just stopped makes the engine log "Got break when already broke!" and leave its debug loop.
    for (let tries = 0; this.link.held === null && tries < PAUSE_TRIES; tries += 1) {
      this.link.forget('debug_enter');
      this.link.send('break', []);
      const entered = await this.link.next(named('debug_enter'), PAUSE_MS);
      if (entered === null) {
        return {
          paused: false,
          note: `The game has been asked to stop and had not within ${PAUSE_MS / 1000}s. It takes the request between frames, and in a script every 2048 lines it runs, so its main thread is in a loop that sleeps between few lines, or inside one long engine call or a native extension's own loop. The request stays with the game, which stops when it next reaches that point. debug_state stack reads where once it has.`,
        };
      }
    }
    const held = this.link.held;
    if (held === null) {
      return { refused: 'The game stopped and was let go again before its stack could be read.' };
    }
    if (!held.hasStack) {
      this.link.forget('debug_enter');
      // A step into, not over: over counts lines only at the depth it starts from, which outside any script is none.
      this.link.send('step', [], held.thread);
      const again = await this.link.next(named('debug_enter'), STEP_MS);
      if (again === null) {
        return {
          paused: false,
          note: `The game stopped between frames, where no script runs, so it was let go to stop at the next line of script it runs, and none ran within ${STEP_MS / 1000}s. It stops there when one does, and debug_state stack reads it then.`,
        };
      }
    }
    // The runtime addon is an autoload, so its _process runs first in every frame and a pause can land in addon code.
    const past = await this.pastTheAddon();
    if (past === 'lost') {
      return {
        paused: false,
        note: `The game stopped in gdharness's runtime addon and was let go on to reach its own script, and did not stop again within ${STEP_MS / 1000}s. It stops at the next line of script it runs, and debug_state stack reads it then.`,
      };
    }
    this.link.stoppedBy('Paused');
    const stack = past.frames;
    if (stack === null) {
      return await this.pausedUnread(attempt);
    }
    return {
      paused: true,
      held: this.link.heldState(),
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

  private async pausedUnread(attempt: number): Promise<DebugAnswer> {
    if (this.link.held !== null) {
      return { paused: true, held: this.link.heldState(), note: UNANSWERED };
    }
    // A breakpoint that stops the game before the break arrives is let go by it, so it is asked to stop again.
    return attempt < PAUSE_TRIES ? await this.pause(attempt + 1) : { paused: false, note: LET_GO };
  }

  async resume(how: 'continue' | 'next' | 'step' | 'out'): Promise<DebugAnswer> {
    const held = this.link.held;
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
    const past = await this.pastTheAddon(Date.now() + STEP_MS);
    if (past === 'lost') {
      return {
        stepped: true,
        heldAgain: false,
        note: `The step stopped in gdharness's runtime addon and was let go on to reach the game's own script, and did not stop again within ${STEP_MS / 1000}s. It stops at the next line of script the game runs, and debug_state stack reads it then.`,
      };
    }
    this.link.stoppedBy('Stepped');
    const stack = past.frames;
    if (stack === null) {
      return this.steppedUnread();
    }
    const top = stack[0];
    // The engine names every stop Breakpoint, so a step into one cannot be told from a step that ended on its line.
    const onBreakpoint = top !== undefined && this.breakpointLines.has(`${top.script}:${String(top.line)}`);
    return {
      stepped: true,
      heldAgain: true,
      held: { ...this.link.heldState(), ...(onBreakpoint ? { onBreakpoint: true } : {}) },
      stack,
      ...(past.gaveUp === undefined
        ? {}
        : {
            note: `The step went on through gdharness's runtime addon, whose _process runs first in every frame, for ${STEP_MS / 1000}s without the game running a line of its own script, and is held in the addon. debug_control continue lets the game go, and a breakpoint in its script stops it there.`,
          }),
    };
  }

  private steppedUnread(): DebugAnswer {
    return this.link.held === null
      ? { stepped: true, heldAgain: false, note: LET_GO }
      : { stepped: true, heldAgain: true, held: this.link.heldState(), note: UNANSWERED };
  }

  private async pastTheAddon(
    until?: number,
  ): Promise<
    { readonly frames: DebugFrame[] | null; readonly gaveUp?: 'frames' | 'lines' | 'time' } | 'lost'
  > {
    let frames = await this.link.stack();
    const left = { frames: ADDON_FRAMES, lines: ADDON_LINES };
    while (frames !== null && this.link.held !== null && topIsTheAddon(frames)) {
      // A game with no addon runs the server's own copy, so the script is named as its stack names it.
      const processing = frames.find((frame) => frame.name === '_process' && isRuntimeScript(frame.script));
      const kind = processing === undefined ? 'lines' : 'frames';
      const gaveUp = spentAddonBudget(left, kind, until);
      if (gaveUp !== null) {
        return { frames, gaveUp };
      }
      if (processing !== undefined) {
        const reached = await this.toTheFrameEnd(processing.script);
        if (reached === 'lost') {
          return 'lost';
        }
        frames = reached;
        continue;
      }
      this.link.forget('debug_enter');
      this.link.send('step', [], this.link.held.thread);
      if ((await this.link.next(named('debug_enter'), STEP_MS)) === null) {
        return 'lost';
      }
      frames = await this.link.stack();
    }
    return { frames };
  }

  private async toTheFrameEnd(script: string): Promise<DebugFrame[] | null | 'lost'> {
    const held = this.link.held;
    if (held === null) {
      return null;
    }
    const line = frameEndLine();
    const theirs = this.breakpointLines.has(`${script}:${String(line)}`);
    if (!theirs) {
      this.link.send('breakpoint', [script, line, true], held.thread);
    }
    this.link.forget('debug_enter');
    this.link.send('continue', [], held.thread);
    const stopped = await this.link.next(named('debug_enter'), STEP_MS);
    if (!theirs) {
      this.link.send('breakpoint', [script, line, false], this.link.held?.thread ?? MAIN_THREAD);
    }
    return stopped === null ? 'lost' : await this.link.stack();
  }

  private async continueFrom(held: Held): Promise<DebugAnswer> {
    this.link.forget('debug_exit');
    const exited = this.link.next(
      (received) =>
        'message' in received && received.message === 'debug_exit' && received.thread === held.thread,
      READ_MS,
    );
    this.link.send('continue', [], held.thread);
    return (await exited) === null
      ? { refused: `The game did not say it had gone on within ${READ_MS / 1000}s.` }
      : { continued: true };
  }

  private async steppedInside(): Promise<DebugAnswer> {
    this.link.stoppedBy('Stepped');
    const stack = await this.link.stack();
    const inside = `The function the engine called was stepped through for ${STEP_MS / 1000}s without returning, so the step out stopped inside it. debug_control step_out goes on from here.`;
    return {
      stepped: true,
      heldAgain: true,
      held: this.link.heldState(),
      ...(stack === null ? { note: `${inside} ${UNANSWERED}` } : { stack, note: inside }),
    };
  }

  private async stepOnce(held: Held, how: 'next' | 'step' | 'out'): Promise<boolean> {
    this.link.forget('debug_enter');
    this.link.send(held.hasStack ? how : 'step', [], held.thread);
    return (await this.link.next(named('debug_enter'), STEP_MS)) !== null;
  }

  private async outOfAnEngineCall(thread: number): Promise<'called' | 'stepped' | 'inside' | 'lost'> {
    const frames = await this.link.stack();
    const start = frames?.[0];
    if (frames === null || start === undefined || frames.length > 1) {
      return 'called';
    }
    // Before 4.8 a static function has no instance to ask and the engine lets the game go rather than evaluate in it.
    const asked =
      evaluatesWithoutAnInstance(this.engineVersion) || (await this.evaluation.frameHasInstance(0));
    const began = asked ? await this.evaluation.whichCall(thread) : null;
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
      if (asked && (await this.evaluation.whichCall(thread)) !== began) {
        return 'stepped';
      }
      if (Date.now() >= until) {
        return 'inside';
      }
    }
  }

  private async stepOverLine(thread: number, until: number): Promise<DebugFrame[] | 'lost'> {
    this.link.forget('debug_enter');
    this.link.send('next', [], thread);
    if ((await this.link.next(named('debug_enter'), Math.max(1, until - Date.now()))) === null) {
      return 'lost';
    }
    const now = await this.link.stack();
    return now?.[0] === undefined ? 'lost' : now;
  }
}
