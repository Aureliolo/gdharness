import { type DebugAnswer, EVALUATE_MS, evaluatesWithoutAnInstance, READ_MS } from './debug-requests.js';
import {
  addFrameValue,
  type DebugFrame,
  type DebugScope,
  SCOPES,
  type ScopeBuilder,
  shownValue,
  typeNamed,
} from './debug-values.js';
import { type DebuggerLink, named } from './debugger-link.js';
import { ALREADY_HELD, RAISED_FROM, type RaisedBy } from './game-log.js';
import type { GodotValue } from './godot-variant.js';

function noFrame(frames: readonly DebugFrame[], frame: number): DebugAnswer | null {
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

export class DebugEvaluation {
  private readonly expressionErrors: string[] = [];
  private evaluating: RaisedBy | null = null;
  private readonly loadedScripts = new Set<string>();
  private readonly link: DebuggerLink;
  private readonly raised: (by: RaisedBy, text: string, file: string) => void;
  private readonly engineVersion: string | null;
  private readonly stopOnError: boolean;

  constructor(
    link: DebuggerLink,
    raised: (by: RaisedBy, text: string, file: string) => void,
    engineVersion: string | null,
    stopOnError: boolean,
  ) {
    this.stopOnError = stopOnError;
    this.link = link;
    this.raised = raised;
    this.engineVersion = engineVersion;
  }

  takeError(data: readonly GodotValue[]): void {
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
      this.raised('debug_control pause', why, file);
    }
  }

  async variables(frame: number): Promise<DebugAnswer> {
    const held = this.link.held;
    if (held === null) {
      return this.link.notHeld('frame whose variables could be read');
    }
    if (this.link.unreadable !== null) {
      return { refused: this.link.unreadable };
    }
    const frames = await this.link.stack();
    if (frames === null) {
      return { refused: `The game did not send its stack within ${READ_MS / 1000}s.` };
    }
    const missing = noFrame(frames, frame);
    if (missing !== null) {
      return missing;
    }
    this.link.forget('stack_frame_vars');
    this.link.forget('stack_frame_var');
    this.link.send('get_stack_frame_vars', [frame], held.thread);
    const counted = await this.link.next(named('stack_frame_vars'), READ_MS);
    const count = counted !== null && 'data' in counted ? counted.data[0] : undefined;
    if (typeof count !== 'number') {
      return { refused: `The game did not send the frame's values within ${READ_MS / 1000}s.` };
    }
    const scopes: ScopeBuilder[] = SCOPES.map((name) => ({ name, variables: [] }));
    for (let index = 0; index < count; index += 1) {
      const one = await this.link.next(named('stack_frame_var'), READ_MS);
      if (one === null || !('data' in one)) {
        return {
          scopes,
          valuesMissing: count - index,
          note: `${count - index} of the frame's ${count} values did not arrive within ${READ_MS / 1000}s, so the scopes are not whole. Ask again.`,
        };
      }
      addFrameValue(scopes, one.data);
    }
    return { held: this.link.heldState(), frame, scopes };
  }

  async evaluate(frame: number, expression: string): Promise<DebugAnswer> {
    const held = this.link.held;
    if (held === null) {
      return this.link.notHeld('frame to work an expression out in');
    }
    if (this.link.unreadable !== null) {
      return { refused: this.link.unreadable };
    }
    // Before 4.8 the engine evaluates on the frame's instance and, with none, leaves its debug loop instead of answering.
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
    this.link.forget('evaluation_return');
    this.expressionErrors.length = 0;
    this.loadedScripts.clear();
    this.evaluating = 'debug_state evaluate';
    this.breakOnErrors(false);
    try {
      const answer = await this.evaluated(frame, expression, held.thread);
      const unparsed = await this.afterTheGlobalClasses();
      if (unparsed === null) {
        return answer;
      }
      const said = answer['note'];
      return { ...answer, note: typeof said === 'string' ? `${said} ${unparsed}` : unparsed };
    } finally {
      this.breakOnErrors(true);
      this.evaluating = null;
    }
  }

  // A run that stops on errors would otherwise stop again inside the expression and never answer it.
  private breakOnErrors(on: boolean): void {
    if (this.stopOnError) {
      this.link.send('set_ignore_error_breaks', [!on]);
    }
  }

  async frameHasInstance(frame: number): Promise<boolean> {
    const read = await this.variables(frame);
    const members = Array.isArray(read['scopes'])
      ? (read['scopes'] as readonly DebugScope[]).find((scope) => scope.name === 'Members')
      : undefined;
    return members?.variables.some((variable) => variable.name === 'self') === true;
  }

  async whichCall(thread: number): Promise<string | null> {
    this.link.forget('evaluation_return');
    this.loadedScripts.clear();
    this.evaluating = 'debug_control step_out';
    try {
      this.link.send(
        'evaluate',
        ['[get_instance_id(), Engine.get_process_frames(), Engine.get_physics_frames()]', 0],
        thread,
      );
      const answered = await this.link.next(named('evaluation_return'), EVALUATE_MS);
      await this.afterTheGlobalClasses();
      return answered !== null && 'data' in answered ? JSON.stringify(answered.data[3] ?? null) : null;
    } finally {
      this.evaluating = null;
    }
  }

  private async afterTheGlobalClasses(): Promise<string | null> {
    const frames = await this.link.stack();
    if (frames?.length !== 1 || frames[0]?.script !== '') {
      return null;
    }
    const scripts = [...this.loadedScripts];
    const which =
      scripts.length === 0
        ? 'a global class whose script does not parse'
        : `${scripts.join(' and ')}, which ${scripts.length === 1 ? 'does' : 'do'} not parse`;
    this.link.unreadable = `An evaluate loads the script of every global class in the project first, and so loaded ${which}. Since then the engine reports that parse error as this held game's stack, with no variables in any frame, until the game next stops: debug_control step_over stops it at the next line, where the stack reads true again. script_diagnostics on the script gives its errors, and once it parses an evaluate leaves the stack alone.`;
    return this.link.unreadable;
  }

  private async evaluated(frame: number, expression: string, thread: number): Promise<DebugAnswer> {
    this.link.send('evaluate', [expression, frame], thread);
    const answered = await this.link.next(named('evaluation_return'), EVALUATE_MS);
    if (answered === null || !('data' in answered)) {
      return {
        refused: `The game worked out nothing for ${expression} within ${EVALUATE_MS / 1000}s. The first expression a game evaluates loads the script of every global class in the project first, static initialisers included, so one of those may still be running. Ask again.`,
      };
    }
    const [, , type, value, hint] = answered.data;
    const answer = {
      held: this.link.heldState(),
      frame,
      expression,
      value: shownValue(value ?? null, typeof hint === 'string' ? hint : ''),
      type: typeNamed(type, hint, value),
    };
    if (value !== null && value !== undefined) {
      return answer;
    }
    if (!(await this.link.taken())) {
      return {
        ...answer,
        note: 'null is also what an expression comes to when it does not parse or fails as it runs, and the game did not answer the question asked after it to say whether this one failed. editor_output has any error it printed.',
      };
    }
    const why = this.expressionErrors.join(' ');
    return why === '' ? answer : { ...answer, failed: why };
  }
}
