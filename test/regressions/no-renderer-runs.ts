import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { alive } from '../../src/alive.js';
import { ensureHelperCompiled, HIDDEN_DESKTOP, spawnOnDesktop } from '../../src/desktop.js';
import { watchedEngine } from '../../src/engine-launch.js';
import { runEngine } from '../../src/engine-run.js';
import { spawnSyncHidden } from '../../src/spawn.js';
import { endEnginesUnder } from '../support/engines.js';
import { HIDDEN_SPAWN_PRELUDE } from '../support/hidden-spawn.js';
import { get } from '../support/json.js';
import { parseTextContent, textOf } from '../support/json-rpc.js';
import { exitedWithin } from '../support/regression/desktop-helper-fixtures.js';
import { NO_RENDERER_END_MS } from '../support/regression/no-renderer-limit.js';
import {
  ENGINE_CALL_TIMEOUT_MS,
  WINDOWED_BOOT_MS,
  windowedRunRefused,
} from '../support/regression/played-games.js';
import { commandTestEngines } from '../support/regression/run-results.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { withStdioServer } from '../support/regression/stdio-server.js';
import { commandTestProject } from '../support/regression/test-command-projects.js';
import { answeredWithin, delay, sweepAKeeperCase } from '../support/regression/waiting.js';
import { REAL_ENGINE_VARIABLE, rendererLessEngine } from '../support/renderer-less-engine.js';
import { ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

const NO_RENDERER_VERDICT =
  /the windowed engine could not create a renderer on the hidden desktop.*Can't initialize an EGL display.*Failed to create ANGLE OpenGL window.*headless/s;

export async function testARunWhoseEngineMakesNoRendererOnItsOwnDesktopEnds(): Promise<void> {
  if (process.platform !== 'win32') {
    console.log('no-renderer run regression skipped (desktops are a Windows boundary)');
    return;
  }
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-no-renderer-run-'));
  try {
    const began = Date.now();
    const run = await Promise.race([
      runEngine(rendererLessEngine(), ['--path', scratch], { desktop: { directory: scratch, scratch } }),
      delay(NO_RENDERER_END_MS * 2).then(() => null),
    ]);
    assert.ok(run !== null, 'the run ends rather than waiting on the box');
    assert.match(run.failure ?? '', NO_RENDERER_VERDICT, `the failure names the renderer: ${run.failure}`);
    assert.ok(Date.now() - began < NO_RENDERER_END_MS, 'and it ends at once');
  } finally {
    sweep(scratch);
  }
}

export async function testATestEngineThatMakesNoRendererEnds(): Promise<void> {
  if (process.platform !== 'win32') {
    console.log('no-renderer watch regression skipped (desktops are a Windows boundary)');
    return;
  }
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-no-renderer-watch-'));
  try {
    const directory = join(scratch, 'engine');
    mkdirSync(directory);
    const began = Date.now();
    const end = await watchedEngine(
      {
        godotPath: rendererLessEngine(),
        projectPath: scratch,
        deadlineSeconds: 300,
        running: new Set<() => void>(),
        cores: null,
      },
      join(scratch, '0.held'),
      ['--path', scratch],
      directory,
      join(directory, 'engine.log'),
      300,
    );
    assert.match(end.ended ?? '', NO_RENDERER_VERDICT, `the end names the renderer: ${end.ended}`);
    assert.ok(Date.now() - began < NO_RENDERER_END_MS, 'and it comes at once');
  } finally {
    sweep(scratch);
  }
}

export async function testAWindowedSuiteWhoseEngineMakesNoRendererEnds(): Promise<void> {
  const engines = commandTestEngines();
  if (engines === null) {
    return;
  }
  if (process.platform !== 'win32') {
    console.log('no-renderer suite regression skipped (desktops are a Windows boundary)');
    return;
  }
  const refused = windowedRunRefused();
  if (refused !== null) {
    console.log(`no-renderer suite regression skipped (${refused})`);
    return;
  }
  const { project, slots, checkouts, env } = commandTestProject(engines.godotPath, engines.gdunit);
  const lacking = rendererLessEngine();
  const suite = 'tests/needs_window_test.gd';
  writeFileSync(
    join(project, suite),
    'extends GdUnitTestSuite\n\nconst GDHARNESS_NEEDS_WINDOW: bool = true\n\nfunc test_one() -> void:\n\tassert_int(1).is_equal(1)\n',
  );
  try {
    const began = Date.now();
    const ran = spawnSyncHidden(
      process.execPath,
      ['build/cli.js', 'test', project, '--slots', slots, '--import', suite],
      {
        encoding: 'utf8',
        env: { ...env, GODOT_PATH: lacking, [REAL_ENGINE_VARIABLE]: engines.godotPath },
        timeout: 4 * ENGINE_CALL_TIMEOUT_MS,
      },
    );
    const said = `${ran.stdout}${ran.stderr}`;
    assert.notEqual(ran.status, 0, `the run fails: ${said}`);
    assert.match(said, NO_RENDERER_VERDICT, `the test command names the renderer: ${said}`);
    assert.ok(Date.now() - began < NO_RENDERER_END_MS * 3, 'and ends before its limit');

    await withStdioServer(
      async (call) => {
        const asked = Date.now();
        const answer = await call(
          'project_test',
          { projectPath: project, path: `res://${suite}` },
          4 * ENGINE_CALL_TIMEOUT_MS,
        );
        assert.match(answer, NO_RENDERER_VERDICT, `project_test names the renderer: ${answer}`);
        assert.ok(Date.now() - asked < NO_RENDERER_END_MS * 3, 'and ends before its limit');
      },
      { GODOT_PATH: lacking, [REAL_ENGINE_VARIABLE]: engines.godotPath },
    );
  } finally {
    await endEnginesUnder(project);
    sweep(project, slots, checkouts);
  }
}

export async function testAStartedGameWhoseEngineMakesNoRendererWillNotAnnounce(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('no-renderer start regression skipped (Godot not found)');
    return;
  }
  if (process.platform !== 'win32') {
    console.log('no-renderer start regression skipped (desktops are a Windows boundary)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-no-renderer-start-'));
  const runtime = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-no-renderer-start-rt-'));
  const server = new ServerProcess({
    env: {
      GODOT_PATH: rendererLessEngine(),
      [REAL_ENGINE_VARIABLE]: godotPath,
      GDHARNESS_PROJECT: project,
      GDHARNESS_RUNTIME_DIR: runtime,
    },
  });
  try {
    writeFileSync(
      join(project, 'project.godot'),
      '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="No renderer"\n' +
        'run/main_scene="res://main.tscn"\n\n[autoload]\n\n' +
        'GdharnessRuntime="*res://addons/gdharness_runtime/runtime_autoload.gd"\n\n' +
        '[rendering]\n\nrenderer/rendering_method="gl_compatibility"\n',
    );
    writeFileSync(join(project, 'main.tscn'), '[gd_scene format=3]\n\n[node name="Main" type="Node"]\n');
    cpSync(
      join('src', 'godot', 'addons', 'gdharness_runtime'),
      join(project, 'addons', 'gdharness_runtime'),
      {
        recursive: true,
      },
    );
    await server.initialize('regression-test');
    const began = Date.now();
    const started = await server.request(
      'tools/call',
      {
        name: 'editor_run',
        arguments: { projectPath: project, op: 'start', headless: false, runtimeWaitMs: WINDOWED_BOOT_MS },
      },
      WINDOWED_BOOT_MS + ENGINE_CALL_TIMEOUT_MS,
    );
    const announced = get(parseTextContent(started), 'runtime');
    assert.equal(get(announced, 'listening'), false, `nothing listens: ${textOf(started)}`);
    assert.equal(get(announced, 'mayYetAnnounce'), false, `and nothing is coming: ${textOf(started)}`);
    assert.match(
      String(get(announced, 'note')),
      NO_RENDERER_VERDICT,
      `the note says why: ${textOf(started)}`,
    );
    assert.ok(Date.now() - began < NO_RENDERER_END_MS, 'and the start answers at once');
  } finally {
    await server.stop().catch(() => undefined);
    await sweepAKeeperCase(project, runtime);
  }
  assert.equal(existsSync(runtime), false, 'the run folder goes with the case');
}

