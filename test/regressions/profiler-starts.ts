import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DebuggerStream, framedCommand } from '../../src/godot-variant.js';
import {
  frameFunctionsFor,
  PROFILE_FROM_START,
  ProfileAggregate,
  profilerOn,
  queuedMessagesOf,
} from '../../src/profile-capture.js';
import { profiledFunctions } from '../../src/profile-rows.js';
import { UNNAMED_PREFIX } from '../../src/profile-signatures.js';
import { spawnHidden } from '../../src/spawn.js';
import { asArray, asNumber, assertHolds, get } from '../support/json.js';
import { textOf } from '../support/json-rpc.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { listenOnAReservedPort, ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

export async function testAProfileFromTheStartWaitsForTheProfiler(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('profile from the start regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(tmpdir(), 'gdharness-profile-start-'));
  const runtimeDir = mkdtempSync(join(tmpdir(), 'gdharness-profile-start-rt-'));
  try {
    cpSync(
      join('src', 'godot', 'addons', 'gdharness_runtime'),
      join(project, 'addons', 'gdharness_runtime'),
      {
        recursive: true,
      },
    );
    writeFileSync(
      join(project, 'project.godot'),
      '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="FromTheStart"\n' +
        'run/main_scene="res://main.tscn"\n\n[autoload]\n\n' +
        'GdharnessRuntime="*res://addons/gdharness_runtime/runtime_autoload.gd"\n',
    );
    writeFileSync(
      join(project, 'main.gd'),
      'extends Node\n\nvar seen: int = 0\n\n\nfunc marker(times: int) -> int:\n\tfor index: int in times:\n' +
        '\t\tseen += index\n\treturn seen\n\n\nfunc _ready() -> void:\n\tprint(marker(3))\n' +
        '\tawait get_tree().process_frame\n\tget_tree().quit()\n',
    );
    writeFileSync(
      join(project, 'main.tscn'),
      '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n' +
        '[node name="Main" type="Node"]\nscript = ExtResource("1")\n',
    );
    const named = 2000;
    writeFileSync(
      join(project, 'loud.gd'),
      [
        'extends Node',
        '',
        ...Array.from({ length: named }, (_, i) => `func f${i}() -> int:\n\treturn ${i}\n`),
        'func _ready() -> void:',
        '\tvar sum := 0',
        ...Array.from({ length: named }, (_, i) => `\tsum += f${i}()`),
        '\tprint(sum)',
        '\tawait get_tree().process_frame',
        '\tget_tree().quit()',
        '',
      ].join('\n'),
    );
    writeFileSync(
      join(project, 'loud.tscn'),
      '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://loud.gd" id="1"]\n\n' +
        '[node name="Loud" type="Node"]\nscript = ExtResource("1")\n',
    );
    const run = async (
      fromTheStart: boolean,
      switchAfterMs: number | null,
      behindMs = 0,
      scene = 'res://main.tscn',
    ): Promise<{ calls: number; complete: boolean; asked: string[]; goneUnread: boolean; said: string }> => {
      const debuggerServer = createServer();
      const asked: string[] = [];
      const port = await listenOnAReservedPort(debuggerServer);
      const cap = frameFunctionsFor(queuedMessagesOf(null));
      const aggregate = new ProfileAggregate(Date.now(), cap);
      const watch = { connectionClosed: Promise.resolve(), readingAgain: false };
      debuggerServer.on('connection', (socket) => {
        serveAStandInDebugger(socket, { cap, switchAfterMs, behindMs, asked, aggregate, watch });
      });
      const said = await playUnderADebugger({ engine, project, runtimeDir, port, fromTheStart, scene });
      const goneUnread = behindMs > 0 && !watch.readingAgain;
      await watch.connectionClosed;
      debuggerServer.close();
      const totals = aggregate.snapshot();
      const row = profiledFunctions(totals, 100).functions.find((one) => one.function === 'marker');
      const sent = Object.entries(totals.functions).filter(
        ([signature]) => signature.includes('main.gd') || signature.startsWith(UNNAMED_PREFIX),
      );
      return {
        calls: row?.calls ?? 0,
        complete: totals.complete,
        asked,
        goneUnread,
        said: `${said}\ntotals complete: ${totals.complete}, capped: ${totals.totalCapped}, functions: ${Object.keys(totals.functions).length}, frames: ${totals.frames}, dropped by the game's queue: ${totals.dropped ?? 0}, gone before the debugger read again: ${goneUnread}, main.gd: ${JSON.stringify(sent)}`,
      };
    };

    const told = await run(true, 1500);
    assert.equal(
      told.calls,
      1,
      `told to profile from the start, the call _ready made is counted:\n${told.said}`,
    );
    const untold = await run(false, 1500);
    assert.equal(
      untold.calls,
      0,
      `not told, the same run misses it, so the switch did arrive after _ready:\n${untold.said}`,
    );
    const never = await run(true, null);
    assert.match(
      never.said,
      /was started to be profiled from its start, and the profiler was not on 5000 ms later/,
      `with no switch coming, the game carries on after its wait and says so:\n${never.said}`,
    );

    const behind = await run(true, 0, 6000, 'res://loud.tscn');
    assert.deepEqual(
      [behind.complete, behind.goneUnread],
      [true, false],
      `a debugger that fell behind is waited for and still gets the totals:\n${behind.said}`,
    );
    assert.doesNotMatch(behind.said, /did not confirm/, behind.said);
    assert.deepEqual(
      behind.asked,
      ['gdharness:profile_sent', 'servers:profile_total', 'gdharness:profile_sent'],
      behind.said,
    );
    const unknown = await run(false, 0, 9000, 'res://loud.tscn');
    assert.deepEqual(
      [
        unknown.said.includes(
          "[gdharness] the debugger did not confirm the profiler's totals within 3000 ms",
        ),
        unknown.goneUnread,
      ],
      [true, true],
      `a debugger not known to answer holds the exit for the short wait only:\n${unknown.said}`,
    );
  } finally {
    sweep(project);
    sweep(runtimeDir);
  }
}

function serveAStandInDebugger(
  socket: Socket,
  options: {
    cap: number;
    switchAfterMs: number | null;
    behindMs: number;
    asked: string[];
    aggregate: ProfileAggregate;
    watch: { connectionClosed: Promise<void>; readingAgain: boolean };
  },
): void {
  const { cap, switchAfterMs, behindMs, asked, aggregate, watch } = options;
  const stream = new DebuggerStream();
  if (switchAfterMs !== null) {
    setTimeout(() => socket.write(profilerOn(cap)), switchAfterMs);
  }
  if (behindMs > 0) {
    socket.pause();
    setTimeout(() => {
      watch.readingAgain = true;
      socket.resume();
    }, behindMs);
  }
  socket.on('data', (chunk: Buffer) => {
    for (const received of stream.push(chunk)) {
      if ('message' in received && received.message === 'debug_enter') {
        socket.write(framedCommand('continue', []));
      }
      if ('message' in received && received.message === 'gdharness:profile_sent') {
        socket.write(framedCommand('gdharness:profile_received', []));
      }
      if (
        'message' in received &&
        (received.message === 'gdharness:profile_sent' || received.message === 'servers:profile_total')
      ) {
        asked.push(received.message);
      }
      aggregate.take(received, Date.now());
    }
  });
  socket.on('error', () => undefined);
  watch.connectionClosed = new Promise<void>((closed) => {
    socket.on('close', () => {
      closed();
    });
  });
}

async function playUnderADebugger(options: {
  engine: string;
  project: string;
  runtimeDir: string;
  port: number;
  fromTheStart: boolean;
  scene: string;
}): Promise<string> {
  const { engine, project, runtimeDir, port, fromTheStart, scene } = options;
  const { [PROFILE_FROM_START]: _unset, ...inherited } = process.env;
  const game = spawnHidden(
    engine,
    [
      '--headless',
      '--path',
      project,
      '--remote-debug',
      `tcp://127.0.0.1:${port}`,
      '--skip-breakpoints',
      '--ignore-error-breaks',
      scene,
    ],
    {
      env: fromTheStart
        ? { ...inherited, GDHARNESS_RUNTIME_DIR: runtimeDir, [PROFILE_FROM_START]: '1' }
        : { ...inherited, GDHARNESS_RUNTIME_DIR: runtimeDir },
    },
  );
  let said = '';
  game.stdout.on('data', (chunk: Buffer) => {
    said += String(chunk);
  });
  game.stderr.on('data', (chunk: Buffer) => {
    said += String(chunk);
  });
  const limit = setTimeout(() => game.kill(), 30_000);
  await new Promise<void>((done) => {
    game.on('close', () => {
      done();
    });
  });
  clearTimeout(limit);
  return said;
}

export async function testSuitesPlayInASceneTheProfilerSees(): Promise<void> {
  const engine = resolveGodotPath();
  const gdunit = process.env['GDUNIT4_PATH'];
  if (!engine || !gdunit || !existsSync(join(gdunit, 'bin', 'GdUnitCmdTool.gd'))) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH or GDUNIT4_PATH names nothing usable.');
    }
    console.log('suites scene regression skipped (Godot or gdUnit4 not found)');
    return;
  }
  const project = mkdtempSync(join(tmpdir(), 'gdharness-suites-scene-'));
  const bare = mkdtempSync(join(tmpdir(), 'gdharness-suites-bare-'));
  const runtimeDir = mkdtempSync(join(tmpdir(), 'gdharness-suites-rt-'));
  const settings = (name: string): string =>
    `; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="${name}"\n\n[autoload]\n\nGdharnessRuntime="*res://addons/gdharness_runtime/runtime_autoload.gd"\n`;
  try {
    for (const dir of [project, bare]) {
      cpSync(gdunit, join(dir, 'addons', 'gdUnit4'), { recursive: true });
      cpSync(join('src', 'godot', 'addons', 'gdharness_runtime'), join(dir, 'addons', 'gdharness_runtime'), {
        recursive: true,
      });
      mkdirSync(join(dir, 'tests'));
      writeFileSync(
        join(dir, 'tests', 'quick_test.gd'),
        'extends GdUnitTestSuite\n\n\nfunc test_passes() -> void:\n\tassert_bool(true).is_true()\n',
      );
    }
    writeFileSync(join(project, 'project.godot'), settings('SuitesScene'));
    writeFileSync(join(bare, 'project.godot'), settings('SuitesBare'));
    cpSync(join('src', 'godot', 'addons', 'gdharness_tests'), join(project, 'addons', 'gdharness_tests'), {
      recursive: true,
    });
    mkdirSync(join(project, 'tests', 'heavy'));
    writeFileSync(
      join(project, 'tests', 'heavy', 'heavy_test.gd'),
      [
        'class_name HeavyTest',
        'extends GdUnitTestSuite',
        '',
        'var _stepped: int = 0',
        '',
        '',
        'func churn(rounds: int) -> int:',
        '\tvar sum: int = 0',
        '\tfor i: int in rounds:',
        '\t\tsum += i % 7',
        '\treturn sum',
        '',
        '',
        'func step() -> bool:',
        '\t_stepped += 1',
        '\tvar spent: int = 0',
        '\tfor i: int in 20000:',
        '\t\tspent += i % 3',
        '\treturn _stepped < 4 and spent > 0',
        '',
        '',
        'func test_churns() -> void:',
        '\tassert_int(churn(100000)).is_greater(0)',
        '',
        '',
        'func test_steps_a_frame_until_told_to_stop() -> void:',
        '\tvar timed: Dictionary = await GdhBench.each_frame(get_tree(), 10, step)',
        '\tprint("stepped %d" % timed["steps"])',
        '\tassert_int(timed["steps"]).is_equal(4)',
        '\tassert_float(timed["ms_each"]).is_greater_equal(0.0)',
        '',
      ].join('\n'),
    );
    const server = new ServerProcess({
      env: { GODOT_PATH: engine, GDHARNESS_RUNTIME_DIR: runtimeDir, GDHARNESS_PROJECT: project },
    });
    try {
      await server.initialize('regression-test');
      const call = async (tool: string, args: Record<string, unknown>): Promise<string> =>
        textOf(await server.request('tools/call', { name: tool, arguments: args }, ENGINE_CALL_TIMEOUT_MS)) ??
        '';

      const refusals: [Record<string, unknown>, RegExp][] = [
        [{ op: 'check', projectPath: project, suites: 'tests' }, /^editor_run check does not take suites\./],
        [
          { op: 'start', projectPath: project, scene: 'gone.tscn' },
          /^No scene at res:\/\/gone\.tscn in the project/,
        ],
        [
          { op: 'check', projectPath: project, scene: 'gone.tscn' },
          /^No scene at res:\/\/gone\.tscn in the project/,
        ],
        [
          { op: 'start', projectPath: project, suites: 'tests', scene: 'a.tscn' },
          /takes no scene and no executable/,
        ],
        [
          { op: 'start', projectPath: project, suites: [] },
          /^suites is an empty list: name a suite file or a directory\./,
        ],
        [
          { op: 'start', projectPath: project, suites: ['tests/gone_test.gd'] },
          /^Nothing at res:\/\/tests\/gone_test\.gd/,
        ],
        [
          { op: 'start', projectPath: project, suites: ['tests/heavy/heavy_test.gd:test_churns'] },
          /^suites plays whole suites, and tests\/heavy\/heavy_test\.gd:test_churns names one case: name the file, tests\/heavy\/heavy_test\.gd, to play every case in it, or run the case alone with project_test, whose path takes tests\/heavy\/heavy_test\.gd:test_churns\.$/m,
        ],
        [
          { op: 'start', projectPath: bare, suites: 'tests' },
          /^The project has no addons\/gdharness_tests\/suites\.tscn[\s\S]*upgrade/,
        ],
      ];
      for (const [args, said] of refusals) {
        const answer = await call('editor_run', args);
        assert.match(answer, said, `${JSON.stringify(args)}: ${answer}`);
      }

      const started = await call('editor_run', {
        op: 'start',
        projectPath: project,
        suites: ['tests'],
        headless: true,
        profile: true,
        runtimeWaitMs: 0,
      });
      assertHolds(started, { started: true });
      const waited = await call('editor_run', { op: 'wait', timeoutMs: 120_000 });
      assertHolds(waited, { running: false }, `the suites ran to their end: ${waited}`);
      assertHolds(waited, { exitCode: 0 }, `and gdUnit4 passed them: ${waited}`);
      const printed = await call('editor_output', {});
      assert.match(printed, /stepped 4/, `GdhBench stopped on the step's false: ${printed}`);
      assert.match(printed, /test_churns/, printed);
      assert.match(printed, /test_passes/, `the directory's other suite ran too: ${printed}`);

      const profiled: unknown = JSON.parse(await call('editor_run', { op: 'profile', limit: 5000 }));
      const shown = JSON.stringify(profiled);
      const rows = asArray(get(profiled, 'functions'));
      const row = (name: string): unknown => rows.find((one) => get(one, 'function') === name);
      assert.deepEqual(
        [get(row('HeavyTest.churn'), 'script'), get(row('HeavyTest.churn'), 'calls')],
        ['res://tests/heavy/heavy_test.gd', 1],
        `the suite's own function, called once by its case: ${shown}`,
      );
      assert.equal(get(row('HeavyTest.step'), 'calls'), 4, `stepped once a frame, four times: ${shown}`);
      const together = row('compiled_together');
      const loads = row('GdUnitTestSuiteScanner.load_with_disabled_warnings');
      assert.equal(get(together, 'calls'), 1, shown);
      assert.ok(
        asNumber(get(loads, 'totalMs')) < asNumber(get(together, 'totalMs')),
        `gdUnit4's loads took a fraction of the compile together: ${shown}`,
      );
    } finally {
      await server.stop();
    }
  } finally {
    sweep(project);
    sweep(bare);
    sweep(runtimeDir);
  }
}
