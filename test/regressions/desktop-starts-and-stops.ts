import assert from 'node:assert/strict';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { alive } from '../../src/alive.js';
import type { DesktopStart } from '../../src/desktop.js';
import {
  ensureHelperCompiled,
  HIDDEN_DESKTOP,
  helperAssembly,
  helperExit,
  helperFailure,
  helperStep,
  retireHelper,
  spawnOnDesktop,
} from '../../src/desktop.js';
import { HelpedChild, helperFor, ServedHelper } from '../../src/desktop-process.js';
import { untilStoppedEngineGone } from '../../src/server/test-run.js';
import type { SpawnOptions } from '../../src/spawn.js';
import { exitedWithin, killTheHelper, settledWithin } from '../support/regression/desktop-helper-fixtures.js';
import { answeredWithin, delay } from '../support/regression/waiting.js';
import { sweep } from '../support/sweep.js';

/** What [param start]'s helper prints, as far as it has: the stand-in's one line. */
function standInSaid(start: DesktopStart): () => string {
  let heard = '';
  start.child.stdout?.on('data', (chunk: Buffer) => {
    heard += chunk.toString();
  });
  return () => heard;
}

/**
 * One call starts a process on a desktop: its files in the scratch folder, the stop and exit files
 * where they are named, the desktop in the environment only when one is named, and a stop that goes
 * through the helper. A stand-in prints the desktop it is told of and waits.
 */
