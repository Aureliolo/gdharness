import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';

export type CallProgress = (progress: number, message: string) => void;

export interface SlotWaits {
  ms: number;
  said: ((waitedMs: number) => string) | undefined;
  limitMs?: number;
  argument?: 'timeoutMs' | 'slotWaitMs';
  ran?: true;
}

export function limitSlotWaits(limitMs: number, argument: NonNullable<SlotWaits['argument']>): void {
  const waits = current.getStore()?.slotWaits;
  if (waits !== undefined) {
    waits.limitMs = limitMs;
    waits.argument = argument;
  }
}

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

export interface ClientCall {
  readonly name: string;
  readonly call: string;
}

const client = new AsyncLocalStorage<ClientCall>();

export async function asClientCall<T>(tool: string, op: string, answer: () => Promise<T>): Promise<T> {
  const name = op === '' ? tool : `${tool} ${op}`;
  return await client.run({ name, call: randomUUID() }, answer);
}

export function clientCall(): ClientCall | undefined {
  return client.getStore();
}

export function stillGoingSaid(tool: string, op: string | null, elapsedMs: number): string {
  const seconds = Math.floor(elapsedMs / 1000);
  const took = seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
  return `${op === null || op === '' ? tool : `${tool} ${op}`} is still going, ${took} in.`;
}

interface StillGoing {
  readonly everyMs: number;
  readonly said: (elapsedMs: number) => string;
}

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
    going = undefined;
    clearTimeout(quiet);
  }
}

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
