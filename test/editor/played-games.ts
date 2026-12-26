import assert from 'node:assert/strict';
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { frameFunctionsFor, queuedMessagesOf } from '../../src/profile-capture.js';
import { SERVER_VERSION } from '../../src/server-version.js';
import { hook } from '../support/editor/hook.js';
import { type Editor, GAME_STOP_TIMEOUT_MS } from '../support/editor/session.js';
import { asArray, asNumber, get, text } from '../support/json.js';

const SHARED_DEBUGGER_PORT = 6007;

export async function testAPlayedGameIsProfiled({ call, attempt, play, project }: Editor): Promise<void> {
  await attempt('editor_run', { op: 'stop' });
  const twice = async (times: number): Promise<void> => {
    for (let round = 0; round < times; round += 1) {
      await call('runtime_invoke', {
        projectPath: project,
        op: 'call',
        nodePath: '/root/Main',
        method: '_twice',
        args: [round],
      });
    }
  };
  const callsOfTwice = async (expected: number): Promise<number> => {
    const deadline = Date.now() + 10_000;
    for (;;) {
      const profile = await call('editor_run', { op: 'profile', limit: 100 });
      const row = asArray(get(profile, 'functions')).find((one) => get(one, 'function') === '_twice');
      const calls = row === undefined ? 0 : asNumber(get(row, 'calls'), 'calls');
      if (calls >= expected || Date.now() >= deadline) {
        return calls;
      }
      await delay(250);
    }
  };
  try {
    const started = await play({ profile: true, engineCalls: true });
    assert.match(
      String(get(started, 'profile', 'totals')),
      /^On from the game's start, through the editor's debugger session\./,
      `the start says the profiler is on, and whose: ${JSON.stringify(started)}`,
    );
    assert.equal(get(started, 'profile', 'on'), true, JSON.stringify(started));
    const held = await hook(project, { op: 'profile_held' });
    assert.deepEqual(
      [get(held, 'profiled'), get(held, 'frameFunctions'), get(held, 'engineCalls')],
      [true, frameFunctionsFor(queuedMessagesOf(readFileSync(join(project, 'project.godot'), 'utf8'))), true],
      `the profiler went on with the cap the server asked for: ${JSON.stringify(held)}`,
    );
    await twice(25);
    assert.equal(
      await callsOfTwice(26),
      26,
      "every call of a play profiled from its start, _ready's own included",
    );
    const first = await call('editor_run', { op: 'profile', limit: 100 });
    assert.equal(get(first, 'through'), 'editor', JSON.stringify(first));
    assert.equal(get(first, 'connected'), true, JSON.stringify(first));
    assert.ok(
      asNumber(get(first, 'frames'), 'frames') > 0,
      `frames reached the editor: ${JSON.stringify(first)}`,
    );

    const asked = Date.now();
    await attempt('runtime_invoke', {
      projectPath: project,
      op: 'call',
      nodePath: '/root/Main',
      method: 'leave',
    });
    let gone = -1;
    while (Date.now() - asked < 10_000) {
      if (get(await call('editor_status', {}), 'game', 'playingInEditor', 'playing') === false) {
        gone = Date.now() - asked;
        break;
      }
      await delay(50);
    }
    const whole = await call('editor_run', { op: 'profile', limit: 100 });
    assert.equal(get(whole, 'complete'), true, `the totals arrived: ${JSON.stringify(whole)}`);
    const ready = asArray(get(whole, 'functions')).find((one) => get(one, 'function') === '_ready');
    assert.ok(
      asNumber(get(ready, 'engineMs'), `_ready's add_child calls are engine time: ${JSON.stringify(whole)}`) >
        0,
      JSON.stringify(whole),
    );
    assert.ok(
      gone >= 0 && gone < 2000,
      `the game left ${gone}ms after it was asked to, so the editor answered its word that the totals were sent`,
    );

    await attempt('editor_run', { op: 'stop' });
    await play();
    await twice(5);
    const switched = await call('editor_run', { op: 'profile' });
    assert.equal(
      get(switched, 'started'),
      true,
      `asking switches the profiler on: ${JSON.stringify(switched)}`,
    );
    assert.match(
      String(get(switched, 'note')),
      /switched on now.*its first frame has arrived/,
      JSON.stringify(switched),
    );
    assert.equal(
      get(await hook(project, { op: 'profile_held' }), 'frameFunctions'),
      frameFunctionsFor(queuedMessagesOf(readFileSync(join(project, 'project.godot'), 'utf8'))),
      'and with the cap the server asked for, as the armed start had',
    );
    await twice(10);
    assert.equal(await callsOfTwice(10), 10, 'only the calls after the profiler went on');
    const untimed = await call('editor_run', { op: 'profile', limit: 100 });
    assert.deepEqual(
      asArray(get(untimed, 'functions')).filter((one) => get(one, 'engineMs') !== undefined),
      [],
      `no row has engineMs without engineCalls: ${JSON.stringify(untimed)}`,
    );
    assert.match(String(get(untimed, 'note')), /engineCalls: true/, JSON.stringify(untimed));
  } finally {
    await attempt('editor_run', { op: 'stop' });
  }
}