export async function testADesktopStartIsOneCall(): Promise<void> {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-one-call-'));
  const kept = join(root, 'kept');
  const scratch = join(root, 'scratch');
  mkdirSync(kept);
  mkdirSync(scratch);
  const running: DesktopStart[] = [];
  const pids: number[] = [];
  const piped: SpawnOptions = { stdio: ['ignore', 'pipe', 'pipe'] };
  const waiting = [
    '-e',
    "console.log(process.env['GDHARNESS_DESKTOP'] ?? 'none'); setInterval(() => undefined, 1000);",
  ];
  const noDesktop = { ...process.env };
  delete noDesktop['GDHARNESS_DESKTOP'];
  try {
    // Every platform: the files are named inside the scratch folder, the stop and exit files as
    // handed, and a helper that is not there is an error of the child.
    const missing = join(root, 'no-helper');
    const beside = spawnOnDesktop(
      {
        desktop: HIDDEN_DESKTOP,
        directory: root,
        scratch,
        stop: join(kept, 'stop-missing'),
        exit: join(kept, 'exit-missing'),
      },
      process.execPath,
      ['-e', ''],
      { stdio: 'ignore' },
      missing,
    );
    const failed = new Promise<Error>((settle) => {
      beside.child.once('error', settle);
    });
    for (const name of ['spec', 'pid', 'error', 'step'] as const) {
      assert.equal(beside.files[name], join(scratch, name), `${name} is named inside the scratch folder`);
    }
    assert.equal(beside.files.stop, join(kept, 'stop-missing'), 'the stop file is as handed');
    assert.equal(beside.files.exit, join(kept, 'exit-missing'), 'the exit file is as handed');
    assert.ok(existsSync(beside.files.spec), 'the spec is written');
    assert.equal(beside.pid(), undefined, 'a helper that never ran wrote no pid');
    assert.ok((await failed) instanceof Error, 'a helper that is not there ends the child in an error');

    if (process.platform !== 'win32') {
      console.log('desktop start regression: the helper is Windows-only');
      return;
    }
    assert.equal(await ensureHelperCompiled(), null, 'the helper is compiled');
    const begin = (
      how: Parameters<typeof spawnOnDesktop>[0],
      command: string,
      args: readonly string[],
      options: SpawnOptions = piped,
    ): DesktopStart => {
      const start = spawnOnDesktop(how, command, args, options);
      running.push(start);
      return start;
    };
    const named = async (start: DesktopStart): Promise<number> => {
      const pid = await answeredWithin(() => start.pid(), 60_000);
      assert.ok(pid !== undefined, `the helper should name the process: ${helperStep(start.files.step)}`);
      pids.push(pid);
      return pid;
    };

    // Stopped through the helper, with the scratch folder gone as a keeper's is once the pid is read.
    const first = begin(
      {
        desktop: HIDDEN_DESKTOP,
        directory: root,
        scratch,
        stop: join(kept, 'stop'),
        exit: join(kept, 'exit'),
      },
      process.execPath,
      waiting,
    );
    const firstSaid = standInSaid(first);
    const firstPid = await named(first);
    assert.notEqual(firstPid, first.child.pid, 'the pid is the process, not its helper');
    assert.ok(alive(firstPid), 'and it is running');
    assert.equal(
      await answeredWithin(() => (firstSaid().includes(HIDDEN_DESKTOP) ? true : undefined), 60_000),
      true,
      `the process is told its desktop: ${firstSaid()}`,
    );
    rmSync(scratch, { recursive: true, force: true });
    first.stop();
    assert.ok(await exitedWithin(first.child, 60_000), 'the stop file ends the helper');
    assert.equal(
      await answeredWithin(() => (alive(firstPid) ? undefined : true), 30_000),
      true,
      'and the process with it',
    );
    // 257 has the low byte of the code a stop leaves, 1, so only a code the helper wrote is whole.
    assert.equal(helperExit(first.files.exit, 257), 1, 'the exit file is in the folder that outlives it');
    mkdirSync(scratch);

    // A crash is told whole where an exit file is named and no stop file is.
    const crashed = begin(
      {
        desktop: HIDDEN_DESKTOP,
        directory: root,
        scratch,
        exit: join(kept, 'exit-crash'),
        endsWithHelper: true,
      },
      join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'cmd.exe'),
      ['/d', '/c', 'exit', '-1073741819'],
    );
    assert.equal(crashed.files.stop, '', 'no stop file is named for a start that handed none');
    assert.ok(await exitedWithin(crashed.child, 60_000), 'the crashing stand-in ends');
    assert.equal(helperExit(crashed.files.exit, 5), 0xc0000005, 'its whole code is read from the exit file');

    // Neither file: the helper's end ends the process.
    const bare = begin(
      { desktop: HIDDEN_DESKTOP, directory: root, scratch, endsWithHelper: true },
      process.execPath,
      waiting,
    );
    assert.equal(bare.files.stop, '', 'no stop file');
    assert.equal(bare.files.exit, '', 'and no exit file are named for a start that handed neither');
    const barePid = await named(bare);
    bare.stop();
    assert.ok(await exitedWithin(bare.child, 60_000), 'a stop with no file ends the helper');
    assert.equal(
      await answeredWithin(() => (alive(barePid) ? undefined : true), 30_000),
      true,
      'and the process goes with it',
    );

    // A start in a folder holding the last start's pid does not read it.
    assert.ok(existsSync(bare.files.pid), "the case needs the last start's pid file in place");
    const absent = begin(
      { desktop: HIDDEN_DESKTOP, directory: root, scratch, endsWithHelper: true },
      'gdharness-no-such-command.exe',
      [],
    );
    assert.ok(await exitedWithin(absent.child, 60_000), 'the helper of a command that is not there ends');
    assert.equal(absent.pid(), undefined, "it names no pid, not the last start's");
    assert.match(
      helperFailure(absent.files.error) ?? '',
      /gdharness-no-such-command/,
      'and says which command it could not start',
    );

    // A start that names the first start's stop path, whose file was written, is not ended by it.
    assert.ok(existsSync(first.files.stop), "the case needs the first start's stop file written");
    const third = begin(
      {
        desktop: HIDDEN_DESKTOP,
        directory: root,
        scratch,
        stop: first.files.stop,
        exit: join(kept, 'exit-third'),
      },
      process.execPath,
      waiting,
    );
    assert.equal(
      existsSync(first.files.stop),
      false,
      "the last start's stop file is gone once the start returns",
    );
    const thirdPid = await named(third);
    assert.ok(alive(thirdPid), 'so the new process is running');

    // Named no desktop, it is told of none.
    const plain = begin(
      { noActivate: true, directory: root, scratch, endsWithHelper: true },
      process.execPath,
      waiting,
      { ...piped, env: noDesktop },
    );
    const plainSaid = standInSaid(plain);
    await named(plain);
    assert.equal(
      await answeredWithin(() => (plainSaid().includes('none') ? true : undefined), 60_000),
      true,
      `a start that names no desktop prints none: ${plainSaid()}`,
    );

    for (const start of running) {
      start.stop();
      assert.ok(await exitedWithin(start.child, 60_000), 'every stand-in is ended with its helper');
    }
    for (const pid of pids) {
      assert.equal(
        await answeredWithin(() => (alive(pid) ? undefined : true), 30_000),
        true,
        `pid ${pid} is gone`,
      );
    }
  } finally {
    for (const start of running) {
      start.stop();
      start.child.kill();
    }
    for (const pid of pids) {
      if (alive(pid)) {
        process.kill(pid);
      }
    }
    sweep(root);
  }
}

