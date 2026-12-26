import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { alive } from '../../src/alive.js';
import { GodotDAPClient } from '../../src/dap_client.js';
import { readLatestRun } from '../../src/run-record.js';
import { BREAK_LINE } from '../support/editor/project.js';
import {
  accountOf,
  CONNECT_TIMEOUT_MS,
  type Editor,
  exited,
  GAME_STOP_TIMEOUT_MS,
  SERVER_ACCOUNT_CHARS,
  stackWithin,
  TOOL_TIMEOUT_MS,
  withEditor,
} from '../support/editor/session.js';
import { asArray, asNumber, get, text } from '../support/json.js';
import { parseTextContent, textOf } from '../support/json-rpc.js';
import { ServerProcess } from '../support/server.js';

function withTheAccountOf(server: ServerProcess, failure: unknown): Error {
  return new Error(
    `${failure instanceof Error ? failure.stack : String(failure)}\n\nThe replacement server's last ${SERVER_ACCOUNT_CHARS} characters:\n${accountOf(server)}`,
  );
}

export async function testAPlayedRunOutlivesTheServerUnderIt(godotPath: string): Promise<void> {
  await withEditor(godotPath, async (own) => {
    const started = await own.play({ op: 'start', headless: true });
    assert.equal(get(started, 'started'), true, `the editor should have played the scene: ${text(started)}`);
    assert.equal(get(started, 'through'), 'editor', `the editor should be the one playing: ${text(started)}`);
    const latest = readLatestRun(own.project, String(own.serverEnv['GDHARNESS_RUNTIME_DIR']));
    assert.deepEqual(
      [latest === null, latest?.pid],
      [false, null],
      `a played run is written down as the latest started: ${JSON.stringify(latest)}`,
    );
    const pid = asNumber(get(started, 'runtime', 'pid'), 'the played run needs a process of its own');
    assert.ok(pid > 0 && alive(pid), `the run should be up before anything is replaced: ${text(started)}`);

    own.server.child.stdin?.end();
    await exited(own.server.child);
    assert.ok(own.server.exited, 'the server should be gone, or nothing below is a test of anything');

    await delay(2500);
    assert.ok(
      alive(pid),
      'a game the editor is playing must outlive the server that was talking to its debugger',
    );

    const replacement = new ServerProcess({ env: own.serverEnv });
    try {
      await replacement.initialize('played-run-fixture');
      const answered = async (name: string, args: Record<string, unknown>): Promise<unknown> =>
        parseTextContent(await replacement.request('tools/call', { name, arguments: args }, TOOL_TIMEOUT_MS));

      const until = Date.now() + CONNECT_TIMEOUT_MS;
      let back = false;
      while (!back && Date.now() < until) {
        back = get(await answered('editor_status', {}), 'editor', 'connected') === true;
        if (!back) await delay(500);
      }
      assert.ok(back, 'the editor should reach the replacement server, or the rest proves nothing');

      const found = await answered('editor_status', {});
      assert.equal(
        get(found, 'game', 'playingInEditor', 'playing'),
        true,
        `the replacement should see the run the editor is still playing: ${text(found)}`,
      );
      assert.equal(
        get(found, 'game', 'processActive'),
        true,
        `and that it is a process rather than a record: ${text(found)}`,
      );
      const picked = await answered('editor_output', {});
      assert.equal(get(picked, 'heldAt'), null, `a running game picked up is not held: ${text(picked)}`);
      const stopResponse = await replacement.request(
        'tools/call',
        { name: 'editor_run', arguments: { op: 'stop' } },
        TOOL_TIMEOUT_MS,
      );
      const ended = parseTextContent(stopResponse);
      assert.equal(
        get(ended, 'stopped'),
        true,
        `and be able to end it, rather than: ${textOf(stopResponse) ?? text(ended)}`,
      );
      assert.equal(get(ended, 'through'), 'editor', `through the editor that owns it: ${text(ended)}`);
      await delay(1500);
      assert.ok(!alive(pid), 'after which the game is actually gone, rather than reported gone');
    } catch (error) {
      throw withTheAccountOf(replacement, error);
    } finally {
      await replacement.stop();
    }
  });
}

