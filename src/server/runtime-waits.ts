import { waitFromEnv } from '../launch.js';
import { argumentsOf, TOOL_SPECS } from '../tool-definitions.js';

const SLOWEST_FRAME_RATE = 20;

export function longerWaitNote(tool: string, op: string, waitedMs: number): string {
  const spec = TOOL_SPECS.find((one) => one.name === tool);
  if (spec !== undefined && argumentsOf(spec, op).includes('timeoutMs')) {
    return 'timeoutMs waits longer next time.';
  }
  const how =
    tool === 'runtime_wait' && op === 'frames'
      ? `the wait is counted from the number of frames, at ${SLOWEST_FRAME_RATE} a second on top of GDHARNESS_RUNTIME_TIMEOUT_MS: a game drawing frames more slowly than that is waited on in fewer frames at a time, and a game inside one long frame, such as a long _ready, answers no call however few frames are asked for`
      : 'the wait is GDHARNESS_RUNTIME_TIMEOUT_MS, which is set in the environment the server is started with';
  return `${tool} ${op} takes no timeoutMs: it was given ${waitedMs}ms, and ${how}.`;
}

export function runtimeTimeoutMs(): number {
  return waitFromEnv('GDHARNESS_RUNTIME_TIMEOUT_MS', 10_000);
}

export function patienceForFrames(frames: number, atLeast: number): number {
  return Math.max(atLeast, (frames / SLOWEST_FRAME_RATE) * 1000 + atLeast);
}
