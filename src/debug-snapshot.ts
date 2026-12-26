import type { DebugAnswer } from './debug-requests.js';
import { isList } from './debug-values.js';
import type { DebuggerLink } from './debugger-link.js';
import { type DebuggerMessage, type GodotValue, MAIN_THREAD } from './godot-variant.js';
import { countSnapshot, SNAPSHOT_SLICE_BYTES, SPAWNING_START } from './object-snapshot.js';

const SNAPSHOT_PREPARE_MS = 20_000;
const SNAPSHOT_THREAD = MAIN_THREAD;
const SNAPSHOT_SLICE_MS = 10_000;
const FRAMES_COUNT_AFTER_MS = 1500;
const FRAMES_PAST_A_PREPARE = 3;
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

export class DebugSnapshots {
  private snapshotsAsked = 0;
  private readonly link: DebuggerLink;

  constructor(link: DebuggerLink) {
    this.link = link;
  }

  async snapshot(): Promise<DebugAnswer> {
    const unreachable = this.link.unreachableRefusal();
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
          refused: `The game stopped sending its snapshot after ${have} of ${total} bytes${this.link.ended ? ', as it exited' : ''}.`,
          next: this.link.ended ? START_AGAIN : 'debug_objects snapshot asks for a fresh one',
        };
      }
      bytes.set(slice.map(Number), have);
      have += slice.length;
    }
    return { ...countSnapshot(bytes) };
  }

  private async prepare(id: number): Promise<number | DebugAnswer> {
    const sent = Date.now();
    const inspection = this.link.inspectionSent(MAIN_THREAD);
    const seen = { frames: 0, inspected: false, stopped: false, listening: false };
    const answered = this.link.next(
      (received) => {
        if (!('message' in received)) {
          return false;
        }
        switch (received.message) {
          case 'performance:profile_frame':
            seen.frames += Date.now() - sent >= FRAMES_COUNT_AFTER_MS ? 1 : 0;
            return seen.inspected;
          case 'scene:inspect_object':
            seen.inspected ||= this.link.isInspectionAnswered(received.thread, MAIN_THREAD, inspection);
            return seen.inspected && (this.link.held?.thread === MAIN_THREAD || this.neverFramed());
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
    this.link.send('snapshot:request_prepare_snapshot', [id, 'gdharness'], SNAPSHOT_THREAD);
    this.link.send('scene:inspect_object', [0], SNAPSHOT_THREAD);
    const got = await answered;
    if (got !== null && 'message' in got) {
      return this.prepared(got, seen.stopped);
    }
    const gone = this.link.unreachableRefusal();
    if (gone !== null) {
      return { ...gone, next: START_AGAIN };
    }
    if (seen.inspected) {
      return { refused: NO_SNAPSHOT_NOR_FRAME, next: FRAMES_MAYBE };
    }
    if (seen.frames >= FRAMES_PAST_A_PREPARE) {
      return { refused: NO_DEBUG_FEATURES, next: DEBUG_ENGINE };
    }
    const worker =
      this.link.held !== null && this.link.held.thread !== MAIN_THREAD ? this.link.held.thread : null;
    return worker === null
      ? { refused: SNAPSHOT_STALLED, next: ASK_AGAIN }
      : {
          refused: `${SNAPSHOT_STALLED} Thread ${worker} is held at a breakpoint, and a main loop that waits on it stops too, while the main loop is what answers a snapshot.`,
          next: RESUME_THEN_ASK,
        };
  }

  private neverFramed(): boolean {
    return !this.link.framed && Date.now() - this.link.connectedAt > FIRST_FRAME_WITHIN_MS;
  }

  private prepared(
    got: Extract<DebuggerMessage, { message: string }>,
    stopped: boolean,
  ): number | DebugAnswer {
    const size = got.data[1];
    if (got.message === 'snapshot:snapshot_prepared' && typeof size === 'number') {
      return size;
    }
    const heldHere = this.link.held?.thread === MAIN_THREAD;
    if (stopped && heldHere) {
      return { refused: MAIN_STOPPED, next: RESUME_THEN_ASK };
    }
    return got.message === 'scene:inspect_object' && !heldHere
      ? { refused: NO_SNAPSHOT_UNFRAMED, next: FRAMES_AGAIN }
      : { refused: NO_SNAPSHOT, next: DEBUG_ENGINE };
  }

  private async slice(id: number, from: number): Promise<GodotValue | undefined> {
    const answered = this.link.next(
      (received) =>
        'message' in received && received.message === 'snapshot:snapshot_chunk' && received.data[0] === id,
      SNAPSHOT_SLICE_MS,
    );
    this.link.send(
      'snapshot:request_snapshot_chunk',
      [id, from, from + SNAPSHOT_SLICE_BYTES],
      SNAPSHOT_THREAD,
    );
    const got = await answered;
    return got !== null && 'message' in got ? got.data[1] : undefined;
  }
}
