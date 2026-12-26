import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CRASH_EXIT_GRACE_MS } from '../../src/server/run-wait.js';
import { installAddons } from '../../src/setup.js';
import type { ChildProcess } from '../../src/spawn.js';
import { spawnHidden } from '../../src/spawn.js';
import { asArray, asNumber, get, text } from '../support/json.js';
import { parseTextContent, textOf } from '../support/json-rpc.js';
import { killTheTree } from '../support/regression/other-project-editor.js';
import {
  ENGINE_CALL_TIMEOUT_MS,
  stopItsRun,
  WINDOWED_BOOT_MS,
  windowedRunRefused,
} from '../support/regression/played-games.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { writeTree } from '../support/regression/scene-trees.js';
import { withStdioServer } from '../support/regression/stdio-server.js';
import { delay } from '../support/regression/waiting.js';
import { reservePort, ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

// Windows holds a crashed engine while it reports it, so the game prints a report and keeps running.
export async function testAWaitAnswersOnceTheGameHasCrashed(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('crashed wait regression skipped (Godot not found)');
    return;
  }
  const projectDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-crashed-wait-'));
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-crashed-wait-rt-'));
  try {
    writeTree(projectDir, {
      'project.godot':
        'config_version=5\n\n[application]\nconfig/name="CrashedWait"\nrun/main_scene="res://main.tscn"\n',
      'main.gd':
        'extends Node\n\n\nfunc _ready() -> void:\n\tprinterr("CrashHandlerException: Program crashed with signal 4")\n' +
        '\tprinterr("Dumping the backtrace.")\n\tprint("held")\n',
      'main.tscn':
        '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n' +
        '[node name="Main" type="Node"]\nscript = ExtResource("1")\n',
    });
    await withStdioServer(
      async (call) => {
        const started: unknown = JSON.parse(
          await call(
            'editor_run',
            { projectPath: projectDir, op: 'start', headless: true, runtimeWaitMs: 0 },
            ENGINE_CALL_TIMEOUT_MS,
          ),
        );
        assert.equal(get(started, 'started'), true, JSON.stringify(started));
        const began = Date.now();
        const waited: unknown = JSON.parse(
          await call('editor_run', { op: 'wait', timeoutMs: 60_000 }, ENGINE_CALL_TIMEOUT_MS),
        );
        const tookMs = Date.now() - began;
        const read = JSON.stringify(waited);
        assert.equal(get(waited, 'running'), true, read);
        assert.match(
          text(get(waited, 'note')),
          /^The wait answered after \d+ms because the game crashed and printed its crash report, under entries\. Its process has not ended yet/,
          read,
        );
        assert.ok(
          tookMs >= CRASH_EXIT_GRACE_MS && tookMs < CRASH_EXIT_GRACE_MS + 15_000,
          `the wait answered after ${String(tookMs)}ms, its grace and not its budget: ${read}`,
        );
        assert.ok(
          asArray(get(waited, 'entries')).some(
            (entry) =>
              get(entry, 'severity') === 'error' && text(get(entry, 'text')).includes('Program crashed'),
          ),
          read,
        );
        const stopped: unknown = JSON.parse(await call('editor_run', { op: 'stop' }, ENGINE_CALL_TIMEOUT_MS));
        assert.equal(get(stopped, 'stopped'), true, JSON.stringify(stopped));
      },
      { GODOT_PATH: godotPath, GDHARNESS_RUNTIME_DIR: runtimeDir },
    );
  } finally {
    sweep(projectDir);
    sweep(runtimeDir);
  }
}

