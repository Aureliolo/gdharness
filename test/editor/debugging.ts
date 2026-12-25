import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { setTimeout as delay } from 'node:timers/promises';
import { readBreakpointNote } from '../../src/breakpoint-note.js';
import { GodotDAPClient } from '../../src/dap_client.js';
import { BREAK_LINE } from '../support/editor/project.js';
import { type Editor, GAME_STOP_TIMEOUT_MS, stackWithin } from '../support/editor/session.js';
import { asArray, asNumber, get, text } from '../support/json.js';

export async function testDebugging({ call, refusal, attempt, play, project }: Editor): Promise<void> {
  const mainScript = { projectPath: project, scriptPath: 'res://main.gd' };

  const noStack = await refusal('debug_state', { op: 'stack' });
  assert.match(noStack, /no debug session to answer for/, noStack);
  assert.match(noStack, /editor_run start/, `a stack with nothing playing names what starts one: ${noStack}`);
  assert.match(
    await refusal('debug_control', { op: 'continue' }),
    /no debug session to answer for/,
    'and so should a step asked for with nothing playing',
  );

  await call('debug_breakpoint', { ...mainScript, op: 'set', line: BREAK_LINE });

  const run = await play();
  assert.equal(get(run, 'through'), 'editor', 'the editor should be the one playing it');

  const frames = await stackWithin(
    attempt,
    'the game should stop at the breakpoint',
    (stack) => stack.length > 0,
  );
  assert.equal(get(frames[0], 'name'), '_ready', 'in the function the breakpoint is in');
  assert.equal(get(frames[0], 'line'), BREAK_LINE, 'on the line it was set on');

  const scopes = asArray(get(await call('debug_state', { op: 'variables' }), 'scopes'), 'scopes');
  assert.deepEqual(
    scopes.map((scope) => text(get(scope, 'name'))),
    ['Locals', 'Members', 'Globals'],
    'all three scopes should have arrived, not the empty list the first ask answers with',
  );
  const named = scopes.flatMap((scope) => asArray(get(scope, 'variables'), 'variables'));
  const total = named.find((variable) => text(get(variable, 'name')) === 'total');
  assert.ok(total, `total should be in scope at the breakpoint; saw ${JSON.stringify(named)}`);
  assert.match(text(get(total, 'value')), /\b4\b/, 'and should read as the 4 the line above worked out');
  const unnamed = await call('debug_state', { op: 'evaluate', expression: 'no_such_name' });
  assert.deepEqual(
    [get(unnamed, 'failed'), get(unnamed, 'note')],
    ["Invalid named index 'no_such_name' for base type Object", undefined],
    JSON.stringify(unnamed),
  );
  const reported = await call('editor_output', {});
  assert.ok(
    asArray(get(reported, 'entries'), 'entries').some(
      (entry) =>
        get(entry, 'raisedBy') === 'debug_state evaluate' &&
        text(get(entry, 'text')).includes('no_such_name'),
    ) && get(reported, 'errors') === 0,
    `the expression's error is the evaluate's: ${JSON.stringify(reported)}`,
  );

  const over = await call('debug_control', { op: 'step_over' });
  assert.equal(get(over, 'heldAgain'), true, `the step should stop the game again: ${JSON.stringify(over)}`);
  const overStack = asArray(get(over, 'stack'), 'stack');
  assert.ok(
    overStack.length > 0 && asNumber(get(overStack[0], 'line')) > BREAK_LINE,
    `the step's answer should have the game held past line ${BREAK_LINE}: ${JSON.stringify(over)}`,
  );

  // Godot's adapter implements req_next and req_stepIn and nothing for stepOut, so that request is never
  // answered.
  const into = await call('debug_control', { op: 'step_into' });
  const inside = asArray(get(into, 'stack'), 'stack');
  assert.equal(
    inside.length > 0 ? text(get(inside[0], 'name')) : '',
    '_twice',
    `step_into's answer should have the game inside the function that line calls: ${JSON.stringify(into)}`,
  );
  assert.ok(inside.length > 1, 'with the caller still under it on the stack');

  await call('debug_control', { op: 'continue' });

  const printed = Date.now() + GAME_STOP_TIMEOUT_MS;
  let adapter = '';
  while (!adapter.includes('the game said 4') && Date.now() < printed) {
    adapter = asArray(get(await call('debug_state', { op: 'output' }), 'output'), 'output')
      .map(text)
      .join('\n');
    if (!adapter.includes('the game said 4')) await delay(500);
  }
  assert.match(adapter, /the game said 4/, `the adapter should have the game's console: ${adapter}`);

  const output = await call('editor_output', {});
  assert.equal(get(output, 'through'), 'editor', 'the console should come from the editor session');
  const console_ = asArray(get(output, 'entries'), 'entries')
    .map((entry) => text(get(entry, 'text')))
    .join('\n');
  assert.match(console_, /the game said 4/, `and reach editor_output; it carried:\n${console_}`);

  assert.match(
    await refusal('debug_control', { op: 'pause' }),
    /A game the editor plays cannot be paused from here: Godot's debug adapter answers a pause by reporting the game stopped and leaving it running/,
    'a pause of an editor-played game is refused with the reason',
  );

  assert.match(
    await refusal('debug_control', { op: 'step_out' }),
    /A game the editor plays cannot be stepped out of a function from here: Godot's debug adapter implements no stepOut/,
    'step_out of an editor-played game is refused: the adapter never answers a stepOut request',
  );

  assert.match(
    await refusal('debug_state', { op: 'stack' }),
    /running, not stopped.*debug_breakpoint set/s,
    'a stack asked for while the game runs should say so and name what stops it',
  );

  await call('debug_breakpoint', { ...mainScript, op: 'remove', line: BREAK_LINE });
}

