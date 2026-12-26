import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { scriptsAutoloaded } from '../../src/autoload-failure.js';
import { GameLog } from '../../src/game-log.js';
import { repeatingScriptError, timedOutVerdict } from '../../src/server/test-endings.js';
import { autoloadNotCompiledNote, foldedScriptErrors } from '../../src/server/test-script-errors.js';
import { asArray, get, text } from '../support/json.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { withStdioServer } from '../support/regression/stdio-server.js';
import { userDataLeftBy } from '../support/regression/test-command-projects.js';
import { sweep } from '../support/sweep.js';

export async function testATestRunCutShortIsNamedForWhatItWasDoing(): Promise<void> {
  const running = timedOutVerdict(25_000, 40);
  assert.equal(running.hung, false, JSON.stringify(running));
  assert.match(
    running.verdict,
    /^timed out after 25000 ms while still running: it last printed 40 ms before/,
  );
  assert.match(running.verdict, /longer timeoutMs or a narrower path/);
  assert.equal(timedOutVerdict(25_000, 12_499).hung, false, 'just under half the timeout is still running');
  const stopped = timedOutVerdict(25_000, 12_500);
  assert.equal(stopped.hung, true, 'half the timeout silent is hung');
  assert.match(
    stopped.verdict,
    /^hung: killed after 25000 ms, having printed nothing for the last 12500 ms$/,
  );
  assert.equal(
    timedOutVerdict(600_000, 29_999).hung,
    false,
    'a long timeout waits thirty seconds of silence',
  );
  assert.equal(timedOutVerdict(600_000, 30_000).hung, true);
  const unstarted = timedOutVerdict(1, 3, null, false);
  assert.deepEqual(
    unstarted,
    {
      verdict:
        'timed out after 1 ms before the engine printed anything, so it may still have been starting: timeoutMs counts milliseconds, and the default is 600000',
      hung: false,
    },
    JSON.stringify(unstarted),
  );
  assert.equal(timedOutVerdict(30_000, 30_000, null, false).hung, true, 'silent at the boundary is hung');
  assert.equal(timedOutVerdict(29_999, 29_999, null, false).hung, false, 'and just under it may be starting');

  const log = new GameLog();
  log.append('stdout', 'Run Test Suite: res://looping/looping_test.gd\n');
  const failing = (times: number, at: string): string =>
    Array.from(
      { length: times },
      () => `SCRIPT ERROR: Cannot call method 'get_class' on a null value.\n   at: ${at}\n`,
    ).join('');
  log.append('stderr', failing(99, '_fails (res://looping/looping_test.gd:6)'));
  const repeatedAt = (): ReturnType<typeof repeatingScriptError> =>
    repeatingScriptError(log.all, (entry) => log.raisedByScript(entry));
  assert.equal(repeatedAt(), null, 'ninety-nine repeats are not yet a loop');
  log.append('stderr', failing(1, '_fails (res://looping/looping_test.gd:6)'));
  assert.deepEqual(repeatedAt(), {
    text: "Cannot call method 'get_class' on a null value.",
    where: '_fails (res://looping/looping_test.gd:6)',
    times: 100,
  });
  const cut = new GameLog();
  cut.append('stderr', failing(100, '_fails (res://looping/looping_test.gd:6)'));
  cut.append('stderr', "SCRIPT ERROR: Cannot call method 'get_class' on a null value.\n");
  assert.equal(cut.all.at(-1)?.detail.length, 0, 'the last copy arrives with nothing under it');
  assert.deepEqual(
    repeatingScriptError(cut.all, (entry) => cut.raisedByScript(entry)),
    {
      text: "Cannot call method 'get_class' on a null value.",
      where: '_fails (res://looping/looping_test.gd:6)',
      times: 100,
    },
  );
  const looping = timedOutVerdict(25_000, 3, repeatedAt());
  assert.equal(looping.hung, false, JSON.stringify(looping));
  assert.equal(
    looping.verdict,
    "timed out after 25000 ms repeating one script error, printed 100 times: Cannot call method 'get_class' on a null value. (_fails (res://looping/looping_test.gd:6)). A line that fails on every pass of a loop does this, and a longer timeoutMs would not end it",
  );
  log.append('stderr', failing(1, '_fails (res://looping/looping_test.gd:9)'));
  assert.equal(repeatedAt(), null, 'the same error raised somewhere else is not the loop repeating');
  log.append('stderr', failing(1, '_fails (res://looping/looping_test.gd:6)'));
  log.append('stdout', '  test_next PASSED 4ms\n');
  assert.equal(repeatedAt(), null, 'a run that printed something else after its errors had moved on');

  const godotPath = resolveGodotPath();
  const gdunit = process.env['GDUNIT4_PATH'];
  if (!godotPath || !gdunit || !existsSync(join(gdunit, 'bin', 'GdUnitCmdTool.gd'))) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH or GDUNIT4_PATH names nothing usable.');
    }
    console.log('test timeout regression skipped (Godot or gdUnit4 not found)');
    return;
  }
  const projectDir = mkdtempSync(join(tmpdir(), 'gdharness-cut-short-'));
  const began = Date.now();
  try {
    writeFileSync(
      join(projectDir, 'project.godot'),
      '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="CutShort"\n',
    );
    cpSync(gdunit, join(projectDir, 'addons', 'gdUnit4'), { recursive: true });
    mkdirSync(join(projectDir, 'steady'));
    writeFileSync(
      join(projectDir, 'steady', 'steady_test.gd'),
      [
        'extends GdUnitTestSuite',
        ...Array.from({ length: 400 }, (_, index) =>
          [
            '',
            '',
            `func test_case_${index}() -> void:`,
            '\tawait get_tree().create_timer(0.05).timeout',
            '\tassert_bool(true).is_true()',
          ].join('\n'),
        ),
        '',
      ].join('\n'),
    );
    mkdirSync(join(projectDir, 'stuck'));
    writeFileSync(
      join(projectDir, 'stuck', 'stuck_test.gd'),
      [
        'extends GdUnitTestSuite',
        '',
        '',
        'func test_waits_on_nothing() -> void:',
        '\tawait get_tree().create_timer(600).timeout',
        '\tassert_bool(true).is_true()',
        '',
      ].join('\n'),
    );
    mkdirSync(join(projectDir, 'quick'));
    writeFileSync(
      join(projectDir, 'quick', 'quick_test.gd'),
      'extends GdUnitTestSuite\n\n\nfunc test_passes() -> void:\n\tassert_bool(true).is_true()\n',
    );
    mkdirSync(join(projectDir, 'looping'));
    writeFileSync(
      join(projectDir, 'looping', 'looping_test.gd'),
      [
        'extends GdUnitTestSuite',
        '',
        '',
        'func _fails() -> bool:',
        '\tvar nothing: Object = null',
        '\treturn nothing.get_class() == ""',
        '',
        '',
        'func test_waits_for_a_call_that_fails() -> void:',
        '\tvar done: bool = false',
        '\twhile not done:',
        '\t\tOS.delay_msec(5)',
        '\t\tdone = _fails()',
        '\tassert_bool(done).is_true()',
        '',
      ].join('\n'),
    );
    await withStdioServer(async (_call, request) => {
      const run = async (path: string, timeoutMs = 12_000): Promise<unknown> => {
        const response = await request(
          'tools/call',
          {
            name: 'project_test',
            arguments: { projectPath: projectDir, path, timeoutMs, printed: 'passed' },
          },
          ENGINE_CALL_TIMEOUT_MS,
        );
        const blocks = asArray(get(response, 'result', 'content')).map((block) => String(get(block, 'text')));
        const json = blocks.find((block) => block.trimStart().startsWith('{')) ?? '{}';
        return JSON.parse(json) as unknown;
      };
      const quick = await run('res://quick');
      assert.equal(get(quick, 'passed'), true, JSON.stringify(quick));
      assert.equal(
        get(quick, 'engineLog'),
        undefined,
        `a run that passed names no log: ${JSON.stringify(quick)}`,
      );
      const quickTook = Number(get(quick, 'tookMs'));
      const quickImport = Number(get(quick, 'importTookMs') ?? 0);
      assert.ok(
        quickTook > 0 &&
          quickImport >= 0 &&
          quickImport < quickTook &&
          quickTook - quickImport < 12_000 &&
          quickTook > Number(get(quick, 'time')) * 1000,
        `tookMs covers the whole call and so more than the cases' own time, and the run without its import stays under its limit: ${JSON.stringify(quick)}`,
      );
      const by = (answer: unknown, step: string): number => Number(get(answer, 'tookMsBy', step));
      assert.ok(
        ['classes', 'import', 'engine'].every((step) => by(quick, step) >= 0) &&
          by(quick, 'classes') + by(quick, 'import') + by(quick, 'engine') === quickTook &&
          by(quick, 'import') >= quickImport &&
          by(quick, 'engine') > Number(get(quick, 'time')) * 1000,
        `tookMsBy splits tookMs into its steps: ${JSON.stringify(quick)}`,
      );
      assert.ok(
        by(quick, 'engineStart') > 0 &&
          by(quick, 'engineCompile') >= 0 &&
          by(quick, 'engineCompile') <= by(quick, 'engineStart') &&
          by(quick, 'engineStart') < by(quick, 'engine'),
        `tookMsBy names the engine's start within its step: ${JSON.stringify(quick)}`,
      );
      const steady = await run('res://steady');
      assert.equal(
        get(steady, 'hung'),
        false,
        `a run printing up to the kill is not hung: ${JSON.stringify(steady)}`,
      );
      assert.equal(get(steady, 'timedOut'), true, JSON.stringify(steady));
      assert.ok(
        Number(get(steady, 'tookMs')) >= 12_000 && by(steady, 'engine') >= 12_000,
        `a run killed at its limit took at least the limit, in its engine step: ${JSON.stringify(steady)}`,
      );
      assert.match(
        String(get(steady, 'verdict')),
        /^timed out after 12000 ms while still running/,
        JSON.stringify(steady),
      );
      const passedLines =
        get(steady, 'printed') === undefined ? [] : asArray(get(steady, 'printed')).map(text);
      assert.ok(
        passedLines.length > 10 && passedLines.every((line) => /passed/i.test(line)),
        `a run cut off before its report answers with the lines asked for: ${JSON.stringify(passedLines.slice(0, 3))}`,
      );
      const unstartedRun = await run('res://steady', 1);
      assert.deepEqual(
        [get(unstartedRun, 'timedOut'), get(unstartedRun, 'hung')],
        [true, false],
        JSON.stringify(unstartedRun),
      );
      assert.match(
        String(get(unstartedRun, 'verdict')),
        /^timed out after 1 ms before the engine printed anything, so it may still have been starting: timeoutMs counts milliseconds/,
        JSON.stringify(unstartedRun),
      );
      const stuck = await run('res://stuck');
      assert.equal(get(stuck, 'hung'), true, `a run silent at the kill is hung: ${JSON.stringify(stuck)}`);
      assert.match(
        String(get(stuck, 'verdict')),
        /^hung: killed after 12000 ms, having printed nothing/,
        JSON.stringify(stuck),
      );
      const keptLog = String(get(stuck, 'engineLog'));
      assert.ok(
        keptLog !== 'undefined' && existsSync(keptLog),
        `a run that did not pass names a log that is still there: ${JSON.stringify(stuck)}`,
      );
      rmSync(dirname(keptLog), { recursive: true, force: true });
      const loop = await run('res://looping');
      assert.equal(get(loop, 'hung'), false, JSON.stringify(loop));
      assert.equal(get(loop, 'timedOut'), true, JSON.stringify(loop));
      assert.match(
        String(get(loop, 'verdict')),
        /^timed out after 12000 ms repeating one script error, printed \d+ times: .*'get_class'.* \(_fails \(res:\/\/looping\/looping_test\.gd:6\)\)\. A line that fails on every pass of a loop does this, and a longer timeoutMs would not end it$/,
        JSON.stringify(loop),
      );
      assert.deepEqual(
        await userDataLeftBy('CutShort', began),
        [],
        'a run cut short leaves no user data directory behind',
      );
    });
  } finally {
    sweep(projectDir);
  }
}