/**
 * A helper whose program is not there tells only its error, never an exit. Its end still arrives,
 * so retiring it, and the wait of a start it failed, do not hang.
 */
export async function testAHelperThatNeverRanHasEnded(): Promise<void> {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-never-ran-'));
  const settled = async (what: Promise<void>): Promise<boolean> => {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<boolean>((settle) => {
      timer = setTimeout(() => {
        settle(false);
      }, 5000);
    });
    const done = await Promise.race([what.then(() => true), late]);
    clearTimeout(timer);
    return done;
  };
  try {
    const missing = join(root, 'no-helper');
    const helper = new ServedHelper(missing);
    const failed = new Promise<void>((settle) => {
      helper.process.once('error', () => {
        settle();
      });
    });
    assert.ok(await settled(failed), 'a helper that is not there fails to start');
    assert.ok(await settled(helper.ended), 'a helper that never ran has ended');

    const start = spawnOnDesktop(
      { directory: root, scratch: root },
      process.execPath,
      ['-e', ''],
      { stdio: 'ignore' },
      missing,
    );
    start.child.on('error', () => undefined);
    assert.ok(await settled(retireHelper()), 'retiring a helper that never ran returns');
  } finally {
    sweep(root);
  }
}

/**
 * A stand-in engine that holds the file named by its first argument open, as an engine holds its
 * log, then writes the file named by its second and runs until it is ended.
 */
function heldLogEngineScript(): string {
  return [
    "const fs = require('node:fs');",
    'const [log, ready] = process.argv.slice(1);',
    "fs.openSync(log, 'w');",
    "fs.writeFileSync(ready, '');",
    'setInterval(() => undefined, 1000);',
  ].join('\n');
}

/**
 * A stopped test run started through the desktop helper is waited on until its engine has gone,
 * and no longer. The run's process stands for the helper, which serves every start and outlives
 * this one, so a wait on its pid lasts the whole stop wait.
 */
export async function testAStoppedRunThroughTheHelperWaitsOnlyForItsEngine(): Promise<void> {
  if (process.platform !== 'win32') {
    return;
  }
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-stopped-helped-'));
  const log = join(root, 'godot.log');
  const ready = join(root, 'ready');
  let start: DesktopStart | undefined;
  try {
    assert.equal(await ensureHelperCompiled(), null, 'the helper is compiled');
    // As a headless test run is started on Windows, on the desktop in use.
    start = spawnOnDesktop(
      { directory: root, endsWithHelper: true, separateErrors: true, scratch: root },
      process.execPath,
      ['-e', heldLogEngineScript(), log, ready],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );
    const begun = start;
    const engine = await answeredWithin(() => begun.pid(), 60_000);
    assert.ok(engine !== undefined, `the helper names the engine: ${helperStep(begun.files.step)}`);
    assert.ok(await answeredWithin(() => existsSync(ready) || undefined, 60_000), 'the engine runs');
    // The run's pid is the engine's, read from the helper's file, as a test run's is.
    const run = { process: begun.child, pid: engine };
    begun.stop();
    const began = Date.now();
    await untilStoppedEngineGone(run);
    const waited = Date.now() - began;
    assert.equal(alive(engine), false, 'the engine has gone when the wait returns');
    assert.ok(begun.child.pid !== undefined && alive(begun.child.pid), 'and the helper still runs');
    assert.ok(waited < 5000, `the wait ends with the engine, not at the stop wait: ${String(waited)} ms`);
  } finally {
    start?.stop();
    sweep(root);
  }
}

