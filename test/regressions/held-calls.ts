import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { versionPrinted } from '../../src/command-values.js';
import { evaluatesWithoutAnInstance } from '../../src/debug-requests.js';
import { spawnSyncHidden } from '../../src/spawn.js';
import { asArray, get, text } from '../support/json.js';
import { parseTextContent, textOf } from '../support/json-rpc.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { delay } from '../support/regression/waiting.js';
import { ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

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
  writeFileSync(
    join(project, 'slow_to_load.gd'),
    'class_name SlowToLoad\nextends RefCounted\n\nstatic var ready_at: int = _wait()\n\n\n' +
      'static func _wait() -> int:\n\tOS.delay_msec(6000)\n\treturn 1\n',
  );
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

    const inTripled = await call('debug_breakpoint', {
      projectPath: project,
      op: 'set',
      scriptPath: 'main.gd',
      line: 38,
    });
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
    judgedInAStaticFrame(noSelf, engine);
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
    const noted = await call('runtime_invoke', { op: 'call', nodePath: '/root/Main', method: 'noted' });
    assert.deepEqual(
      [get(noted.answer, 'result'), get(noted.answer, 'ended_by_error_at'), get(noted.answer, 'errors')],
      [3, undefined, ['noted on the way']],
      noted.said,
    );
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

function judgedInAStaticFrame(noSelf: { answer: unknown; said: string }, engine: string): void {
  const printedVersion = versionPrinted(spawnSyncHidden(engine, ['--version'], { encoding: 'utf8' }).stdout);
  if (evaluatesWithoutAnInstance(printedVersion)) {
    assert.equal(get(noSelf.answer, 'frame'), 0, noSelf.said);
    assert.match(
      text(get(noSelf.answer, 'value')),
      /^-?\d+$/,
      `4.8 answers in a static frame: ${noSelf.said}`,
    );
  } else {
    assert.match(
      noSelf.said,
      /^Frame 0 has no instance of its script to evaluate on, as a static function called on its class has none, and this engine \(4\.7\.[^)]*\) lets the game go on rather than answer one there, so it was not asked\. Godot 4\.8 or newer answers it\. Evaluate in a frame below it, or read this one's locals with debug_state variables\.$/,
      noSelf.said,
    );
  }
}
