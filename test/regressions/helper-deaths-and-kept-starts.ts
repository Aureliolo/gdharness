import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { alive } from '../../src/alive.js';
import { CompiledHelper } from '../../src/compiled-helper.js';
import {
  engineJobName,
  ensureHelperCompiled,
  HELPER_SOURCE,
  helperFailure,
  helperPid as pidTheHelperWrote,
  retireHelper,
  spawnOnDesktop,
} from '../../src/desktop.js';
import type { ChildProcess } from '../../src/spawn.js';
import { spawnHidden, spawnSyncHidden } from '../../src/spawn.js';
import { get } from '../support/json.js';
import {
  collectedStart,
  exitedWithin,
  lineThenExit,
  settledWithin,
} from '../support/regression/desktop-helper-fixtures.js';
import { answeredWithin, delay } from '../support/regression/waiting.js';
import { sweep } from '../support/sweep.js';

/**
 * Starts made at once from several callers go to one helper and none waits on another's engine: a
 * run's engines, a boot check and a played game start together while one engine runs for good. Each
 * keeps its own lines and its own exit code.
 */
export async function testStartsMadeAtOnceWaitOnNoOthersEngine(): Promise<void> {
  if (process.platform !== 'win32') {
    return;
  }
  assert.equal(await ensureHelperCompiled(), null, 'the helper compiles');
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-starts-at-once-'));
  const running = collectedStart(root, 'long', process.execPath, lineThenExit(0, 600_000, 1), {
    desktop: true,
  });
  try {
    const others = [1, 2, 3, 4, 5].map((index) =>
      collectedStart(root, `start-${String(index)}`, process.execPath, lineThenExit(index, 0, 10 + index), {
        desktop: index % 2 === 0,
      }),
    );
    for (const [at, other] of others.entries()) {
      const index = at + 1;
      assert.ok(await exitedWithin(other.start.child, 60_000), `start ${String(index)} ends`);
      assert.equal(other.start.child.exitCode, 10 + index, `start ${String(index)} has its own exit code`);
      assert.equal(running.start.child.exitCode, null, 'while the long engine still runs');
      // The output comes down a pipe of its own, which can end after the exit is told.
      assert.ok(await settledWithin(other.outputEnded, 60_000), `start ${String(index)}'s output ends`);
      assert.equal(
        other.text().trim(),
        `engine ${String(index)}`,
        `start ${String(index)} has its own lines`,
      );
    }
    const helpers = new Set([running, ...others].map((one) => one.start.child.pid));
    assert.equal(helpers.size, 1, 'and one helper served them all');
  } finally {
    running.start.stop();
    await exitedWithin(running.start.child, 60_000);
    sweep(root);
  }
}

/**
 * A helper that is killed after it made an engine and handed this process a copy of its job, but
 * before it answered, fails that start with a reason. The engine is ended and the copy closed, as the
 * job would have ended it with the helper, so the start's close follows its exit. The engines it had
 * answered run on with their jobs and their ends reported. The next start gets a new helper.
 */
