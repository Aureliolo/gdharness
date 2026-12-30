import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { asArray, get, text } from '../support/json.js';
import { parseTextContent, textOf } from '../support/json-rpc.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { delay } from '../support/regression/waiting.js';
import { ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

export async function testAGameThisServerStartedIsDebugged(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('kept game debugger regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(tmpdir(), 'gdharness-kept-debugger-'));
  const runtimeDir = mkdtempSync(join(tmpdir(), 'gdharness-kept-debugger-rt-'));
  writeFileSync(
    join(project, 'project.godot'),
    '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Debugged"\nrun/main_scene="res://main.tscn"\n',
  );
  writeFileSync(
    join(project, 'main.gd'),
    [
      'extends Node',
      '# Waits for a file nobody writes.',
      'var waited: int = 0',
      '',
      '',
      'func _ready() -> void:',
      '\tvar path: String = "res://never.tres"',
      '\tprint("waiting for ", path)',
      '\twhile true:',
      '\t\twaited += 1',
      '\t\tOS.delay_usec(1000)',
      '',
    ].join('\n'),
  );
  writeFileSync(
    join(project, 'main.tscn'),
    '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n' +
      '[node name="Main" type="Node"]\nscript = ExtResource("1")\n',
  );
  const server = new ServerProcess({
    env: { GODOT_PATH: engine, GDHARNESS_RUNTIME_DIR: runtimeDir, GDHARNESS_PROJECT: project },
  });
  const call = async (
    name: string,
    args: Record<string, unknown>,
  ): Promise<{ said: string; answer: unknown }> => {
    const answered = await server.request('tools/call', { name, arguments: args }, ENGINE_CALL_TIMEOUT_MS);
    const said = textOf(answered) ?? JSON.stringify(answered);
    return { said, answer: get(answered, 'result', 'isError') === true ? null : parseTextContent(answered) };
  };
  const lineOf = (answer: unknown): unknown => get(answer, 'stack', 0, 'line');
  let started = false;
  try {
    await server.initialize('regression-test');
    const beyond = await call('debug_breakpoint', {
      projectPath: project,
      op: 'set',
      scriptPath: 'main.gd',
      line: 12,
    });
    assert.equal(beyond.said, 'res://main.gd has 11 lines, so there is no line 12 to stop on.');
    for (const [line, next] of [
      [2, 3],
      [4, 7],
    ]) {
      const empty = await call('debug_breakpoint', {
        projectPath: project,
        op: 'set',
        scriptPath: 'main.gd',
        line,
      });
      assert.equal(
        empty.said,
        `res://main.gd line ${line} holds no code, so nothing stops there. The next line it stops on is ${next}.`,
      );
    }
    for (const [line, next] of [
      [1, 3],
      [6, 7],
    ]) {
      const declared = await call('debug_breakpoint', {
        projectPath: project,
        op: 'set',
        scriptPath: 'main.gd',
        line,
      });
      assert.equal(
        declared.said,
        `res://main.gd line ${line} declares rather than runs, and the engine stops only on statements and on member variables with a type or a value, so nothing stops there. The next line it stops on is ${next}.`,
      );
    }
    const nowhere = await call('debug_breakpoint', {
      projectPath: project,
      op: 'set',
      scriptPath: 'mian.gd',
      line: 5,
    });
    assert.equal(
      nowhere.said,
      "Script file does not exist: res://mian.gd. The project's .gd files are res://main.gd.",
    );
    const last = await call('debug_breakpoint', {
      projectPath: project,
      op: 'set',
      scriptPath: 'main.gd',
      line: 11,
    });
    assert.deepEqual(get(last.answer, 'held'), [{ scriptPath: 'res://main.gd', lines: [11] }], last.said);
    const listed = await call('debug_breakpoint', { projectPath: project, op: 'list' });
    assert.deepEqual(
      listed.answer,
      { held: [{ scriptPath: 'res://main.gd', lines: [11] }] },
      `a list reads the set without changing it: ${listed.said}`,
    );
    const taken = await call('debug_breakpoint', {
      projectPath: project,
      op: 'remove',
      scriptPath: 'main.gd',
      line: 11,
    });
    assert.deepEqual([get(taken.answer, 'removed'), get(taken.answer, 'held')], [true, []], taken.said);
    const again = await call('debug_breakpoint', {
      projectPath: project,
      op: 'remove',
      scriptPath: 'main.gd',
      line: 11,
    });
    assert.deepEqual(
      [get(again.answer, 'removed'), get(again.answer, 'why')],
      [
        false,
        'No breakpoint was held on line 11 of res://main.gd, so there was nothing to remove. held lists the ones that are.',
      ],
      `a second remove is not a second success: ${again.said}`,
    );
    writeFileSync(join(project, 'gone.gd'), 'extends Node\nvar kept: int = 0\n');
    const toGo = await call('debug_breakpoint', {
      projectPath: project,
      op: 'set',
      scriptPath: 'gone.gd',
      line: 2,
    });
    assert.deepEqual(get(toGo.answer, 'held'), [{ scriptPath: 'res://gone.gd', lines: [2] }], toGo.said);
    rmSync(join(project, 'gone.gd'));
    const deleted = await call('debug_breakpoint', {
      projectPath: project,
      op: 'remove',
      scriptPath: 'gone.gd',
      line: 2,
    });
    assert.deepEqual([get(deleted.answer, 'removed'), get(deleted.answer, 'held')], [true, []], deleted.said);
    assert.equal(
      get(deleted.answer, 'note'),
      'No editor is connected and no breakpoint is held here, so the next game this server starts and the next editor to connect are given none.',
      deleted.said,
    );

    const set = await call('debug_breakpoint', {
      projectPath: project,
      op: 'set',
      scriptPath: 'main.gd',
      line: 8,
    });
    assert.deepEqual(get(set.answer, 'held'), [{ scriptPath: 'res://main.gd', lines: [8] }], set.said);
    assert.match(
      text(get(set.answer, 'note')),
      /No editor is connected, so the breakpoints under held are kept here/,
      set.said,
    );

    const start = await call('editor_run', {
      projectPath: project,
      op: 'start',
      headless: true,
      runtimeWaitMs: 1000,
    });
    started = true;
    assert.equal(get(start.answer, 'started'), true, start.said);
    assert.deepEqual(
      get(start.answer, 'breakpoints'),
      [{ scriptPath: 'res://main.gd', lines: [8] }],
      `the start says what the game was handed to stop on: ${start.said}`,
    );
    let stopped = await call('debug_state', { op: 'stack' });
    for (let waited = 0; waited < 15_000 && stopped.answer === null; waited += 250) {
      await delay(250);
      stopped = await call('debug_state', { op: 'stack' });
    }
    assert.deepEqual(
      [
        lineOf(stopped.answer),
        get(stopped.answer, 'stack', 0, 'script'),
        get(stopped.answer, 'held', 'reason'),
      ],
      [8, 'res://main.gd', 'Breakpoint'],
      `the breakpoint set before the start stops the game on its line: ${stopped.said}`,
    );
    const waitAsked = Date.now();
    const heldWait = await call('editor_run', { op: 'wait', timeoutMs: 60_000 });
    const heldWaitMs = Date.now() - waitAsked;
    assert.deepEqual(
      [get(heldWait.answer, 'running'), get(heldWait.answer, 'heldAt', 'reason')],
      [true, 'breakpoint'],
      heldWait.said,
    );
    assert.ok(heldWaitMs < 15_000, `the wait answered in ${heldWaitMs}ms: ${heldWait.said}`);
    assert.match(
      text(get(heldWait.answer, 'note')),
      /The wait answered after \d+ms because the game is held by its debugger/,
      heldWait.said,
    );
    const heldOutput = await call('editor_output', { projectPath: project, op: 'run' });
    assert.equal(get(heldOutput.answer, 'heldAt', 'reason'), 'breakpoint', heldOutput.said);
    assert.match(
      text(get(heldOutput.answer, 'heldAt', 'description')),
      /^held by its debugger at res:\/\/main\.gd:8 in _ready \(Breakpoint\)$/,
      heldOutput.said,
    );
    const scopes = await call('debug_state', { op: 'variables' });
    const locals = asArray(get(asArray(get(scopes.answer, 'scopes'))[0], 'variables'));
    assert.deepEqual(
      locals.map((one) => [get(one, 'name'), get(one, 'value'), get(one, 'type')]),
      [['path', 'res://never.tres', 'String']],
      `the frame's locals with their values: ${scopes.said}`,
    );
    const shown = await call('debug_state', {
      op: 'evaluate',
      expression: '[1.0, StringName("sn"), NodePath("a/b"), "4", {"4": 2, 4: 3}]',
    });
    assert.equal(get(shown.answer, 'value'), '[1.0, &"sn", ^"a/b", "4", {"4": 2, 4: 3}]', shown.said);
    const typed = await call('debug_state', {
      op: 'evaluate',
      expression: 'Array(["ash"], 4, StringName(), null)',
    });
    assert.deepEqual(
      [get(typed.answer, 'value'), get(typed.answer, 'type')],
      ['["ash"]', 'Array[String]'],
      typed.said,
    );

    const removed = await call('debug_breakpoint', {
      projectPath: project,
      op: 'remove',
      scriptPath: 'main.gd',
      line: 8,
    });
    assert.match(text(get(removed.answer, 'runningGame')), /^Told to the running game/, removed.said);
    const going = await call('debug_control', { op: 'continue' });
    assert.equal(get(going.answer, 'continued'), true, going.said);
    const running = await call('debug_state', { op: 'stack' });
    assert.match(
      running.said,
      /The game is running, not held/,
      `a game let go has no stack: ${running.said}`,
    );
    const unheldReads = [
      await call('debug_state', { op: 'stack' }),
      await call('debug_state', { op: 'variables' }),
      await call('debug_state', { op: 'evaluate', expression: 'waited' }),
    ].map((one) => /^The game is running, not held, so it has no ([^:]+):/m.exec(one.said)?.[1] ?? one.said);
    assert.deepEqual(
      unheldReads,
      ['stack to read', 'frame whose variables could be read', 'frame to work an expression out in'],
      'each read of a running game is refused for what it asked',
    );
    const goingOutput = await call('editor_output', { projectPath: project, op: 'run' });
    assert.deepEqual(
      [get(goingOutput.answer, 'running'), get(goingOutput.answer, 'heldAt')],
      [true, null],
      goingOutput.said,
    );

    const paused = await call('debug_control', { op: 'pause' });
    assert.equal(get(paused.answer, 'paused'), true, paused.said);
    assert.equal(get(paused.answer, 'held', 'reason'), 'Paused', paused.said);
    assert.ok(
      [9, 10, 11].includes(Number(lineOf(paused.answer))) &&
        get(paused.answer, 'stack', 0, 'name') === '_ready',
      `paused on the loop it spins in: ${paused.said}`,
    );
    const stepped = await call('debug_control', { op: 'step_over' });
    assert.ok(
      get(stepped.answer, 'heldAgain') === true && [9, 10, 11].includes(Number(lineOf(stepped.answer))),
      `a step stops on the loop's next line: ${stepped.said}`,
    );
    assert.equal(get(stepped.answer, 'held', 'reason'), 'Stepped', stepped.said);
    const members = asArray(
      get(asArray(get((await call('debug_state', { op: 'variables' })).answer, 'scopes'))[1], 'variables'),
    );
    const waited = members.find((one) => get(one, 'name') === 'waited');
    assert.ok(
      Number(get(waited, 'value')) > 0,
      `the member the loop counts in has counted: ${JSON.stringify(members)}`,
    );

    const live = await call('debug_breakpoint', {
      projectPath: project,
      op: 'set',
      scriptPath: 'main.gd',
      line: 10,
    });
    assert.match(text(get(live.answer, 'runningGame')), /^Told to the running game/, live.said);
    await call('debug_control', { op: 'continue' });
    let atLive = await call('debug_state', { op: 'stack' });
    for (let tries = 0; tries < 20 && atLive.answer === null; tries += 1) {
      await delay(250);
      atLive = await call('debug_state', { op: 'stack' });
    }
    assert.deepEqual(
      [lineOf(atLive.answer), get(atLive.answer, 'held', 'reason')],
      [10, 'Breakpoint'],
      `a breakpoint set while the game runs stops it: ${atLive.said}`,
    );
    await call('debug_breakpoint', { projectPath: project, op: 'remove', scriptPath: 'main.gd', line: 10 });
    await call('debug_control', { op: 'continue' });
    await delay(500);
    const free = await call('debug_state', { op: 'stack' });
    assert.match(
      free.said,
      /The game is running, not held/,
      `and removed, it lets the game run: ${free.said}`,
    );

    const kept = await call('debug_state', { op: 'output' });
    assert.ok(asArray(get(kept.answer, 'output')).includes('waiting for res://never.tres'), kept.said);
    const stop = await call('editor_run', { projectPath: project, op: 'stop' });
    started = false;
    assert.equal(get(stop.answer, 'stopped'), true, stop.said);
    const ended = await call('debug_state', { op: 'output' });
    assert.equal(ended.answer, null, ended.said);
    assert.match(
      ended.said,
      /^The game this server started has ended, and its debugger, which held its console output, ended with it\.[\s\S]*editor_output reads what the game printed/,
      ended.said,
    );
    const printed = await call('editor_output', { projectPath: project, op: 'run' });
    assert.match(printed.said, /waiting for res:\/\/never\.tres/, printed.said);
  } finally {
    if (started) {
      await server.request(
        'tools/call',
        { name: 'editor_run', arguments: { op: 'stop' } },
        ENGINE_CALL_TIMEOUT_MS,
      );
    }
    await server.stop();
    sweep(project, runtimeDir);
  }
}

export async function testAStartedGameStopsAtAScriptErrorWhenAsked(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('stop at a script error regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(tmpdir(), 'gdharness-stop-on-error-'));
  const runtimeDir = mkdtempSync(join(tmpdir(), 'gdharness-stop-on-error-rt-'));
  writeFileSync(
    join(project, 'project.godot'),
    '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Stops"\nrun/main_scene="res://main.tscn"\n',
  );
  writeFileSync(
    join(project, 'main.gd'),
    [
      'extends Node',
      '',
      '',
      'func _ready() -> void:',
      '\tvar price: int = 7',
      '\t_buy(price)',
      '\tprint("went on")',
      '',
      '',
      'func _buy(price: int) -> void:',
      '\tvar stock: Dictionary = {}',
      '\tprint(stock["missing"] + price)',
      '',
      '',
      'func broken() -> int:',
      '\tvar empty: Array = []',
      '\treturn empty[3]',
      '',
    ].join('\n'),
  );
  writeFileSync(
    join(project, 'main.tscn'),
    '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n' +
      '[node name="Main" type="Node"]\nscript = ExtResource("1")\n',
  );
  const server = new ServerProcess({
    env: { GODOT_PATH: engine, GDHARNESS_RUNTIME_DIR: runtimeDir, GDHARNESS_PROJECT: project },
  });
  const call = async (name: string, args: Record<string, unknown>): Promise<unknown> =>
    parseTextContent(await server.request('tools/call', { name, arguments: args }, ENGINE_CALL_TIMEOUT_MS));
  let started = false;
  try {
    await server.initialize('regression-test');
    await call('editor_run', { op: 'start', projectPath: project, headless: true, stopOnError: true });
    started = true;
    const waited = await call('editor_run', { op: 'wait', timeoutMs: 60_000 });
    const said = JSON.stringify(waited);
    assert.match(String(get(waited, 'heldAt', 'description')), /main\.gd:12 in _buy .*missing/, said);
    const stack = await call('debug_state', { op: 'stack' });
    assert.deepEqual(
      asArray(get(stack, 'stack')).map((frame) => get(frame, 'line')),
      [12, 6],
      JSON.stringify(stack),
    );
    const caller = await call('debug_state', { op: 'variables', frameId: 1 });
    assert.match(JSON.stringify(caller), /"name":"price","value":"7"/, JSON.stringify(caller));
    await call('debug_state', { op: 'evaluate', expression: 'broken()' });
    const after = await call('debug_state', { op: 'stack' });
    assert.equal(
      get(after, 'stack', 0, 'line'),
      12,
      `an evaluate that fails leaves the game where it was: ${JSON.stringify(after)}`,
    );
    await call('debug_control', { op: 'continue' });
    let output = '';
    for (let tries = 0; tries < 50 && !output.includes('went on'); tries += 1) {
      await delay(200);
      output = JSON.stringify(await call('editor_output', {}));
    }
    assert.match(output, /went on/, output);
    assert.match(output, /SCRIPT ERROR|Invalid access/, output);
  } finally {
    if (started) {
      await call('editor_run', { op: 'stop', graceful: false });
    }
    await server.stop();
    sweep(project, runtimeDir);
  }
}