export async function testEngineFlagsReachTheEngine(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('engine flags regression skipped (Godot not found)');
    return;
  }
  const projectDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-engine-flags-'));
  try {
    writeFileSync(
      join(projectDir, 'project.godot'),
      'config_version=5\n\n[application]\nconfig/name="Flags"\nrun/main_scene="res://main.tscn"\n',
    );
    writeFileSync(
      join(projectDir, 'main.gd'),
      'extends Node\n\nvar kept: Object\n\n\nfunc _ready() -> void:\n\tkept = Object.new()\n' +
        '\tprint("booted")\n\tget_tree().quit.call_deferred()\n',
    );
    writeFileSync(
      join(projectDir, 'main.tscn'),
      '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n' +
        '[node name="Main" type="Node"]\nscript = ExtResource("1")\n',
    );
    const saidIn = (answer: unknown): string =>
      asArray(get(answer, 'entries'))
        .flatMap((entry) => [text(get(entry, 'text')), ...asArray(get(entry, 'detail') ?? []).map(text)])
        .join('\n');
    await withStdioServer(
      async (call) => {
        const run = async (asked: Record<string, unknown>): Promise<{ started: unknown; said: string }> => {
          const started: unknown = JSON.parse(
            await call(
              'editor_run',
              { projectPath: projectDir, op: 'start', headless: true, runtimeWaitMs: 1000, ...asked },
              ENGINE_CALL_TIMEOUT_MS,
            ),
          );
          const ended: unknown = JSON.parse(
            await call('editor_run', { op: 'wait', timeoutMs: 30_000 }, ENGINE_CALL_TIMEOUT_MS),
          );
          assert.equal(get(ended, 'running'), false, `the run quits on its own: ${JSON.stringify(ended)}`);
          const said = saidIn(ended);
          assert.match(said, /booted/, `the run reached the script: ${said}`);
          assert.match(said, /ObjectDB instance was leaked/, `and the leak is reported: ${said}`);
          return { started, said };
        };
        const misplaced = await run({ args: ['--verbose'] });
        assert.doesNotMatch(
          misplaced.said,
          /Leaked instance:/,
          'the engine does not read it behind the separator',
        );
        assert.match(
          text(get(misplaced.started, 'argsNote')),
          /--verbose is a flag the engine reads, and args goes to the game after --/,
          `and the answer says so: ${JSON.stringify(misplaced.started)}`,
        );
        const verbose = await run({ engineArgs: ['--verbose'] });
        assert.match(verbose.said, /Leaked instance: Object/, 'given as an engine flag, it is read');
        assert.equal(get(verbose.started, 'argsNote'), undefined, JSON.stringify(verbose.started));

        const check = async (asked: Record<string, unknown>): Promise<unknown> =>
          JSON.parse(
            await call(
              'editor_run',
              { projectPath: projectDir, op: 'check', ...asked },
              ENGINE_CALL_TIMEOUT_MS,
            ),
          );
        const plain = await check({});
        assert.match(saidIn(plain), /ObjectDB instance was leaked/, JSON.stringify(plain));
        assert.deepEqual(
          asArray(get(plain, 'entries')).filter((entry) => get(entry, 'severity') === 'info'),
          [],
          `a plain check answers with problems alone: ${JSON.stringify(plain)}`,
        );
        const verboseCheck = await check({ engineArgs: ['--verbose'] });
        assert.match(
          saidIn(verboseCheck),
          /Leaked instance: Object/,
          `a verbose check answers with what verbose added: ${JSON.stringify(verboseCheck)}`,
        );
        assert.equal(get(verboseCheck, 'booted'), true, JSON.stringify(verboseCheck));
        assert.equal(get(verboseCheck, 'argsNote'), undefined, JSON.stringify(verboseCheck));
        const ran = asArray(get(verboseCheck, 'arguments')).map(text);
        assert.deepEqual(
          ran.slice(ran.indexOf('--quit-after')),
          ['--quit-after', '3', '--verbose'],
          `a check names what it ran: ${JSON.stringify(verboseCheck)}`,
        );
        const misplacedCheck = await check({ args: ['--verbose'] });
        assert.match(
          text(get(misplacedCheck, 'argsNote')),
          /--verbose is a flag the engine reads, and args goes to the game after --/,
          `a check says so as a start does: ${JSON.stringify(misplacedCheck)}`,
        );
        assert.deepEqual(
          asArray(get(misplacedCheck, 'arguments')).map(text).slice(-2),
          ['--', '--verbose'],
          `and its command line shows the flag behind the separator: ${JSON.stringify(misplacedCheck)}`,
        );
      },
      { GODOT_PATH: godotPath },
    );
  } finally {
    sweep(projectDir);
  }
}