export async function testAHelperKilledMidRequestFailsThatStartAndTheNextGetsANewOne(): Promise<void> {
  if (process.platform !== 'win32') {
    return;
  }
  const { openJob } = await import('../support/job-objects.js');
  const { holdFile } = await import('../support/held-file.js');
  const { pidsWithCommandLine } = await import('../support/windows.js');
  assert.equal(await ensureHelperCompiled(), null, 'the helper compiles');
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-helper-killed-'));
  let engine: number | undefined;
  let made: number | undefined;
  let letGo: (() => void) | undefined;
  try {
    const running = collectedStart(root, 'running', process.execPath, lineThenExit(0, 600_000, 1));
    engine = await answeredWithin(() => pidTheHelperWrote(running.start.files.pid), 60_000);
    assert.ok(engine !== undefined, 'the first engine runs');
    const helper = running.start.child.pid;
    assert.ok(helper !== undefined && alive(helper), 'its helper runs');
    // The helper writes the lane file after the copy of the job and before its answer. Held, that
    // write waits, which keeps the helper in that gap until it is killed.
    const lane = join(root, 'lane.json');
    letGo = holdFile(`${lane}.tmp`);
    const scratch = join(root, 'in-flight');
    mkdirSync(scratch);
    const marker = `gdharness-in-flight-${String(process.pid)}`;
    const inFlight = spawnOnDesktop(
      {
        directory: root,
        endsWithHelper: true,
        scratch,
        exit: join(scratch, 'exit'),
        lane: { file: lane, number: 1 },
      },
      process.execPath,
      ['-e', `setTimeout(() => {}, 600000) // ${marker}`],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );
    inFlight.child.stdout?.resume();
    const events: string[] = [];
    const closed = new Promise<void>((settle) => {
      inFlight.child.on('close', (code: number | null) => {
        events.push(`close ${String(code)}`);
        settle();
      });
    });
    inFlight.child.on('exit', (code: number | null) => {
      events.push(`exit ${String(code)}`);
    });
    for (let waited = 0; made === undefined && waited < 60_000; waited += 250) {
      made = (await pidsWithCommandLine('bun', marker))[0];
      if (made === undefined) {
        await delay(250);
      }
    }
    assert.ok(made !== undefined, 'the helper made the engine in flight');
    const pid = made;
    const jobNamed = (): boolean => {
      const job = openJob(engineJobName(pid));
      job?.close();
      return job !== null;
    };
    assert.equal(await answeredWithin(() => (jobNamed() ? true : undefined), 60_000), true, 'and its job');
    // The copy follows the job at once, and the held write after it never returns.
    await delay(500);
    assert.equal(inFlight.child.exitCode, null, 'and has not answered');
    process.kill(helper);
    letGo();
    assert.ok(await exitedWithin(inFlight.child, 60_000), 'the start in flight ends');
    assert.equal(inFlight.child.exitCode, 1, 'as a start that failed');
    assert.match(
      helperFailure(inFlight.files.error) ?? '',
      /desktop helper ended/u,
      "with the helper's end as its reason",
    );
    assert.ok(await settledWithin(closed, 60_000), 'and closes');
    assert.deepEqual(events, ['exit 1', 'close 1'], 'once each, the exit first');
    assert.equal(
      await answeredWithin(() => (alive(pid) ? undefined : true), 10_000),
      true,
      'its engine is ended',
    );
    assert.equal(
      await answeredWithin(() => (jobNamed() ? undefined : true), 10_000),
      true,
      'and no copy of its job is left holding its name',
    );
    assert.ok(alive(engine), 'the engine that was running runs on');
    const job = openJob(engineJobName(engine));
    assert.ok(job !== null, 'and its job is there');
    assert.ok(job.holds(engine), 'holding it');
    job.close();
    const next = collectedStart(root, 'next', process.execPath, lineThenExit(2, 0, 7));
    assert.ok(await exitedWithin(next.start.child, 60_000), 'the next start ends');
    assert.equal(next.start.child.exitCode, 7, 'with its own code');
    assert.notEqual(next.start.child.pid, helper, 'through a new helper');
    process.kill(engine);
    assert.ok(
      await exitedWithin(running.start.child, 60_000),
      "and the first engine's end is still reported",
    );
  } finally {
    letGo?.();
    for (const pid of [engine, made]) {
      if (pid !== undefined && alive(pid)) {
        process.kill(pid);
      }
    }
    sweep(root);
  }
}

/**
 * A helper killed after it made an engine and before it said so leaves no engine behind, for a start
 * that ends with its starter and for a kept one. This copy of the helper stops for good at that
 * point. The start fails with the helper's end as its reason and closes.
 */
