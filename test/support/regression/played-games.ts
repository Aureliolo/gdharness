import assert from 'node:assert/strict';
import { alive } from '../../../src/alive.js';
import { resolveHeadless } from '../../../src/launch.js';
import { currentRunner, runLine } from '../../../src/runner.js';
import { get } from '../json.js';
import { parseTextContent, textOf } from '../json-rpc.js';
import type { ServerProcess } from '../server.js';
import { delay } from './waiting.js';

/**
 * Why a windowed engine may not run here, or null when it may. Only CI runs one: on a developer's
 * machine the window opens on their desktop and takes the foreground, and the owner ruled that
 * development never shows windows. `GDHARNESS_ALLOW_WINDOWS` opts a machine in.
 */
export function windowedRunRefused(): string | null {
  if (!process.env['CI'] && !process.env['GDHARNESS_ALLOW_WINDOWS']) {
    return 'windowed runs are left to CI, so no window opens on a desktop; GDHARNESS_ALLOW_WINDOWS runs them here';
  }
  if (resolveHeadless(undefined, { platform: process.platform, variables: process.env })) {
    return 'no display for a windowed run';
  }
  return null;
}

/** Long enough for a headless engine to start, run one operation and exit on a slow runner. */
export const ENGINE_CALL_TIMEOUT_MS = 120_000;

/**
 * How long a windowed engine is given to announce on a runner with a display.
 *
 * The first windowed boot in a run is the slow one, and the runner decides how slow: on the macOS
 * leg the second windowed boot of one run announced in 9750ms and the first had not announced in
 * 60000ms, with the game still running when the wait gave up, twice in one evening. The
 * compatibility renderer is already asked for. What the second boot has that the first has not is
 * the shader cache the first one filled, since every project these fixtures play is named the
 * same and so shares a user:// directory, and compiling the engine's built-in shaders on a runner
 * with no GPU is the cost that lands on whichever fixture plays first. Not this project's to
 * shorten. Measured rather than guessed: each fixture prints what its boot took, so this can be
 * read against what the legs actually do.
 */
export const WINDOWED_BOOT_MS = 150_000;

/**
 * Ends the run a windowed case started, and holds what the stop answered.
 *
 * A stop that did not end the game left it running past the case, and the runner could say only
 * that an engine was left behind: what the stop had answered, which says why, was thrown away.
 */
export async function stopItsRun(server: ServerProcess): Promise<void> {
  const answered = await server.request(
    'tools/call',
    { name: 'editor_run', arguments: { op: 'stop' } },
    ENGINE_CALL_TIMEOUT_MS,
  );
  const said = textOf(answered) ?? JSON.stringify(answered);
  let stopped: unknown;
  let stillGoing: unknown;
  let notSignalled: unknown;
  try {
    const parsed = parseTextContent(answered);
    stopped = get(parsed, 'stopped');
    stillGoing = get(parsed, 'stillGoing');
    notSignalled = get(parsed, 'notSignalled');
  } catch {
    stopped = undefined;
  }
  if (stopped === true) {
    return;
  }
  // How long the game outlived the stop, and what the stop logged doing it, since the one time this
  // failed on a runner the answer was all there was and it did not say which of the two it was: a
  // signal that never landed, or an engine slow to die. For a refusal, whether the process it
  // refused was still there, which is what tells a game that had ended from one nothing could name.
  let outlived = 'no process was named';
  if (typeof notSignalled === 'number') {
    outlived = `pid ${notSignalled}, not signalled, was ${alive(notSignalled) ? 'still running' : 'gone'} when the stop answered`;
  }
  if (typeof stillGoing === 'number') {
    const asked = Date.now();
    while (alive(stillGoing) && Date.now() - asked < 60_000) {
      await delay(250);
    }
    outlived = alive(stillGoing)
      ? `pid ${stillGoing} was still running a minute after the stop answered`
      : `pid ${stillGoing} went ${Date.now() - asked} ms after the stop answered`;
  }
  const logged = (textOf(await server.request('tools/call', { name: 'editor_output', arguments: {} })) ?? '')
    .split('\n')
    .filter((line) => line.includes('"text": "gdharness'))
    .join(' | ');
  assert.fail(`the stop should end the game this case started: ${said}\n${outlived}\nlogged: ${logged}`);
}

/** The command a runner is typed as before `gdharness@`, which is the one running this server. */
export function runnerPrefix(): string {
  return runLine(currentRunner(), '0', '').split(' gdharness@')[0] ?? '';
}
