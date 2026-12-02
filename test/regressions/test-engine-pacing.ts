import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { callProgress, stillGoingSaid, withCallSignal } from '../../src/call-signal.js';
import { processorSecondsOf } from '../../src/engine-spent.js';
import { processTree } from '../../src/process-children.js';
import { spawnHidden, spawnSyncHidden } from '../../src/spawn.js';
import { asArray, get, text } from '../support/json.js';
import { isRecord, parseTextContent } from '../support/json-rpc.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { commandTestEngines } from '../support/regression/run-results.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { writeTree } from '../support/regression/scene-trees.js';
import { untilTrue } from '../support/regression/stand-in-engines.js';
import { withStdioServer } from '../support/regression/stdio-server.js';
import { commandTestProject } from '../support/regression/test-command-projects.js';
import { delay } from '../support/regression/waiting.js';
import { ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

/**
 * Every call whose client asked for progress hears from the server while it runs, whichever tool
 * it is. Only test runs and the diagnostics loop reported, so Claude Code's thirty-minute idle limit
 * cut off a forty-five-minute `editor_run wait` while the game it watched kept running.
 */
export async function testEveryLongCallIsHeardFrom(): Promise<void> {
  assert.equal(stillGoingSaid('editor_run', 'wait', 125_400), 'editor_run wait is still going, 2m 5s in.');
  assert.equal(stillGoingSaid('editor_status', null, 3200), 'editor_status is still going, 3s in.');
  const still = { everyMs: 60, said: (elapsedMs: number) => `still ${String(elapsedMs)}` };

  // A call that says nothing is sent the heartbeat, again and again, and nothing once it has answered.
  // The call runs until it has heard three, so a tick a busy event loop delays cannot fail the case.
  const quiet: { number: number; message: string }[] = [];
  await withCallSignal(
    undefined,
    () => untilTrue(() => quiet.length >= 3, 10_000),
    (number, message) => {
      quiet.push({ number, message });
    },
    still,
  );
  const heard = quiet.length;
  assert.ok(heard >= 3 && quiet.every((each) => each.message.startsWith('still ')), JSON.stringify(quiet));
  assert.ok(
    quiet.every((each, at) => at === 0 || each.number > (quiet[at - 1]?.number ?? 0)),
    `with numbers that rise: ${JSON.stringify(quiet)}`,
  );
  await delay(200);
  assert.equal(quiet.length, heard, `and stops when the call answers: ${JSON.stringify(quiet)}`);

  // A call that reports for itself more often than the interval is never sent the heartbeat on top.
  const busy: string[] = [];
  await withCallSignal(
    undefined,
    async () => {
      for (let at = 0; at < 8; at += 1) {
        callProgress()?.(at, 'own');
        await delay(30);
      }
    },
    (_number, message) => {
      busy.push(message);
    },
    still,
  );
  assert.deepEqual(
    busy,
    Array.from({ length: 8 }, () => 'own'),
    'a call reporting for itself is left to say its own',
  );

  // And one that falls silent after reporting is heard from again an interval after its last word.
  const lapsed: string[] = [];
  await withCallSignal(
    undefined,
    async () => {
      callProgress()?.(0, 'own');
      await delay(150);
    },
    (_number, message) => {
      lapsed.push(message);
    },
    still,
  );
  assert.ok(
    lapsed[0] === 'own' && lapsed.slice(1).some((message) => message.startsWith('still ')),
    JSON.stringify(lapsed),
  );

  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names nothing usable.');
    }
    console.log('long call regression: engine half skipped (Godot not found)');
    return;
  }
  // Through a real server: a wait on a game that runs past the interval, which says nothing of its own.
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-long-call-'));
  const server = new ServerProcess({ env: { GODOT_PATH: godotPath, GDHARNESS_HEARTBEAT_MS: '2000' } });
  try {
    writeFileSync(
      join(project, 'project.godot'),
      '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="LongCall"\nrun/main_scene="res://main.tscn"\n',
    );
    writeFileSync(
      join(project, 'main.gd'),
      'extends Node\n\n\nfunc _ready() -> void:\n\tawait get_tree().create_timer(6.0).timeout\n\tget_tree().quit()\n',
    );
    writeFileSync(
      join(project, 'main.tscn'),
      '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n' +
        '[node name="Main" type="Node"]\nscript = ExtResource("1")\n',
    );
    await server.initialize('regression-test');
    const started = parseTextContent(
      await server.request(
        'tools/call',
        { name: 'editor_run', arguments: { projectPath: project, op: 'start', headless: true } },
        ENGINE_CALL_TIMEOUT_MS,
      ),
    );
    assert.equal(get(started, 'through'), 'gdharness', JSON.stringify(started));
    const waited = parseTextContent(
      await server.request(
        'tools/call',
        {
          name: 'editor_run',
          arguments: { op: 'wait', timeoutMs: 60_000 },
          _meta: { progressToken: 'waiting' },
        },
        90_000,
      ),
    );
    assert.equal(get(waited, 'running'), false, `the wait saw the game end: ${JSON.stringify(waited)}`);
    const told = server.notifications
      .filter((message) => message.method === 'notifications/progress')
      .map((message) => (isRecord(message.params) ? message.params : {}))
      .filter((params) => params['progressToken'] === 'waiting')
      .map((params) => text(params['message']));
    assert.ok(
      told.length > 0 && told.every((message) => /^editor_run wait is still going, \d+s in\.$/.test(message)),
      `a wait that says nothing of its own is told it is still going: ${JSON.stringify(told)}`,
    );
  } finally {
    await server.stop();
    rmSync(project, { recursive: true, force: true });
  }
}