export async function testAHelperKilledBeforeItSaysItMadeTheEngineLeavesNone(): Promise<void> {
  if (process.platform !== 'win32') {
    return;
  }
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-unsaid-'));
  const stopped = HELPER_SOURCE.replace('Reply("made "', 'Thread.Sleep(Timeout.Infinite); Reply("made "');
  assert.notEqual(
    stopped,
    HELPER_SOURCE,
    'the helper says it made the engine in the place this test reaches',
  );
  const copy = new CompiledHelper('unsaid helper', 'gdharness-unsaid', stopped, { program: true });
  const engines: number[] = [];
  try {
    assert.equal(await copy.ensure(root), null, 'the copy compiles');
    for (const endsWithHelper of [true, false]) {
      await helperKilledBeforeItSaysItMadeTheEngine(root, copy.assembly(root), endsWithHelper, engines);
      await retireHelper();
    }
  } finally {
    for (const engine of engines) {
      if (alive(engine)) {
        process.kill(engine);
      }
    }
    sweep(root);
  }
}

/**
 * One start through [param assembly], a helper that stops after it made the engine, whose pid goes
 * into [param engines]. The helper is killed there, and the start and its engine checked.
 */
async function helperKilledBeforeItSaysItMadeTheEngine(
  root: string,
  assembly: string,
  endsWithHelper: boolean,
  engines: number[],
): Promise<void> {
  const { pidsWithCommandLine } = await import('../support/windows.js');
  const label = endsWithHelper ? 'ending with its starter' : 'kept';
  const scratch = join(root, label);
  mkdirSync(scratch);
  const marker = `gdharness-unsaid-${String(process.pid)}-${String(endsWithHelper)}`;
  const start = spawnOnDesktop(
    { directory: root, endsWithHelper, scratch, exit: join(scratch, 'exit') },
    process.execPath,
    ['-e', `setTimeout(() => {}, 600000) // ${marker}`],
    { stdio: ['ignore', 'pipe', 'pipe'] },
    assembly,
  );
  start.child.stdout?.resume();
  const closed = new Promise<void>((settle) => {
    start.child.on('close', () => {
      settle();
    });
  });
  let engine: number | undefined;
  for (let waited = 0; engine === undefined && waited < 60_000; waited += 250) {
    engine = (await pidsWithCommandLine('bun', marker))[0];
    if (engine === undefined) {
      await delay(250);
    }
  }
  assert.ok(engine !== undefined, `${label}: the helper made the engine`);
  const made = engine;
  engines.push(made);
  const helper = start.child.pid;
  assert.ok(helper !== undefined && alive(helper), `${label}: its helper runs`);
  process.kill(helper);
  assert.ok(await exitedWithin(start.child, 60_000), `${label}: the start ends`);
  assert.equal(start.child.exitCode, 1, `${label}: as a start that failed`);
  assert.match(
    helperFailure(start.files.error) ?? '',
    /desktop helper ended/u,
    `${label}: with the helper's end as its reason`,
  );
  assert.equal(
    await answeredWithin(() => (alive(made) ? undefined : true), 10_000),
    true,
    `${label}: its engine is ended`,
  );
  assert.ok(await settledWithin(closed, 60_000), `${label}: and the start closes`);
}

/**
 * A process that started engines and is killed takes its helper with it, and with the helper every
 * engine that was to end with it. An engine kept past its starter runs on. No scratch folder of
 * the helper's is left.
 */
export async function testAKilledStarterTakesItsHelperAndItsEnginesButNotAKeptOne(): Promise<void> {
  if (process.platform !== 'win32') {
    return;
  }
  assert.equal(await ensureHelperCompiled(), null, 'the helper compiles');
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-owner-killed-'));
  const own = join(root, 'temp');
  mkdirSync(own);
  const owner = spawnHidden(
    process.execPath,
    [join(process.cwd(), 'test', 'support', 'helper-owner.ts'), root],
    {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, TEMP: own, TMP: own },
    },
  );
  let said = '';
  owner.stdout.on('data', (chunk: Buffer) => {
    said += chunk.toString();
  });
  try {
    const line = await answeredWithin(() => said.split('\n').find((one) => one.startsWith('{')), 120_000);
    assert.ok(line !== undefined, `the owner started its engines: ${said}`);
    const pids: unknown = JSON.parse(line);
    const [helper, engine] = [Number(get(pids, 'helper')), Number(get(pids, 'engine'))];
    assert.ok(alive(helper) && alive(engine), 'both run');
    owner.kill();
    assert.ok(await answeredWithin(() => (alive(helper) ? undefined : true), 30_000), 'the helper ends');
    assert.ok(await answeredWithin(() => (alive(engine) ? undefined : true), 30_000), 'and its engine');
    assert.deepEqual(
      readdirSync(own).filter((name) => name.startsWith('gdharness-desktop-') && !name.endsWith('.exe')),
      [],
      'no scratch folder is left',
    );
  } finally {
    owner.kill();
    sweep(root);
  }
}