/**
 * A stopped test run on the hidden desktop knows only the helper's pid. The wait still lasts until
 * the engine the helper reported has gone, since the engine holds its log until then, and the
 * removal of its user data directory after the wait would meet it.
 */
export async function testAStoppedRunOnTheHiddenDesktopWaitsForItsEngine(): Promise<void> {
  if (process.platform !== 'win32') {
    return;
  }
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-stopped-hidden-'));
  const kept = join(root, 'kept');
  const scratch = join(root, 'scratch');
  const user = join(root, 'user');
  mkdirSync(kept);
  mkdirSync(scratch);
  mkdirSync(user);
  const ready = join(root, 'ready');
  let start: DesktopStart | undefined;
  try {
    assert.equal(await ensureHelperCompiled(), null, 'the helper is compiled');
    start = spawnOnDesktop(
      {
        desktop: HIDDEN_DESKTOP,
        directory: root,
        scratch,
        stop: join(kept, 'stop'),
        exit: join(kept, 'exit'),
      },
      process.execPath,
      ['-e', heldLogEngineScript(), join(user, 'godot.log'), ready],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );
    const begun = start;
    const engine = await answeredWithin(() => begun.pid(), 60_000);
    assert.ok(engine !== undefined, `the helper names the engine: ${helperStep(begun.files.step)}`);
    assert.ok(await answeredWithin(() => existsSync(ready) || undefined, 60_000), 'the engine runs');
    // A run on the hidden desktop is given no other pid than its child's, which is the helper's.
    const run = { process: begun.child, pid: begun.child.pid ?? null };
    assert.notEqual(run.pid, engine, 'the pid the run holds is not the engine');
    begun.stop();
    const began = Date.now();
    await untilStoppedEngineGone(run);
    const waited = Date.now() - began;
    assert.equal(alive(engine), false, 'the engine has gone when the wait returns');
    assert.ok(waited < 5000, `the wait ends with the engine, not at the stop wait: ${String(waited)} ms`);
    rmSync(user, { recursive: true });
    assert.equal(existsSync(user), false, 'and its user data directory can be removed');
  } finally {
    start?.stop();
    sweep(root);
  }
}

/** A stand-in engine started through the helper in [param root], once the helper has said it runs. */
async function runningThroughTheHelper(
  root: string,
  name: string,
  hidden: boolean,
  assembly = helperAssembly(),
): Promise<{ start: DesktopStart; engine: number; helper: number }> {
  const scratch = join(root, name);
  mkdirSync(scratch);
  const how = hidden
    ? { desktop: HIDDEN_DESKTOP, stop: join(root, `${name}-stop`), exit: join(root, `${name}-exit`) }
    : { endsWithHelper: true, separateErrors: true, exit: join(root, `${name}-exit`) };
  const start = spawnOnDesktop(
    { ...how, directory: root, scratch },
    process.execPath,
    ['-e', 'setInterval(() => undefined, 1000)'],
    { stdio: ['ignore', 'pipe', 'pipe'] },
    assembly,
  );
  start.child.stdout?.resume();
  start.child.stderr?.resume();
  const engine = await answeredWithin(() => start.pid(), 60_000);
  assert.ok(engine !== undefined, `the helper names the engine: ${helperStep(start.files.step)}`);
  const helper = start.child.pid;
  assert.ok(helper !== undefined, 'the start names its helper');
  return { start, engine, helper };
}