export async function testAnEditDoesNotReachTheRunningGame({
  call,
  attempt,
  play,
  project,
}: Editor): Promise<void> {
  await attempt('editor_run', { op: 'stop' });
  const game = { projectPath: project };
  const source = join(project, 'main.gd');
  const before = readFileSync(source, 'utf8');
  const asked = { ...game, op: 'call', nodePath: '/root/Main', method: '_twice', args: [4] };
  try {
    await play();
    assert.equal(
      get(await call('runtime_invoke', asked), 'result'),
      8,
      'the running game should answer from the code it started with',
    );

    const changed = before.replace('\treturn n * 2', '\treturn n * 3');
    assert.notEqual(changed, before, 'the fixture should still hold the line this rewrites');
    writeFileSync(source, changed);
    const searched = await call('project_search', {
      projectPath: project,
      query: 'return n * 3',
      fileTypes: ['gd'],
    });
    assert.match(
      text(searched),
      /main\.gd/,
      `the edit should be on disk where the tools read it: ${text(searched)}`,
    );

    await delay(3000);

    assert.equal(
      get(await call('runtime_invoke', asked), 'result'),
      8,
      'and should still answer from it after the file under it changed',
    );

    await call('editor_run', { op: 'stop' });
    await play();
    assert.equal(
      get(await call('runtime_invoke', asked), 'result'),
      12,
      'a game started after the edit should answer from the edited file',
    );
  } finally {
    writeFileSync(source, before);
    await attempt('editor_run', { op: 'stop' });
  }
}

export async function testTheDebuggerGetsAPortOfItsOwn({ call, attempt, play }: Editor): Promise<void> {
  await attempt('editor_run', { op: 'stop' });

  try {
    const took = asNumber(get(await play(), 'debugPort'), 'debugPort');
    assert.notEqual(took, SHARED_DEBUGGER_PORT, 'the editor should not play on the shared default');
    assert.ok(took > 0 && took <= 65535, `and what it took should be a port: ${took}`);
    assert.equal(
      get(await call('editor_status', {}), 'editor', 'debugPort'),
      took,
      'and the editor should report the one it is on',
    );

    const deadline = Date.now() + GAME_STOP_TIMEOUT_MS;
    let said = '';
    while (!said.includes('the game said 4') && Date.now() < deadline) {
      said += (await attempt('editor_output', {})).text;
      if (!said.includes('the game said 4')) await delay(500);
    }
    assert.match(said, /the game said 4/, `the console should reach the editor: ${said}`);
  } finally {
    await attempt('editor_run', { op: 'stop' });
  }
}

export async function testTheGameIsHandedItsOwnArguments({
  call,
  attempt,
  play,
  project,
}: Editor): Promise<void> {
  await attempt('editor_run', { op: 'stop' });

  try {
    const run = await play({ headless: true, args: ['--fixture-flag=7', '--quiet'] });
    assert.equal(
      get(run, 'through'),
      'gdharness',
      `a run with arguments should be started here: ${JSON.stringify(run)}`,
    );
    assert.match(
      text(get(run, 'message')),
      /Its debugger is the keeper holding it rather than the editor/,
      'and the answer should say what its debugger is, since the editor is not holding it',
    );

    const given = await call('runtime_invoke', {
      projectPath: project,
      op: 'call',
      nodePath: '/root/Main',
      method: 'given_args',
    });
    const whole = await call('runtime_invoke', {
      projectPath: project,
      op: 'call',
      nodePath: '/root/Main',
      method: 'given_command_line',
    });
    assert.deepEqual(
      asArray(get(given, 'result'), 'result'),
      ['--fixture-flag=7', '--quiet'],
      `the game should be handed what the caller asked for, and its command line was ${JSON.stringify(whole)}`,
    );

    const refused = await attempt('editor_run', { projectPath: project, args: [7] });
    assert.match(
      refused.text,
      /editor_run takes args\[0\] as string, not 7\./,
      `arguments that are not strings should be refused: ${refused.text}`,
    );
  } finally {
    await attempt('editor_run', { op: 'stop' });
  }
}