export async function testAHeldGameIsStillHeldForTheReplacement(godotPath: string): Promise<void> {
  await withEditor(godotPath, async (own) => {
    const pid = await holdAGameAtABreakpoint(own);
    await checksTheReplacementOfAHeldGame(own, pid);
  });
}

type Answered = (name: string, args: Record<string, unknown>) => Promise<unknown>;

async function holdAGameAtABreakpoint(own: Editor): Promise<number> {
  const mainScript = { projectPath: own.project, scriptPath: 'res://main.gd' };
  await own.call('debug_breakpoint', { ...mainScript, op: 'set', line: BREAK_LINE });
  const run = await own.play({ op: 'start', headless: true });
  assert.equal(get(run, 'through'), 'editor', `the editor should be the one playing: ${text(run)}`);
  const pid = asNumber(get(run, 'runtime', 'pid'), 'the played run needs a process of its own');
  await stackWithin(own.attempt, 'the game should stop at the breakpoint', (stack) => stack.length > 0);

  const before = await own.call('editor_output', {});
  assert.equal(
    get(before, 'heldAt', 'reason'),
    'breakpoint',
    `held, seen by the first server: ${text(before)}`,
  );
  const waitAsked = Date.now();
  const waited = await own.call('editor_run', { op: 'wait', timeoutMs: 60_000 });
  const waitedMs = Date.now() - waitAsked;
  assert.equal(get(waited, 'heldAt', 'reason'), 'breakpoint', `a wait says where: ${text(waited)}`);
  assert.ok(waitedMs < 15_000, `and answered in ${waitedMs}ms: ${text(waited)}`);

  const second = new GodotDAPClient(own.dapPort);
  await second.connect();
  await second.attach();
  assert.ok(second.isStopped(), 'a session attaching to a held game learns that it is held');
  assert.equal(second.whereItStopped()?.reason, 'attached', 'and says how it came to know');
  const seen = await second.getStackTrace();
  assert.equal(get(seen[0], 'line'), BREAK_LINE, `on the line it is held at: ${JSON.stringify(seen[0])}`);
  await second.abandon();
  const stillSaid = await own.attempt('debug_state', { op: 'stack' });
  const still = stillSaid.ok ? asArray(stillSaid.answer, 'stackFrames') : [];
  assert.equal(get(still[0], 'line'), BREAK_LINE, `and asking did not release it: ${stillSaid.text}`);

  own.server.child.stdin?.end();
  await exited(own.server.child);
  assert.ok(own.server.exited, 'the server should be gone, or nothing below is a test of anything');
  await delay(1500);
  assert.ok(alive(pid), 'the game outlives the server that was holding it');
  return pid;
}

async function checksTheReplacementOfAHeldGame(own: Editor, pid: number): Promise<void> {
  const replacement = new ServerProcess({ env: own.serverEnv });
  try {
    await replacement.initialize('held-game-fixture');
    const answered: Answered = async (name, args) =>
      parseTextContent(await replacement.request('tools/call', { name, arguments: args }, TOOL_TIMEOUT_MS));
    await waitForTheEditorToReach(answered);
    await checksTheReplacementFindsItHeld(replacement, answered);
    await releasesThroughTheReplacement(own, replacement, answered);
    await waitsForTheGameToTick(own, replacement);
    await stopsTheReleasedGame(replacement, pid);
    await replaysTheBreakpoint(own, answered);
  } catch (error) {
    throw withTheAccountOf(replacement, error);
  } finally {
    await replacement.stop();
  }
}

async function waitForTheEditorToReach(answered: Answered): Promise<void> {
  const until = Date.now() + CONNECT_TIMEOUT_MS;
  let back = false;
  while (!back && Date.now() < until) {
    back = get(await answered('editor_status', {}), 'editor', 'connected') === true;
    if (!back) await delay(500);
  }
  assert.ok(back, 'the editor should reach the replacement server, or the rest proves nothing');
}

async function checksTheReplacementFindsItHeld(
  replacement: ServerProcess,
  answered: Answered,
): Promise<void> {
  const output = await answered('editor_output', {});
  assert.equal(
    get(output, 'heldAt', 'reason'),
    'unanswered',
    `the replacement finds the game held, from the runtime not answering: ${text(output)}`,
  );
  assert.equal(get(output, 'heldUnknown'), undefined, 'and does not also say it could not tell');
  const stack = await replacement.request(
    'tools/call',
    { name: 'debug_state', arguments: { op: 'stack' } },
    TOOL_TIMEOUT_MS,
  );
  assert.match(
    textOf(stack) ?? '',
    /The game is held, and this server cannot read its stack/,
    `and the stack refusal says held and why it cannot be read, not running: ${textOf(stack)}`,
  );
}