/** How [param child] ended, or null when it has not within [param ms]. */
async function endWithin(child: DesktopStart['child'], ms: number): Promise<string | null> {
  if (!(await exitedWithin(child, ms))) {
    return null;
  }
  return `${String(child.exitCode)}/${String(child.signalCode)}`;
}

/**
 * A run on the hidden desktop whose helper died after it started the engine is still stopped by its
 * stop file, and ends as one its own helper stopped, with the engine's code 1.
 */
export async function testARunOnTheHiddenDesktopIsStoppedAfterItsHelperDied(): Promise<void> {
  if (process.platform !== 'win32') {
    return;
  }
  assert.equal(await ensureHelperCompiled(), null, 'the helper is compiled');
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-dead-helper-stop-'));
  let engine: number | undefined;
  try {
    const run = await runningThroughTheHelper(root, 'one', true);
    engine = run.engine;
    await killTheHelper(run.helper);
    await delay(500);
    assert.ok(alive(engine), 'the engine runs on after its helper died');
    run.start.stop();
    assert.equal(
      await endWithin(run.start.child, 5000),
      '1/null',
      'the stopped run ends within the stop wait',
    );
    assert.equal(alive(engine), false, 'and its engine has gone');
  } finally {
    if (engine !== undefined && alive(engine)) {
      process.kill(engine);
    }
    sweep(root);
  }
}

/**
 * A stop asked of a helper that dies before it acts on it still ends the run, through the stop file
 * on the hidden desktop and through the request on the desktop in use.
 */
export async function testAStopTheDeadHelperNeverActedOnStillEndsTheRun(): Promise<void> {
  if (process.platform !== 'win32') {
    return;
  }
  assert.equal(await ensureHelperCompiled(), null, 'the helper is compiled');
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-dead-helper-asked-'));
  const engines: number[] = [];
  try {
    const hidden = await runningThroughTheHelper(root, 'hidden', true);
    engines.push(hidden.engine);
    hidden.start.stop();
    await killTheHelper(hidden.helper);
    assert.equal(await endWithin(hidden.start.child, 5000), '1/null', 'the hidden run ends');
    assert.equal(alive(hidden.engine), false, 'and its engine has gone');

    const inUse = await runningThroughTheHelper(root, 'inuse', false);
    engines.push(inUse.engine);
    // In one turn, so the request reaches only a helper that is already being ended.
    process.kill(inUse.helper);
    inUse.start.stop();
    assert.equal(
      await endWithin(inUse.start.child, 5000),
      'null/SIGTERM',
      'the run on the desktop in use ends',
    );
    assert.equal(alive(inUse.engine), false, 'and its engine has gone');
  } finally {
    for (const engine of engines.filter((pid) => alive(pid))) {
      process.kill(engine);
    }
    sweep(root);
  }
}

/** The helper that takes over a dead one's run still starts and stops runs of its own. */
export async function testAStartAfterItsHelperDiedIsStillStopped(): Promise<void> {
  if (process.platform !== 'win32') {
    return;
  }
  assert.equal(await ensureHelperCompiled(), null, 'the helper is compiled');
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-dead-helper-next-'));
  const engines: number[] = [];
  try {
    const first = await runningThroughTheHelper(root, 'first', true);
    engines.push(first.engine);
    await killTheHelper(first.helper);
    // Until this process has heard the exit, which hands the first run to a new helper: a start
    // given to a helper that is dying fails.
    assert.ok(
      await answeredWithin(
        () => (helperFor(helperAssembly()).process.pid === first.helper ? undefined : true),
        30_000,
      ),
      'the dead helper is replaced',
    );
    const second = await runningThroughTheHelper(root, 'second', true);
    engines.push(second.engine);
    assert.notEqual(second.helper, first.helper, 'the second start has a new helper');
    second.start.stop();
    assert.equal(await endWithin(second.start.child, 5000), '1/null', 'the second run is stopped');
    assert.equal(alive(second.engine), false, 'and its engine has gone');
    first.start.stop();
    assert.equal(await endWithin(first.start.child, 5000), '1/null', 'the first run is stopped too');
    assert.equal(alive(first.engine), false, 'and its engine has gone');
  } finally {
    for (const engine of engines.filter((pid) => alive(pid))) {
      process.kill(engine);
    }
    sweep(root);
  }
}