/**
 * A start's piped output that nobody reads still closes once the engine has ended, as a child
 * process's does, with and without output.
 */
export async function testAnUnreadOutputStreamStillCloses(): Promise<void> {
  if (process.platform !== 'win32') {
    return;
  }
  assert.equal(await ensureHelperCompiled(), null, 'the helper compiles');
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-unread-'));
  try {
    for (const [name, script] of [
      ['silent', 'process.exit(3)'],
      ['chatty', "console.log('x'.repeat(2000)); process.exit(3)"],
    ] as const) {
      const scratch = join(root, name);
      mkdirSync(scratch);
      const start = spawnOnDesktop(
        { directory: root, scratch, endsWithHelper: true, exit: join(scratch, 'exit') },
        process.execPath,
        ['-e', script],
        { stdio: ['ignore', 'pipe', 'pipe'] },
      );
      const closed = await Promise.race([
        new Promise<number | null>((settle) => {
          start.child.once('close', (code: number | null) => {
            settle(code);
          });
        }),
        delay(30_000).then(() => 'no close in 30 s'),
      ]);
      assert.equal(closed, 3, `${name}: an unread start closes with its code`);
    }
  } finally {
    sweep(root);
  }
}

/**
 * An engine that outlives its helper, when no helper can be run any more, still ends its start once
 * the engine ends, and does not use the processor meanwhile. The program is moved away, which Node
 * reports as an event after the start of a new helper, and denied to run, which it reports at once.
 */
export function testAnEngineOutlivingAHelperThatCannotBeRunStillEndsItsStart(): void {
  if (process.platform !== 'win32') {
    return;
  }
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-helper-lost-'));
  try {
    for (const [runtimeName, interpreter, how] of [
      ['Node', 'node', 'move'],
      ['Node', 'node', 'acl'],
      ['Bun', process.execPath, 'acl'],
    ] as const) {
      const own = join(root, `${runtimeName}-${how}`);
      mkdirSync(own);
      const ran = spawnSyncHidden(
        interpreter,
        [join(process.cwd(), 'test', 'support', 'helper-lost-owner.ts'), own, how],
        { encoding: 'utf8', timeout: 240_000, env: { ...process.env, TEMP: own, TMP: own } },
      );
      const said: unknown = JSON.parse(ran.stdout.trim().split('\n').pop() ?? 'null');
      const label = `${runtimeName}, ${how}: ${ran.stdout}${ran.stderr}`;
      const end = get(said, 'end');
      assert.ok(typeof end === 'object', `the start ends: ${label}`);
      assert.ok(get(end, 'code') === 4 || get(end, 'signal') === 'SIGKILL', `by the engine's end: ${label}`);
      assert.ok(Number(get(said, 'cpuMs')) < 6000, `without pinning the processor: ${label}`);
    }
  } finally {
    sweep(root);
  }
}

/**
 * A start in flight when its starter is killed leaves no engine behind. This copy of the helper
 * waits after it has made the engine, before the engine is in its job, which is the moment the
 * starter is killed, so the engine would otherwise stay suspended and in no job.
 */