export async function testAPlayedRunsConsoleArrivesOnItsOwn({ call, play, project }: Editor): Promise<void> {
  await play();

  const started = Date.now();
  const until = started + GAME_STOP_TIMEOUT_MS;
  let said = '';
  while (!said.includes('the game said 4') && Date.now() < until) {
    const output = await call('editor_output', {});
    said = asArray(get(output, 'entries'), 'entries')
      .map((entry) => text(get(entry, 'text')))
      .join('\n');
    if (!said.includes('the game said 4')) await delay(500);
  }
  const waited = Date.now() - started;
  assert.match(said, /the game said 4/, `the console should reach editor_output: ${said}`);
  console.log(`  an editor-played run's first line reached editor_output in ${waited}ms`);
  assert.ok(waited < 15_000, `and without a wait nobody would sit through: ${waited}ms`);

  await call('runtime_invoke', {
    projectPath: project,
    op: 'call',
    nodePath: '/root/Main',
    method: 'announce',
  });
  await delay(1000);

  await play();
  const second = Date.now() + GAME_STOP_TIMEOUT_MS;
  let lines: string[] = [];
  while (!lines.some((line) => line.includes('the game said 4')) && Date.now() < second) {
    lines = asArray(get(await call('editor_output', {}), 'entries'), 'entries').map((entry) =>
      text(get(entry, 'text')),
    );
    if (!lines.some((line) => line.includes('the game said 4'))) await delay(500);
  }
  assert.ok(
    lines.some((line) => line.includes('the game said 4')),
    `the second run's own console should be there: ${lines.join('\n')}`,
  );
  assert.equal(
    lines.filter((line) => line.includes('the first run said its piece')).length,
    0,
    `and the run before it should not be:\n${lines.join('\n')}`,
  );

  const running = await call('editor_output', {});
  const path = text(get(running, 'transcript'));
  assert.ok(path.length > 0, `an editor-played run should name its transcript: ${text(running)}`);
  const atFirst = statSync(path).size;
  await call('runtime_invoke', {
    projectPath: project,
    op: 'call',
    nodePath: '/root/Main',
    method: 'announce',
  });
  const grown = Date.now() + 15_000;
  let after = atFirst;
  while (after === atFirst && Date.now() < grown) {
    await delay(250);
    after = statSync(path).size;
  }
  assert.ok(after > atFirst, `the file should grow with the run, not with the polling: ${atFirst}`);
  assert.match(readFileSync(path, 'utf8'), /the first run said its piece/, 'and hold what was printed');

  const asked = await call('editor_output', { cpu: true });
  const pid = asNumber(get(asked, 'pid'), 'a played game that announced is named by that number');
  const status = await call('editor_status', {});
  assert.equal(pid, asNumber(get(status, 'game', 'runtimes', 0, 'pid')));
  assert.equal(
    get(status, 'game', 'runtimes', 0, 'editorPid'),
    asNumber(get(status, 'editor', 'editorPid'), 'the editor should say which process it is'),
    `the played game announces the editor that played it: ${text(status)}`,
  );
  const cpuSeconds = get(asked, 'cpuSeconds');
  assert.ok(
    (typeof cpuSeconds === 'number' && cpuSeconds >= 0) ||
      text(get(asked, 'note')).includes('this platform would not say what the run has used'),
    `and asked by it: ${text(asked)}`,
  );

  const before = await call('editor_status', {});
  const announced = asArray(get(before, 'game', 'runtimes')).map((one) => asNumber(get(one, 'pid')));
  assert.equal(announced.length, 1, `one game should be announced before the stop: ${text(before)}`);
  const ended = await call('editor_run', { op: 'stop' });
  assert.equal(get(ended, 'stopped'), true, `the run should stop: ${text(ended)}`);
  assert.equal(
    get(ended, 'endedPid'),
    announced[0],
    `an editor-played run is named by the process its game announced: ${text(ended)}`,
  );
  assert.match(
    text(get(ended, 'note')),
    /is not the editor's to stop and was not signalled\. andChildren ends/,
    `and what a stop does not reach is said, with the argument that reaches it: ${text(ended)}`,
  );
}

export async function testEditorRestart({ call, refusal, project }: Editor): Promise<void> {
  const before = get(await call('editor_status', {}), 'editor');
  assert.equal(
    get(before, 'addonVersion'),
    SERVER_VERSION,
    'the editor should report the version of the addon it loaded',
  );
  assert.equal(get(before, 'addonIsStale'), false, 'which is the one this server ships');
  assert.equal(typeof get(before, 'editorPid'), 'number', 'and say which process it is');

  assert.match(
    await refusal('editor_launch', { projectPath: project, op: 'open' }),
    /already connected.*editor_launch restart/s,
    'opening a second editor should be refused while one is connected',
  );

  assert.match(
    await refusal('editor_launch', { op: 'restart' }),
    /headless/,
    'a headless editor should refuse to restart, and say why',
  );

  const after = get(await call('editor_status', {}), 'editor');
  assert.equal(get(after, 'connected'), true, 'and still be there afterwards');
  assert.equal(
    get(after, 'editorPid'),
    get(before, 'editorPid'),
    'as the same process, since a refused restart must not have restarted anything',
  );
}
