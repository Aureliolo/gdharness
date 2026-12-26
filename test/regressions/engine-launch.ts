import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { availableParallelism, getPriority, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { alive, exitOf } from '../../src/alive.js';
import { ensureHelperCompiled, spawnOnDesktop, throughHelper } from '../../src/desktop.js';
import { watchedEngine } from '../../src/engine-launch.js';
import { howItEnded, runEngine } from '../../src/engine-run.js';
import { endingWithRunner, heldToCores } from '../../src/engine-spawn.js';
import { helperExit, helperStep } from '../../src/helper-files.js';
import { spawnHidden, spawnSyncHidden } from '../../src/spawn.js';
import { delay } from '../support/regression/waiting.js';
import { sweep } from '../support/sweep.js';

export async function testAnEngineIsHeldToTheProcessorsAsked(): Promise<void> {
  assert.deepEqual(heldToCores(3, 'godot', ['--headless'], 'linux'), {
    command: 'taskset',
    args: ['-c', '0-2', 'godot', '--headless'],
  });
  assert.deepEqual(heldToCores(3, 'godot', ['--headless'], 'darwin'), {
    command: 'godot',
    args: ['--headless'],
  });
  assert.deepEqual(heldToCores(null, 'godot', [], 'linux'), { command: 'godot', args: [] });
  if (process.platform === 'linux') {
    const held = heldToCores(1, 'grep', ['Cpus_allowed_list', '/proc/self/status']);
    const ran = spawnSyncHidden(held.command, held.args, { encoding: 'utf8' });
    assert.match(ran.stdout, /^Cpus_allowed_list:\s*0\s*$/m, `${ran.stdout}${ran.stderr}`);
    return;
  }
  if (process.platform !== 'win32') {
    console.log('processor hold regression: macOS cannot hold a process to some processors');
    return;
  }
  assert.equal(await ensureHelperCompiled(), null, 'the helper compiles');
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-cores-'));
  try {
    // Windows PowerShell started without a console exits before running its command.
    const affinityOf = async (affinity: bigint | undefined, name: string): Promise<string> => {
      const files = {
        spec: join(scratch, `${name}.spec`),
        pid: join(scratch, `${name}.pid`),
        error: join(scratch, `${name}.error`),
        stop: join(scratch, `${name}.stop`),
        step: join(scratch, `${name}.step`),
        exit: join(scratch, `${name}.exit`),
      };
      const ran = join(scratch, `${name}.ran`);
      const wrapper = throughHelper(
        { directory: scratch, ...(affinity === undefined ? {} : { affinity }) },
        process.execPath,
        ['-e', `require('node:fs').writeFileSync(${JSON.stringify(ran)}, ''); setTimeout(() => {}, 120000)`],
        files,
      );
      const helper = spawnHidden(wrapper.command, wrapper.args, { stdio: 'ignore' });
      const ended = new Promise<number | null>((settle) => {
        helper.once('exit', settle);
      });
      try {
        const until = Date.now() + 60_000;
        while (!existsSync(ran) && !existsSync(files.error) && Date.now() < until) {
          await delay(100);
        }
        const error = existsSync(files.error) ? readFileSync(files.error, 'utf8') : '';
        assert.ok(existsSync(ran), `the process it started runs: ${error}${helperStep(files.step)}`);
        const pid = Number(readFileSync(files.pid, 'utf8'));
        const asked = spawnSyncHidden(
          'powershell.exe',
          ['-NoProfile', '-NonInteractive', '-Command', `(Get-Process -Id ${pid}).ProcessorAffinity`],
          { encoding: 'utf8', timeout: 60_000 },
        );
        assert.equal(asked.status, 0, `${asked.stdout}${asked.stderr}`);
        return asked.stdout.trim();
      } finally {
        writeFileSync(files.stop, '');
        await ended;
      }
    };
    assert.equal(await affinityOf(1n, 'one'), '1', 'held to the first processor');
    assert.equal(await affinityOf(3n, 'two'), '3', 'held to the first two');
    const all = (1n << BigInt(Math.min(availableParallelism(), 64))) - 1n;
    assert.equal(
      await affinityOf(undefined, 'every'),
      all.toString(),
      'and to every processor when none is asked',
    );
  } finally {
    sweep(scratch);
  }
}

export async function testAnEngineEndsWithTheRunnerThatStartedIt(): Promise<void> {
  assert.deepEqual(endingWithRunner('godot', ['--headless'], 'linux', '/usr/bin/setpriv'), {
    command: '/usr/bin/setpriv',
    args: ['--pdeathsig', 'KILL', '--', 'godot', '--headless'],
  });
  assert.deepEqual(endingWithRunner('godot', [], 'linux', null), { command: 'godot', args: [] });
  assert.deepEqual(endingWithRunner('godot', [], 'darwin', '/usr/bin/setpriv'), {
    command: 'godot',
    args: [],
  });
  if (process.platform === 'darwin') {
    console.log('  skipped on macOS, where an engine outlives a runner that was killed');
    return;
  }
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-runner-gone-'));
  let engine = 0;
  try {
    const directory = join(scratch, 'engine-0');
    mkdirSync(directory);
    const pidFile = join(scratch, 'engine.pid');
    const own =
      "require('node:fs').writeFileSync(process.env.GDH_TEST_PID_FILE, String(process.pid)); setTimeout(() => {}, 120000)";
    const run = {
      module: pathToFileURL(resolve('src', 'engine-launch.ts')).href,
      launch: { godotPath: process.execPath, projectPath: scratch, deadlineSeconds: 120, cores: null },
      lock: join(scratch, '0.held'),
      args: ['-e', own],
      directory,
      log: join(directory, 'engine.log'),
    };
    const runner = spawnHidden(
      process.execPath,
      [
        '-e',
        [
          'const run = JSON.parse(process.env.GDH_TEST_RUN);',
          'const { watchedEngine } = await import(run.module);',
          'await watchedEngine({ ...run.launch, running: new Set() }, run.lock, run.args, run.directory, run.log, 60);',
        ].join('\n'),
      ],
      {
        stdio: 'ignore',
        env: { ...process.env, GDH_TEST_RUN: JSON.stringify(run), GDH_TEST_PID_FILE: pidFile },
      },
    );
    const started = Date.now() + 60_000;
    while (!existsSync(pidFile) && Date.now() < started) {
      await delay(100);
    }
    assert.ok(existsSync(pidFile), 'the runner starts its engine');
    await delay(200);
    engine = Number(readFileSync(pidFile, 'utf8'));
    assert.ok(alive(engine), `the engine ${String(engine)} runs while its runner does`);
    runner.kill('SIGKILL');
    await exitOf(runner);
    const gone = Date.now() + 15_000;
    while (alive(engine) && Date.now() < gone) {
      await delay(100);
    }
    assert.ok(!alive(engine), 'and is gone once the runner has been killed');
  } finally {
    if (engine > 0 && alive(engine)) {
      process.kill(engine, 'SIGKILL');
    }
    sweep(scratch);
  }
}

export async function testAnEngineCrashIsToldByItsWholeExitCode(): Promise<void> {
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-whole-exit-'));
  try {
    const written = join(scratch, 'written');
    writeFileSync(written, '3221225477');
    assert.equal(helperExit(written, 5), 0xc0000005, 'the low byte Bun tells is made whole');
    assert.equal(helperExit(written, 0xc0000005), 0xc0000005, 'the whole code Node tells stands');
    assert.equal(helperExit(written, 3), 3, 'a code with another low byte is not the one written');
    assert.equal(helperExit(written, null), null, 'nor is an end without a code');
    assert.equal(helperExit(join(scratch, 'none'), 5), 5, 'a code never written leaves the told one');
    writeFileSync(written, 'not a code');
    assert.equal(helperExit(written, 5), 5, 'and so does a file holding no code');
    if (process.platform !== 'win32') {
      console.log('whole exit code regression: the helper and the cut code are Windows-only');
      return;
    }
    const directory = join(scratch, 'engine');
    mkdirSync(directory);
    const launch = {
      godotPath: join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'cmd.exe'),
      projectPath: scratch,
      deadlineSeconds: 120,
      running: new Set<() => void>(),
      cores: null,
    };
    const end = await watchedEngine(
      launch,
      join(scratch, '1.held'),
      ['/d', '/c', 'exit', '-1073741819'],
      directory,
      join(directory, 'engine.log'),
      60,
    );
    assert.equal(end.ended, null, JSON.stringify(end));
    assert.equal(end.code, 0xc0000005, `the engine's whole code: ${JSON.stringify(end)}`);
  } finally {
    sweep(scratch);
  }
}

