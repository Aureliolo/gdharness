import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GodotDAPClient } from '../../src/dap_client.js';
import { GodotLSPClient } from '../../src/lsp_client.js';
import { runHidden, spawnHidden, spawnSyncHidden } from '../../src/spawn.js';
import { Turns } from '../../src/turns.js';
import { isRecord } from '../support/json-rpc.js';
import { openChildren, openTimers, testsThatLeftTimers } from '../support/open-handles.js';
import {
  type FramedPeerHandler,
  frameJsonRpc,
  withFakeLanguageServer,
  withFramedPeer,
} from '../support/regression/fake-language-server.js';
import { delay } from '../support/regression/waiting.js';

/** Calls on one key run in the order made, a failure holds up none, and a settled key is forgotten. */
export async function testTurnsRunInOrderAFailureBlocksNoneAndASettledKeyIsForgotten(): Promise<void> {
  const turns = new Turns<string>();
  const seen: string[] = [];
  const call =
    (name: string, wait: number, fail = false): (() => Promise<string>) =>
    async () => {
      seen.push(`${name} start`);
      await delay(wait);
      seen.push(`${name} end`);
      if (fail) {
        throw new Error(`${name} failed`);
      }
      return name;
    };
  const first = turns.run(call('a', 30, true), 'k');
  const second = turns.run(call('b', 1), 'k');
  const beside = turns.run(call('c', 1), 'other');
  const third = turns.run(call('d', 1), 'k');
  await assert.rejects(first, /a failed/);
  assert.deepEqual(await Promise.all([second, beside, third]), ['b', 'c', 'd']);
  assert.deepEqual(
    seen.filter((line) => !line.startsWith('c')),
    ['a start', 'a end', 'b start', 'b end', 'd start', 'd end'],
    'a failed call holds up nobody, and the rest keep the order they were made in',
  );
  assert.ok(seen.indexOf('c end') < seen.indexOf('a end'), 'another key does not wait for this one');
  assert.equal(turns.waiting, 0, 'no key stays once its last call has settled');
  const unkeyed = new Turns();
  const order: number[] = [];
  await Promise.allSettled([
    unkeyed.run(async () => {
      await delay(10);
      order.push(1);
      throw new Error('first');
    }),
    unkeyed.run(() => {
      order.push(2);
      return Promise.resolve();
    }),
  ]);
  assert.deepEqual(order, [1, 2], 'an unkeyed queue serves one at a time too');
  assert.equal(unkeyed.waiting, 0);
  let unhandled = 0;
  const count = (): void => {
    unhandled += 1;
  };
  process.on('unhandledRejection', count);
  try {
    const late = unkeyed.run(() => Promise.reject(new Error('late')));
    await delay(20);
    await assert.rejects(late, /late/);
    assert.equal(unhandled, 0, 'a caller that attaches its handler late raises no unhandled rejection');
  } finally {
    process.off('unhandledRejection', count);
  }
}

/** The step's limit ends a command that will not end, and passes the exit code of one that does. */
export function testTheLimitedRunEndsACommandThatWillNotEndAndKeepsTheCodeOfOneThatDoes(): void {
  const limited = (minutes: string, script: string) =>
    spawnSyncHidden(process.execPath, ['scripts/run-limited.ts', minutes, process.execPath, '-e', script], {
      encoding: 'utf8',
      timeout: 60_000,
    });
  const began = Date.now();
  const stuck = limited('0.03', 'setInterval(() => {}, 1000)');
  assert.equal(stuck.status, 124, `a command past its limit is ended: ${stuck.stderr}`);
  assert.ok(Date.now() - began < 30_000, 'and ended near the limit');
  assert.match(stuck.stderr, /still running after 0\.03 minutes/);
  assert.equal(limited('1', 'process.exit(7)').status, 7, 'a command that ends keeps its own code');
  assert.equal(limited('1', '0').status, 0);
}