/** On the desktop in use a run whose helper died is stopped by the helper that took it over. */
export async function testARunOnTheDesktopInUseIsStoppedAfterItsHelperDied(): Promise<void> {
  if (process.platform !== 'win32') {
    return;
  }
  assert.equal(await ensureHelperCompiled(), null, 'the helper is compiled');
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-dead-helper-inuse-'));
  let engine: number | undefined;
  try {
    const run = await runningThroughTheHelper(root, 'one', false);
    engine = run.engine;
    await killTheHelper(run.helper);
    await delay(500);
    assert.ok(alive(engine), 'the engine runs on after its helper died');
    run.start.stop();
    assert.equal(await endWithin(run.start.child, 5000), 'null/SIGTERM', 'the stopped run ends');
    assert.equal(alive(engine), false, 'and its engine has gone');
  } finally {
    if (engine !== undefined && alive(engine)) {
      process.kill(engine);
    }
    sweep(root);
  }
}

/**
 * A test run cut off by its limit after its helper died is stopped, waited on and settled as a
 * timed-out test run is, within the stop wait, and leaves no engine.
 */
export async function testATimedOutRunWhoseHelperDiedEndsWithinTheStopWait(): Promise<void> {
  if (process.platform !== 'win32') {
    return;
  }
  assert.equal(await ensureHelperCompiled(), null, 'the helper is compiled');
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-dead-helper-timed-'));
  let engine: number | undefined;
  try {
    const { start, engine: pid, helper } = await runningThroughTheHelper(root, 'one', true);
    engine = pid;
    await killTheHelper(helper);
    const child = start.child;
    const closed = [child.stdout, child.stderr].map(
      (stream) =>
        new Promise<void>((settle) => {
          stream?.once('close', settle);
        }),
    );
    const settled = Promise.all([exitedWithin(child, 60_000), ...closed]);
    // The run's limit, then what a timed-out test run does: stop, wait for the engine, settle.
    await delay(1000);
    const began = Date.now();
    start.stop();
    await untilStoppedEngineGone({ process: child, pid: child.pid ?? null });
    assert.ok(await settledWithin(settled, 3000), 'the run settles once its engine has gone');
    const took = Date.now() - began;
    assert.equal(alive(engine), false, 'no engine is left');
    assert.ok(took < 5000, `the stopped run ends well within the 10 s stop wait: ${String(took)} ms`);
  } finally {
    if (engine !== undefined && alive(engine)) {
      process.kill(engine);
    }
    sweep(root);
  }
}

/**
 * A run whose helper died where no helper can take it over is still stopped, by the engine's pid
 * the dead helper reported.
 */
export async function testARunNoHelperCanTakeOverIsStillStopped(): Promise<void> {
  if (process.platform !== 'win32') {
    return;
  }
  assert.equal(await ensureHelperCompiled(), null, 'the helper is compiled');
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-dead-helper-none-'));
  const engines: number[] = [];
  try {
    for (const hidden of [true, false]) {
      const name = hidden ? 'hidden' : 'inuse';
      const assembly = join(root, `${name}-helper.exe`);
      cpSync(helperAssembly(), assembly);
      const run = await runningThroughTheHelper(root, name, hidden, assembly);
      engines.push(run.engine);
      // A running program can be renamed but not removed, so the next helper of this path cannot start.
      renameSync(assembly, `${assembly}.gone`);
      await killTheHelper(run.helper);
      await delay(500);
      assert.ok(alive(run.engine), `the ${name} engine runs on with no helper`);
      run.start.stop();
      const ended = await endWithin(run.start.child, 5000);
      assert.equal(ended, hidden ? '1/null' : 'null/SIGTERM', `the ${name} run is stopped`);
      assert.equal(alive(run.engine), false, `and its ${name} engine has gone`);
    }
  } finally {
    for (const engine of engines.filter((pid) => alive(pid))) {
      process.kill(engine);
    }
    sweep(root);
  }
}