export async function testAPlayedGameThatMakesNoRendererIsEndedWithoutItsEditor(): Promise<void> {
  if (process.platform !== 'win32') {
    console.log('played no-renderer regression skipped (desktops are a Windows boundary)');
    return;
  }
  assert.equal(await ensureHelperCompiled(), null, 'the helper is compiled');
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-played-no-renderer-'));
  const game = rendererLessEngine();
  const editor = [
    '-e',
    `${HIDDEN_SPAWN_PRELUDE} const game = spawnHidden(${JSON.stringify(game)}, ['--path', '.'], { stdio: 'inherit' }); game.on('exit', () => { console.log('the game ended, the editor is up'); setInterval(() => undefined, 1000); });`,
  ];
  const start = spawnOnDesktop(
    { desktop: HIDDEN_DESKTOP, directory: scratch, scratch, endsWithHelper: true },
    process.execPath,
    editor,
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let said = '';
  for (const stream of [start.child.stdout, start.child.stderr]) {
    stream?.on('data', (chunk: Buffer) => {
      said += String(chunk);
    });
  }
  try {
    const seen = await answeredWithin(
      () => (said.includes('the game ended, the editor is up') ? true : undefined),
      NO_RENDERER_END_MS,
    );
    assert.equal(seen, true, `the game ends and its parent says so: ${said}`);
    assert.match(said, /desktop-box .*Unable to initialize video driver/, `the box is named: ${said}`);
    const editorPid = start.pid();
    assert.ok(editorPid !== undefined && alive(editorPid), 'and the process the helper started is still up');
  } finally {
    start.stop();
    await exitedWithin(start.child, 60_000);
    sweep(scratch);
  }
}
