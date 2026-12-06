/**
 * The abort signal of the tool call being answered, for the code that starts an engine on its behalf.
 *
 * A cancelled call aborts it, so an engine does not run on to its own timeout. Held here rather than
 * passed down, since engines start several calls below the handler.
 */

import { AsyncLocalStorage } from 'node:async_hooks';

export type CallProgress = (progress: number, message: string) => void;

/** How long a call has waited for engine slots in all, and what its answer says of it, since progress reaches only a client that asked. */
export interface SlotWaits {
  ms: number;
  said: ((waitedMs: number) => string) | undefined;
  /** The most the call's waits may take in all. Unset waits without limit, as a command that prints its waits does. */
  limitMs?: number;
}

/** Bounds the waits of the call being answered, which stay unbounded for a call that never sets it. */
export function limitSlotWaits(limitMs: number): void {
  const waits = current.getStore()?.slotWaits;
  if (waits !== undefined) {
    waits.limitMs = limitMs;
  }
}

/**
 * What the code below a call found that its answer says whichever tool answers, such as a class
 * list the engine could not read. A note put on an operation's payload is dropped by a tool that
 * builds its answer from the operation's fields.
 */
export interface CallNotes {
  readonly classList: Set<string>;
}

export function newCallNotes(): CallNotes {
  return { classList: new Set() };
}

export function callNotesSaid(notes: CallNotes): Record<string, string> {
  return notes.classList.size === 0 ? {} : { classListNote: [...notes.classList].join(' ') };
}

interface Call {
  readonly signal: AbortSignal | undefined;
  readonly progress: CallProgress | undefined;
  readonly slotWaits: SlotWaits | undefined;
  readonly notes: CallNotes | undefined;
}

const current = new AsyncLocalStorage<Call>();

export function stillGoingSaid(tool: string, op: string | null, elapsedMs: number): string {
  const seconds = Math.floor(elapsedMs / 1000);
  const took = seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
  return `${op === null || op === '' ? tool : `${tool} ${op}`} is still going, ${took} in.`;
}

interface StillGoing {
  readonly everyMs: number;
  readonly said: (elapsedMs: number) => string;
}

/**
 * Runs [param answer] with [param signal] as the call's own. [param progress] exists only when the
 * client sent a progress token, and a call silent for its interval is sent [param still], since a long
 * silence got cut off. Slot waits go to [param slotWaits] and notes to [param notes].
 */
export async function withCallSignal<T>(
  signal: AbortSignal | undefined,
  answer: () => Promise<T>,
  progress?: CallProgress,
  still?: StillGoing,
  slotWaits?: SlotWaits,
  notes?: CallNotes,
): Promise<T> {
  if (progress === undefined) {
    return signal === undefined && slotWaits === undefined && notes === undefined
      ? await answer()
      : await current.run({ signal, progress: undefined, slotWaits, notes }, answer);
  }
  const began = Date.now();
  const rising = risingOnly(progress);
  let going = still;
  let quiet: NodeJS.Timeout | undefined;
  const rearm = (): void => {
    clearTimeout(quiet);
    if (going === undefined) {
      return;
    }
    const { everyMs, said } = going;
    quiet = setTimeout(() => {
      const elapsed = Date.now() - began;
      told(Math.floor(elapsed / 1000), said(elapsed));
    }, everyMs);
    quiet.unref();
  };
  const told: CallProgress = (number, message) => {
    rising(number, message);
    rearm();
  };
  rearm();
  try {
    return await current.run({ signal, progress: told, slotWaits, notes }, answer);
  } finally {
    // A ticker of the call's own can still fire once after it has answered.
    going = undefined;
    clearTimeout(quiet);
  }
}

/**
 * [param progress] with every number above the one before it, as the protocol requires of one
 * call's notifications. A call can report from two places, such as the wait for an engine slot
 * and then the run it waited for, and each counts from its own start.
 */
function risingOnly(progress: CallProgress): CallProgress {
  let last = Number.NEGATIVE_INFINITY;
  return (number, message) => {
    last = number > last ? number : last + 1;
    progress(last, message);
  };
}

export function callSignal(): AbortSignal | undefined {
  return current.getStore()?.signal;
}

export function callProgress(): CallProgress | undefined {
  return current.getStore()?.progress;
}

export function callSlotWaits(): SlotWaits | undefined {
  return current.getStore()?.slotWaits;
}

export function callNotes(): CallNotes | undefined {
  return current.getStore()?.notes;
}