export async function testAStartInFlightWhenItsStarterIsKilledLeavesNoEngine(): Promise<void> {
  if (process.platform !== 'win32') {
    return;
  }
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-inflight-'));
  const slowed = HELPER_SOURCE.replace(
    'Create(commandLine, ref creation, directory, environment, io, birth, ref extended, out started);',
    'Create(commandLine, ref creation, directory, environment, io, birth, ref extended, out started); Thread.Sleep(3000);',
  );
  assert.notEqual(slowed, HELPER_SOURCE, 'the helper makes its engine in the place this test reaches');
  const copy = new CompiledHelper('in-flight helper', 'gdharness-inflight', slowed, { program: true });
  const marker = `gdharness-inflight-${String(process.pid)}`;
  const strays = (): string => {
    const read = spawnSyncHidden(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `@(Get-CimInstance Win32_Process -Filter "Name='node.exe' or Name='bun.exe'" | Where-Object { $_.CommandLine -like '*setTimeout(() => undefined, 600000)*${marker}*' -and $_.ProcessId -ne $PID }).Count`,
      ],
      { encoding: 'utf8', timeout: 120_000 },
    );
    return read.stdout.trim();
  };
  let owner: ChildProcess | undefined;
  try {
    assert.equal(await copy.ensure(root), null, 'the copy compiles');
    const started = spawnHidden(
      process.execPath,
      [join(process.cwd(), 'test', 'support', 'inflight-owner.ts'), root, copy.assembly(root), marker],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );
    owner = started;
    let said = '';
    started.stdout.on('data', (chunk: Buffer) => {
      said += chunk.toString();
    });
    assert.ok(
      await answeredWithin(() => (said.includes('begun') ? true : undefined), 60_000),
      'a start begins',
    );
    await delay(1200);
    assert.equal(strays(), '1', 'the engine is made and waits for its job');
    started.kill();
    assert.ok(
      await answeredWithin(() => (strays() === '0' ? true : undefined), 30_000),
      `no engine is left once the starter has gone: ${strays()}`,
    );
  } finally {
    owner?.kill();
    sweep(root);
  }
}

/**
 * An engine's whole exit code and its end are reported while the helper serves other starts: an
 * access violation's code, 0xC0000005, ends one start as others run and begin.
 */
export async function testAnEnginesWholeExitIsToldWhileTheHelperServesOthers(): Promise<void> {
  if (process.platform !== 'win32') {
    return;
  }
  assert.equal(await ensureHelperCompiled(), null, 'the helper compiles');
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-exit-while-serving-'));
  const busy = collectedStart(root, 'busy', process.execPath, lineThenExit(0, 600_000, 1));
  try {
    const crashed = collectedStart(root, 'crashed', 'cmd.exe', ['/c', 'exit', '/b', '3221225477']);
    const later = collectedStart(root, 'later', process.execPath, lineThenExit(1, 0, 4));
    assert.ok(await exitedWithin(crashed.start.child, 60_000), 'the crashed start ends');
    assert.equal(crashed.start.child.exitCode, 0xc0000005, 'with its whole code');
    assert.equal(busy.start.child.exitCode, null, 'as the first engine runs on');
    assert.ok(await exitedWithin(later.start.child, 60_000), 'and a later start ends');
    assert.equal(later.start.child.exitCode, 4, 'with its own code');
  } finally {
    busy.start.stop();
    await exitedWithin(busy.start.child, 60_000);
    sweep(root);
  }
}

/**
 * An engine that outlives its helper still ends with its whole exit code: the next helper waits on
 * it through a handle opened while it runs. The stand-in is a Windows PowerShell that exits with an
 * access violation's code after the helper has been killed.
 */
export async function testAnEngineThatOutlivesItsHelperStillEndsWithItsWholeCode(): Promise<void> {
  if (process.platform !== 'win32') {
    return;
  }
  assert.equal(await ensureHelperCompiled(), null, 'the helper compiles');
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-outlives-helper-'));
  try {
    const running = collectedStart(root, 'running', 'powershell.exe', [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      'Start-Sleep -Seconds 8; exit -1073741819',
    ]);
    const engine = await answeredWithin(() => pidTheHelperWrote(running.start.files.pid), 60_000);
    const helper = running.start.child.pid;
    assert.ok(engine !== undefined && helper !== undefined, 'the engine runs');
    process.kill(helper);
    assert.ok(await exitedWithin(running.start.child, 120_000), 'its end is reported');
    assert.equal(running.start.child.exitCode, 0xc0000005, 'with the code the engine itself exited with');
  } finally {
    sweep(root);
  }
}

