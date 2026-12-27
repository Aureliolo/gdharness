import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { alive } from '../../src/alive.js';
import {
  type DesktopStart,
  ensureHelperCompiled,
  HIDDEN_DESKTOP,
  helperAssembly,
  spawnOnDesktop,
} from '../../src/desktop.js';
import { HelpedChild, helperFor, retireHelper, ServedHelper } from '../../src/desktop-process.js';
import { helperExit, helperFailure, helperStep } from '../../src/helper-files.js';
import { untilStoppedEngineGone } from '../../src/server/test-engine.js';
import type { SpawnOptions } from '../../src/spawn.js';
import {
  exitedWithin,
  killTheHelper,
  letGoOfOwedJobs,
  settledWithin,
} from '../support/regression/desktop-helper-fixtures.js';
import { answeredWithin, delay } from '../support/regression/waiting.js';
import { sweep } from '../support/sweep.js';

function standInSaid(start: DesktopStart): () => string {
  let heard = '';
  start.child.stdout?.on('data', (chunk: Buffer) => {
    heard += chunk.toString();
  });
  return () => heard;
}

function assertHoldsNo(scratch: string, secret: string): void {
  const spec = readFileSync(join(scratch, 'spec'), 'utf8');
  const fields = spec.split('\n').map((field) => Buffer.from(field, 'base64').toString('utf8'));
  assert.ok(
    fields.some((field) => field.includes(process.execPath)),
    'the spec names the command',
  );
  for (const name of readdirSync(scratch)) {
    assert.ok(!readFileSync(join(scratch, name), 'utf8').includes(secret), `${name} holds no environment`);
  }
  assert.ok(!fields.some((field) => field.includes(secret)), 'the spec holds no environment, encoded or not');
}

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
    "console.log(process.env['GDHARNESS_DESKTOP'] ?? 'none', process.env['GDHARNESS_TEST_SECRET'] ?? 'none'); setInterval(() => undefined, 1000);",
  ];
  const noDesktop = { ...process.env };
  delete noDesktop['GDHARNESS_DESKTOP'];
  const secret = `kept-off-disk-${randomUUID()}`;
  const withSecret = { ...process.env, GDHARNESS_TEST_SECRET: secret };
  try {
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
      { stdio: 'ignore', env: withSecret },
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
    assertHoldsNo(scratch, secret);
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
      { ...piped, env: withSecret },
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
    assert.ok(firstSaid().includes(secret), 'and gets the environment it was started with');
    assertHoldsNo(scratch, secret);
    rmSync(scratch, { recursive: true, force: true });
    first.stop();
    assert.ok(await exitedWithin(first.child, 60_000), 'the stop file ends the helper');
    assert.equal(
      await answeredWithin(() => (alive(firstPid) ? undefined : true), 30_000),
      true,
      'and the process with it',
    );
    assert.equal(helperExit(first.files.exit, 257), 1, 'the exit file is in the folder that outlives it');
    mkdirSync(scratch);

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

function heldLogEngineScript(): string {
  return [
    "const fs = require('node:fs');",
    'const [log, ready] = process.argv.slice(1);',
    "fs.openSync(log, 'w');",
    "fs.writeFileSync(ready, '');",
    'setInterval(() => undefined, 1000);',
  ].join('\n');
}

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

async function endWithin(child: DesktopStart['child'], ms: number): Promise<string | null> {
  if (!(await exitedWithin(child, ms))) {
    return null;
  }
  return `${String(child.exitCode)}/${String(child.signalCode)}`;
}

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
    await letGoOfOwedJobs(engines);
    sweep(root);
  }
}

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
    await letGoOfOwedJobs(engines);
    sweep(root);
  }
}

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
    await letGoOfOwedJobs(engines);
    sweep(root);
  }
}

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
  process.kill(run.helper);
  if (how === 'stop') {
    run.start.stop();
  } else {
    child.kill();
  }
  assert.ok(await endWithin(child, 10_000), `the ${name} run ends`);
  await delay(1000);
  assert.ok(alive(run.engine), `the ${name} process is left running`);
}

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
    await letGoOfOwedJobs(engines);
    sweep(root);
  }
}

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
    await letGoOfOwedJobs(engines);
    sweep(root);
  }
}

function aLongFolder(root: string): string {
  let deep = root;
  while (deep.length < 300) {
    deep = join(deep, 'a-folder-name-that-makes-the-path-long');
  }
  mkdirSync(deep, { recursive: true });
  return deep;
}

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
