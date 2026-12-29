import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GodotDAPClient } from '../../src/dap-client.js';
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
import { ServerProcess, unansweredBy } from '../support/server.js';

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

function endLeftProcess(pidFile: string): void {
  try {
    process.kill(Number(readFileSync(pidFile, 'utf8')), 'SIGKILL');
  } catch {
    // Already gone, or never started.
  }
}

export function testTheLimitedRunGivesUpWhenItsKillEndsNothing(): void {
  const folder = mkdtempSync(join(tmpdir(), 'gdharness-unkilled-'));
  const pidFile = join(folder, 'pid');
  const lives = `require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setTimeout(() => {}, 120000)`;
  try {
    const gaveUp = spawnSyncHidden(
      process.execPath,
      [
        '--preload',
        './test/support/kill-nothing.ts',
        'scripts/run-limited.ts',
        '0.03',
        process.execPath,
        '-e',
        lives,
      ],
      { stdio: 'ignore', timeout: 60_000 },
    );
    assert.equal(gaveUp.status, 124, 'the run ends although its command never did');
  } finally {
    endLeftProcess(pidFile);
    rmSync(folder, { recursive: true, force: true });
  }
}

export async function testACaseRunPastItsTimeNamesTheCallsStillUnanswered(): Promise<void> {
  const mine = 'testACaseRunPastItsTimeNamesTheCallsStillUnanswered';
  const folder = mkdtempSync(join(tmpdir(), 'gdharness-unanswered-'));
  const entry = join(folder, 'silent.js');
  writeFileSync(entry, 'process.stdin.resume();\n');
  const server = new ServerProcess({ entry });
  try {
    const call = server.request('tools/call', { name: 'project_export', arguments: { op: 'run' } });
    call.catch(() => undefined);
    assert.match(
      unansweredBy(mine),
      /^\nwaiting on tools\/call project_export run \(id 1\), sent [\d.]+s ago$/,
    );
    await server.stop();
    await assert.rejects(call, /Server exited before answering/);
    assert.equal(unansweredBy(mine), '', 'a call that has ended is waited on no longer');
  } finally {
    await server.stop();
    rmSync(folder, { recursive: true, force: true });
  }
}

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

export async function testAProcessATestLeavesRunningIsListedWithTheTestThatStartedIt(): Promise<void> {
  const mine = 'testAProcessATestLeavesRunningIsListedWithTheTestThatStartedIt';
  const child = spawnHidden(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
  try {
    await delay(2_500);
    const listed = (await openChildren()).filter((open) => open.what.startsWith(`process ${child.pid} `));
    assert.equal(listed.length, 1, 'the process left running is listed');
    assert.equal(listed[0]?.during, mine);
  } finally {
    child.kill();
  }
}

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