export async function testTheRendererIsChosenAndItsMemoryRead(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('renderer choice regression skipped (Godot not found)');
    return;
  }
  const refused = process.platform === 'win32' ? null : windowedRunRefused();
  if (refused !== null) {
    console.log(`renderer choice regression skipped (${refused})`);
    return;
  }
  const project = mkdtempSync(join(tmpdir(), 'gdharness-renderer-'));
  const runtimeDir = mkdtempSync(join(tmpdir(), 'gdharness-renderer-rt-'));
  const saves = mkdtempSync(join(tmpdir(), 'gdharness-renderer-saves-'));
  cpSync(join('src', 'godot', 'addons', 'gdharness_runtime'), join(project, 'addons', 'gdharness_runtime'), {
    recursive: true,
  });
  writeFileSync(
    join(project, 'project.godot'),
    '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Renderer"\nrun/main_scene="res://main.tscn"\n\n' +
      '[autoload]\n\nGdharnessRuntime="*res://addons/gdharness_runtime/runtime_autoload.gd"\n\n' +
      '[rendering]\n\nrenderer/rendering_method="gl_compatibility"\n',
  );
  writeFileSync(
    join(project, 'main.gd'),
    'extends Node\n\n\nfunc _ready() -> void:\n\tprint("drawn by %s, %s" % [\n' +
      '\t\tRenderingServer.get_current_rendering_driver_name(), RenderingServer.get_current_rendering_method()\n\t])\n',
  );
  writeFileSync(
    join(project, 'main.tscn'),
    '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n' +
      '[node name="Main" type="Node"]\nscript = ExtResource("1")\n\n' +
      '[node name="Screen" type="ColorRect" parent="."]\noffset_right = 200.0\noffset_bottom = 200.0\ncolor = Color(0, 0, 1, 1)\n',
  );
  const server = new ServerProcess({
    env: { GODOT_PATH: engine, GDHARNESS_RUNTIME_DIR: runtimeDir, GDHARNESS_PROJECT: project },
  });
  const gpuMemory = ['render_video_mem_used', 'render_texture_mem_used', 'render_buffer_mem_used'];
  const runWith = async (
    engineArgs: string[],
  ): Promise<{ drawnBy: string; memory: Record<string, number> }> => {
    const started = await server.request(
      'tools/call',
      {
        name: 'editor_run',
        arguments: {
          projectPath: project,
          op: 'start',
          headless: false,
          savesIn: saves,
          runtimeWaitMs: WINDOWED_BOOT_MS,
          engineArgs,
        },
      },
      WINDOWED_BOOT_MS + ENGINE_CALL_TIMEOUT_MS,
    );
    assert.equal(
      get(parseTextContent(started), 'runtime', 'listening'),
      true,
      `${JSON.stringify(engineArgs)} starts a game: ${textOf(started) ?? JSON.stringify(started)}`,
    );
    await server.request(
      'tools/call',
      { name: 'runtime_wait', arguments: { op: 'frames', frames: 30 } },
      ENGINE_CALL_TIMEOUT_MS,
    );
    const asked = await server.request(
      'tools/call',
      { name: 'runtime_inspect', arguments: { op: 'metrics', metrics: gpuMemory } },
      ENGINE_CALL_TIMEOUT_MS,
    );
    const metrics = parseTextContent(asked);
    const answered = get(metrics, 'data');
    assert.ok(
      typeof answered === 'object' && answered !== null,
      `metrics answers the GPU memory: ${textOf(asked) ?? JSON.stringify(asked)}`,
    );
    assert.deepEqual(Object.keys(answered).toSorted(), [...gpuMemory].toSorted(), JSON.stringify(metrics));
    const memory = Object.fromEntries(
      gpuMemory.map((name) => [name, asNumber(get(metrics, 'data', name), JSON.stringify(metrics))]),
    );
    const printed =
      textOf(await server.request('tools/call', { name: 'editor_output', arguments: {} })) ?? '';
    await stopItsRun(server);
    return {
      drawnBy: /drawn by ([a-z0-9_]+, [a-z_]+)/.exec(printed)?.[1] ?? `nothing said: ${printed}`,
      memory,
    };
  };
  let stopped = true;
  try {
    await server.initialize('regression-test');
    stopped = false;
    const own = await runWith([]);
    // Any OpenGL driver: a runner with no GPU falls back to ANGLE.
    assert.match(
      own.drawnBy,
      /^opengl3[a-z_]*, gl_compatibility$/,
      "the project's own renderer draws a run given no flag",
    );
    const shown = JSON.stringify(own.memory);
    assert.ok(
      (own.memory['render_texture_mem_used'] ?? 0) > 0,
      `the screen's textures are on the GPU: ${shown}`,
    );
    assert.ok((own.memory['render_buffer_mem_used'] ?? 0) > 0, `its buffers are too: ${shown}`);
    assert.ok(
      (own.memory['render_video_mem_used'] ?? 0) >=
        (own.memory['render_texture_mem_used'] ?? 0) + (own.memory['render_buffer_mem_used'] ?? 0),
      `video memory holds the textures and buffers: ${shown}`,
    );
    const dummy = await runWith(['--rendering-driver', 'dummy']);
    stopped = true;
    assert.equal(dummy.drawnBy, 'dummy, dummy', 'the driver engineArgs named draws the run');
    assert.deepEqual(
      dummy.memory,
      { render_video_mem_used: 0, render_texture_mem_used: 0, render_buffer_mem_used: 0 },
      'a driver that draws nothing holds nothing on the GPU',
    );
  } finally {
    if (!stopped) {
      await server.request(
        'tools/call',
        { name: 'editor_run', arguments: { op: 'stop' } },
        ENGINE_CALL_TIMEOUT_MS,
      );
    }
    await server.stop();
    sweep(project, runtimeDir, saves);
  }
}