export async function testATestRunWhoseAutoloadDidNotCompileStops(): Promise<void> {
  const errors = foldedScriptErrors([
    {
      path: 'res://boot/guard.gd',
      line: null,
      message: 'Compile Error: Failed to compile depended scripts.',
    },
  ]);
  const unread = autoloadNotCompiledNote({ name: 'Guard', path: 'res://boot/guard.gd' }, errors, false);
  assert.match(
    unread,
    /^No result counts: the autoload Guard \(res:\/\/boot\/guard\.gd\) did not compile\. One script failed only through it, listed under failedThroughDependency\. Every suite runs with the autoloads/,
    unread,
  );
  assert.match(unread, /The run ended before that was read, and what its suites said is set aside\./, unread);
  const two = autoloadNotCompiledNote(
    { name: 'Guard', path: 'res://boot/guard.gd' },
    foldedScriptErrors([
      {
        path: 'res://core/broken.gd',
        line: 5,
        message: 'Parse Error: Identifier "nowhere" not declared in the current scope',
      },
      { path: 'res://core/other.gd', line: 2, message: 'Parse Error: Unexpected "Indent" in class body.' },
    ]),
    true,
  );
  assert.match(
    two,
    /did not compile, and the first error the engine raised compiling was at res:\/\/core\/broken\.gd:5: Parse Error: Identifier "nowhere" not declared in the current scope\. One more error is under scriptErrors\. Every suite/,
    two,
  );

  const named = mkdtempSync(join(tmpdir(), 'gdharness-autoloads-named-'));
  try {
    writeFileSync(
      join(named, 'project.godot'),
      'config_version=5\n\n[autoload]\n\nGuard="*res://boot/guard.gd"\nHud="res://ui/hud.tscn"\nGone="*res://ui/gone.tscn"\n',
    );
    mkdirSync(join(named, 'ui'));
    writeFileSync(
      join(named, 'ui', 'hud.tscn'),
      '[gd_scene load_steps=3 format=3]\n\n[ext_resource type="Script" uid="uid://b1" path="res://ui/hud.gd" id="1"]\n' +
        '[ext_resource type="Texture2D" path="res://ui/hud.png" id="2"]\n',
    );
    assert.deepEqual(
      [...scriptsAutoloaded(named)],
      [
        ['res://boot/guard.gd', 'Guard'],
        ['res://ui/hud.gd', 'Hud'],
      ],
    );
  } finally {
    sweep(named);
  }

  const godotPath = resolveGodotPath();
  const gdunit = process.env['GDUNIT4_PATH'];
  if (!godotPath || !gdunit || !existsSync(join(gdunit, 'bin', 'GdUnitCmdTool.gd'))) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH or GDUNIT4_PATH names nothing usable.');
    }
    console.log('autoload compile regression skipped (Godot or gdUnit4 not found)');
    return;
  }
  const projectDir = mkdtempSync(join(tmpdir(), 'gdharness-autoload-broken-'));
  try {
    writeFileSync(
      join(projectDir, 'project.godot'),
      '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="AutoloadBroken"\n\n' +
        '[autoload]\n\nGuard="*res://boot/guard.tscn"\n',
    );
    cpSync(gdunit, join(projectDir, 'addons', 'gdUnit4'), { recursive: true });
    mkdirSync(join(projectDir, 'core'));
    writeFileSync(
      join(projectDir, 'core', 'broken.gd'),
      'class_name Broken\nextends RefCounted\n\n\nfunc step() -> bool:\n\treturn nowhere\n',
    );
    mkdirSync(join(projectDir, 'boot'));
    writeFileSync(
      join(projectDir, 'boot', 'guard.gd'),
      'extends Node\n\nvar broken: Broken = Broken.new()\n',
    );
    writeFileSync(
      join(projectDir, 'boot', 'guard.tscn'),
      '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://boot/guard.gd" id="1"]\n\n' +
        '[node name="Guard" type="Node"]\nscript = ExtResource("1")\n',
    );
    mkdirSync(join(projectDir, 'steady'));
    writeFileSync(
      join(projectDir, 'steady', 'steady_test.gd'),
      [
        'extends GdUnitTestSuite',
        ...Array.from({ length: 400 }, (_, index) =>
          [
            '',
            '',
            `func test_case_${index}() -> void:`,
            '\tawait get_tree().create_timer(0.05).timeout',
            '\tassert_bool(true).is_true()',
          ].join('\n'),
        ),
        '',
      ].join('\n'),
    );
    await withStdioServer(async (_call, request) => {
      const ran = async (): Promise<{ answer: unknown; blocks: string[]; shown: string }> => {
        const response = await request(
          'tools/call',
          {
            name: 'project_test',
            arguments: { projectPath: projectDir, path: 'res://steady', timeoutMs: 12_000 },
          },
          ENGINE_CALL_TIMEOUT_MS,
        );
        const said = asArray(get(response, 'result', 'content')).map((block) => String(get(block, 'text')));
        return {
          answer: JSON.parse(said.find((one) => one.trimStart().startsWith('{')) ?? '{}') as unknown,
          blocks: said,
          shown: said.join('\n'),
        };
      };
      const { answer, blocks, shown } = await ran();
      assert.equal(get(answer, 'timedOut'), undefined, `stopped before its timeout: ${shown}`);
      const took = Number(get(answer, 'tookMs'));
      const imported = Number(get(answer, 'importTookMs') ?? 0);
      assert.ok(
        took > 0 && imported >= 0 && imported < took && took - imported < 12_000,
        `tookMs is the whole call, and without its import under the limit it stopped short of: ${shown}`,
      );
      assert.equal(get(answer, 'passed'), false, shown);
      assert.equal(
        get(answer, 'verdict'),
        'the autoload Guard (res://boot/guard.gd) did not compile, so no result counts',
        shown,
      );
      assert.deepEqual(
        asArray(get(answer, 'scriptErrors')).map((one) => [get(one, 'path'), get(one, 'line')]),
        [['res://core/broken.gd', 6]],
        shown,
      );
      assert.deepEqual(get(answer, 'failedThroughDependency'), ['res://boot/guard.gd'], shown);
      assert.match(
        blocks[0] ?? '',
        /^No result counts: the autoload Guard \(res:\/\/boot\/guard\.gd\) did not compile, and the first error the engine raised compiling was at res:\/\/core\/broken\.gd:6: .*nowhere.* The run was stopped as soon as the engine said so rather than left to its timeout\./,
        shown,
      );

      writeFileSync(
        join(projectDir, 'boot', 'guard.gd'),
        'extends Node\n\n\nfunc greet() -> String:\n\treturn elsewhere\n',
      );
      const own = await ran();
      assert.equal(get(own.answer, 'timedOut'), undefined, `stopped before its timeout: ${own.shown}`);
      assert.equal(
        get(own.answer, 'verdict'),
        'the autoload Guard (res://boot/guard.gd) did not compile, so no result counts',
        own.shown,
      );
      assert.deepEqual(
        asArray(get(own.answer, 'scriptErrors')).map((one) => [get(one, 'path'), get(one, 'line')]),
        [['res://boot/guard.gd', 5]],
        own.shown,
      );
    });
  } finally {
    sweep(projectDir);
  }
}
