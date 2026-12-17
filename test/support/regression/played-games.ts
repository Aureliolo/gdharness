import assert from 'node:assert/strict';
import { alive } from '../../../src/alive.js';
import { resolveHeadless } from '../../../src/launch.js';
import { currentRunner, runLine } from '../../../src/runner.js';
import { get } from '../json.js';
import { parseTextContent, textOf } from '../json-rpc.js';
import type { ServerProcess } from '../server.js';
import { delay } from './waiting.js';

export function windowedRunRefused(): string | null {
  if (!process.env['CI'] && !process.env['GDHARNESS_ALLOW_WINDOWS']) {
    return 'windowed runs are left to CI, so no window opens on a desktop; GDHARNESS_ALLOW_WINDOWS runs them here';
  }
  if (resolveHeadless(undefined, { platform: process.platform, variables: process.env })) {
    return 'no display for a windowed run';
  }
  return null;
}

export const ENGINE_CALL_TIMEOUT_MS = 120_000;

export const WINDOWED_BOOT_MS = 150_000;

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

export function runnerPrefix(): string {
  return runLine(currentRunner(), '0', '').split(' gdharness@')[0] ?? '';
}