/**
 * Starts a stand-in in [param root], gives it a start time that is not its own, kills its helper,
 * stops the run as [param how] says and checks the stand-in is left running. [param adopted] says
 * whether a new helper can take the run over. The stand-in's pid is added to [param engines].
 */
async function stoppingAProcessThatOnlySharesThePid(
  root: string,
  adopted: boolean,
  how: 'stop' | 'kill',
  engines: number[],
): Promise<void> {
  const name = `${adopted ? 'adopted' : 'none'}-${how}`;
  const assembly = join(root, `${name}-helper.exe`);
  cpSync(helperAssembly(), assembly);
  const run = await runningThroughTheHelper(root, name, true, assembly);
  engines.push(run.engine);
  const child = run.start.child;
  assert.ok(child instanceof HelpedChild, 'the start is a helped child');
  child.made(run.engine, '1');
  if (!adopted) {
    // A running program can be renamed but not removed, so the next helper of this path cannot start.
    renameSync(assembly, `${assembly}.gone`);
  }
  // In one turn, so a kill reaches only a helper that is already being ended.
  process.kill(run.helper);
  if (how === 'stop') {
    run.start.stop();
  } else {
    child.kill();
  }
  assert.ok(await endWithin(child, 10_000), `the ${name} run ends`);
  // Several looks of the watch, and of an adopting helper's.
  await delay(1000);
  assert.ok(alive(run.engine), `the ${name} process is left running`);
}

/**
 * A process under a dead helper's engine pid that began at another time than the helper said is
 * not the engine, so a stop leaves it running: through the stop file and through a kill, whether
 * a new helper takes the run over or none can. The stand-in plays such a process by being given a
 * start time that is not its own.
 */
export async function testAProcessThatOnlySharesTheEnginesPidIsNeverEnded(): Promise<void> {
  if (process.platform !== 'win32') {
    return;
  }
  assert.equal(await ensureHelperCompiled(), null, 'the helper is compiled');
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-dead-helper-pid-'));
  const engines: number[] = [];
  try {
    for (const adopted of [true, false]) {
      for (const how of ['stop', 'kill'] as const) {
        await stoppingAProcessThatOnlySharesThePid(root, adopted, how, engines);
      }
    }
  } finally {
    for (const engine of engines.filter((pid) => alive(pid))) {
      process.kill(engine);
    }
    sweep(root);
  }
}

/**
 * A stop file whose path is longer than MAX_PATH still stops a run on the hidden desktop, by its
 * live helper and by one that took the run over from a dead one.
 */
export async function testAStopFileWithALongPathStillStopsTheRun(): Promise<void> {
  if (process.platform !== 'win32') {
    return;
  }
  assert.equal(await ensureHelperCompiled(), null, 'the helper is compiled');
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-long-stop-'));
  const engines: number[] = [];
  try {
    const deep = aLongFolder(root);
    for (const adopted of [false, true]) {
      const name = adopted ? 'adopted' : 'live';
      const scratch = join(deep, name);
      mkdirSync(scratch);
      const stop = join(deep, `${name}-stop`);
      const output = join(deep, `${name}-output`);
      const start = spawnOnDesktop(
        {
          desktop: HIDDEN_DESKTOP,
          stop,
          exit: join(deep, `${name}-exit`),
          directory: root,
          scratch,
          outputFile: output,
        },
        process.execPath,
        ['-e', 'console.log("up"); setInterval(() => undefined, 1000)'],
        { stdio: ['ignore', 'ignore', 'ignore'] },
      );
      const engine = await answeredWithin(() => start.pid(), 60_000);
      assert.ok(engine !== undefined, `the ${name} helper reads a long spec and names the engine`);
      engines.push(engine);
      if (adopted) {
        const helper = start.child.pid;
        assert.ok(helper !== undefined, 'the start names its helper');
        await killTheHelper(helper);
      }
      const said = (): true | undefined =>
        (existsSync(output) && readFileSync(output, 'utf8').startsWith('up')) || undefined;
      assert.ok(await answeredWithin(said, 30_000), `the ${name} engine's output reaches its file`);
      assert.ok(stop.length > 300, `the stop path is long: ${String(stop.length)} characters`);
      start.stop();
      assert.equal(await endWithin(start.child, 5000), '1/null', `the ${name} run is stopped`);
      assert.equal(alive(engine), false, `and its ${name} engine has gone`);
      if (!adopted) {
        assert.equal(
          readFileSync(join(deep, 'live-exit'), 'utf8'),
          '1',
          'the live helper writes the exit code',
        );
      }
    }
  } finally {
    for (const engine of engines.filter((pid) => alive(pid))) {
      process.kill(engine);
    }
    sweep(root);
  }
}