/**
 * A start asked to end before the helper has answered, by `kill()` and by an aborted signal, ends by
 * SIGTERM with its engine gone, and the abort also tells the caller as an AbortError.
 */
export async function testAStartEndedBeforeTheHelperAnswersEndsBySigterm(): Promise<void> {
  if (process.platform !== 'win32') {
    return;
  }
  assert.equal(await ensureHelperCompiled(), null, 'the helper compiles');
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-early-end-'));
  const waiting = ['-e', 'setInterval(() => undefined, 1000)'];
  try {
    for (const how of ['kill', 'abort'] as const) {
      const scratch = join(root, how);
      mkdirSync(scratch);
      const controller = new AbortController();
      const start = spawnOnDesktop(
        { directory: root, scratch, endsWithHelper: true, exit: join(scratch, 'exit') },
        process.execPath,
        waiting,
        { stdio: ['ignore', 'ignore', 'ignore'], signal: controller.signal },
      );
      let told: Error | undefined;
      start.child.on('error', (error: Error) => {
        told = error;
      });
      if (how === 'kill') {
        start.child.kill();
      } else {
        controller.abort();
      }
      assert.ok(await exitedWithin(start.child, 60_000), `${how}: the start ends`);
      assert.equal(start.child.exitCode, null, `${how}: with no exit code`);
      assert.equal(start.child.signalCode, 'SIGTERM', `${how}: by SIGTERM`);
      assert.equal(
        told?.name,
        how === 'abort' ? 'AbortError' : undefined,
        `${how}: the caller is told as a child is`,
      );
      const engine = pidTheHelperWrote(start.files.pid);
      assert.ok(
        engine === undefined || (await answeredWithin(() => (alive(engine) ? undefined : true), 30_000)),
        `${how}: its engine is gone`,
      );
    }
  } finally {
    sweep(root);
  }
}

/**
 * A start's output closes when its own engine ends, while a later engine still runs. An engine that
 * inherited another start's pipe would hold that output open until the later engine ended.
 */
export async function testAStartsOutputClosesWhileALaterEngineStillRuns(): Promise<void> {
  if (process.platform !== 'win32') {
    return;
  }
  assert.equal(await ensureHelperCompiled(), null, 'the helper compiles');
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-pipe-inherit-'));
  const first = collectedStart(root, 'first', process.execPath, lineThenExit(0, 500, 0));
  let later: ReturnType<typeof collectedStart> | undefined;
  try {
    const closed = new Promise<void>((settle) => {
      first.start.child.once('close', () => {
        settle();
      });
    });
    await delay(300);
    later = collectedStart(root, 'later', process.execPath, lineThenExit(1, 12_000, 0));
    const began = Date.now();
    const settled = await Promise.race([closed.then(() => true), delay(10_000).then(() => false)]);
    assert.ok(settled, 'the first start closes before the later engine has ended');
    assert.equal(later.start.child.exitCode, null, 'while the later engine still runs');
    assert.ok(Date.now() - began < 8000, `and promptly (${String(Date.now() - began)} ms)`);
  } finally {
    later?.start.stop();
    if (later !== undefined) {
      await exitedWithin(later.start.child, 60_000);
    }
    sweep(root);
  }
}

/**
 * An engine gdharness stops past its timeout ends by SIGTERM with no exit code, under either runtime,
 * and the sentence says so. An engine that exits 1 by itself keeps its exit code 1 and no signal.
 */
