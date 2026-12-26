import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { watchedEngine } from '../../src/engine-launch.js';
import { runEngine } from '../../src/engine-run.js';
import { readRunRecord } from '../../src/run-record.js';
import { prepareWholeExits } from '../../src/whole-exit.js';
import { crashingEngine, ENGINE_BANNER_LINE } from '../support/crashing-engine.js';
import { asArray, asNumber, get } from '../support/json.js';
import { parseTextContent } from '../support/json-rpc.js';
import { MetProcesses } from '../support/met.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { commandTestEngines } from '../support/regression/run-results.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { startsNoted } from '../support/regression/stand-in-engines.js';
import { withStdioServer } from '../support/regression/stdio-server.js';
import { commandTestProject } from '../support/regression/test-command-projects.js';
import { isAlive } from '../support/regression/waiting.js';
import { ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

export async function testAHeadlessEngineThatDiesAfterItsBannerIsStartedAgain(): Promise<void> {
  if (process.platform !== 'win32') {
    return;
  }
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-banner-crash-'));
  const marker = join(scratch, 'marker');
  const before = { ...process.env };
  Object.assign(process.env, { GDH_CRASH_MARKER: marker, GDH_CRASH_WHEN: '--headless' });
  // Without this Bun reports only the low byte of the exit status.
  await prepareWholeExits();
  try {
    const ran = await runEngine(await crashingEngine(), ['--headless']);
    assert.deepEqual(
      [ran.exitCode, ran.crashedStarts, startsNoted(marker, '--headless')],
      [0, 1, 2],
      `the engine is started again after its banner and a crash: ${JSON.stringify(ran)}`,
    );
    const printedMore = join(scratch, 'more');
    Object.assign(process.env, { GDH_CRASH_MARKER: printedMore, GDH_CRASH_STATUS: '3221225477' });
    const another = await runEngine(await crashingEngine(), ['--headless']);
    assert.deepEqual(
      [another.exitCode, another.crashedStarts, startsNoted(printedMore, '--headless')],
      [0xc0000005, undefined, 1],
      "an access violation after the banner is the engine's own answer",
    );
  } finally {
    for (const key of ['GDH_CRASH_MARKER', 'GDH_CRASH_WHEN', 'GDH_CRASH_STATUS']) {
      if (before[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = before[key];
      }
    }
    sweep(scratch);
  }
}

export async function testAWatchedEngineThatDiesAfterItsBannerIsStartedAgain(): Promise<void> {
  if (process.platform !== 'win32') {
    return;
  }
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-banner-watched-'));
  try {
    const marker = join(scratch, 'started');
    const directory = join(scratch, 'engine');
    mkdirSync(join(directory, 'user'), { recursive: true });
    const lock = join(scratch, '0.held');
    writeFileSync(lock, '');
    const log = join(directory, 'engine.log');
    const launch = {
      godotPath: join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'cmd.exe'),
      projectPath: scratch,
      deadlineSeconds: 60,
      running: new Set<() => void>(),
      cores: null,
    };
    const end = await watchedEngine(
      launch,
      lock,
      [
        '/d',
        '/c',
        `if exist ${marker} (echo Godot Engine & echo ready) else (type nul > ${marker} & echo ${ENGINE_BANNER_LINE}& exit /b -1066598273)`,
      ],
      directory,
      log,
      30,
    );
    assert.deepEqual(
      [end.code, end.crashedStarts],
      [0, 1],
      `an engine that printed its banner and died is started again: ${JSON.stringify(end)}`,
    );
    const other = await watchedEngine(
      launch,
      lock,
      ['/d', '/c', `echo ${ENGINE_BANNER_LINE}& echo ERROR: no scene& exit /b -1066598273`],
      directory,
      log,
      30,
    );
    assert.deepEqual(
      [other.code, other.crashedStarts],
      [0xc06d007f, undefined],
      'one that printed a line past its banner is its own answer',
    );
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

export async function testAKeptRunThatDiesAfterItsBannerIsStartedAgain(): Promise<void> {
  if (process.platform !== 'win32') {
    return;
  }
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-banner-kept-'));
  const runtime = join(scratch, 'runtime');
  const project = join(scratch, 'project');
  const marker = join(scratch, 'marker');
  const met = new MetProcesses();
  mkdirSync(project);
  mkdirSync(runtime);
  writeFileSync(
    join(project, 'project.godot'),
    'config_version=5\n\n[application]\nconfig/name="Kept"\nrun/main_scene="res://main.tscn"\n',
  );
  writeFileSync(join(project, 'main.tscn'), '[gd_scene format=3]\n\n[node name="Main" type="Node"]\n');
  mkdirSync(join(project, 'addons', 'gdharness_runtime'), { recursive: true });
  writeFileSync(join(project, 'addons', 'gdharness_runtime', 'runtime_autoload.gd'), 'extends Node\n');
  const server = new ServerProcess({
    env: {
      GODOT_PATH: await crashingEngine(),
      GDHARNESS_PROJECT: project,
      GDHARNESS_RUNTIME_DIR: runtime,
      GDH_CRASH_MARKER: marker,
      GDH_CRASH_WHEN: '--remote-debug',
      GDH_HOLD: '1',
    },
  });
  try {
    await server.initialize('regression-test');
    const answer = parseTextContent(
      await server.request(
        'tools/call',
        {
          name: 'editor_run',
          arguments: { projectPath: project, op: 'start', headless: true, runtimeWaitMs: 2000 },
        },
        ENGINE_CALL_TIMEOUT_MS,
      ),
    );
    const pid = asNumber(get(answer, 'pid'));
    await met.meet(pid);
    const note = readRunRecord(project, [runtime]);
    assert.deepEqual(
      [
        isAlive(pid),
        note?.pid,
        note?.restartedFrom,
        startsNoted(marker, '--remote-debug'),
        existsSync(`${marker}.debug`) ? readFileSync(`${marker}.debug`, 'utf8').trim().split('\n') : [],
      ],
      [true, pid, undefined, 2, ['connected', 'connected']],
      `the answer names the start that lives, with a note of its own and a debugger: ${JSON.stringify([answer, note])}`,
    );
    await server.request(
      'tools/call',
      { name: 'editor_run', arguments: { op: 'stop' } },
      ENGINE_CALL_TIMEOUT_MS,
    );
  } finally {
    await met.end();
    await server.stop();
    sweep(scratch);
  }
}

function projectOfAKeptStandIn(scratch: string, name: string): string {
  const project = join(scratch, 'project');
  mkdirSync(project);
  writeFileSync(
    join(project, 'project.godot'),
    `config_version=5\n\n[application]\nconfig/name="${name}"\nrun/main_scene="res://main.tscn"\n`,
  );
  writeFileSync(join(project, 'main.tscn'), '[gd_scene format=3]\n\n[node name="Main" type="Node"]\n');
  mkdirSync(join(project, 'addons', 'gdharness_runtime'), { recursive: true });
  writeFileSync(join(project, 'addons', 'gdharness_runtime', 'runtime_autoload.gd'), 'extends Node\n');
  return project;
}

export async function testABlankOnlyStartIsNotStartedAgainByAKeptRun(): Promise<void> {
  if (process.platform !== 'win32') {
    return;
  }
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-blank-start-'));
  const project = projectOfAKeptStandIn(scratch, 'Blank');
  const marker = join(scratch, 'kept');
  const server = new ServerProcess({
    env: {
      GODOT_PATH: await crashingEngine(),
      GDHARNESS_PROJECT: project,
      GDHARNESS_RUNTIME_DIR: join(scratch, 'runtime'),
      GDH_CRASH_STATUS: '3221225477',
      GDH_BLANK: '1',
      GDH_CRASH_MARKER: marker,
      GDH_CRASH_WHEN: '--remote-debug',
    },
  });
  try {
    await server.initialize('regression-test');
    await server.request(
      'tools/call',
      {
        name: 'editor_run',
        arguments: { projectPath: project, op: 'start', headless: true, runtimeWaitMs: 2000 },
      },
      ENGINE_CALL_TIMEOUT_MS,
    );
    assert.equal(startsNoted(marker, '--remote-debug'), 1, 'a kept run is not started again');
  } finally {
    await server.stop();
    sweep(scratch);
  }
}

export async function testAQuietStartAnswersAsSoonAsAChattyOne(): Promise<void> {
  if (process.platform !== 'win32') {
    return;
  }
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-quiet-start-'));
  const project = projectOfAKeptStandIn(scratch, 'Quiet');
  const runtime = join(scratch, 'runtime');
  const standIn = await crashingEngine();
  const timeOfAStart = async (chatty: boolean): Promise<number> => {
    const server = new ServerProcess({
      env: {
        GODOT_PATH: standIn,
        GDHARNESS_PROJECT: project,
        GDHARNESS_RUNTIME_DIR: runtime,
        GDH_HOLD: '1',
        ...(chatty ? { GDH_CHATTY: '1' } : {}),
      },
    });
    try {
      await server.initialize('regression-test');
      const began = performance.now();
      const answer = parseTextContent(
        await server.request(
          'tools/call',
          {
            name: 'editor_run',
            arguments: { projectPath: project, op: 'start', headless: true, runtimeWaitMs: 1 },
          },
          ENGINE_CALL_TIMEOUT_MS,
        ),
      );
      const took = performance.now() - began;
      assert.equal(get(answer, 'started'), true, `the start answers: ${JSON.stringify(answer)}`);
      await server.request(
        'tools/call',
        { name: 'editor_run', arguments: { op: 'stop' } },
        ENGINE_CALL_TIMEOUT_MS,
      );
      return took;
    } finally {
      await server.stop();
    }
  };
  try {
    const chatty = Math.min(await timeOfAStart(true), await timeOfAStart(true));
    const quiet = Math.min(await timeOfAStart(false), await timeOfAStart(false));
    console.log(`quiet start ${quiet.toFixed(0)}ms, chatty start ${chatty.toFixed(0)}ms`);
    assert.ok(
      quiet < chatty + 1500,
      `a quiet start took ${quiet.toFixed(0)}ms against ${chatty.toFixed(0)}ms for a chatty one`,
    );
  } finally {
    sweep(scratch);
  }
}

export async function testABootCheckThatDiesAfterItsBannerIsStartedAgain(): Promise<void> {
  const real = resolveGodotPath();
  if (process.platform !== 'win32' || real === null) {
    if (process.env['GDHARNESS_REQUIRE_GODOT'] && real === null) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    return;
  }
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-banner-boot-'));
  const project = join(scratch, 'project');
  const marker = join(scratch, 'marker');
  try {
    mkdirSync(project);
    writeFileSync(
      join(project, 'project.godot'),
      'config_version=5\n\n[application]\nconfig/name="Boot"\nrun/main_scene="res://main.tscn"\n',
    );
    writeFileSync(join(project, 'main.tscn'), '[gd_scene format=3]\n\n[node name="Main" type="Node"]\n');
    const crashingStandIn = await crashingEngine();
    await withStdioServer(
      async (call) => {
        const checked: unknown = JSON.parse(
          await call('editor_run', { projectPath: project, op: 'check' }, ENGINE_CALL_TIMEOUT_MS),
        );
        assert.deepEqual(
          [get(checked, 'booted'), get(checked, 'exitCode'), startsNoted(marker, '--quit-after')],
          [true, 0, 2],
          `the boot is started again after its banner and a crash: ${JSON.stringify(checked)}`,
        );
      },
      {
        GODOT_PATH: crashingStandIn,
        GDH_REAL_ENGINE: real,
        GDH_CRASH_MARKER: marker,
        GDH_CRASH_WHEN: '--quit-after',
      },
    );
  } finally {
    sweep(scratch);
  }
}

export async function testATestRunThatDiesAfterItsBannerIsStartedAgain(): Promise<void> {
  const engines = commandTestEngines();
  if (engines === null || process.platform !== 'win32') {
    return;
  }
  const { project, slots, checkouts } = commandTestProject(engines.godotPath, engines.gdunit);
  const marker = join(project, 'marker');
  try {
    const crashingStandIn = await crashingEngine();
    await withStdioServer(
      async (_call, request) => {
        const response = await request(
          'tools/call',
          { name: 'project_test', arguments: { projectPath: project, path: 'res://tests/ok_test.gd' } },
          ENGINE_CALL_TIMEOUT_MS * 3,
        );
        const blocks = asArray(get(response, 'result', 'content')).map((block) => String(get(block, 'text')));
        const answer = JSON.parse(blocks.find((one) => one.trimStart().startsWith('{')) ?? '{}') as unknown;
        assert.deepEqual(
          [get(answer, 'verdict'), startsNoted(marker, '--suites-in')],
          ['passed', 2],
          `the suites are run again after the engine's banner and a crash: ${blocks.join('\n')}`,
        );
      },
      {
        GODOT_PATH: crashingStandIn,
        GDH_REAL_ENGINE: engines.godotPath,
        GDH_CRASH_MARKER: marker,
        GDH_CRASH_WHEN: '--suites-in',
      },
    );
  } finally {
    sweep(project, slots, checkouts);
  }
}
