import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ProfileTotals } from '../../src/script-profile.js';
import { totalsSince } from '../../src/script-profile.js';
import { asArray, get } from '../support/json.js';
import { textOf } from '../support/json-rpc.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { delay } from '../support/regression/waiting.js';
import { ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

export async function testAProfileSinceAMarkAnswersForOneAction(): Promise<void> {
  const now: ProfileTotals = {
    startedAt: 7,
    lastFrameAt: 900,
    frames: 30,
    complete: false,
    unreadable: 1,
    cappedFrames: 2,
    functions: {
      'res://main.gd::4::boot': { calls: 1, selfSeconds: 0.1, totalSeconds: 0.1 },
      'res://main.gd::9::press': { calls: 5, selfSeconds: 0.05, totalSeconds: 0.06 },
      'res://main.gd::14::fresh': { calls: 2, selfSeconds: 0.002, totalSeconds: 0.002 },
      'res://main.gd::18::shrinking': { calls: 1, selfSeconds: 0.001, totalSeconds: 0.001 },
      'res://addons/gdharness_runtime/runtime_autoload.gd::40::_profiler_probe': {
        calls: 100,
        selfSeconds: 0.0002,
        totalSeconds: 0.0002,
      },
    },
  };
  const mark: ProfileTotals = {
    ...now,
    frames: 10,
    unreadable: 0,
    cappedFrames: 1,
    functions: {
      'res://main.gd::4::boot': { calls: 1, selfSeconds: 0.1, totalSeconds: 0.1 },
      'res://main.gd::9::press': { calls: 2, selfSeconds: 0.02, totalSeconds: 0.025 },
      'res://main.gd::18::shrinking': { calls: 3, selfSeconds: 0.003, totalSeconds: 0.003 },
      'res://main.gd::22::gone': { calls: 1, selfSeconds: 0.001, totalSeconds: 0.001 },
      'res://addons/gdharness_runtime/runtime_autoload.gd::40::_profiler_probe': {
        calls: 100,
        selfSeconds: 0.0002,
        totalSeconds: 0.0002,
      },
    },
  };
  const since = totalsSince(now, mark);
  assert.ok(since !== null, 'a profile that went on from the mark counts from it');
  const press = since.totals.functions['res://main.gd::9::press'];
  assert.deepEqual(
    [
      Object.keys(since.totals.functions).toSorted(),
      press?.calls,
      Math.round((press?.selfSeconds ?? 0) * 1e6),
      Math.round((press?.totalSeconds ?? 0) * 1e6),
      since.totals.frames,
      since.totals.unreadable,
      since.totals.cappedFrames,
      since.shrunk,
    ],
    [
      [
        'res://addons/gdharness_runtime/runtime_autoload.gd::40::_profiler_probe',
        'res://main.gd::14::fresh',
        'res://main.gd::9::press',
      ],
      3,
      30000,
      35000,
      20,
      1,
      1,
      2,
    ],
    'what each function added, a new one whole, the calibration kept whole for the per-call cost, and the two that read less than at the mark left out and counted',
  );
  assert.deepEqual(
    [totalsSince({ ...now, frames: 9 }, mark), totalsSince({ ...now, startedAt: 8 }, mark)],
    [null, null],
    'a profile with fewer frames than the mark, or switched on at another time, was started again since',
  );

  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('profile mark regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-profile-mark-'));
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-profile-mark-rt-'));
  cpSync(join('src', 'godot', 'addons', 'gdharness_runtime'), join(project, 'addons', 'gdharness_runtime'), {
    recursive: true,
  });
  writeFileSync(
    join(project, 'project.godot'),
    'config_version=5\n\n[application]\nconfig/name="Marked"\nrun/main_scene="res://main.tscn"\n\n[autoload]\n\nGdharnessRuntime="*res://addons/gdharness_runtime/runtime_autoload.gd"\n',
  );
  writeFileSync(
    join(project, 'main.gd'),
    [
      'extends Node',
      '',
      'var sum := 0',
      '',
      '',
      'func boot() -> void:',
      '\tfor i in 300000:',
      '\t\tsum += i % 7',
      '',
      '',
      'func step(n: int) -> int:',
      '\treturn n % 11',
      '',
      '',
      'func press() -> int:',
      '\tfor i in 20000:',
      '\t\tsum += i % 3',
      '\treturn step(sum)',
      '',
      '',
      'func _ready() -> void:',
      '\tboot()',
      '',
    ].join('\n'),
  );
  writeFileSync(
    join(project, 'main.tscn'),
    '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n[node name="Main" type="Node"]\nscript = ExtResource("1")\n',
  );
  const env = { GODOT_PATH: engine, GDHARNESS_RUNTIME_DIR: runtimeDir, GDHARNESS_PROJECT: project };
  const caller = (server: ServerProcess) => async (name: string, args: Record<string, unknown>) => {
    const said =
      textOf(await server.request('tools/call', { name, arguments: args }, ENGINE_CALL_TIMEOUT_MS)) ?? '';
    return { said, parsed: said.trimStart().startsWith('{') ? (JSON.parse(said) as unknown) : null };
  };
  const callsOf = (answer: unknown, fn: string): number | undefined => {
    const rows = get(answer, 'functions');
    return Array.isArray(rows)
      ? rows.filter((row) => get(row, 'function') === fn).map((row) => Number(get(row, 'calls')))[0]
      : undefined;
  };
  const until = async (
    ask: () => Promise<{ said: string; parsed: unknown }>,
    done: (parsed: unknown) => boolean,
    what: string,
  ): Promise<unknown> => {
    const deadline = Date.now() + 30_000;
    let last = '';
    while (Date.now() < deadline) {
      const { said, parsed } = await ask();
      last = said;
      if (parsed !== null && done(parsed)) {
        return parsed;
      }
      await delay(250);
    }
    throw new assert.AssertionError({ message: `${what}; the last answer was ${last}` });
  };

  const first = new ServerProcess({ env });
  let second: ServerProcess | null = null;
  try {
    await first.initialize('profile-mark');
    const call = caller(first);
    const started = await call('editor_run', {
      op: 'start',
      projectPath: project,
      headless: true,
      profile: true,
      runtimeWaitMs: 30_000,
    });
    assert.match(started.said, /"started": true/, started.said);
    await until(
      () => call('editor_run', { op: 'profile' }),
      (parsed) => callsOf(parsed, 'boot') === 1,
      'the boot reached the profile',
    );

    const unmarked = await call('editor_run', { op: 'profile', since: 'mark' });
    assert.match(
      unmarked.said,
      /^No mark has been set in this run, so there is nothing to count from\./,
      unmarked.said,
    );
    const later = await call('editor_run', { op: 'profile', since: 'later' });
    assert.match(later.said, /^editor_run takes since only as mark, not "later"\./, later.said);

    const marked = await call('editor_run', { op: 'profile', mark: true });
    assert.equal(get(marked.parsed, 'marked'), true, marked.said);
    assert.equal(callsOf(marked.parsed, 'boot'), 1, `the mark answers as usual: ${marked.said}`);

    for (let i = 0; i < 3; i++) {
      const pressed = await call('runtime_invoke', {
        op: 'call',
        nodePath: '/root/Main',
        method: 'press',
        args: [],
      });
      assert.ok(pressed.parsed !== null, pressed.said);
    }
    const sinceMark = await until(
      () => call('editor_run', { op: 'profile', since: 'mark', callersOf: 'step' }),
      (parsed) => callsOf(parsed, 'press') === 3,
      'three presses since the mark',
    );
    const shown = JSON.stringify(sinceMark);
    assert.equal(
      callsOf(sinceMark, 'boot'),
      undefined,
      `the boot is not in what was added since the mark: ${shown}`,
    );
    assert.deepEqual(
      [get(sinceMark, 'since'), typeof get(sinceMark, 'markSetMsAgo'), callsOf(sinceMark, 'step')],
      ['mark', 'number', 3],
      shown,
    );
    assert.deepEqual(
      asArray(get(sinceMark, 'callers', 'sites')).map((one) => [get(one, 'within'), get(one, 'withinCalls')]),
      [['press', 3]],
      `callersOf reads the same difference: ${shown}`,
    );
    assert.match(String(get(sinceMark, 'note')), /^Counted from the mark set \d+ms ago: /, shown);
    assert.deepEqual(
      [
        asArray(get(sinceMark, 'functions')).filter((row) =>
          String(get(row, 'script')).startsWith('res://addons/gdharness_runtime/'),
        ).length,
        typeof get(sinceMark, 'runtimeAddonMs'),
      ],
      [0, 'number'],
      `the addon serving the presses is summed apart from the game's rows: ${shown}`,
    );

    const whole = await call('editor_run', { op: 'profile' });
    assert.deepEqual(
      [callsOf(whole.parsed, 'boot'), callsOf(whole.parsed, 'press')],
      [1, 3],
      `without since, the whole run as before: ${whole.said}`,
    );

    const gone = new Promise<void>((done) => {
      first.child.once('exit', () => {
        done();
      });
    });
    first.child.kill('SIGKILL');
    await gone;
    second = new ServerProcess({ env });
    await second.initialize('profile-mark-again');
    const again = caller(second);
    const read = await again('editor_run', { op: 'profile', since: 'mark' });
    assert.equal(
      callsOf(read.parsed, 'press'),
      3,
      `a server that replaced the one that set the mark reads it: ${read.said}`,
    );

    const lap = await again('editor_run', { op: 'profile', since: 'mark', mark: true });
    assert.deepEqual(
      [callsOf(lap.parsed, 'press'), get(lap.parsed, 'marked')],
      [3, true],
      `since and mark together answer from the old mark and then move it: ${lap.said}`,
    );
    await again('runtime_invoke', { op: 'call', nodePath: '/root/Main', method: 'press', args: [] });
    await until(
      () => again('editor_run', { op: 'profile', since: 'mark' }),
      (parsed) => callsOf(parsed, 'press') === 1,
      'one press since the moved mark',
    );
    await again('editor_run', { op: 'stop' });
  } finally {
    await second?.stop();
    await first.stop();
    sweep(project);
    sweep(runtimeDir);
  }
}