/** A timer a test leaves running is named at the end of the run, with the test that set it. */
export async function testATimerATestLeavesRunningIsNamedWithTheTestThatSetIt(): Promise<void> {
  const mine = 'testATimerATestLeavesRunningIsNamedWithTheTestThatSetIt';
  const left = setTimeout(() => undefined, 60_001);
  const quiet = setTimeout(() => undefined, 60_002);
  quiet.unref();
  const cleared = setTimeout(() => undefined, 60_003);
  clearTimeout(cleared);
  const repeating = setInterval(() => undefined, 60_004);
  const mineNow = (): { what: string; during: string | null }[] =>
    openTimers().filter((timer) => /^(timeout|interval) of 6000[1-4]ms$/.test(timer.what));
  assert.deepEqual(mineNow(), [
    { what: 'timeout of 60001ms', during: mine },
    { what: 'interval of 60004ms', during: mine },
  ]);
  assert.deepEqual(testsThatLeftTimers(mineNow()), [mine]);
  assert.deepEqual(testsThatLeftTimers([{ what: 'timeout of 5ms', during: null }]), ['the end of the run']);
  clearTimeout(left);
  clearInterval(repeating);
  assert.deepEqual(mineNow(), [], 'a timer cleared is no longer open');
  const fired = new Promise<void>((done) => {
    setTimeout(done, 5);
  });
  await fired;
  assert.deepEqual(
    openTimers().filter((timer) => timer.what === 'timeout of 5ms'),
    [],
    'a timer that fired is no longer open',
  );
}

/**
 * A disconnected language client leaves no timer. The close waits at most a second for the socket
 * to end, and a socket that ends at once must take that wait with it, since a ref'd timer left
 * pending holds the run, and a run that is busy elsewhere reports it as the test's.
 */
export async function testADisconnectedLanguageClientLeavesNoTimer(): Promise<void> {
  const mine = 'testADisconnectedLanguageClientLeavesNoTimer';
  await withFakeLanguageServer(
    (uri) => uri,
    async (port) => {
      const client = new GodotLSPClient(port, '127.0.0.1');
      await client.getDiagnostics(join(tmpdir(), 'gdharness-lsp-timer', 'timer.gd'), 'extends Node\n');
      await client.disconnect();
      assert.deepEqual(
        openTimers().filter((timer) => timer.during === mine && timer.what === 'timeout of 1000ms'),
        [],
        'the wait for the socket to end is cleared once it has',
      );
    },
  );
}

/**
 * An abandoned debug client leaves no timer. The close waits at most half a second for the socket
 * to end, and a socket that ends at once must take that wait with it.
 */
export async function testAnAbandonedDebugClientLeavesNoTimer(): Promise<void> {
  const mine = 'testAnAbandonedDebugClientLeavesNoTimer';
  const respond: FramedPeerHandler = (message, socket) => {
    socket.write(
      frameJsonRpc({
        seq: Number(message['seq']) + 100,
        type: 'response',
        request_seq: message['seq'],
        command: String(message['command']),
        success: true,
        body: { breakpoints: [] },
      }),
    );
  };
  await withFramedPeer(respond, async (port) => {
    const session = new GodotDAPClient(port, '127.0.0.1');
    await session.setBreakpoint('/game/main.gd', 1);
    await session.abandon();
    assert.deepEqual(
      openTimers().filter((timer) => timer.during === mine && timer.what === 'timeout of 500ms'),
      [],
      'the wait for the socket to end is cleared once it has',
    );
  });
}

/** A process a test leaves running is listed at the end of the run, dated to the test that started it. */
export async function testAProcessATestLeavesRunningIsListedWithTheTestThatStartedIt(): Promise<void> {
  const mine = 'testAProcessATestLeavesRunningIsListedWithTheTestThatStartedIt';
  const child = spawnHidden(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
  try {
    // The listing leaves out what started in the second before it asked, and POSIX dates a start
    // to the whole second.
    await delay(2_500);
    const listed = (await openChildren()).filter((open) => open.what.startsWith(`process ${child.pid} `));
    assert.equal(listed.length, 1, 'the process left running is listed');
    assert.equal(listed[0]?.during, mine);
  } finally {
    child.kill();
  }
}

/**
 * A test that starts the process's shared desktop helper and does not end it leaves nothing open
 * at the end of its run, because the runner ends the helper after each test. The run is a real one
 * of testAnEngineRunSaysHowItEnded, which starts engines in the runner's own process and never
 * retires the helper itself.
 */
export async function testATestThatLeavesTheDesktopHelperRunningLeavesItNoLongerThanItsOwnRun(): Promise<void> {
  if (process.platform !== 'win32') {
    console.log('desktop helper retire regression skipped (the helper is Windows only)');
    return;
  }
  const inner = 'testAnEngineRunSaysHowItEnded';
  const said = await runHidden(process.execPath, ['test/regressions.ts', inner], { timeout: 240_000 }).then(
    ({ stdout, stderr }) => `${stdout}\n${stderr}`,
    (error: unknown) =>
      assert.fail(
        `the run of ${inner} failed:\n${isRecord(error) ? `${String(error['stdout'])}\n${String(error['stderr'])}` : String(error)}`,
      ),
  );
  assert.doesNotMatch(said, /still open at the end of the run/, `the run leaves nothing open:\n${said}`);
}
