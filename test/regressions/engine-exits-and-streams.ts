import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { exitOf } from '../../src/alive.js';
import { watchedEngine } from '../../src/engine-launch.js';
import { howItEnded, runEngine } from '../../src/engine-run.js';
import { spawnHidden } from '../../src/spawn.js';
import { holdExit, prepareWholeExits } from '../../src/whole-exit.js';
import { HIDDEN_SPAWN_PRELUDE } from '../support/hidden-spawn.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { delay } from '../support/regression/waiting.js';
import { sweep } from '../support/sweep.js';

export async function testAnExitAlreadyToldIsStillSeen(): Promise<void> {
  const child = spawnHidden(process.execPath, ['-e', 'process.exit(4)'], { stdio: 'ignore' });
  const running = exitOf(child);
  await new Promise<void>((told) => {
    child.once('exit', () => {
      told();
    });
  });
  const late = await Promise.race([exitOf(child), delay(5_000).then(() => 'not told')]);
  assert.deepEqual(late, { code: 4, signal: null }, 'asked after the exit, the end is given');
  assert.deepEqual(await running, { code: 4, signal: null }, 'as it is when asked before it');
}

export async function testAnEngineStartedDirectlyIsToldByItsWholeExitCode(): Promise<void> {
  await prepareWholeExits();
  if (process.platform !== 'win32') {
    const child = spawnHidden(process.execPath, ['-e', 'process.exit(4)'], { stdio: 'ignore' });
    const whole = holdExit(child.pid);
    assert.equal(whole((await exitOf(child)).code), 4, 'elsewhere the code told stands');
    return;
  }
  const cmd = join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'cmd.exe');
  const crashing = ['/d', '/c', 'exit', '-1073741819'];
  const child = spawnHidden(cmd, crashing, { stdio: ['ignore', 'pipe', 'pipe'] });
  const whole = holdExit(child.pid);
  const told = (await exitOf(child)).code;
  assert.equal(whole(told), 0xc0000005, `a direct start's whole code, told ${String(told)}`);
  assert.equal(whole(told), told, 'and asked again, the code told, since the handle is gone');
  const ran = await runEngine(cmd, crashing);
  assert.equal(ran.failure, null, howItEnded(ran));
  assert.equal(ran.exitCode, 0xc0000005, howItEnded(ran));
  assert.match(howItEnded(ran), /0xC0000005, a crash on an access violation/);
}

export async function testAnEngineWritesItsLogThroughAPipeOnWindows(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('engine stream regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-engine-stream-'));
  try {
    writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
    writeFileSync(
      join(project, 'speak.gd'),
      [
        'extends SceneTree',
        '',
        '',
        'func _init() -> void:',
        '\tvar names := {OS.STD_HANDLE_PIPE: "a pipe", OS.STD_HANDLE_FILE: "a file"}',
        '\tprint("stdout is %s" % names.get(OS.get_stdout_type(), "neither"))',
        '\tprint("held %s" % OS.get_environment("GODOT_ENGINE_HELD"))',
        '\tfor i in 3:',
        '\t\tprint("out %d" % i)',
        '\t\tprinterr("err %d" % i)',
        '\tprint("the last line")',
        '\tquit()',
        '',
      ].join('\n'),
    );
    const directory = join(project, 'engine');
    mkdirSync(directory);
    const log = join(directory, 'engine.log');
    const launch = {
      godotPath,
      projectPath: project,
      deadlineSeconds: 120,
      running: new Set<() => void>(),
      cores: null,
    };
    const lock = join(project, '3.held');
    const end = await watchedEngine(
      launch,
      lock,
      ['--headless', '--path', project, '-s', 'res://speak.gd'],
      directory,
      log,
      60,
    );
    const logged = readFileSync(log, 'utf8');
    assert.equal(end.ended, null, logged);
    assert.equal(end.code, 0, logged);
    const said = logged
      .split(/\r?\n/)
      .filter((line) => /^(stdout is|held |out \d|err \d|the last line)/.test(line));
    assert.deepEqual(
      said,
      [
        `stdout is ${process.platform === 'win32' ? 'a pipe' : 'a file'}`,
        `held ${lock}`,
        'out 0',
        'err 0',
        'out 1',
        'err 1',
        'out 2',
        'err 2',
        'the last line',
      ],
      logged,
    );
    if (process.platform !== 'win32') {
      return;
    }
    // Godot's create_process hands a child none of its handles, so the detached child inherits the pipe and holds it open past the drain.
    const linger = [
      HIDDEN_SPAWN_PRELUDE,
      "const child = spawnHidden(process.execPath, ['-e', 'setTimeout(() => { console.log(\"the late line\"); setTimeout(() => {}, 30000); }, 1500)'],",
      "  { stdio: ['ignore', 'inherit', 'inherit'], detached: true });",
      "console.log('lingering ' + child.pid);",
      'child.unref();',
    ].join('\n');
    const held = join(project, 'held');
    mkdirSync(held);
    const began = Date.now();
    const heldEnd = await watchedEngine(
      { ...launch, godotPath: process.execPath },
      lock,
      ['-e', linger],
      held,
      join(held, 'engine.log'),
      60,
    );
    const seconds = (Date.now() - began) / 1000;
    const heldText = readFileSync(join(held, 'engine.log'), 'utf8');
    const lingering = Number(/^lingering (\d+)/m.exec(heldText)?.[1]);
    try {
      process.kill(lingering);
    } catch {
      // Gone already
    }
    assert.equal(heldEnd.code, 0, heldText);
    assert.match(heldText, /^the late line$/m, 'what arrives after the exit is still copied');
    assert.ok(
      seconds < 20,
      `and the run is not held until the child lets go: ${String(seconds)} s\n${heldText}`,
    );
  } finally {
    sweep(project);
  }
}
