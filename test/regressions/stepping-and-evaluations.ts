import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { asArray, get, text } from '../support/json.js';
import { parseTextContent, textOf } from '../support/json-rpc.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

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
  const game = { started: false };
  try {
    await server.initialize('regression-test');

    await heldOn(7);
    const out = await call('debug_control', { op: 'step_out' });
    assert.equal(get(out.answer, 'heldAgain'), true, out.said);
    const outStack = await call('debug_state', { op: 'stack' });
    assert.equal(get(outStack.answer, 'stack', 0, 'script'), 'res://main.gd', outStack.said);
    await raisedIn('debug_control step_out');

    await heldOn(13);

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

    const stepped = await call('debug_control', { op: 'step_over' });
    assert.equal(get(stepped.answer, 'heldAgain'), true, stepped.said);
    const after = await call('debug_state', { op: 'stack' });
    assert.equal(get(after.answer, 'stack', 0, 'script'), 'res://main.gd', after.said);
    const again = await call('debug_state', { op: 'evaluate', expression: 'count' });
    assert.deepEqual([get(again.answer, 'value'), get(again.answer, 'note')], ['3', undefined], again.said);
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
    const paused = await call('debug_control', { op: 'pause' });
    const first = await named();
    assert.deepEqual(
      [get(paused.answer, 'stack', 0, 'script'), get(paused.answer, 'stack', 0, 'line')],
      ['res://walker.gd', 7],
      paused.said,
    );
    assert.ok(first === 'First' || first === 'Second', `held in one of the two: ${String(first)}`);
    await call('debug_breakpoint', { projectPath: project, op: 'remove', scriptPath: 'walker.gd', line: 7 });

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