/** A folder under [param root] whose path is longer than MAX_PATH, made. */
function aLongFolder(root: string): string {
  let deep = root;
  while (deep.length < 300) {
    deep = join(deep, 'a-folder-name-that-makes-the-path-long');
  }
  mkdirSync(deep, { recursive: true });
  return deep;
}

/**
 * The helper writes a start's lane file, and the reason a start failed, at paths longer than
 * MAX_PATH.
 */
export async function testTheHelperWritesItsLaneAndErrorFilesThroughLongPaths(): Promise<void> {
  if (process.platform !== 'win32') {
    return;
  }
  assert.equal(await ensureHelperCompiled(), null, 'the helper is compiled');
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-long-files-'));
  let engine: number | undefined;
  try {
    const deep = aLongFolder(root);
    const lane = join(deep, 'lane.json');
    const laned = join(deep, 'laned');
    mkdirSync(laned);
    const start = spawnOnDesktop(
      { directory: root, endsWithHelper: true, scratch: laned, lane: { file: lane, number: 1 } },
      process.execPath,
      ['-e', 'setInterval(() => undefined, 1000)'],
      { stdio: ['ignore', 'ignore', 'ignore'] },
    );
    engine = await answeredWithin(() => start.pid(), 60_000);
    assert.ok(
      engine !== undefined,
      `the helper names the engine: ${String(helperFailure(start.files.error))}`,
    );
    assert.deepEqual(JSON.parse(readFileSync(lane, 'utf8')), { lane: 1, pid: engine }, 'the lane file');
    start.stop();
    assert.ok(await endWithin(start.child, 5000), 'the run is stopped');

    const failing = join(deep, 'failing');
    mkdirSync(failing);
    const failed = spawnOnDesktop(
      { directory: root, endsWithHelper: true, scratch: failing },
      join(root, 'no-such-program.exe'),
      [],
      { stdio: ['ignore', 'ignore', 'ignore'] },
    );
    failed.child.on('error', () => undefined);
    assert.equal(await endWithin(failed.child, 30_000), '1/null', 'the start fails');
    assert.match(
      helperFailure(failed.files.error) ?? '',
      /CreateProcessW/u,
      'and says why in its error file',
    );
  } finally {
    if (engine !== undefined && alive(engine)) {
      process.kill(engine);
    }
    sweep(root);
  }
}

/**
 * An exit file the helper cannot write leaves the run its engine's own code, as the helper's exit
 * says it.
 */
export async function testAnExitFileThatCannotBeWrittenStillLeavesTheEnginesCode(): Promise<void> {
  if (process.platform !== 'win32') {
    return;
  }
  assert.equal(await ensureHelperCompiled(), null, 'the helper is compiled');
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-unwritable-exit-'));
  try {
    const scratch = join(root, 'scratch');
    mkdirSync(scratch);
    const start = spawnOnDesktop(
      { directory: root, endsWithHelper: true, scratch, exit: join(root, 'missing', 'exit') },
      process.execPath,
      ['-e', 'process.exit(3)'],
      { stdio: ['ignore', 'ignore', 'ignore'] },
    );
    assert.equal(await endWithin(start.child, 30_000), '3/null', 'the run ends with the engine code');
  } finally {
    sweep(root);
  }
}