export async function testAStoppedEngineEndsBySigtermAndNotByExitCodeOne(): Promise<void> {
  if (process.platform !== 'win32') {
    return;
  }
  assert.equal(await ensureHelperCompiled(), null, 'the helper compiles');
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-stopped-engine-'));
  try {
    for (const [runtimeName, interpreter] of [
      ['Bun', process.execPath],
      ['Node', 'node'],
    ] as const) {
      const ran = spawnSyncHidden(
        interpreter,
        [join(process.cwd(), 'test', 'support', 'stopped-engine.ts'), resolve('build')],
        {
          encoding: 'utf8',
          timeout: 120_000,
          env: {
            ...process.env,
            GODOT_ENGINE_SLOTS: join(root, 'slots'),
            XDG_CACHE_HOME: join(root, 'cache'),
          },
        },
      );
      const said: unknown = JSON.parse(ran.stdout.trim().split('\n').pop() ?? 'null');
      const stopped = get(said, 'stopped');
      assert.equal(
        get(stopped, 'exitCode'),
        null,
        `${runtimeName}: no exit code: ${ran.stdout}${ran.stderr}`,
      );
      assert.equal(get(stopped, 'exitSignal'), 'SIGTERM', `${runtimeName}: ended by SIGTERM`);
      assert.match(
        String(get(stopped, 'said')),
        /^ended by SIGTERM, because it ran past its 1\.5 s timeout/u,
        `${runtimeName}: the sentence names the signal`,
      );
      const exits = get(said, 'exits');
      assert.equal(get(exits, 'exitCode'), 1, `${runtimeName}: an engine's own code 1 stays`);
      assert.equal(get(exits, 'exitSignal'), null, `${runtimeName}: with no signal`);
    }
  } finally {
    sweep(root);
  }
}

/**
 * A process that has run an engine through the helper ends on its own once the start is over, under
 * Bun as under Node: the helper it keeps for the next start does not hold it open.
 */
export async function testAProcessThatRanAnEngineEndsOnItsOwn(): Promise<void> {
  if (process.platform !== 'win32') {
    return;
  }
  assert.equal(await ensureHelperCompiled(), null, 'the helper compiles');
  const script = join(process.cwd(), 'test', 'support', 'run-engine-and-leave.ts');
  const ran = spawnSyncHidden(process.execPath, [script], { encoding: 'utf8', timeout: 90_000 });
  assert.equal(ran.error, undefined, `the process ended by itself: ${ran.error?.message ?? ''}`);
  assert.match(ran.stdout, /"exitCode":0/u, `and the start reported its code: ${ran.stdout}${ran.stderr}`);
}

/**
 * A helper that never answers is given up on after its limit: the start fails with that as its
 * reason, the helper is ended, and the next start gets a new one. The limit is shortened for the test.
 */
export async function testAHelperThatNeverAnswersFailsTheStartAndIsEnded(): Promise<void> {
  if (process.platform !== 'win32') {
    return;
  }
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-silent-helper-'));
  const silent = new CompiledHelper(
    'silent helper',
    'gdharness-silent',
    'public static class Silent { public static void Main() { System.Threading.Thread.Sleep(600000); } }',
    { program: true },
  );
  const limit = process.env['GDHARNESS_HELPER_ANSWER_MS'];
  try {
    assert.equal(await silent.ensure(root), null, 'the stand-in compiles');
    process.env['GDHARNESS_HELPER_ANSWER_MS'] = '1500';
    const scratch = join(root, 'start');
    mkdirSync(scratch);
    const start = spawnOnDesktop(
      { directory: root, scratch },
      process.execPath,
      ['-e', ''],
      { stdio: ['ignore', 'ignore', 'ignore'] },
      silent.assembly(root),
    );
    const helper = start.child.pid;
    assert.ok(await exitedWithin(start.child, 60_000), 'the start ends');
    assert.match(helperFailure(start.files.error) ?? '', /gave no answer within 1500 ms/u, 'with the reason');
    assert.ok(helper !== undefined, 'a helper served it');
    assert.ok(
      await answeredWithin(() => (alive(helper) ? undefined : true), 30_000),
      'and the helper is ended',
    );
  } finally {
    if (limit === undefined) {
      delete process.env['GDHARNESS_HELPER_ANSWER_MS'];
    } else {
      process.env['GDHARNESS_HELPER_ANSWER_MS'] = limit;
    }
    sweep(root);
  }
}