/**
 * The tests addon's waits, tween steps and input events, in a real engine: a tween stepped to its
 * end leaves the callback after it until `past` gives it a frame more, a wait asks once a frame and
 * gives up on its bound, `still` holds while a tween runs, and each event reaches what it is built
 * for when the engine is handed it, a button, an action, a key binding and a pad binding.
 */
export function testTheTestHelpersWaitStepAndPress(): void {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names nothing usable.');
    }
    console.log('test helpers regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-helpers-'));
  try {
    writeTree(project, {
      'project.godot':
        '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Helpers"\n',
      'case/helpers.tscn':
        '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://case/helpers.gd" id="1"]\n\n[node name="Helpers" type="Node"]\nscript = ExtResource("1")\n',
      'case/helpers.gd': [
        'extends Node',
        '',
        'var value: float = 0.0',
        'var after: bool = false',
        'var pressed_count: int = 0',
        '',
        '',
        'func _ready() -> void:',
        '\tvar tween: Tween = create_tween()',
        '\ttween.tween_property(self, "value", 1.0, 1.0)',
        '\ttween.tween_callback(func() -> void: after = true)',
        '\tGdhTweens.step(get_tree(), 0.5)',
        '\tprint("half=%.3f" % value)',
        '\tGdhTweens.step(get_tree(), 0.5)',
        '\tprint("whole=%.3f after=%s" % [value, after])',
        '\tGdhTweens.past(get_tree(), 0.0)',
        '\tprint("past after=%s" % after)',
        '\tvar asked: Array[int] = [0]',
        '\tvar fifth: Callable = func() -> bool:',
        '\t\tasked[0] += 1',
        '\t\treturn asked[0] >= 5',
        '\tvar reached: bool = await GdhWait.until(get_tree(), fifth)',
        '\tprint("until=%s asked=%d" % [reached, asked[0]])',
        '\tvar began: int = Time.get_ticks_msec()',
        '\tvar never: bool = await GdhWait.until(get_tree(), func() -> bool: return false, 200)',
        '\tprint("never=%s bounded=%s" % [never, Time.get_ticks_msec() - began < 5000])',
        '\tvar long: Tween = create_tween()',
        '\tlong.tween_property(self, "value", 2.0, 30.0)',
        '\tvar still_running: bool = await GdhWait.still(get_tree(), 3, 200)',
        '\tlong.kill()',
        '\tvar still_after: bool = await GdhWait.still(get_tree())',
        '\tprint("still while running=%s after kill=%s" % [still_running, still_after])',
        '\tvar button: Button = Button.new()',
        '\tbutton.position = Vector2(10, 10)',
        '\tbutton.size = Vector2(100, 40)',
        '\tbutton.pressed.connect(func() -> void: pressed_count += 1)',
        '\tadd_child(button)',
        '\tawait GdhWait.frames(get_tree(), 2)',
        '\tInput.parse_input_event(GdhEvent.click(Vector2(30, 25)))',
        '\tInput.parse_input_event(GdhEvent.release(Vector2(30, 25)))',
        '\tawait GdhWait.frames(get_tree(), 2)',
        '\tprint("button pressed=%d" % pressed_count)',
        '\tInputMap.add_action("go")',
        '\tInput.parse_input_event(GdhEvent.action("go"))',
        '\tawait GdhWait.frames(get_tree(), 1)',
        '\tprint("action go=%s" % Input.is_action_pressed("go"))',
        '\tInputMap.add_action("jump")',
        '\tInputMap.action_add_event("jump", GdhEvent.key(KEY_SPACE))',
        '\tInput.parse_input_event(GdhEvent.key(KEY_SPACE))',
        '\tawait GdhWait.frames(get_tree(), 1)',
        '\tprint("key jump=%s" % Input.is_action_pressed("jump"))',
        '\tInputMap.add_action("confirm")',
        '\tInputMap.action_add_event("confirm", GdhEvent.pad(JOY_BUTTON_A))',
        '\tInput.parse_input_event(GdhEvent.pad(JOY_BUTTON_A))',
        '\tawait GdhWait.frames(get_tree(), 1)',
        '\tprint("pad confirm=%s" % Input.is_action_pressed("confirm"))',
        '\tInputMap.add_action("tap")',
        '\tInputMap.action_add_event("tap", GdhEvent.key(KEY_T))',
        '\tvar taps: Array[String] = []',
        '\tget_tree().root.window_input.connect(func(event: InputEvent) -> void:',
        '\t\tif event.is_action("tap"):',
        '\t\t\ttaps.append(str(event.is_pressed()))',
        '\t)',
        '\tGdhEvent.press_and_release(GdhEvent.key(KEY_T))',
        '\tprint("tap=%s held=%s" % [",".join(taps), Input.is_action_pressed("tap")])',
        '\tGdhEvent.press_and_release(GdhEvent.click(Vector2(30, 25)))',
        '\tprint("tapped button pressed=%d mouse held=%d" % [pressed_count, Input.get_mouse_button_mask()])',
        '\tGdhEvent.press_and_release(GdhEvent.pad(JOY_BUTTON_A))',
        '\tprint("pad let go confirm=%s" % Input.is_action_pressed("confirm"))',
        '\tvar click: InputEventMouseButton = GdhEvent.click(Vector2(3, 4), MOUSE_BUTTON_RIGHT)',
        '\tprint("click=%d %s %s %s mask=%d" % [click.button_index, click.pressed, click.position, click.global_position, click.button_mask])',
        '\tvar wheel: InputEventMouseButton = GdhEvent.wheel(Vector2(1, 2), false)',
        '\tprint("wheel=%d %s" % [wheel.button_index, wheel.pressed])',
        '\tvar moved: InputEventMouseMotion = GdhEvent.motion(Vector2(5, 6), Vector2(1, 0), MOUSE_BUTTON_MASK_LEFT)',
        '\tprint("motion=%s %s %s mask=%d" % [moved.position, moved.global_position, moved.relative, moved.button_mask])',
        '\tvar axis: InputEventJoypadMotion = GdhEvent.axis(JOY_AXIS_LEFT_X, -0.5, 1)',
        '\tprint("axis=%d %.2f device=%d" % [axis.axis, axis.axis_value, axis.device])',
        '\tget_tree().quit()',
        '',
      ].join('\n'),
    });
    const env = { ...process.env, GODOT_PATH: godotPath };
    const setUp = spawnSyncHidden(
      process.execPath,
      [resolve('build', 'cli.js'), 'setup', project, '--no-connect', '--no-skill', '--no-runtime', '--yes'],
      { encoding: 'utf8', env, timeout: 4 * ENGINE_CALL_TIMEOUT_MS },
    );
    assert.equal(setUp.status, 0, `${setUp.stdout}${setUp.stderr}`);
    const ran = spawnSyncHidden(
      godotPath,
      ['--headless', '--audio-driver', 'Dummy', '--path', project, 'res://case/helpers.tscn'],
      { encoding: 'utf8', env, timeout: ENGINE_CALL_TIMEOUT_MS },
    );
    const said = `${ran.stdout}${ran.stderr}`;
    assert.equal(ran.status, 0, said);
    assert.doesNotMatch(said, /SCRIPT ERROR|^ERROR:/m, said);
    assert.deepEqual(
      said.split(/\r?\n/).filter((line) => /^[a-z]+[ =]/.test(line) && !line.startsWith('Godot')),
      [
        'half=0.500',
        'whole=1.000 after=false',
        'past after=true',
        'until=true asked=5',
        'never=false bounded=true',
        'still while running=false after kill=true',
        'button pressed=1',
        'action go=true',
        'key jump=true',
        'pad confirm=true',
        'tap=true,false held=false',
        'tapped button pressed=2 mouse held=0',
        'pad let go confirm=false',
        'click=2 true (3.0, 4.0) (3.0, 4.0) mask=2',
        'wheel=5 true',
        'motion=(5.0, 6.0) (5.0, 6.0) (1.0, 0.0) mask=1',
        'axis=0 -0.50 device=1',
      ],
      said,
    );
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

/** The frame wait a test engine on Windows is given, from the measurements beside it in listed.gd. */
const WINDOWS_FRAME_SLEEP_USEC = 6000;

const FRAME_SLEEP_USEC = 1000;

interface SleepProbe {
  readonly said: string;
  readonly status: number | null;
  readonly start: { pid: number; at: number; frames: number } | null;
  readonly end: { pid: number; at: number; frames: number } | null;
  /** The engine's processor seconds read between the two stamps, with the clock time of each reading. */
  readonly readings: { at: number; seconds: number }[];
}

function stampOf(file: string): { pid: number; at: number; frames: number } | null {
  if (!existsSync(file)) {
    return null;
  }
  const [pid, at, frames] = readFileSync(file, 'utf8').trim().split(' ').map(Number);
  return pid === undefined || at === undefined || frames === undefined ? null : { pid, at, frames };
}

/**
 * Runs one gdUnit4 case in a project through the test command and reads what it stamped: the engine's
 * pid, the time and the frame count when the case's wait began and ended. [param sampling] has the
 * engine's processor time read in between. Null where no engine is to be had and none is required.
 */
async function runSleepProbe(
  body: string,
  options: { args?: string[]; settings?: string; sampling?: boolean } = {},
): Promise<SleepProbe | null> {
  const godotPath = resolveGodotPath();
  const gdunit = process.env['GDUNIT4_PATH'];
  if (!godotPath || !gdunit || !existsSync(join(gdunit, 'bin', 'GdUnitCmdTool.gd'))) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH or GDUNIT4_PATH names nothing usable.');
    }
    console.log('frame wait regression skipped (Godot or gdUnit4 not found)');
    return null;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-frame-wait-'));
  const slots = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-frame-wait-slots-'));
  const stamps = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-frame-wait-out-'));
  try {
    writeTree(project, {
      'project.godot': `config_version=5\n\n[application]\nconfig/name="FrameWait"\n${options.settings ?? ''}`,
      'tests/wait_test.gd':
        'extends GdUnitTestSuite\n\n' +
        'func _stamp(name: String) -> void:\n' +
        '\tvar f: FileAccess = FileAccess.open(OS.get_environment("STAMPS") + "/" + name, FileAccess.WRITE)\n' +
        '\tf.store_string("%d %f %d" % [OS.get_process_id(), Time.get_unix_time_from_system(), Engine.get_process_frames()])\n' +
        '\tf.close()\n\n' +
        'func test_wait() -> void:\n' +
        '\t_stamp("start.txt")\n' +
        body +
        '\t_stamp("end.txt")\n',
    });
    cpSync(gdunit, join(project, 'addons', 'gdUnit4'), { recursive: true });
    const child = spawnHidden(
      process.execPath,
      ['build/cli.js', 'test', project, '--slots', slots, ...(options.args ?? [])],
      {
        env: {
          ...process.env,
          GODOT_PATH: godotPath,
          STAMPS: stamps,
          RUNNER_GD: resolve('build', 'godot', 'tests', 'listed.gd').replaceAll('\\', '/'),
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    let said = '';
    child.stdout.on('data', (chunk: Buffer) => {
      said += chunk.toString();
    });
    child.stderr.on('data', (chunk: Buffer) => {
      said += chunk.toString();
    });
    const exited = new Promise<number | null>((done) => {
      child.once('close', done);
    });
    const killer = setTimeout(() => child.kill(), 4 * ENGINE_CALL_TIMEOUT_MS);
    const readings: SleepProbe['readings'] = [];
    const over = { ended: false };
    void exited.then(() => {
      over.ended = true;
    });
    while (!over.ended) {
      const start = stampOf(join(stamps, 'start.txt'));
      if (options.sampling && start && !existsSync(join(stamps, 'end.txt'))) {
        const seconds = (await processorSecondsOf([start.pid])).get(start.pid);
        if (seconds !== undefined && !existsSync(join(stamps, 'end.txt'))) {
          readings.push({ at: Date.now() / 1000, seconds });
        }
      }
      await delay(100);
    }
    const status = await exited;
    clearTimeout(killer);
    return {
      said,
      status,
      start: stampOf(join(stamps, 'start.txt')),
      end: stampOf(join(stamps, 'end.txt')),
      readings,
    };
  } finally {
    rmSync(project, { recursive: true, force: true });
    rmSync(slots, { recursive: true, force: true });
    rmSync(stamps, { recursive: true, force: true });
  }
}

/**
 * A test engine sleeps after each frame for the wait the system it runs on sleeps through: the
 * measured one on Windows, where a short delay spins, and 1 ms on Linux and macOS. The runner's own
 * answer for each system is read through the script the server ships.
 */
export async function testATestEngineGetsTheFrameWaitItsSystemSleepsThrough(): Promise<void> {
  const wanted = process.platform === 'win32' ? WINDOWS_FRAME_SLEEP_USEC : FRAME_SLEEP_USEC;
  const probe = await runSleepProbe(
    [
      '\tvar runner: GDScript = load(OS.get_environment("RUNNER_GD")) as GDScript',
      `\tassert_int(OS.low_processor_usage_mode_sleep_usec).is_equal(${String(wanted)})`,
      '\tassert_int(runner.call("frame_sleep_usec", "Windows", 0)).is_equal(' +
        String(WINDOWS_FRAME_SLEEP_USEC) +
        ')',
      `\tassert_int(runner.call("frame_sleep_usec", "Linux", 0)).is_equal(${String(FRAME_SLEEP_USEC)})`,
      `\tassert_int(runner.call("frame_sleep_usec", "macOS", 0)).is_equal(${String(FRAME_SLEEP_USEC)})`,
      '',
    ].join('\n'),
  );
  if (probe) {
    assert.equal(probe.status, 0, probe.said);
    assert.ok(probe.end, `the case ran to its end: ${probe.said}`);
  }
}

/** A case waiting on a thread keeps its engine under half a core, where a spinning wait used most of one. */
export async function testACaseWaitingOnAThreadUsesUnderHalfACore(): Promise<void> {
  const probe = await runSleepProbe(
    [
      '\tvar t: Thread = Thread.new()',
      '\tvar _s: int = t.start(func() -> void: OS.delay_msec(3000))',
      '\twhile t.is_alive():',
      '\t\tawait get_tree().process_frame',
      '\tt.wait_to_finish()',
      '',
    ].join('\n'),
    { sampling: true },
  );
  if (!probe) {
    return;
  }
  assert.equal(probe.status, 0, probe.said);
  const first = probe.readings.at(0);
  const last = probe.readings.at(-1);
  assert.ok(
    first && last && last.at - first.at >= 1.5,
    `the engine was read across the wait: ${JSON.stringify(probe.readings)}`,
  );
  const cores = (last.seconds - first.seconds) / (last.at - first.at);
  // A spinning engine held 0.73 to 0.97 of a core, and a sleeping one 0.07 here and 0.25 on a
  // shared CI runner, so half a core tells the two apart on either.
  assert.ok(
    cores < 0.5,
    `the engine used ${cores.toFixed(2)} of a core over the wait: ${JSON.stringify(probe.readings)}`,
  );
}

/** A case awaiting 300 frames ends within a few seconds, whatever the frame wait. */
export async function testACaseAwaitingThreeHundredFramesEndsInSeconds(): Promise<void> {
  const probe = await runSleepProbe(
    ['\tfor i: int in 300:', '\t\tawait get_tree().process_frame', ''].join('\n'),
  );
  if (probe === null) {
    return;
  }
  assert.ok(probe.start && probe.end, `the case ran to its end: ${probe.said}`);
  assert.equal(probe.status, 0, probe.said);
  assert.equal(probe.end.frames - probe.start.frames >= 300, true, 'the frames passed');
  const took = probe.end.at - probe.start.at;
  assert.ok(took < 8, `300 frames took ${took.toFixed(2)} s`);
}

/** A suite naming its own frame cap, by flag or by project setting, keeps it and the 1 ms wait. */
export async function testASuiteNamingItsOwnFrameCapKeepsIt(): Promise<void> {
  const body = (cap: number): string =>
    [
      '\tvar runner: GDScript = load(OS.get_environment("RUNNER_GD")) as GDScript',
      ...['Windows', 'Linux', 'macOS'].map(
        (system) =>
          `\tassert_int(runner.call("frame_sleep_usec", "${system}", ${String(cap)})).is_equal(${String(FRAME_SLEEP_USEC)})`,
      ),
      `\tassert_int(Engine.max_fps).is_equal(${String(cap)})`,
      `\tassert_int(OS.low_processor_usage_mode_sleep_usec).is_equal(${String(FRAME_SLEEP_USEC)})`,
      '',
    ].join('\n');
  const byFlag = await runSleepProbe(body(30), { args: ['--engine-arg', '--max-fps', '--engine-arg', '30'] });
  if (byFlag) {
    assert.equal(byFlag.status, 0, byFlag.said);
    assert.ok(byFlag.end, `the case ran to its end: ${byFlag.said}`);
  }
  const bySetting = await runSleepProbe(body(30), { settings: 'run/max_fps=30\n' });
  if (bySetting) {
    assert.equal(bySetting.status, 0, bySetting.said);
    assert.ok(bySetting.end, `the case ran to its end: ${bySetting.said}`);
  }
}

/** A project setting its own low-processor wait still gets the frame wait the runner chooses for the system. */
export async function testAProjectSettingItsOwnLowProcessorWaitGetsTheRunnersWait(): Promise<void> {
  const wanted = process.platform === 'win32' ? WINDOWS_FRAME_SLEEP_USEC : FRAME_SLEEP_USEC;
  const probe = await runSleepProbe(
    `\tassert_int(OS.low_processor_usage_mode_sleep_usec).is_equal(${String(wanted)})\n`,
    { settings: 'run/low_processor_mode=true\nrun/low_processor_mode_sleep_usec=20000\n' },
  );
  if (probe) {
    assert.equal(probe.status, 0, probe.said);
    assert.ok(probe.end, `the case ran to its end: ${probe.said}`);
  }
}

/**
 * A headless suite run starts the engine with the same flags through project_test as through
 * gdharness test, so a suite reading its own command line passes under both. Only the windowed
 * project_test run named the dummy audio driver, and a suite asserting it failed there alone.
 *
 * Read off the process table while the suite holds, because the engine hands a script none of the
 * options it took for itself: OS.get_cmdline_args() leaves out --headless and --audio-driver alike.
 */
export async function testASuiteRunHasNoSoundWhicheverWayItStarts(): Promise<void> {
  const engines = commandTestEngines();
  if (engines === null) {
    return;
  }
  const { project, slots, checkouts, env } = commandTestProject(engines.godotPath, engines.gdunit);
  const pidFile = join(project, 'driver_pid.txt');
  const seenFile = join(project, 'driver_seen.txt');
  try {
    writeTree(project, {
      'tests/driver_test.gd': [
        'extends GdUnitTestSuite',
        '',
        '',
        'func test_held_while_read() -> void:',
        '\tvar mark: FileAccess = FileAccess.open("res://driver_pid.txt", FileAccess.WRITE)',
        '\tmark.store_string(str(OS.get_process_id()))',
        '\tmark.close()',
        '\tvar waited: int = 0',
        '\twhile not FileAccess.file_exists("res://driver_seen.txt") and waited < 600:',
        '\t\tawait get_tree().create_timer(0.1).timeout',
        '\t\twaited += 1',
        '\tassert_bool(FileAccess.file_exists("res://driver_seen.txt")).is_true()',
        '',
      ].join('\n'),
    });
    // The engine command line of the run [param running] starts, read once its suite says its pid.
    const commandOfTheSuite = async (running: Promise<unknown>): Promise<string> => {
      rmSync(pidFile, { force: true });
      rmSync(seenFile, { force: true });
      let pid = 0;
      for (let waited = 0; waited < 120_000 && pid === 0; waited += 250) {
        await delay(250);
        pid = existsSync(pidFile) ? Number(readFileSync(pidFile, 'utf8').trim()) || 0 : 0;
      }
      assert.ok(pid > 0, 'the suite said which engine runs it');
      const command = (await processTree())?.get(pid)?.command ?? '';
      writeFileSync(seenFile, 'seen\n');
      await running;
      return command;
    };

    let said = '';
    const command = await commandOfTheSuite(
      new Promise<number | null>((settle) => {
        const child = spawnHidden(
          process.execPath,
          ['build/cli.js', 'test', project, '--slots', slots, '--import', 'tests/driver_test.gd'],
          { env, stdio: ['ignore', 'pipe', 'pipe'] },
        );
        child.stdout.on('data', (chunk: Buffer) => {
          said += String(chunk);
        });
        child.stderr.on('data', (chunk: Buffer) => {
          said += String(chunk);
        });
        child.on('close', settle);
      }).then((status) => {
        assert.equal(status, 0, said);
      }),
    );
    assert.match(command, /--headless/, `gdharness test runs it headless: ${command}`);
    assert.match(command, /--audio-driver"?\s+"?Dummy\b/, `gdharness test names no sound: ${command}`);

    await withStdioServer(
      async (_call, request) => {
        let blocks: string[] = [];
        const tool = await commandOfTheSuite(
          request(
            'tools/call',
            { name: 'project_test', arguments: { projectPath: project, path: 'res://tests/driver_test.gd' } },
            ENGINE_CALL_TIMEOUT_MS * 3,
          ).then((response) => {
            blocks = asArray(get(response, 'result', 'content')).map((block) => String(get(block, 'text')));
          }),
        );
        const answer = JSON.parse(blocks.find((one) => one.trimStart().startsWith('{')) ?? '{}') as unknown;
        assert.equal(get(answer, 'verdict'), 'passed', blocks.join('\n'));
        assert.match(tool, /--headless/, `project_test runs it headless: ${tool}`);
        assert.match(
          tool,
          /--audio-driver"?\s+"?Dummy\b/,
          `and names no sound, as gdharness test does: ${tool}`,
        );
      },
      { GODOT_PATH: engines.godotPath },
    );
  } finally {
    sweep(project, slots, checkouts);
  }
}