export async function testAStartHeldBeforeItsRuntimeSaysWhere(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('held-before-the-runtime regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(tmpdir(), 'gdharness-held-boot-'));
  const runtimeDir = mkdtempSync(join(tmpdir(), 'gdharness-held-boot-rt-'));
  writeFileSync(
    join(project, 'project.godot'),
    '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="HeldBoot"\n' +
      'run/main_scene="res://main.tscn"\n\n[autoload]\n\nBoot="*res://boot.gd"\n' +
      'GdharnessRuntime="*res://addons/gdharness_runtime/runtime_autoload.gd"\n',
  );
  writeFileSync(
    join(project, 'boot.gd'),
    'extends Node\n\nvar started_at: int = 0\n\n\nfunc _ready() -> void:\n\tstarted_at = 1\n',
  );
  writeFileSync(join(project, 'main.tscn'), '[gd_scene format=3]\n\n[node name="Main" type="Node"]\n');
  cpSync(join('src', 'godot', 'addons', 'gdharness_runtime'), join(project, 'addons', 'gdharness_runtime'), {
    recursive: true,
  });
  const server = new ServerProcess({
    env: { GODOT_PATH: engine, GDHARNESS_RUNTIME_DIR: runtimeDir, GDHARNESS_PROJECT: project },
  });
  let started = false;
  try {
    await server.initialize('regression-test');
    const set = await server.request(
      'tools/call',
      {
        name: 'debug_breakpoint',
        arguments: { projectPath: project, op: 'set', scriptPath: 'boot.gd', line: 7 },
      },
      ENGINE_CALL_TIMEOUT_MS,
    );
    assert.deepEqual(get(parseTextContent(set), 'held'), [{ scriptPath: 'res://boot.gd', lines: [7] }]);
    const began = Date.now();
    const start = parseTextContent(
      await server.request(
        'tools/call',
        {
          name: 'editor_run',
          arguments: { projectPath: project, op: 'start', headless: true, runtimeWaitMs: 30_000 },
        },
        ENGINE_CALL_TIMEOUT_MS,
      ),
    );
    const took = Date.now() - began;
    started = get(start, 'started') === true;
    assert.equal(started, true, JSON.stringify(start));
    assert.deepEqual(
      [get(start, 'runtime', 'listening'), get(start, 'runtime', 'heldAt', 'reason')],
      [false, 'breakpoint'],
      `the start says the game is held, not still booting: ${JSON.stringify(start)}`,
    );
    assert.match(
      text(get(start, 'runtime', 'heldAt', 'description')),
      /^held by its debugger at res:\/\/boot\.gd:7 in _ready \(Breakpoint\)$/,
      JSON.stringify(start),
    );
    assert.match(text(get(start, 'runtime', 'note')), /the game stopped before its runtime came up/);
    assert.ok(
      took < 20_000,
      `the start answered once the game was held, not after its 30000ms wait: ${took}ms`,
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

export async function testAOneShotEngineRunIsNotTheEditor(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('one-shot engine run regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-one-shot-'));
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-one-shot-rt-'));
  const port = await reservePort();
  writeFileSync(
    join(project, 'project.godot'),
    'config_version=5\n\n[application]\n\nconfig/name="One shot"\n\n' +
      '[editor_plugins]\n\nenabled=PackedStringArray("res://addons/gdharness_editor/plugin.cfg")\n',
  );
  installAddons(project);
  const server = new ServerProcess({
    env: {
      GODOT_PATH: godotPath,
      GDHARNESS_PROJECT: project,
      GDHARNESS_BRIDGE_PORT: String(port),
      GDHARNESS_RUNTIME_DIR: runtimeDir,
      GDHARNESS_DEBUG: '1',
    },
  });
  const env = { ...process.env, GDHARNESS_BRIDGE_PORT: String(port), GDHARNESS_RUNTIME_DIR: runtimeDir };
  const engines: ChildProcess[] = [];
  const printed = new Map<number, string[]>();
  const engine = (args: string[]): ChildProcess => {
    const started = spawnHidden(godotPath, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
    const lines: string[] = [];
    printed.set(started.pid ?? 0, lines);
    started.stdout.on('data', (chunk: Buffer) => lines.push(String(chunk)));
    started.stderr.on('data', (chunk: Buffer) => lines.push(String(chunk)));
    engines.push(started);
    return started;
  };
  const said = (child: ChildProcess): string => (printed.get(child.pid ?? 0) ?? []).join('').slice(-4000);
  const editorStatus = async (): Promise<unknown> =>
    get(
      parseTextContent(await server.request('tools/call', { name: 'editor_status', arguments: {} })),
      'editor',
    );
  const identified = (pid: number | undefined): boolean =>
    new RegExp(`Godot editor identified: pid ${pid}(?!\\d)`).test(server.stderr);
  const end = async (child: ChildProcess): Promise<void> => {
    if (child.exitCode !== null || child.pid === undefined) {
      return;
    }
    const exited = new Promise<void>((done) => {
      child.once('exit', () => {
        done();
      });
    });
    child.kill();
    const gone = await Promise.race([exited.then(() => true), delay(10_000).then(() => false)]);
    if (!gone) {
      await killTheTree(child.pid);
    }
  };
  try {
    await server.initialize('regression-test');

    const editor = engine(['-e', '--headless', '--path', project]);
    for (let waited = 0; waited < 90_000 && !identified(editor.pid); waited += 250) {
      await delay(250);
    }
    assert.ok(
      identified(editor.pid),
      `an editor opened by hand should be served:\n${server.stderr}\nthe editor said:\n${said(editor)}`,
    );
    const served = await editorStatus();
    assert.equal(get(served, 'connected'), true, JSON.stringify(served));
    assert.equal(get(served, 'editorPid'), editor.pid, JSON.stringify(served));
    await end(editor);

    const quitting = engine(['-e', '--headless', '--path', project, '--quit-after', '100000000']);
    for (let waited = 0; waited < 90_000; waited += 250) {
      const away = get(await editorStatus(), 'turnedAway');
      if (away !== undefined && get(away, 'pid') === quitting.pid) {
        break;
      }
      await delay(250);
    }
    const away = await editorStatus();
    assert.equal(get(away, 'turnedAway', 'pid'), quitting.pid, `it is turned away: ${JSON.stringify(away)}`);
    assert.equal(get(away, 'turnedAway', 'option'), '--quit-after', JSON.stringify(away));
    assert.equal(get(away, 'connected'), false, 'and is not the editor');
    assert.equal(identified(quitting.pid), false, `and was never served:\n${server.stderr}`);
    await delay(8_000);
    const told = server.stderr.split(`Turning away an engine run: pid ${quitting.pid} `).length - 1;
    assert.equal(told, 1, `a run turned away stops dialling in:\n${server.stderr}`);
    await end(quitting);

    const importing = engine(['--headless', '--path', project, '--import']);
    const elsewhere = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-one-shot-other-'));
    try {
      writeFileSync(
        join(elsewhere, 'project.godot'),
        'config_version=5\n\n[application]\n\nconfig/name="Other"\nrun/main_scene="res://main.tscn"\n',
      );
      writeFileSync(join(elsewhere, 'main.tscn'), '[gd_scene format=3]\n\n[node name="Main" type="Node"]\n');
      const start = await server.request(
        'tools/call',
        {
          name: 'editor_run',
          arguments: { projectPath: elsewhere, op: 'start', headless: true, runtimeWaitMs: 0 },
        },
        ENGINE_CALL_TIMEOUT_MS,
      );
      const answered = textOf(start) ?? '';
      assert.doesNotMatch(
        answered,
        /editor on this bridge/,
        `a start for another project during an import is not made beside an editor: ${answered}`,
      );
      assert.equal(typeof get(parseTextContent(start), 'pid'), 'number', `and it starts: ${answered}`);
      await server.request(
        'tools/call',
        { name: 'editor_run', arguments: { op: 'stop' } },
        ENGINE_CALL_TIMEOUT_MS,
      );
    } finally {
      rmSync(elsewhere, { recursive: true, force: true });
    }
    for (let waited = 0; waited < 120_000 && importing.exitCode === null; waited += 250) {
      await delay(250);
    }
    assert.equal(importing.exitCode, 0, 'the import should finish on its own');
    assert.equal(identified(importing.pid), false, `an --import run is never served:\n${server.stderr}`);
  } finally {
    for (const started of engines) {
      await end(started);
    }
    await server.stop().catch(() => undefined);
    rmSync(project, { recursive: true, force: true });
    rmSync(runtimeDir, { recursive: true, force: true });
  }
}