export async function testAnEngineRunsAtNormalPriority(): Promise<void> {
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-normal-priority-'));
  try {
    const own = [
      '-e',
      'setTimeout(() => { console.log("priority " + require("node:os").getPriority()); }, 500)',
    ];
    const below = `priority ${String(getPriority())}`;
    const ran = await runEngine(process.execPath, own);
    assert.equal(ran.failure, null, howItEnded(ran));
    const printed = ran.log
      .everything()
      .map((entry) => entry.text)
      .join('\n');
    assert.match(printed, new RegExp(`^${below}$`, 'm'), `a direct start: ${printed}`);

    if (process.platform === 'win32') {
      assert.equal(await ensureHelperCompiled(), null, 'the helper is compiled');
      const helped = spawnOnDesktop(
        { directory: scratch, endsWithHelper: true, separateErrors: true, scratch },
        process.execPath,
        own,
        { stdio: ['ignore', 'pipe', 'pipe'] },
      );
      let said = '';
      helped.child.stdout?.on('data', (chunk: Buffer) => {
        said += chunk.toString();
      });
      let timer: NodeJS.Timeout | undefined;
      await new Promise<void>((done) => {
        helped.child.once('exit', () => {
          done();
        });
        timer = setTimeout(done, 20_000);
      });
      clearTimeout(timer);
      assert.match(said, new RegExp(`^${below}$`, 'm'), `through the desktop helper: ${said}`);
    }

    const kept = join(scratch, 'keeper.txt');
    const launcher = join(scratch, 'keeper.mjs');
    const gameScript = [
      'setTimeout(() => {',
      `  require('node:fs').writeFileSync(${JSON.stringify(kept)}, 'priority ' + require('node:os').getPriority());`,
      '}, 500);',
      'setTimeout(() => {}, 3000);',
    ].join('\n');
    writeFileSync(
      launcher,
      [
        `import { launchOutsideTheTree } from ${JSON.stringify(pathToFileURL(resolve('build', 'outside.js')).href)};`,
        `await launchOutsideTheTree(${JSON.stringify({ command: process.execPath, args: ['-e', gameScript] })}, process.execPath, ${JSON.stringify(resolve('build', 'keeper.js'))});`,
      ].join('\n'),
    );
    const launched = spawnSyncHidden(process.execPath, [launcher], { encoding: 'utf8', timeout: 90_000 });
    for (let waited = 0; waited < 30_000 && !existsSync(kept); waited += 200) {
      await delay(200);
    }
    assert.ok(existsSync(kept), `the keeper's game ran: ${launched.stdout} ${launched.stderr}`);
    assert.match(readFileSync(kept, 'utf8'), new RegExp(`^${below}$`), "a keeper's game");

    const directory = join(scratch, 'engine');
    mkdirSync(directory);
    const log = join(directory, 'engine.log');
    const launch = {
      godotPath: process.execPath,
      projectPath: scratch,
      deadlineSeconds: 120,
      running: new Set<() => void>(),
      cores: null,
    };
    const end = await watchedEngine(launch, join(scratch, '1.held'), own, directory, log, 60);
    assert.equal(end.ended, null, JSON.stringify(end));
    assert.match(readFileSync(log, 'utf8'), new RegExp(`^${below}$`, 'm'), readFileSync(log, 'utf8'));
  } finally {
    sweep(scratch);
  }
}
