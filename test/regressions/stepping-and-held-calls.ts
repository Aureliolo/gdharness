import assert from 'node:assert/strict';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { breakpointNotePath, readBreakpointNote } from '../../src/breakpoint-note.js';
import { errorCode, errorMessage, toError } from '../../src/errors.js';
import { FrameReader, OversizedStreamError, frame as wireFrame } from '../../src/framing.js';
import { listedSpelling, realAsFarAsItExists, resolveWithinProject } from '../../src/paths.js';
import { asArray, asString, get, text } from '../support/json.js';
import { parseTextContent, textOf } from '../support/json-rpc.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { standInEngine } from '../support/regression/playing-editor.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { writeTree } from '../support/regression/scene-trees.js';
import { withStdioServer } from '../support/regression/stdio-server.js';
import { delay } from '../support/regression/waiting.js';
import { ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

/**
 * An evaluate in a project with a global class that does not parse names the class, and says the
 * held game's stack cannot be read until it next stops.
 *
 * Found by a probe session: the engine loads every global class for an evaluate, and the parse error
 * of the broken one was reported as the stack from then on. The next evaluate was refused for a
 * static function, and the errors the load printed made the run unclean.
 */
export async function testAnEvaluateNamesAGlobalClassThatDoesNotParse(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('unparsed global class regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(tmpdir(), 'gdharness-unparsed-class-'));
  const runtimeDir = mkdtempSync(join(tmpdir(), 'gdharness-unparsed-class-rt-'));
  writeFileSync(
    join(project, 'project.godot'),
    'config_version=5\n\n[application]\nconfig/name="Unparsed"\nrun/main_scene="res://main.tscn"\n',
  );
  writeFileSync(
    join(project, 'main.gd'),
    [
      'extends Node',
      '',
      'var count: int = 0',
      '',
      '',
      'func _process(_delta: float) -> void:',
      '\tcount += 1',
      '\tif count == 3:',
      '\t\tlook("at 3")',
      '',
      '',
      'func look(text: String) -> void:',
      '\tprint(text, count)',
      '',
      '',
      'const LIMIT: int = 7',
      '',
    ].join('\n'),
  );
  writeFileSync(
    join(project, 'broken.gd'),
    'class_name Broken\nextends Node\n\n\nfunc _ready() -> void:\n\tvar missing: int = undefined_name + 1\n\tprint(missing)\n',
  );
  writeFileSync(
    join(project, 'main.tscn'),
    '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n' +
      '[node name="Main" type="Node"]\nscript = ExtResource("1")\n',
  );
  // The class list a game reads its global classes from, as an editor scan writes it.
  mkdirSync(join(project, '.godot'));
  writeFileSync(
    join(project, '.godot', 'global_script_class_cache.cfg'),
    'list=[{\n"base": &"Node",\n"class": &"Broken",\n"icon": "",\n"is_abstract": false,\n"is_tool": false,\n' +
      '"language": &"GDScript",\n"path": "res://broken.gd"\n}]\n',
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
  const unreadable =
    /so loaded res:\/\/broken\.gd, which does not parse\. Since then the engine reports that parse error as this held game's stack/;
  // Only a run's first load of the class fails this way: the engine keeps the script it could not
  // load, so each case starts a game of its own.
  const heldOn = async (line: number): Promise<void> => {
    await call('debug_breakpoint', { projectPath: project, op: 'set', scriptPath: 'main.gd', line });
    const start = await call('editor_run', { projectPath: project, op: 'start', headless: true });
    game.started = get(start.answer, 'started') === true;
    assert.equal(game.started, true, start.said);
    const waited = await call('editor_run', { projectPath: project, op: 'wait', timeoutMs: 20_000 });
    assert.match(
      text(get(waited.answer, 'heldAt', 'description')),
      new RegExp(`main\\.gd:${line} `),
      waited.said,
    );
    await call('debug_breakpoint', { projectPath: project, op: 'remove', scriptPath: 'main.gd', line });
  };
  const raisedIn = async (by: string): Promise<void> => {
    await call('debug_control', { op: 'continue' });
    const output = await call('editor_output', { projectPath: project, op: 'run' });
    assert.equal(get(output.answer, 'errors'), 0, output.said);
    assert.ok(
      asArray(get(output.answer, 'entries')).some(
        (entry) =>
          get(entry, 'severity') === 'info' &&
          get(entry, 'raisedBy') === by &&
          text(get(entry, 'text')).startsWith('Parse Error: Identifier "undefined_name"'),
      ),
      `the parse error is ${by}'s: ${output.said}`,
    );
    await call('editor_run', { op: 'stop' });
    game.started = false;
  };
  // An object, since the cases set it from inside the helpers above.
  const game = { started: false };
  try {
    await server.initialize('regression-test');

    // A step out of a function the engine called tells its calls apart with an evaluate, which breaks
    // the stack the same way, and still lands on a line whose stack reads true.
    await heldOn(7);
    const out = await call('debug_control', { op: 'step_out' });
    assert.equal(get(out.answer, 'heldAgain'), true, out.said);
    const outStack = await call('debug_state', { op: 'stack' });
    assert.equal(get(outStack.answer, 'stack', 0, 'script'), 'res://main.gd', outStack.said);
    await raisedIn('debug_control step_out');

    await heldOn(13);

    // The evaluate itself is answered from the frame, and says what it did to the stack.
    const evaluated = await call('debug_state', { op: 'evaluate', expression: 'text' });
    assert.deepEqual(
      [get(evaluated.answer, 'value'), get(evaluated.answer, 'type')],
      ['at 3', 'String'],
      evaluated.said,
    );
    assert.match(text(get(evaluated.answer, 'note')), unreadable, evaluated.said);
    for (const [op, args] of [
      ['stack', {}],
      ['variables', {}],
      ['evaluate', { expression: 'count' }],
    ] as const) {
      const read = await call('debug_state', { op, ...args });
      assert.equal(read.answer, null, `${op} is refused: ${read.said}`);
      assert.match(read.said, unreadable, `${op} names why: ${read.said}`);
    }

    // The next stop reads the stack afresh, as the refusal says.
    const stepped = await call('debug_control', { op: 'step_over' });
    assert.equal(get(stepped.answer, 'heldAgain'), true, stepped.said);
    const after = await call('debug_state', { op: 'stack' });
    assert.equal(get(after.answer, 'stack', 0, 'script'), 'res://main.gd', after.said);
    // The engine keeps the script it could not load, so a later evaluate leaves the stack alone.
    const again = await call('debug_state', { op: 'evaluate', expression: 'count' });
    assert.deepEqual([get(again.answer, 'value'), get(again.answer, 'note')], ['3', undefined], again.said);
    // The engine lists a script's variables as its members and not its constants, which an evaluate
    // reads by name, as the tool's reference says.
    const read = await call('debug_state', { op: 'variables' });
    const members = new Set(
      asArray(get(asArray(get(read.answer, 'scopes'))[1], 'variables')).map((one) => get(one, 'name')),
    );
    assert.ok(members.has('count') && !members.has('LIMIT'), read.said);
    const limit = await call('debug_state', { op: 'evaluate', expression: 'LIMIT' });
    assert.equal(get(limit.answer, 'value'), '7', limit.said);
    await raisedIn('debug_state evaluate');
  } finally {
    if (game.started) {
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

/**
 * A call held at a breakpoint is said to be with the game, and an idle game pauses in its next frame.
 *
 * The runtime queued its welcome when it took a connection and wrote it after reading the request
 * that came with it, so a call that stopped on a breakpoint held the game with the welcome unsent,
 * and the pending answer said the game had not taken the request while its stack showed the call.
 * And a pause that lands between frames, where no script runs, let the game go with a step over,
 * which counts lines only at the depth it began from: outside any script that is none, so an idle
 * game ran on and the pause answered paused false. Found by probe 116 on a game whose only script
 * work is a short _process. The pause then stopped in the runtime addon's _process, which runs
 * first, and passed here on the function's name until a Windows runner caught one in note_frame.
 */
export async function testAGameHeldInACallHasTheCall(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('held call regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-held-call-'));
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-held-call-rt-'));
  writeFileSync(
    join(project, 'project.godot'),
    '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Held call"\n' +
      'run/main_scene="res://main.tscn"\n\n[autoload]\n\n' +
      'GdharnessRuntime="*res://addons/gdharness_runtime/runtime_autoload.gd"\n',
  );
  // Nothing uses this class, so the game first loads it when it evaluates: the engine puts every
  // global class in scope by loading its script, and this one's static variable takes longer than
  // any other read of a held game is waited for.
  writeFileSync(
    join(project, 'slow_to_load.gd'),
    'class_name SlowToLoad\nextends RefCounted\n\nstatic var ready_at: int = _wait()\n\n\n' +
      'static func _wait() -> int:\n\tOS.delay_msec(6000)\n\treturn 1\n',
  );
  // Line 7 is the only script line a frame runs, line 11 the breakpoint inside add, line 17 the
  // script error that ends explode, line 27 the line after noted's push_error, and line 38 the loop
  // inside tripled, a static function.
  writeFileSync(
    join(project, 'main.gd'),
    [
      'extends Node',
      '',
      'var frames: int = 0',
      '',
      '',
      'func _process(_delta: float) -> void:',
      '\tframes += 1',
      '',
      '',
      'func add(amount: int) -> int:',
      '\tvar doubled: int = amount * 2',
      '\treturn frames + doubled',
      '',
      '',
      'func explode() -> int:',
      '\tvar missing: Node = null',
      '\treturn missing.get_child_count()',
      '',
      '',
      'func survives() -> int:',
      '\tvar counted: int = explode()',
      '\treturn counted + 1',
      '',
      '',
      'func noted() -> int:',
      '\tpush_error("noted on the way")',
      '\treturn 3',
      '',
      '',
      'func load() -> int:',
      '\tvar _gone: Resource = ResourceLoader.load("res://nope.tres")',
      '\treturn 4',
      '',
      '',
      'static func tripled(value: int) -> int:',
      '\tvar sum: int = 0',
      '\tfor step: int in value:',
      '\t\tsum += 3',
      '\treturn sum',
      '',
    ].join('\n'),
  );
  writeFileSync(
    join(project, 'main.tscn'),
    '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n' +
      '[node name="Main" type="Node"]\nscript = ExtResource("1")\n',
  );
  cpSync(join('src', 'godot', 'addons', 'gdharness_runtime'), join(project, 'addons', 'gdharness_runtime'), {
    recursive: true,
  });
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
  let started = false;
  try {
    await server.initialize('regression-test');
    await call('debug_breakpoint', { projectPath: project, op: 'set', scriptPath: 'main.gd', line: 11 });
    const start = await call('editor_run', {
      projectPath: project,
      op: 'start',
      headless: true,
      runtimeWaitMs: 30_000,
    });
    started = get(start.answer, 'started') === true;
    assert.ok(started, start.said);

    const asked = await call('runtime_invoke', {
      op: 'call',
      nodePath: '/root/Main',
      method: 'add',
      args: [5],
      timeoutMs: 2_000,
    });
    assert.equal(get(asked.answer, 'pending'), true, `the held call is pending: ${asked.said}`);
    // The debugger holding it is this server's keeper, so where it is held is known, not guessed,
    // and said in the shape editor_output gives heldAt in.
    assert.deepEqual(
      get(asked.answer, 'heldAt'),
      {
        reason: 'breakpoint',
        description: 'held by its debugger at res://main.gd:11 in add (Breakpoint)',
        text: '',
      },
      asked.said,
    );
    assert.match(
      text(get(asked.answer, 'note')),
      /^The game is held by its debugger at res:\/\/main\.gd:11 in add \(Breakpoint\), so it answers once it goes on: debug_control continue lets it go, and runtime_invoke op result with requestId \d+ then answers/,
      asked.said,
    );
    const held = await call('debug_state', { op: 'stack' });
    assert.deepEqual(
      [get(held.answer, 'stack', 0, 'name'), get(held.answer, 'stack', 0, 'line')],
      ['add', 11],
      `held inside the call: ${held.said}`,
    );
    // Worked out by the held game on the frame's instance, with its locals: amount is the 5 given.
    // The first evaluate also waits out the slow class's load.
    const evaluating = Date.now();
    const evaluated = await call('debug_state', {
      op: 'evaluate',
      expression: 'amount * 3 + get_child_count()',
    });
    const evaluateTook = Date.now() - evaluating;
    assert.deepEqual(
      [get(evaluated.answer, 'value'), get(evaluated.answer, 'type'), get(evaluated.answer, 'frame')],
      ['15', 'int', 0],
      evaluated.said,
    );
    assert.ok(evaluateTook >= 6000, `the evaluate is the one that loaded the slow class: ${evaluateTook}ms`);
    // A failed expression and a null value both come back as null, and only the error the engine
    // sends after it tells them apart, so a probe read a missing name as a variable holding null.
    const unparsed = await call('debug_state', { op: 'evaluate', expression: 'amount +' });
    assert.deepEqual(
      [get(unparsed.answer, 'value'), get(unparsed.answer, 'failed'), get(unparsed.answer, 'note')],
      ['null', 'There was previously a parse error: Expected expression..', undefined],
      unparsed.said,
    );
    const unnamed = await call('debug_state', { op: 'evaluate', expression: 'self.no_such_member' });
    assert.match(text(get(unnamed.answer, 'failed')), /no_such_member/, unnamed.said);
    const nothing = await call('debug_state', { op: 'evaluate', expression: 'null' });
    assert.deepEqual(
      [get(nothing.answer, 'value'), get(nothing.answer, 'failed'), get(nothing.answer, 'note')],
      ['null', undefined, undefined],
      `a null that is the value is not said to have failed, after the failures before it: ${nothing.said}`,
    );
    const beside = await call('runtime_inspect', {
      op: 'property',
      nodePath: '/root/Main',
      property: 'frames',
    });
    assert.equal(beside.answer, null, beside.said);
    assert.match(
      beside.said,
      /^The game \(pid \d+\) is held by its debugger at res:\/\/main\.gd:11 in add \(Breakpoint\), and answers no runtime call while it is\./,
      `a call to the held game is refused at once rather than waiting out its timeout: ${beside.said}`,
    );
    await call('debug_breakpoint', { projectPath: project, op: 'remove', scriptPath: 'main.gd', line: 11 });
    await call('debug_control', { op: 'continue' });
    let collected: unknown = null;
    for (let waited = 0; waited < 20_000; waited += 250) {
      collected = (await call('runtime_invoke', { op: 'result', requestId: get(asked.answer, 'requestId') }))
        .answer;
      if (get(collected, 'pending') !== true) {
        break;
      }
      await delay(250);
    }
    assert.ok(
      Number(get(collected, 'result')) >= 10,
      `and answered once let go: ${JSON.stringify(collected)}`,
    );
    assert.equal(
      get(collected, 'elapsedNote'),
      'The game was held by its debugger while this call ran, and elapsed_usec runs from the start of the call to its end, so it counts the time held as well as the call.',
      JSON.stringify(collected),
    );
    // add itself raises nothing. The unparsed expression's error is handed to the call it was held in.
    assert.deepEqual(
      [
        asArray(get(collected, 'errors')).some((one) => String(one).includes('parse error')),
        get(collected, 'errorsNote'),
      ],
      [
        true,
        "debug_state evaluate ran while the game was held inside this call, and the game counts what an evaluate raises as raised by the call it is held in, so errors can hold an expression's failure as well as the call's own.",
      ],
      JSON.stringify(collected),
    );

    // A call held and let go answers with its own error, and is left uncollected while the next
    // hold below evaluates: that evaluate was not raised inside it.
    await call('debug_breakpoint', { projectPath: project, op: 'set', scriptPath: 'main.gd', line: 27 });
    const noting = await call('runtime_invoke', {
      op: 'call',
      nodePath: '/root/Main',
      method: 'noted',
      timeoutMs: 2_000,
    });
    assert.equal(get(noting.answer, 'pending'), true, noting.said);
    const unheld = await call('debug_breakpoint', {
      projectPath: project,
      op: 'remove',
      scriptPath: 'main.gd',
      line: 27,
    });
    assert.match(
      text(get(unheld.answer, 'runningGame')),
      /^Told to the running game \(pid \d+\), which this server started, and taken by it: it no longer stops on that line\.$/,
      unheld.said,
    );
    await call('debug_control', { op: 'continue' });
    const goneOn = await call('runtime_inspect', {
      op: 'property',
      nodePath: '/root/Main',
      property: 'frames',
    });
    assert.notEqual(goneOn.answer, null, `the game answers again once let go: ${goneOn.said}`);
    await delay(500);

    // A static function called on its class runs with no instance, and the engine evaluating in its
    // frame lets the game go on instead of answering, so it is refused and the game stays held. Its
    // loop keeps compiler locals that no source names.
    const inTripled = await call('debug_breakpoint', {
      projectPath: project,
      op: 'set',
      scriptPath: 'main.gd',
      line: 38,
    });
    // Taken before the set answers: a call sent at once ran tripled straight past the line.
    assert.match(
      text(get(inTripled.answer, 'runningGame')),
      /^Told to the running game \(pid \d+\), which this server started, and taken by it: anything it runs from now on stops there\.$/,
      inTripled.said,
    );
    const tripling = await call('runtime_invoke', {
      op: 'call',
      nodePath: 'res://main.gd',
      method: 'tripled',
      args: [4],
      timeoutMs: 2_000,
    });
    assert.equal(get(tripling.answer, 'pending'), true, tripling.said);
    const inStatic = await call('debug_state', { op: 'variables' });
    assert.deepEqual(
      asArray(get(asArray(get(inStatic.answer, 'scopes'))[0], 'variables'))
        .map((one) => String(get(one, 'name')))
        .toSorted(),
      ['step', 'sum', 'value'],
      inStatic.said,
    );
    const noSelf = await call('debug_state', { op: 'evaluate', expression: 'value' });
    assert.equal(
      noSelf.said,
      "Frame 0 has no instance of its script to evaluate on, as a static function called on its class has none, and the engine lets the game go on rather than answer one there, so it was not asked. Evaluate in a frame below it, or read this one's locals with debug_state variables.",
    );
    const stillHeld = await call('debug_state', { op: 'stack' });
    assert.deepEqual(
      [get(stillHeld.answer, 'stack', 0, 'name'), get(stillHeld.answer, 'stack', 0, 'line')],
      ['tripled', 38],
      `and the game is still held where it was: ${stillHeld.said}`,
    );
    await call('debug_breakpoint', { projectPath: project, op: 'remove', scriptPath: 'main.gd', line: 38 });
    await call('debug_control', { op: 'continue' });
    let triple: unknown = null;
    for (let waited = 0; waited < 20_000; waited += 250) {
      triple = (await call('runtime_invoke', { op: 'result', requestId: get(tripling.answer, 'requestId') }))
        .answer;
      if (get(triple, 'pending') !== true) {
        break;
      }
      await delay(250);
    }
    // The evaluate in tripled was refused before the game saw it, so nothing was handed to the call.
    assert.deepEqual(
      [get(triple, 'result'), get(triple, 'errorsNote')],
      [12, undefined],
      JSON.stringify(triple),
    );
    const notedLate = (
      await call('runtime_invoke', { op: 'result', requestId: get(noting.answer, 'requestId') })
    ).answer;
    assert.deepEqual(
      [get(notedLate, 'result'), get(notedLate, 'errors'), get(notedLate, 'errorsNote')],
      [3, ['noted on the way'], undefined],
      JSON.stringify(notedLate),
    );

    // A script error ends the function it is raised in, which returns its type's default: explode's
    // 0 is not a count. survives goes on past the 0 explode gave it, so its own result is one it
    // returned, beside the same error.
    const exploded = await call('runtime_invoke', { op: 'call', nodePath: '/root/Main', method: 'explode' });
    assert.deepEqual(
      [get(exploded.answer, 'result'), get(exploded.answer, 'ended_by_error_at')],
      [0, 'res://main.gd:17'],
      exploded.said,
    );
    const survived = await call('runtime_invoke', { op: 'call', nodePath: '/root/Main', method: 'survives' });
    assert.deepEqual(
      [
        get(survived.answer, 'result'),
        get(survived.answer, 'ended_by_error_at'),
        asArray(get(survived.answer, 'errors')).length,
      ],
      [1, undefined, 1],
      survived.said,
    );
    // push_error reports and goes on, so the method that called it returned what it says.
    const noted = await call('runtime_invoke', { op: 'call', nodePath: '/root/Main', method: 'noted' });
    assert.deepEqual(
      [get(noted.answer, 'result'), get(noted.answer, 'ended_by_error_at'), get(noted.answer, 'errors')],
      [3, undefined, ['noted on the way']],
      noted.said,
    );
    // An engine error is reported under the engine's function, and the loader's is load: a game's
    // own load that met it went on and returned 4.
    const loaded = await call('runtime_invoke', { op: 'call', nodePath: '/root/Main', method: 'load' });
    assert.deepEqual(
      [
        get(loaded.answer, 'result'),
        get(loaded.answer, 'ended_by_error_at'),
        asArray(get(loaded.answer, 'errors')).length > 0,
      ],
      [4, undefined, true],
      loaded.said,
    );

    // Nearly all of an idle game's time is outside script, so a pause lands between frames, and the
    // runtime addon's _process runs before the game's in each. Asked several times, so the odd pause
    // taken partway through the addon's lines is met too.
    for (let pause = 0; pause < 5; pause += 1) {
      const paused = await call('debug_control', { op: 'pause' });
      assert.deepEqual(
        [
          get(paused.answer, 'paused'),
          get(paused.answer, 'stack', 0, 'script'),
          get(paused.answer, 'stack', 0, 'line'),
        ],
        [true, 'res://main.gd', 7],
        `an idle game pauses in the next line of its own script: ${paused.said}`,
      );
      const going = await call('debug_control', { op: 'continue' });
      assert.equal(get(going.answer, 'continued'), true, going.said);
    }

    // Line 7 is _process's last, so a step into from it runs into the next thing the game does,
    // which is the runtime addon's _process at the top of the next frame, and goes on to line 7
    // there. The engine names that stop Breakpoint either way, so the answer says the line holds
    // one, and says nothing once it is removed.
    await call('debug_breakpoint', { projectPath: project, op: 'set', scriptPath: 'main.gd', line: 7 });
    await call('debug_control', { op: 'pause' });
    for (const [step, onBreakpoint] of [
      ['first', true],
      ['second', true],
      ['removed', undefined],
    ] as const) {
      if (step === 'removed') {
        await call('debug_breakpoint', {
          projectPath: project,
          op: 'remove',
          scriptPath: 'main.gd',
          line: 7,
        });
      }
      const into = await call('debug_control', { op: 'step_into' });
      assert.deepEqual(
        [
          get(into.answer, 'heldAgain'),
          get(into.answer, 'stack', 0, 'script'),
          get(into.answer, 'stack', 0, 'line'),
          get(into.answer, 'held', 'reason'),
          get(into.answer, 'held', 'onBreakpoint'),
        ],
        [true, 'res://main.gd', 7, 'Stepped', onBreakpoint],
        `the ${step} step into from the last line of _process stops in the game's own script: ${into.said}`,
      );
    }
    await call('debug_control', { op: 'continue' });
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

/**
 * A step out of a function the engine called stops at the next line of script, and an expression's
 * failure is not counted as the game's error.
 *
 * The engine's own step out stops at the first line run below the function's depth. _process
 * returns to depth 0 and every function after it is entered a level below that, so a step out of
 * one ran the game on for good. Two nodes share the script, so the next line is the same function
 * in another call. And the engine printed a mistyped evaluate's error as the game's, so the run
 * read as unclean. Found by probe 407.
 */
export async function testAStepOutOfWhatTheEngineCalledStops(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('step out regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-step-out-'));
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-step-out-rt-'));
  writeFileSync(
    join(project, 'project.godot'),
    '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Step out"\n' +
      'run/main_scene="res://main.tscn"\n\n[autoload]\n\n' +
      'GdharnessRuntime="*res://addons/gdharness_runtime/runtime_autoload.gd"\n',
  );
  // Line 7 is the breakpoint, line 8 the last line of _process, and line 12 a real error.
  writeFileSync(
    join(project, 'walker.gd'),
    [
      'extends Node',
      '',
      'var steps: int = 0',
      '',
      '',
      'func _process(_delta: float) -> void:',
      '\tsteps += 1',
      '\tsteps += 2',
      '',
      '',
      'func fail() -> void:',
      '\tpush_error("walker failed")',
      '',
    ].join('\n'),
  );
  writeFileSync(
    join(project, 'main.tscn'),
    '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://walker.gd" id="1"]\n\n' +
      '[node name="Main" type="Node"]\n\n' +
      '[node name="First" type="Node" parent="."]\nscript = ExtResource("1")\n\n' +
      '[node name="Second" type="Node" parent="."]\nscript = ExtResource("1")\n',
  );
  cpSync(join('src', 'godot', 'addons', 'gdharness_runtime'), join(project, 'addons', 'gdharness_runtime'), {
    recursive: true,
  });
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
  const named = async (): Promise<unknown> =>
    get((await call('debug_state', { op: 'evaluate', expression: 'name' })).answer, 'value');
  let started = false;
  try {
    await server.initialize('regression-test');
    const start = await call('editor_run', {
      projectPath: project,
      op: 'start',
      headless: true,
      runtimeWaitMs: 30_000,
    });
    started = get(start.answer, 'started') === true;
    assert.ok(started, start.said);

    await call('debug_breakpoint', { projectPath: project, op: 'set', scriptPath: 'walker.gd', line: 7 });
    // The pause lands in whichever node's _process runs first after it is taken.
    const paused = await call('debug_control', { op: 'pause' });
    const first = await named();
    assert.deepEqual(
      [get(paused.answer, 'stack', 0, 'script'), get(paused.answer, 'stack', 0, 'line')],
      ['res://walker.gd', 7],
      paused.said,
    );
    assert.ok(first === 'First' || first === 'Second', `held in one of the two: ${String(first)}`);
    await call('debug_breakpoint', { projectPath: project, op: 'remove', scriptPath: 'walker.gd', line: 7 });

    // First's _process returns, and Second's is the next script the frame runs. Second's returns,
    // and the runtime addon's _process, which the step goes on through, comes before First's in
    // the next frame.
    const other = first === 'First' ? 'Second' : 'First';
    for (const next of [other, first, other]) {
      const out = await call('debug_control', { op: 'step_out' });
      assert.deepEqual(
        [
          get(out.answer, 'heldAgain'),
          Array.isArray(get(out.answer, 'stack')) ? asArray(get(out.answer, 'stack')).length : null,
          get(out.answer, 'stack', 0, 'script'),
          get(out.answer, 'stack', 0, 'line'),
          get(out.answer, 'note'),
          await named(),
        ],
        [true, 1, 'res://walker.gd', 7, undefined, next],
        `a step out of _process stops in ${next}'s: ${out.said}`,
      );
    }

    const mistyped = await call('debug_state', { op: 'evaluate', expression: 'no_such_member' });
    assert.deepEqual(
      [get(mistyped.answer, 'failed'), get(mistyped.answer, 'raised')],
      ["Invalid named index 'no_such_member' for base type Object", undefined],
      mistyped.said,
    );
    await call('debug_control', { op: 'continue' });
    const failed = await call('runtime_invoke', { op: 'call', nodePath: '/root/Main/First', method: 'fail' });
    assert.deepEqual(get(failed.answer, 'errors'), ['walker failed'], failed.said);

    const printed = await call('editor_output', { projectPath: project, severity: 'info' });
    const raised = asArray(get(printed.answer, 'entries')).filter(
      (entry) => get(entry, 'text') === "Invalid named index 'no_such_member' for base type Object",
    );
    assert.deepEqual(
      raised.map((entry) => [get(entry, 'severity'), get(entry, 'raisedBy')]),
      [['info', 'debug_state evaluate']],
      printed.said,
    );

    const stopped = await call('editor_run', { op: 'stop' });
    started = false;
    assert.deepEqual(
      [
        get(stopped.answer, 'errors'),
        get(stopped.answer, 'clean'),
        asArray(get(stopped.answer, 'entries')).map((entry) => get(entry, 'text')),
      ],
      [1, false, ['walker failed']],
      `the game's own error counts and the expression's does not: ${stopped.said}`,
    );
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

/**
 * A breakpoint on a script since deleted is taken off, by the server that set it and by its successor.
 *
 * The breakpoint was held under the script's real path and looked up for the remove under the path
 * resolved only when the whole of it existed, so once the script was gone the remove used the
 * spelling given. Wherever the project sits behind a link, the two differ: the remove answered
 * that nothing was held there while listing the breakpoint under held, on the macOS and Windows
 * engine legs, whose temporary directories are reached through `/var` and an 8.3 short name. The
 * project is reached through a link here so the case does not depend on where the machine keeps
 * its temporary files.
 */
export async function testABreakpointOnADeletedScriptIsTakenOff(): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-gone-breakpoint-'));
  const linked = `${project}-linked`;
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-gone-breakpoint-rt-'));
  symlinkSync(project, linked, 'junction');
  writeFileSync(join(project, 'project.godot'), 'config_version=5\n\n[application]\nconfig/name="Gone"\n');
  writeFileSync(join(project, 'gone.gd'), 'var first: int = 0\n\n\nvar second: int = 1\n');
  const serve = (): ServerProcess =>
    new ServerProcess({ env: { GDHARNESS_RUNTIME_DIR: runtimeDir, GDHARNESS_PROJECT: linked } });
  const breakpoint = async (server: ServerProcess, op: string, line?: number): Promise<unknown> =>
    parseTextContent(
      await server.request('tools/call', {
        name: 'debug_breakpoint',
        arguments: {
          projectPath: linked,
          op,
          ...(line === undefined ? {} : { scriptPath: 'gone.gd', line }),
        },
      }),
    );
  try {
    const setter = serve();
    try {
      await setter.initialize('regression-test');
      await breakpoint(setter, 'set', 1);
      const set = await breakpoint(setter, 'set', 4);
      assert.deepEqual(
        get(set, 'held'),
        [{ scriptPath: 'res://gone.gd', lines: [1, 4] }],
        JSON.stringify(set),
      );
      rmSync(join(project, 'gone.gd'));
      const removed = await breakpoint(setter, 'remove', 1);
      assert.deepEqual(
        [get(removed, 'removed'), get(removed, 'held')],
        [true, [{ scriptPath: 'res://gone.gd', lines: [4] }]],
        `the server that set it takes it off: ${JSON.stringify(removed)}`,
      );
    } finally {
      await setter.stop();
    }

    // Spawned once the note is written, so it starts from what the first server left.
    const successor = serve();
    try {
      await successor.initialize('regression-test');
      const listed = await breakpoint(successor, 'list');
      assert.deepEqual(
        get(listed, 'held'),
        [{ scriptPath: 'res://gone.gd', lines: [4] }],
        `the successor holds what was left: ${JSON.stringify(listed)}`,
      );
      const removed = await breakpoint(successor, 'remove', 4);
      assert.deepEqual(
        [get(removed, 'removed'), get(removed, 'held')],
        [true, []],
        `and takes it off as well: ${JSON.stringify(removed)}`,
      );
    } finally {
      await successor.stop();
    }
    assert.equal(
      realAsFarAsItExists(join(linked, 'missing', 'gone.gd')),
      join(realpathSync.native(project), 'missing', 'gone.gd'),
      'the part of a path that exists is resolved, and the rest kept as written',
    );
  } finally {
    // Not recursive, which would go through the link into the project it names.
    rmSync(linked, { force: true });
    sweep(project, runtimeDir);
  }
}

/**
 * A running game's enum property is set and waited for by name, and a value outside what the
 * property declares is written with a note saying so.
 *
 * The runtime fitted a value to the property's type alone, so "ANGRY" into an enum was refused as a
 * String that cannot become an int, with no word of the names, and 11 into a property exported with
 * a range of 0 to 10 answered as any other write while the game held a value its script never
 * expected. The headless and editor writes already took the names and said so. Found by probe 118.
 */
export async function testARunningGamesEnumIsSetByName(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('running enum regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-running-enum-'));
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-running-enum-rt-'));
  writeFileSync(
    join(project, 'project.godot'),
    '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Running enum"\n' +
      'run/main_scene="res://main.tscn"\n\n[autoload]\n\n' +
      'GdharnessRuntime="*res://addons/gdharness_runtime/runtime_autoload.gd"\n',
  );
  writeFileSync(
    join(project, 'main.gd'),
    'extends Node\n\nenum Mood { CALM, BUSY, ANGRY }\n\n@export var mood: Mood = Mood.CALM\n' +
      '@export_range(0, 10) var level: int = 3\n',
  );
  writeFileSync(
    join(project, 'main.tscn'),
    '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n' +
      '[node name="Main" type="Node"]\nscript = ExtResource("1")\n',
  );
  cpSync(join('src', 'godot', 'addons', 'gdharness_runtime'), join(project, 'addons', 'gdharness_runtime'), {
    recursive: true,
  });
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
  const set = (property: string, value: unknown): Promise<{ said: string; answer: unknown }> =>
    call('runtime_invoke', { op: 'set', nodePath: '/root/Main', property, value });
  let started = false;
  try {
    await server.initialize('regression-test');
    const start = await call('editor_run', {
      projectPath: project,
      op: 'start',
      headless: true,
      runtimeWaitMs: 30_000,
    });
    started = get(start.answer, 'started') === true;
    assert.ok(started, start.said);

    const angry = await set('mood', 'ANGRY');
    assert.deepEqual(
      [get(angry.answer, 'new_value'), get(angry.answer, 'outside_declared')],
      [2, undefined],
      `an enum takes the name of a value: ${angry.said}`,
    );
    const waited = await call('runtime_wait', {
      op: 'until',
      nodePath: '/root/Main',
      property: 'mood',
      value: 'angry',
      timeoutMs: 2_000,
    });
    assert.equal(get(waited.answer, 'met'), true, `and is waited for by it: ${waited.said}`);
    const furious = await set('mood', 'Furious');
    assert.equal(furious.answer, null, furious.said);
    assert.match(
      furious.said,
      /^\/root\/Main\.mood is an enum, and Furious is none of its values: send CALM \(0\), BUSY \(1\), ANGRY \(2\) by name or by number/,
      `a name none of its values has is refused naming them: ${furious.said}`,
    );
    const unwaited = await call('runtime_wait', {
      op: 'until',
      nodePath: '/root/Main',
      property: 'mood',
      value: 'Furious',
      timeoutMs: 500,
    });
    assert.match(unwaited.said, /Furious is none of its values: send CALM \(0\)/, unwaited.said);

    const within = await set('level', 5);
    assert.deepEqual(
      [get(within.answer, 'new_value'), get(within.answer, 'outside_declared')],
      [5, undefined],
      `a value inside the range says nothing more: ${within.said}`,
    );
    const past = await set('level', 11);
    assert.equal(get(past.answer, 'new_value'), 11, past.said);
    assert.match(
      text(get(past.answer, 'outside_declared')),
      /^11 is outside the range level declares, 0 to 10, which the inspector holds it to\. The engine stores it as given\.$/,
      `a value past the range is written and said to be: ${past.said}`,
    );
    const unnamed = await set('mood', 7);
    assert.match(
      text(get(unnamed.answer, 'outside_declared')),
      /^7 is none of the values mood declares: CALM \(0\), BUSY \(1\), ANGRY \(2\)\.$/,
      `as is a number no value of the enum has: ${unnamed.said}`,
    );
    // A wait for such a number goes ahead, as the game may hold one, and says what it is waiting on.
    const until = async (property: string, value: unknown): Promise<{ answer: unknown; said: string }> =>
      await call('runtime_wait', { op: 'until', nodePath: '/root/Main', property, value, timeoutMs: 500 });
    const unnamedWait = await until('mood', 7);
    assert.deepEqual(
      [get(unnamedWait.answer, 'met'), get(unnamedWait.answer, 'outside_declared')],
      [true, '7 is none of the values mood declares: CALM (0), BUSY (1), ANGRY (2).'],
      `a wait for a number no value has says so: ${unnamedWait.said}`,
    );
    const pastWait = await until('level', 11);
    assert.match(
      text(get(pastWait.answer, 'outside_declared')),
      /^11 is outside the range level declares, 0 to 10, which the inspector holds it to\. The engine stores it as given\.$/,
      `as does one past the range: ${pastWait.said}`,
    );
    const namedWait = await until('mood', 'BUSY');
    assert.deepEqual(
      [
        get(namedWait.answer, 'met'),
        get(namedWait.answer, 'value'),
        get(namedWait.answer, 'outside_declared'),
      ],
      [false, 7, undefined],
      `a value of the enum says nothing more: ${namedWait.said}`,
    );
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

/**
 * A block with no usable length, or a body of the wrong length, costs only its own message: the
 * messages after it arrive. A length too large for a number is over the ceiling, not absent.
 */
export function testAFrameReaderRecoversAfterAFaultyBlock(): void {
  const good = Buffer.concat([wireFrame({ id: 1 }), wireFrame({ id: 2 }), wireFrame({ id: 3 })]);
  const valuesOf = (wire: Buffer, size = wire.length): unknown[] => {
    const reader = new FrameReader();
    const found: unknown[] = [];
    for (let at = 0; at < wire.length; at += size) {
      for (const one of reader.push(wire.subarray(at, at + size))) {
        if (one.kind === 'message') found.push(one.value);
      }
    }
    return found;
  };
  const wanted = [{ id: 1 }, { id: 2 }, { id: 3 }];
  assert.deepEqual(valuesOf(Buffer.alloc(0)), []);
  assert.deepEqual(valuesOf(good), wanted);
  assert.deepEqual(valuesOf(good, 1), wanted, 'a message split across every chunk');
  assert.deepEqual(valuesOf(good, 7), wanted);
  const faults = [
    'Content-Length: -7\r\n\r\n{"a":1}',
    'Content-Type: x\r\n\r\n{"a":1}',
    'Content-Length: 9\r\n\r\n{"s":"é"}',
  ];
  for (const fault of faults) {
    const wire = Buffer.concat([Buffer.from(fault, 'utf8'), good]);
    assert.deepEqual(valuesOf(wire), wanted, fault);
    assert.deepEqual(valuesOf(wire, 1), wanted, `${fault} a byte at a time`);
  }
  for (const huge of ['9007199254740993', '99999999999999999999']) {
    assert.throws(
      () => new FrameReader().push(Buffer.from(`Content-Length: ${huge}\r\n\r\n{}`)),
      OversizedStreamError,
      huge,
    );
  }
  const started = performance.now();
  const reader = new FrameReader();
  const long = Buffer.from(`${'x'.repeat(4 * 1024 * 1024)}\r\n\r\n`);
  reader.push(long);
  assert.deepEqual(
    reader.push(wireFrame({ id: 1 })).map((one) => (one.kind === 'message' ? one.value : one.reason)),
    [{ id: 1 }],
  );
  assert.ok(performance.now() - started < 2000, 'a very long block is read in linear time');
}

/** A thrown value that is not an Error never reads as "[object Object]" and never throws when read. */
export function testAThrownNonErrorReadsAsTheFallback(): void {
  assert.equal(errorMessage({ code: 1 }), 'Unknown error');
  assert.equal(errorMessage(Object.create(null)), 'Unknown error');
  assert.equal(errorMessage(Symbol('x'), 'gone'), 'gone');
  assert.equal(errorMessage('plain'), 'plain');
  assert.equal(errorMessage(7), '7');
  assert.equal(errorMessage(Object.assign(new Error('x'), { message: '' })), 'Unknown error');
  assert.equal(errorCode(Object.assign(new Error('x'), { code: 'EEXIST' })), 'EEXIST');
  assert.equal(errorCode({ code: 'EEXIST' }), undefined);
  const own = new Error('kept');
  assert.equal(toError(own), own, 'an Error passes through with its own stack');
  const wrapped = toError({ code: 1 });
  assert.equal(wrapped.message, 'Unknown error');
  assert.deepEqual(wrapped.cause, { code: 1 }, 'the thrown value is kept on cause');
  assert.equal(toError('plain').message, 'plain');
}

/**
 * A breakpoint on a script behind a link out of the project is held without the script being read,
 * the answer says the line went unchecked and names the link, and the script is spelt as the engine
 * loads it: through the link, in the disk's case. A link whose target is gone is refused.
 */
export async function testABreakpointBehindALinkOutIsSetUnchecked(): Promise<void> {
  const sandbox = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-bp-link-'));
  const project = join(sandbox, 'project');
  const outside = join(sandbox, 'outside');
  const alias = join(sandbox, 'alias');
  const lines = (count: number): string =>
    `${Array.from({ length: count }, (_, at) => `var ${'xyz'[at] ?? 'w'} := ${at + 1}`).join('\n')}\n`;
  writeTree(project, {
    'project.godot': 'config_version=5\n',
    'a.gd': lines(3),
    'player.gd': lines(2),
    'real/r.gd': lines(2),
  });
  // A folder named like a script, so that any read of it throws.
  mkdirSync(join(outside, 'o.gd'), { recursive: true });
  mkdirSync(join(project, 'dir.gd'));
  writeTree(outside, { 'f.gd': lines(2) });
  const junction = (target: string, at: string): void => {
    symlinkSync(target, at, 'junction');
  };
  junction(join(project, 'real'), join(project, 'link'));
  junction(outside, join(project, 'shared'));
  junction(outside, join(project, 'my shared'));
  junction(join(outside, 'later'), join(project, 'later'));
  junction(join(project, 'ring2'), join(project, 'ring1'));
  junction(join(project, 'ring1'), join(project, 'ring2'));
  junction(join(project, 'real'), join(outside, 'back'));
  junction(project, alias);
  junction(project, join(project, 'loop'));
  let fileLinks = true;
  try {
    symlinkSync(join(outside, 'f.gd'), join(project, 'linked.gd'), 'file');
    symlinkSync(join(outside, 'made.gd'), join(project, 'made.gd'), 'file');
  } catch {
    fileLinks = false;
    console.log('  skipped the file links: the platform refuses one');
  }
  const ignoresCase = existsSync(join(project, 'A.GD'));
  const realProject = realpathSync.native(project);
  const linkOutAnswer = (script: string, link: string, line: number): string =>
    `Line ${line} of ${script} was not checked, since the script lies behind the link ${link}, which leads out of the project.`;
  try {
    // A short name is the long one, read on the system drive, which is where 8.3 names are made.
    if (process.platform === 'win32' && existsSync('C:\\PROGRA~1')) {
      assert.equal(listedSpelling('C:\\', 'PROGRA~1/Common Files'), 'Program Files/Common Files');
      // A path under the project's short name is taken as the folders list it.
      const shortened = resolveWithinProject('C:\\Program Files', 'C:\\PROGRA~1\\COMMON~1', {
        forTheEngine: true,
      });
      assert.ok(shortened.ok && shortened.relativePath === 'Common Files', JSON.stringify(shortened));
    } else {
      console.log('  skipped the short name: no 8.3 names here');
    }
    await withStdioServer(
      async (call) => {
        const answer = async (
          scriptPath: string,
          line: number,
          op = 'set',
          projectPath = project,
        ): Promise<string> => await call('debug_breakpoint', { op, projectPath, scriptPath, line });
        // A refusal or a crash is text, and says so where it is read as an answer.
        const parsed = (said: string): unknown => {
          assert.ok(said.startsWith('{'), said);
          return JSON.parse(said) as unknown;
        };
        const heldIn = (said: string): string[] =>
          asArray(get(parsed(said), 'held')).map(
            (one) => `${asString(get(one, 'scriptPath'))}:${asArray(get(one, 'lines')).join(',')}`,
          );
        const noted = (): Map<string, number[]> => {
          assert.ok(existsSync(breakpointNotePath(project)), 'the project keeps a note of what is held');
          return new Map(
            asArray(
              get(JSON.parse(readFileSync(breakpointNotePath(project), 'utf8')) as unknown, 'breakpoints'),
            ).map((one) => [asString(get(one, 'script')), asArray(get(one, 'lines')).map(Number)]),
          );
        };

        // A folder link out: the answer names the link once, and nothing reads the script.
        const behind = await answer('res://shared/o.gd', 2);
        assert.equal(get(parsed(behind), 'set'), true, behind);
        assert.equal(
          get(parsed(behind), 'lineNotChecked'),
          linkOutAnswer('res://shared/o.gd', 'res://shared/', 2),
        );
        assert.equal(behind.split('the link res://shared/').length - 1, 1, behind);
        assert.ok(heldIn(behind).includes('res://shared/o.gd:2'), behind);
        assert.deepEqual(noted().get('shared/o.gd'), [2]);
        assert.deepEqual(
          readBreakpointNote(project).find((one) => one.scriptPath.endsWith('o.gd'))?.scriptPath,
          join(realProject, 'shared', 'o.gd'),
          'spelt through the link, not by the file under outside',
        );

        // In another case, the disk's case is held, noted and said.
        if (ignoresCase) {
          const cased = await answer('res://Shared/O.gd', 2);
          assert.ok(heldIn(cased).includes('res://shared/o.gd:2'), cased);
          assert.ok(!heldIn(cased).some((one) => one.startsWith('res://Shared')), cased);
          assert.deepEqual(
            [...noted().keys()].filter((one) => /^shared/i.test(one)),
            ['shared/o.gd'],
          );
          assert.equal(
            get(parsed(cased), 'lineNotChecked'),
            linkOutAnswer('res://shared/o.gd', 'res://shared/', 2),
          );
          const player = await answer('res://Player.gd', 1);
          assert.ok(heldIn(player).includes('res://player.gd:1'), player);
          assert.deepEqual(noted().get('player.gd'), [1]);
        } else {
          console.log('  skipped the case cases: this file system tells case apart');
        }

        // A link that stays inside the project is read and spelt through the link.
        assert.equal(
          await answer('res://link/r.gd', 9),
          'res://link/r.gd has 2 lines, so there is no line 9 to stop on.',
        );
        const inside = await answer('res://link/r.gd', 1);
        assert.equal(get(parsed(inside), 'lineNotChecked'), undefined, inside);
        assert.ok(heldIn(inside).includes('res://link/r.gd:1'), inside);
        assert.deepEqual(noted().get('link/r.gd'), [1]);

        assert.equal(
          await answer('res://a.gd', 4),
          'res://a.gd has 3 lines, so there is no line 4 to stop on.',
        );

        // A link whose target is gone is refused, and nothing is held for it.
        const dangling = await answer('res://later/x.gd', 1);
        assert.ok(dangling.includes('through the link res://later/'), dangling);
        const listed = await call('debug_breakpoint', { op: 'list', projectPath: project });
        assert.ok(!heldIn(listed).some((one) => one.startsWith('res://later/')), listed);

        // A script missing behind a live link is a missing script.
        const typo = await answer('res://shared/typo.gd', 1);
        assert.ok(typo.includes('Script file does not exist: res://shared/typo.gd'), typo);
        assert.ok(!typo.includes('leads out of the project'), typo);

        // A step that is a file lists nothing, and neither does a ring of links.
        for (const folder of ['a.gd', 'ring1']) {
          const removed = parsed(await answer(`res://${folder}/x.gd`, 1, 'remove'));
          assert.equal(get(removed, 'removed'), false);
          assert.ok(
            asString(get(removed, 'why')).includes(
              `No breakpoint was held on line 1 of res://${folder}/x.gd`,
            ),
          );
          const missing = await answer(`res://${folder}/x.gd`, 1);
          assert.ok(missing.includes(`Script file does not exist: res://${folder}/x.gd`), missing);
        }

        // Out and back in through a second link is read, so its line is checked.
        assert.equal(
          await answer('res://shared/back/r.gd', 9),
          'res://shared/back/r.gd has 2 lines, so there is no line 9 to stop on.',
        );

        // A link with a space in its name.
        const spaced = await answer('res://my shared/o.gd', 1);
        assert.equal(
          get(parsed(spaced), 'lineNotChecked'),
          linkOutAnswer('res://my shared/o.gd', 'res://my shared/', 1),
        );
        assert.ok(heldIn(spaced).includes('res://my shared/o.gd:1'), spaced);

        // A link to a file out of the project, and one whose target is gone.
        if (fileLinks) {
          const file = await answer('res://linked.gd', 2);
          assert.equal(
            get(parsed(file), 'lineNotChecked'),
            linkOutAnswer('res://linked.gd', 'res://linked.gd', 2),
          );
          assert.ok(heldIn(file).includes('res://linked.gd:2'), file);
          const gone = await answer('res://made.gd', 1);
          assert.ok(gone.includes('through the link res://made.gd'), gone);
          assert.ok(
            !heldIn(await call('debug_breakpoint', { op: 'list', projectPath: project })).some((one) =>
              one.startsWith('res://made.gd'),
            ),
          );
        }

        // The project opened through a junction, and on Windows in upper case, answers as under its path.
        const named = [alias];
        if (process.platform === 'win32') {
          named.push(project.toUpperCase());
        }
        const before = heldIn(await call('debug_breakpoint', { op: 'list', projectPath: project }));
        const noteBefore = readFileSync(breakpointNotePath(project), 'utf8');
        for (const root of named) {
          const through = await answer('res://shared/o.gd', 2, 'set', root);
          assert.deepEqual(heldIn(through), before, root);
          assert.equal(
            get(parsed(through), 'lineNotChecked'),
            linkOutAnswer('res://shared/o.gd', 'res://shared/', 2),
            root,
          );
          assert.equal(readFileSync(breakpointNotePath(project), 'utf8'), noteBefore, root);
        }
        // An absolute path spelt through the project's other name answers as the res:// spelling does.
        for (const [projectPath, script] of [
          [alias, join(project, 'shared', 'o.gd')],
          [project, join(alias, 'shared', 'o.gd')],
        ] as const) {
          const mixed = await answer(script, 2, 'set', projectPath);
          assert.equal(
            get(parsed(mixed), 'lineNotChecked'),
            linkOutAnswer('res://shared/o.gd', 'res://shared/', 2),
            `${projectPath} ${script}`,
          );
        }
        const backIn = await answer(join(alias, 'link', 'r.gd'), 1, 'set', project);
        assert.ok(heldIn(backIn).includes('res://link/r.gd:1'), backIn);
        assert.ok(!heldIn(backIn).includes('res://real/r.gd:1'), backIn);

        // A link back to the project root is a step like any other, whichever name the project has.
        for (const through of [project, alias]) {
          const looped = await answer(join(through, 'loop', 'real', 'r.gd'), 1, 'set', project);
          assert.ok(heldIn(looped).includes('res://loop/real/r.gd:1'), `${through}: ${looped}`);
          assert.ok(!heldIn(looped).includes('res://real/r.gd:1'), `${through}: ${looped}`);
        }
        // Through the other name, the tail is in the case the folders list.
        if (ignoresCase) {
          const cased = resolveWithinProject(project, join(alias, 'REAL', 'R.GD'), { forTheEngine: true });
          assert.ok(cased.ok && cased.relativePath === 'real/r.gd', JSON.stringify(cased));
        }

        // A folder named like a script is no script.
        assert.equal(await answer('res://dir.gd', 1), 'res://dir.gd is a folder, not a script.');
        assert.ok(existsSync(join(project, 'a.gd')), 'the project is intact');
      },
      { GODOT_PATH: standInEngine() },
    );
  } finally {
    sweep(sandbox);
  }
}