async function releasesThroughTheReplacement(
  own: Editor,
  replacement: ServerProcess,
  answered: Answered,
): Promise<void> {
  const bystander = new GodotDAPClient(own.dapPort);
  await bystander.connect();
  assert.equal(bystander.holdIsKnown(), false, 'a bare connection opened now has been told nothing');

  const released = await replacement.request(
    'tools/call',
    { name: 'debug_control', arguments: { op: 'continue' } },
    TOOL_TIMEOUT_MS,
  );
  assert.equal(
    get(parseTextContent(released), 'continued'),
    true,
    `continue through the replacement: ${textOf(released)}`,
  );
  const afterwards = await answered('editor_output', {});
  assert.equal(get(afterwards, 'heldAt'), null, `and the session now knows it runs: ${text(afterwards)}`);
  const toldToo = Date.now() + 5000;
  while (!bystander.holdIsKnown() && Date.now() < toldToo) {
    await delay(50);
  }
  assert.ok(bystander.holdIsKnown(), 'a continue by another client is reported to every connection');
  assert.equal(bystander.isStopped(), false, 'as a game that runs');
  await bystander.abandon();
}

async function waitsForTheGameToTick(own: Editor, replacement: ServerProcess): Promise<void> {
  const patience = Date.now() + GAME_STOP_TIMEOUT_MS;
  let ticked = 0;
  let lastAnswer = '';
  while (ticked === 0 && Date.now() < patience) {
    const ticksResponse = await replacement.request(
      'tools/call',
      {
        name: 'runtime_inspect',
        arguments: {
          projectPath: own.project,
          op: 'property',
          nodePath: '/root/Main',
          property: 'ticks',
        },
      },
      TOOL_TIMEOUT_MS,
    );
    lastAnswer = textOf(ticksResponse) ?? '';
    const value = get(parseTextContent(ticksResponse), 'value');
    ticked = typeof value === 'number' ? value : 0;
    if (ticked === 0) await delay(500);
  }
  assert.ok(ticked > 0, `a released game ticks, which a held one cannot: ${lastAnswer}`);
}

async function stopsTheReleasedGame(replacement: ServerProcess, pid: number): Promise<void> {
  const ended = parseTextContent(
    await replacement.request(
      'tools/call',
      { name: 'editor_run', arguments: { op: 'stop' } },
      TOOL_TIMEOUT_MS,
    ),
  );
  assert.equal(get(ended, 'stopped'), true, `the replacement should be able to end it: ${text(ended)}`);
  await delay(1500);
  assert.ok(!alive(pid), 'after which the game is gone');
}

async function replaysTheBreakpoint(own: Editor, answered: Answered): Promise<void> {
  const one = [{ scriptPath: 'res://main.gd', lines: [BREAK_LINE] }];
  const replayed = await answered('editor_run', {
    projectPath: own.project,
    op: 'start',
    headless: true,
  });
  assert.deepEqual(
    get(replayed, 'breakpoints'),
    one,
    `a play through the replacement sends the breakpoint the first server set: ${text(replayed)}`,
  );
  const stopsAgain = Date.now() + GAME_STOP_TIMEOUT_MS;
  let reason: unknown = null;
  while (reason !== 'breakpoint' && Date.now() < stopsAgain) {
    reason = get(await answered('editor_output', {}), 'heldAt', 'reason');
    if (reason !== 'breakpoint') await delay(500);
  }
  assert.equal(reason, 'breakpoint', 'and the game stops on it, for a server that never set it');
  const cleared = await answered('debug_breakpoint', {
    projectPath: own.project,
    scriptPath: 'res://main.gd',
    op: 'remove',
    line: BREAK_LINE,
  });
  assert.deepEqual(get(cleared, 'held'), [], `the replacement can take it off again: ${text(cleared)}`);
  await answered('editor_run', { op: 'stop' });
}