export async function testAnErrorTheGameBrokeOnIsReported({
  call,
  attempt,
  play,
  project,
}: Editor): Promise<void> {
  const game = { projectPath: project };
  await play();
  const reached = await attempt('runtime_inspect', { ...game, op: 'tree', nodePath: '/root' });
  assert.ok(reached.ok, `the game should be answering before it is broken: ${reached.text}`);

  const clean = await call('editor_output', {});
  assert.equal(get(clean, 'clean'), true, 'a game that has not broken should read as clean');
  assert.equal(get(clean, 'heldAt'), null, 'and as held nowhere');

  await attempt('runtime_invoke', {
    ...game,
    op: 'call',
    nodePath: '/root/Main',
    method: 'break_on_purpose',
  });

  const broke = Date.now() + GAME_STOP_TIMEOUT_MS;
  let output = await call('editor_output', {});
  while (get(output, 'clean') !== false && Date.now() < broke) {
    await delay(500);
    output = await call('editor_output', {});
  }
  assert.equal(
    get(output, 'clean'),
    false,
    `a game broken on an error is not a clean run: ${JSON.stringify(output)}`,
  );
  assert.equal(
    asNumber(get(output, 'errors')),
    1,
    `and the error is counted once: ${JSON.stringify(output)}`,
  );

  const said = asArray(get(output, 'entries'), 'entries').filter(
    (entry) => text(get(entry, 'severity')) === 'error',
  );
  assert.equal(said.length, 1, `the error should be one entry: ${JSON.stringify(output)}`);
  assert.equal(
    text(get(said[0], 'source')),
    'transcript',
    "the game's own report, read through the transcript",
  );
  assert.match(
    text(get(said[0], 'text')),
    /null/i,
    `carrying the engine's own words: ${JSON.stringify(said)}`,
  );
  assert.match(
    asArray(get(said[0], 'detail')).map(text).join('\n'),
    /at: break_on_purpose \(res:\/\/main\.gd:\d+\)/,
    `and where it broke: ${JSON.stringify(said)}`,
  );

  assert.equal(get(output, 'heldAt', 'reason'), 'exception', 'and the console says it is held');
  const status = await call('editor_status', {});
  assert.equal(
    get(status, 'game', 'heldAt', 'reason'),
    'exception',
    `and editor_status says the same about the same run: ${text(status)}`,
  );

  const asked = Date.now();
  const refused = await attempt('runtime_inspect', { ...game, op: 'tree', nodePath: '/root' });
  const waited = Date.now() - asked;
  assert.equal(refused.ok, false, `a runtime call to a held game is refused: ${refused.text}`);
  assert.match(refused.text, /held by the editor's debugger, on an error: .*null/i, refused.text);
  assert.match(refused.text, /debug_control continue lets it go/, refused.text);
  assert.ok(waited < 5000, `and refused at once rather than after the runtime timeout: ${waited}ms`);

  const counted = asNumber(get(output, 'errors'));
  assert.equal(
    asNumber(get(await call('editor_output', {}), 'errors')),
    counted,
    'and one error stays one error however often the console is read',
  );

  await call('editor_run', { op: 'stop' });
}

async function ticksWithin(attempt: Editor['attempt'], project: string, what: string): Promise<void> {
  const deadline = Date.now() + GAME_STOP_TIMEOUT_MS;
  let ticked = 0;
  let said = '';
  while (ticked === 0 && Date.now() < deadline) {
    const asked = await attempt('runtime_inspect', {
      projectPath: project,
      op: 'property',
      nodePath: '/root/Main',
      property: 'ticks',
    });
    said = asked.text;
    const value = asked.ok ? get(asked.answer, 'value') : 0;
    ticked = typeof value === 'number' ? value : 0;
    if (ticked === 0) await delay(500);
  }
  assert.ok(ticked > 0, `${what}: ${said}`);
}

export async function testAnAdapterIsBoundAgainInPlace({ call, project, dapPort }: Editor): Promise<void> {
  const mainScript = { projectPath: project, scriptPath: 'res://main.gd' };
  await call('debug_breakpoint', { ...mainScript, op: 'set', line: BREAK_LINE });

  const rebound = await call('editor_launch', { op: 'rebind' });
  assert.deepEqual(
    [get(rebound, 'rebound'), get(rebound, 'dapListening'), get(rebound, 'lspListening')],
    [true, true, true],
    `the adapter is started again and listens: ${text(rebound)}`,
  );
  assert.deepEqual(
    asArray(get(rebound, 'serversSaid'), 'serversSaid').map(String),
    ['--- Debug adapter server stopped ---', `--- Debug adapter server started on port ${dapPort} ---`],
    `Godot says it stopped the adapter and started it again on the same port: ${text(rebound)}`,
  );

  const onlooker = new GodotDAPClient(dapPort);
  await onlooker.initialize();
  await onlooker.abandon();
  const again = await call('debug_breakpoint', { ...mainScript, op: 'set', line: BREAK_LINE });
  assert.deepEqual(
    get(again, 'held'),
    [{ scriptPath: 'res://main.gd', lines: [BREAK_LINE] }],
    `and the server's next call goes through it: ${text(again)}`,
  );
  await call('debug_breakpoint', { ...mainScript, op: 'remove', line: BREAK_LINE });
}

export async function testABreakpointHoldsForEveryPlay({
  call,
  attempt,
  play,
  project,
  dapPort,
}: Editor): Promise<void> {
  const mainScript = { projectPath: project, scriptPath: 'res://main.gd' };
  const one = [{ scriptPath: 'res://main.gd', lines: [BREAK_LINE] }];
  const set = await call('debug_breakpoint', { ...mainScript, op: 'set', line: BREAK_LINE });
  assert.deepEqual(get(set, 'held'), one, `the set answer lists what is held: ${text(set)}`);

  const status = await call('editor_status', {});
  assert.equal(
    get(status, 'editor', 'syncsBreakpoints'),
    true,
    `the editor keeps its breakpoints: ${text(status)}`,
  );
  assert.equal(
    get(status, 'editor', 'hidden'),
    process.env['GDHARNESS_WINDOWED_EDITOR'] !== '1',
    `the editor says whether it has a window: ${text(status)}`,
  );
  assert.equal(
    get(status, 'editor', 'breakpointsAtRisk'),
    undefined,
    `so nothing is said against it: ${text(status)}`,
  );
  const onlooker = new GodotDAPClient(dapPort);
  await onlooker.initialize();
  const toldOf = (): boolean =>
    onlooker
      .breakpointsInEditor()
      .some((file) => file.scriptPath.endsWith('main.gd') && file.lines.includes(BREAK_LINE));
  const patience = Date.now() + 5000;
  while (!toldOf() && Date.now() < patience) {
    await delay(50);
  }
  assert.ok(
    toldOf(),
    `a session opening is told the breakpoint rather than clearing it: ${JSON.stringify(onlooker.breakpointsInEditor())}`,
  );
  await onlooker.abandon();

  // The adapter echoes a set with forward slashes where this server names the file with backslashes on
  // Windows.
  const again = await call('debug_breakpoint', { ...mainScript, op: 'set', line: BREAK_LINE });
  assert.deepEqual(get(again, 'held'), one, `a second set holds the same line: ${text(again)}`);
  assert.deepEqual(
    get(again, 'setInEditor'),
    [],
    `and the line set here is not the editor's own as well: ${text(again)}`,
  );

  const gutterLine = BREAK_LINE - 1;
  const gutter = new GodotDAPClient(dapPort);
  const watcher = new GodotDAPClient(dapPort);
  const watched = (): boolean =>
    watcher
      .breakpointsInEditor()
      .some((file) => file.lines.includes(gutterLine) && file.scriptPath.endsWith('main.gd'));
  try {
    await gutter.initialize();
    await watcher.initialize();
    // The adapter names the file by its real path: macOS reaches the temporary directory through /var where
    // the engine has /private/var.
    const godotsPath = text(get(again, 'breakpoints', 0, 'source', 'path'));
    await gutter.setBreakpoint(godotsPath, gutterLine);
    const heard = Date.now() + 5000;
    while (!watched() && Date.now() < heard) {
      await delay(50);
    }
    assert.ok(
      watched(),
      `the adapter tells every session of the gutter's line: ${JSON.stringify(watcher.breakpointsInEditor())}`,
    );
    await delay(1000);
    const theirs = [{ scriptPath: 'res://main.gd', lines: [gutterLine] }];
    const listed = await call('debug_breakpoint', { ...mainScript, op: 'set', line: BREAK_LINE });
    assert.deepEqual(
      get(listed, 'setInEditor'),
      theirs,
      `the gutter's line is listed as the editor's own: ${text(listed)}`,
    );
    await delay(1000);
    assert.ok(
      watched(),
      `and a set from here left it in place: ${JSON.stringify(watcher.breakpointsInEditor())}`,
    );

    await gutter.removeBreakpoint(godotsPath, BREAK_LINE);
    const offAt = Date.now() + 5000;
    while (readBreakpointNote(project).length > 0 && Date.now() < offAt) {
      await delay(100);
    }
    assert.deepEqual(
      readBreakpointNote(project),
      [],
      'a line of ours clicked off in the gutter is no longer held',
    );
    await gutter.removeBreakpoint(godotsPath, gutterLine);
  } finally {
    await gutter.abandon();
    await watcher.abandon();
  }
  const back = await call('debug_breakpoint', { ...mainScript, op: 'set', line: BREAK_LINE });
  assert.deepEqual(get(back, 'held'), one, `set again for the plays: ${text(back)}`);
  assert.deepEqual(get(back, 'setInEditor'), [], `with the gutter's line gone: ${text(back)}`);

  const first = await play({ headless: true });
  assert.deepEqual(
    get(first, 'breakpoints'),
    one,
    `the start says what the game was told to stop on: ${text(first)}`,
  );
  await stackWithin(attempt, 'the first play stops at the breakpoint', (stack) => stack.length > 0);
  await call('debug_control', { op: 'continue' });
  await call('editor_run', { op: 'stop' });

  const second = await play({ headless: true });
  assert.deepEqual(get(second, 'breakpoints'), one, `the second start says the same: ${text(second)}`);
  await stackWithin(attempt, 'the second play stops at the same breakpoint', (stack) => stack.length > 0);
  await call('debug_control', { op: 'continue' });

  const removed = await call('debug_breakpoint', { ...mainScript, op: 'remove', line: BREAK_LINE });
  assert.deepEqual(get(removed, 'held'), [], `removing it empties the set: ${text(removed)}`);
  await call('editor_run', { op: 'stop' });

  const third = await play({ headless: true });
  assert.equal(get(third, 'breakpoints'), undefined, `a play with nothing held says nothing: ${text(third)}`);
  await ticksWithin(attempt, project, 'and runs through the line the breakpoint was on');
  await call('editor_run', { op: 'stop' });
}

export async function testAnEvaluateNamesAGlobalClassThatDoesNotParse({
  call,
  refusal,
  attempt,
  play,
  project,
}: Editor): Promise<void> {
  const peek = { projectPath: project, scriptPath: 'res://peek.gd' };
  const files = ['shattered.gd', 'peek.gd', 'peek.tscn'];
  writeFileSync(
    join(project, 'shattered.gd'),
    'class_name Shattered\nextends Node\n\n\nfunc _ready() -> void:\n\tvar missing: int = undefined_name + 1\n\tprint(missing)\n',
  );
  writeFileSync(
    join(project, 'peek.gd'),
    'extends Node\n\n\nfunc _ready() -> void:\n\tvar seen: int = 1\n\tvar nothing: Object = null\n\tnothing.call("go", seen)\n',
  );
  writeFileSync(
    join(project, 'peek.tscn'),
    '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://peek.gd" id="1"]\n\n' +
      '[node name="Peek" type="Node"]\nscript = ExtResource("1")\n',
  );
  await call('editor_rescan', { projectPath: project });
  const unreadable =
    /so loaded res:\/\/shattered\.gd, which does not parse\. Until the game next stops, the engine answers every frame's variables with none/;
  try {
    await call('debug_breakpoint', { ...peek, op: 'set', line: 6 });
    await play({ scene: 'res://peek.tscn' });
    await stackWithin(attempt, 'the game should stop at the breakpoint', (stack) => stack.length > 0);

    const evaluated = await call('debug_state', { op: 'evaluate', expression: 'seen' });
    assert.equal(get(evaluated, 'value'), '1', JSON.stringify(evaluated));
    assert.match(text(get(evaluated, 'note')), unreadable, JSON.stringify(evaluated));
    const stack = asArray(await call('debug_state', { op: 'stack' }), 'stackFrames');
    assert.equal(get(stack[0], 'line'), 6, JSON.stringify(stack));
    for (const args of [{ op: 'variables' }, { op: 'evaluate', expression: 'seen' }]) {
      assert.match(await refusal('debug_state', args), unreadable, `${args.op} is refused with the reason`);
    }

    const over = await call('debug_control', { op: 'step_over' });
    assert.equal(get(over, 'heldAgain'), true, JSON.stringify(over));
    const again = await call('debug_state', { op: 'evaluate', expression: 'seen' });
    assert.deepEqual([get(again, 'value'), get(again, 'note')], ['1', undefined], JSON.stringify(again));

    await call('debug_control', { op: 'continue' });
    const broke = Date.now() + GAME_STOP_TIMEOUT_MS;
    let output = await call('editor_output', {});
    while (get(output, 'heldAt', 'reason') !== 'exception' && Date.now() < broke) {
      await delay(500);
      output = await call('editor_output', {});
    }
    assert.equal(
      get(output, 'heldAt', 'reason'),
      'exception',
      `the null call broke the game: ${JSON.stringify(output)}`,
    );
    const entries = asArray(get(output, 'entries'), 'entries');
    const errors = entries.filter((entry) => get(entry, 'severity') === 'error');
    assert.ok(
      errors.length === 1 && /null/i.test(text(get(errors[0], 'text'))),
      `the null call is the run's one error: ${JSON.stringify(output)}`,
    );
    assert.ok(
      entries.some(
        (entry) =>
          get(entry, 'severity') === 'info' &&
          get(entry, 'raisedBy') === 'debug_state evaluate' &&
          text(get(entry, 'text')).startsWith('Parse Error: Identifier "undefined_name"'),
      ),
      `the parse error is the evaluate's: ${JSON.stringify(output)}`,
    );
  } finally {
    await attempt('debug_breakpoint', { ...peek, op: 'remove', line: 6 });
    await attempt('editor_run', { projectPath: project, op: 'stop' });
    for (const file of files) {
      rmSync(join(project, file), { force: true });
    }
    await call('editor_rescan', { projectPath: project });
  }
}
