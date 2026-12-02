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
  writeFileSync,
} from 'node:fs';
import { constants, getPriority, setPriority, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { alive } from '../../src/alive.js';
import { CompiledHelper } from '../../src/compiled-helper.js';
import type { DesktopStart } from '../../src/desktop.js';
import {
  engineJobName,
  ensureHelperCompiled,
  HELPER_SOURCE,
  helperAssembly,
  helperFailure,
  helperPid as pidTheHelperWrote,
  retireHelper,
  spawnOnDesktop,
} from '../../src/desktop.js';
import { helperFor } from '../../src/desktop-process.js';
import { runEngine } from '../../src/engine-run.js';
import { spawnHidden, spawnSyncHidden } from '../../src/spawn.js';
import { HIDDEN_SPAWN_PRELUDE } from '../support/hidden-spawn.js';
import { get } from '../support/json.js';
import { exitedWithin, killTheHelper } from '../support/regression/desktop-helper-fixtures.js';
import { answeredWithin, delay } from '../support/regression/waiting.js';
import { sweep } from '../support/sweep.js';

/**
 * A stand-in engine that starts a child, writes both pids to the file named by its first argument
 * and waits for the file named by its second. The values arrive as arguments, never as code.
 */
function jobEngineScript(): string {
  return [
    "const fs = require('node:fs');",
    HIDDEN_SPAWN_PRELUDE,
    'const [pidsFile, release] = process.argv.slice(1);',
    "const child = spawnHidden(process.execPath, ['-e', 'setInterval(() => undefined, 1000)'], { stdio: 'ignore' });",
    'fs.writeFileSync(pidsFile, JSON.stringify({ engine: process.pid, child: child.pid }));',
    'const timer = setInterval(() => { if (fs.existsSync(release)) { child.kill(); clearInterval(timer); } }, 50);',
  ].join('\n');
}

/** The pids the stand-in engine wrote to [param file], or undefined before it has. */
function pidsOf(file: string): { engine: number; child: number } | undefined {
  try {
    const written: unknown = JSON.parse(readFileSync(file, 'utf8'));
    const engine = get(written, 'engine');
    const child = get(written, 'child');
    return typeof engine === 'number' && typeof child === 'number' ? { engine, child } : undefined;
  } catch {
    return undefined;
  }
}

/** Every engine on Windows, headless ones included, runs in a job named for its pid, which holds what it starts. */
export async function testEveryEngineRunsInAJobNamedForItsPid(): Promise<void> {
  if (process.platform !== 'win32') {
    return;
  }
  const { openJob } = await import('../support/job-objects.js');
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-engine-job-'));
  const pidsFile = join(root, 'pids');
  const release = join(root, 'release');
  try {
    const running = runEngine(process.execPath, ['-e', jobEngineScript(), pidsFile, release]);
    const pids = await answeredWithin(() => {
      try {
        return pidsOf(pidsFile);
      } catch {
        return undefined;
      }
    }, 60_000);
    assert.ok(pids !== undefined, 'the engine says its pid and its child');
    const job = openJob(engineJobName(pids.engine));
    assert.ok(job !== null, `the job gdharness-engine-${String(pids.engine)} exists while the engine runs`);
    try {
      assert.ok(job.holds(pids.engine), 'it holds the engine');
      assert.ok(job.holds(pids.child), 'and the child the engine started');
    } finally {
      job.close();
      writeFileSync(release, '');
    }
    const ran = await running;
    assert.equal(ran.exitCode, 0, `the engine ends as it does outside the job: ${JSON.stringify(ran)}`);
    assert.equal(ran.failure, null, 'with no failure');
  } finally {
    sweep(root);
  }
}

/**
 * Every engine runs in a job that holds it and what it starts to the priority class the runner
 * gave it: a child the engine tries to raise stays at that class.
 */
export async function testTheEnginesJobHoldsItsChildrenToTheRunnersPriorityClass(): Promise<void> {
  if (process.platform !== 'win32') {
    return;
  }
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-engine-class-'));
  const pidsFile = join(root, 'pids');
  const release = join(root, 'release');
  const raising = [
    "const fs = require('node:fs'); const os = require('node:os');",
    HIDDEN_SPAWN_PRELUDE,
    'const [pidsFile, release] = process.argv.slice(1);',
    "const child = spawnHidden(process.execPath, ['-e', 'setInterval(() => undefined, 1000)'], { stdio: 'ignore' });",
    'try { os.setPriority(child.pid, os.constants.priority.PRIORITY_HIGH); } catch {}',
    'fs.writeFileSync(pidsFile, JSON.stringify({ engine: process.pid, child: child.pid, held: os.getPriority(child.pid) }));',
    'const timer = setInterval(() => { if (fs.existsSync(release)) { child.kill(); clearInterval(timer); } }, 50);',
  ].join('\n');
  const before = getPriority(process.pid);
  try {
    setPriority(process.pid, constants.priority.PRIORITY_BELOW_NORMAL);
    const running = runEngine(process.execPath, ['-e', raising, pidsFile, release]);
    const wrote = await answeredWithin(() => {
      try {
        return existsSync(pidsFile) ? (JSON.parse(readFileSync(pidsFile, 'utf8')) as unknown) : undefined;
      } catch {
        return undefined;
      }
    }, 60_000);
    writeFileSync(release, '');
    await running;
    assert.equal(
      get(wrote, 'held'),
      constants.priority.PRIORITY_BELOW_NORMAL,
      "a child the engine raises stays at the runner's class",
    );
  } finally {
    setPriority(process.pid, before);
    sweep(root);
  }
}

/** Both jobs a start makes carry the priority class limit, and the helper reads the class it was given. */
export function testTheHelperPutsThePriorityClassLimitOnItsJobs(): void {
  assert.match(HELPER_SOURCE, /const uint PriorityClassLimit = 0x20;/);
  assert.match(
    HELPER_SOURCE,
    /limits\.flags = KillOnJobClose \| PriorityClassLimit;/,
    'the job the process is made in',
  );
  assert.match(
    HELPER_SOURCE,
    /limits\.flags = \(endsWithThis \? KillOnJobClose : 0u\) \| PriorityClassLimit;/,
    'the job named for its pid',
  );
  assert.equal(
    HELPER_SOURCE.split('limits.priorityClass = GetPriorityClass(GetCurrentProcess());').length,
    3,
  );
}

/** The pid a start through the helper names is the engine's own, not the helper's. */
export async function testAStartThroughTheHelperNamesTheEnginesOwnPid(): Promise<void> {
  if (process.platform !== 'win32') {
    return;
  }
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-engine-pid-'));
  const pidsFile = join(root, 'pids');
  const release = join(root, 'release');
  let start: DesktopStart | undefined;
  try {
    assert.equal(await ensureHelperCompiled(), null, 'the helper is compiled');
    start = spawnOnDesktop(
      { directory: root, endsWithHelper: true, scratch: root },
      process.execPath,
      ['-e', jobEngineScript(), pidsFile, release],
      { stdio: ['ignore', 'ignore', 'ignore'] },
    );
    const named = await answeredWithin(() => start?.pid(), 60_000);
    const said = await answeredWithin(() => {
      try {
        return pidsOf(pidsFile);
      } catch {
        return undefined;
      }
    }, 60_000);
    assert.equal(named, said?.engine, 'the pid read is the one the engine reports for itself');
    assert.notEqual(named, start.child.pid, 'and is not the helper');
  } finally {
    writeFileSync(release, '');
    if (start !== undefined) {
      assert.ok(await exitedWithin(start.child, 60_000), 'the helper ends with its engine');
    }
    sweep(root);
  }
}

/**
 * A copy of the helper that names every job [param name]. The helper names a job after its engine's
 * pid, which no test can know before the start.
 */
function helperNamingEveryJob(name: string): CompiledHelper {
  const fixed = HELPER_SOURCE.replace('JobNamePrefix + started.processId', JSON.stringify(name));
  assert.notEqual(fixed, HELPER_SOURCE, 'the helper names its job in the place this test reaches');
  return new CompiledHelper('collision helper', 'gdharness-collision', fixed, { program: true });
}

/** A job name that is taken fails the start with the cause, and the engine never runs. */
export async function testATakenJobNameFailsTheStartAndTheEngineNeverRuns(): Promise<void> {
  if (process.platform !== 'win32') {
    return;
  }
  const { createJob } = await import('../support/job-objects.js');
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-engine-taken-'));
  const name = `gdharness-engine-taken-${String(process.pid)}`;
  const copy = helperNamingEveryJob(name);
  const held = createJob(name);
  try {
    const compiled = await copy.ensure(root);
    assert.equal(compiled, null, 'the copy compiles');
    const ranMarker = join(root, 'ran');
    const marker = `gdharness-taken-${String(process.pid)}`;
    const start = spawnOnDesktop(
      { directory: root, endsWithHelper: true, scratch: root },
      process.execPath,
      ['-e', `require('node:fs').writeFileSync(process.argv[1], 'ran') // ${marker}`, ranMarker],
      { stdio: ['ignore', 'ignore', 'ignore'] },
      copy.assembly(root),
    );
    assert.ok(await exitedWithin(start.child, 60_000), 'the helper ends');
    assert.notEqual(start.child.exitCode, 0, 'with a failure');
    assert.match(helperFailure(start.files.error) ?? '', /already exists/, 'which names the taken job');
    assert.doesNotMatch(
      helperFailure(start.files.error) ?? '',
      /already exists.*already exists|file/isu,
      'once, and without the system text about a file',
    );
    assert.match(helperFailure(start.files.error) ?? '', new RegExp(name), 'and its name');
    assert.equal(start.pid(), undefined, 'no pid is given out');
    await delay(1000);
    assert.equal(existsSync(ranMarker), false, 'and the engine was ended before it ran');
    // The helper still runs here, so only the closed birth handle can have ended the suspended engine.
    const { pidsWithCommandLine } = await import('../support/windows.js');
    let left = await pidsWithCommandLine('bun', marker);
    for (let waited = 0; left.length > 0 && waited < 10_000; waited += 500) {
      await delay(500);
      left = await pidsWithCommandLine('bun', marker);
    }
    assert.deepEqual(left, [], 'and no process of it is left while the helper runs');
  } finally {
    await retireHelper();
    held.close();
    sweep(root);
  }
}

/**
 * An engine that starts a process of its own outside the test runner's job, so that only the
 * engine's job can end that process, started through a copy of the helper in [param root]. The
 * engine ends once [param release] exists. [param pids] gets the engine's pid and its process's.
 */
async function anEngineWithAProcessOfItsOwn(
  root: string,
  name: string,
  release: string,
  pids: number[],
): Promise<{ start: DesktopStart; assembly: string; engine: number; child: number; helper: number }> {
  const startedFile = join(root, `${name}-started`);
  const engineScript =
    `const fs = require('node:fs'); ${HIDDEN_SPAWN_PRELUDE}` +
    "const c = spawnHidden(process.execPath, ['-e', 'setInterval(() => undefined, 1000)'], { stdio: 'ignore', detached: true });" +
    'c.unref(); fs.writeFileSync(process.argv[2], String(c.pid));' +
    'setInterval(() => fs.existsSync(process.argv[1]) && process.exit(0), 50);';
  const assembly = join(root, `${name}-helper.exe`);
  cpSync(helperAssembly(), assembly);
  mkdirSync(join(root, name));
  const start = spawnOnDesktop(
    { directory: root, endsWithHelper: true, scratch: join(root, name) },
    process.execPath,
    ['-e', engineScript, release, startedFile],
    { stdio: ['ignore', 'ignore', 'ignore'] },
    assembly,
  );
  const engine = await answeredWithin(() => start.pid(), 60_000);
  assert.ok(engine !== undefined, `the ${name} engine starts: ${helperFailure(start.files.error) ?? ''}`);
  pids.push(engine);
  const child = await answeredWithin(
    () => (existsSync(startedFile) ? Number(readFileSync(startedFile, 'utf8')) : undefined),
    30_000,
  );
  assert.ok(child !== undefined, `the ${name} engine starts a process of its own`);
  pids.push(child);
  const helper = start.child.pid;
  assert.ok(helper !== undefined, 'the start names its helper');
  return { start, assembly, engine, child, helper };
}

/**
 * The job of an engine whose helper died gives up its name once the engine has gone, and what the
 * engine started runs on, as after an end its own helper saw. This process holds a copy of the job
 * that only a helper can close. A helper that takes the start over closes it. Where none can run as
 * the engine goes, the next helper this process runs closes it. Left open, the name stayed taken for
 * as long as this process ran, and a later engine given the same pid could not be started.
 */
export async function testAJobNoHelperTookOverIsLetGoOnceItsEngineHasGone(): Promise<void> {
  if (process.platform !== 'win32') {
    return;
  }
  const { openJob } = await import('../support/job-objects.js');
  assert.equal(await ensureHelperCompiled(), null, 'the helper is compiled');
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-engine-let-go-'));
  const named = (pid: number): boolean => {
    const job = openJob(engineJobName(pid));
    job?.close();
    return job !== null;
  };
  const pids: number[] = [];
  try {
    const release = join(root, 'release-none');
    const none = await anEngineWithAProcessOfItsOwn(root, 'none', release, pids);
    // A running program can be renamed but not removed, so no helper of this path can start again.
    renameSync(none.assembly, `${none.assembly}.gone`);
    await killTheHelper(none.helper);
    // A helper this process runs while the engine still runs leaves the job alone, so the engine
    // still ends with this process.
    await delay(1000);
    helperFor(helperAssembly());
    await delay(1000);
    assert.ok(alive(none.engine), 'an engine no helper took over runs on');
    assert.ok(named(none.engine), 'and its job keeps its name while the engine runs, with a helper running');
    writeFileSync(release, '');
    assert.ok(await exitedWithin(none.start.child, 10_000), 'the engine ends with no helper left');
    assert.equal(alive(none.engine), false, 'and has gone');
    await delay(1000);
    assert.ok(named(none.engine), 'its job keeps its name while no helper can be run');
    helperFor(helperAssembly());
    assert.ok(
      await answeredWithin(() => (named(none.engine) ? undefined : true), 10_000),
      'the next helper this process runs frees the name',
    );
    assert.ok(alive(none.child), 'and what the engine started runs on');
    await retireHelper();

    const releaseTaken = join(root, 'release-taken');
    const taken = await anEngineWithAProcessOfItsOwn(root, 'taken', releaseTaken, pids);
    await killTheHelper(taken.helper);
    await delay(1000);
    assert.ok(alive(taken.engine), 'an engine a helper took over runs on');
    writeFileSync(releaseTaken, '');
    assert.ok(await exitedWithin(taken.start.child, 10_000), 'and ends');
    assert.ok(
      await answeredWithin(() => (named(taken.engine) ? undefined : true), 10_000),
      'its job gives up its name',
    );
    assert.ok(alive(taken.child), 'and what the engine started runs on');
  } finally {
    for (const pid of pids.filter((each) => alive(each))) {
      process.kill(pid);
    }
    await retireHelper();
    sweep(root);
  }
}

/**
 * The engine of a start whose helper died after making it, and before answering it, is ended by the
 * next helper this process runs where none could run as the helper died. The engine stays suspended
 * meanwhile. Without that it was left suspended, holding its job name, for as long as this process
 * ran.
 */
export async function testAnEngineMadeButNeverAnsweredIsEndedByTheNextHelper(): Promise<void> {
  if (process.platform !== 'win32') {
    return;
  }
  const { openJob } = await import('../support/job-objects.js');
  const { holdFile } = await import('../support/held-file.js');
  const { pidsWithCommandLine } = await import('../support/windows.js');
  assert.equal(await ensureHelperCompiled(), null, 'the helper is compiled');
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-engine-never-answered-'));
  const assembly = join(root, 'dying-helper.exe');
  cpSync(helperAssembly(), assembly);
  const lane = join(root, 'lane.json');
  // Held, so the helper stops between making the engine and answering it.
  let letGo: (() => void) | undefined = holdFile(`${lane}.tmp`);
  const marker = `gdharness-never-answered-${String(process.pid)}`;
  let made: number | undefined;
  try {
    mkdirSync(join(root, 'scratch'));
    const start = spawnOnDesktop(
      {
        directory: root,
        endsWithHelper: true,
        scratch: join(root, 'scratch'),
        lane: { file: lane, number: 1 },
      },
      process.execPath,
      ['-e', `setTimeout(() => undefined, 600000) // ${marker}`],
      { stdio: ['ignore', 'ignore', 'ignore'] },
      assembly,
    );
    for (let waited = 0; made === undefined && waited < 60_000; waited += 250) {
      made = (await pidsWithCommandLine('bun', marker))[0];
      if (made === undefined) {
        await delay(250);
      }
    }
    assert.ok(made !== undefined, 'the helper makes the engine');
    const engine = made;
    const named = (): boolean => {
      const job = openJob(engineJobName(engine));
      job?.close();
      return job !== null;
    };
    assert.ok(await answeredWithin(() => (named() ? true : undefined), 60_000), 'in a job of its name');
    assert.equal(start.pid(), undefined, 'and has not answered the start');
    renameSync(assembly, `${assembly}.gone`);
    const helper = start.child.pid;
    assert.ok(helper !== undefined, 'the start names its helper');
    await killTheHelper(helper);
    letGo();
    letGo = undefined;
    assert.ok(await exitedWithin(start.child, 30_000), 'the start fails with its helper');
    await delay(2000);
    assert.ok(alive(engine), 'the engine waits while no helper can run');
    helperFor(helperAssembly());
    assert.ok(
      await answeredWithin(() => (alive(engine) ? undefined : true), 30_000),
      'the next helper this process runs ends it',
    );
    assert.ok(await answeredWithin(() => (named() ? undefined : true), 10_000), 'and frees its name');
  } finally {
    letGo?.();
    if (made !== undefined && alive(made)) {
      process.kill(made);
    }
    sweep(root);
  }
}

/**
 * A process that ran one start, whose helper died, waits before it ends until a helper has let go of
 * the ended engine's job, so what the engine started runs on. Its copy of the job can be closed only
 * while it lives. A process that ended at once killed what the engine left running.
 */
export async function testAProcessEndingAfterItsRunWaitsForTheLetGo(): Promise<void> {
  if (process.platform !== 'win32') {
    return;
  }
  assert.equal(await ensureHelperCompiled(), null, 'the helper is compiled');
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-engine-one-shot-'));
  const grandchild = join(root, 'grandchild');
  const pids: number[] = [];
  const engineScript =
    `const fs = require('node:fs'); ${HIDDEN_SPAWN_PRELUDE}` +
    "const c = spawnHidden(process.execPath, ['-e', 'setInterval(() => undefined, 1000)'], { stdio: 'ignore', detached: true });" +
    'c.unref(); fs.writeFileSync(process.argv[2], String(c.pid));' +
    'setInterval(() => fs.existsSync(process.argv[1]) && process.exit(0), 50);';
  const oneShot = join(root, 'one-shot.mjs');
  writeFileSync(
    oneShot,
    [
      "import { cpSync, existsSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';",
      "import { join } from 'node:path';",
      `import { spawnOnDesktop, helperAssembly } from ${JSON.stringify(pathToFileURL(resolve('build', 'desktop.js')).href)};`,
      'const [root, engineScript] = process.argv.slice(2);',
      'const until = async (read) => { for (let i = 0; i < 1200; i++) { const v = read(); if (v !== undefined) return v; await new Promise((r) => setTimeout(r, 50)); } };',
      "const assembly = join(root, 'one-shot-helper.exe');",
      'cpSync(helperAssembly(), assembly);',
      "mkdirSync(join(root, 'scratch'));",
      "const release = join(root, 'release');",
      "const start = spawnOnDesktop({ directory: root, endsWithHelper: true, scratch: join(root, 'scratch') }, process.execPath, ['-e', engineScript, release, join(root, 'grandchild')], { stdio: ['ignore', 'ignore', 'ignore'] }, assembly);",
      'const engine = await until(() => start.pid());',
      "await until(() => (existsSync(join(root, 'grandchild')) ? true : undefined));",
      "writeFileSync(join(root, 'engine'), String(engine));",
      // Renamed so that no helper takes the start over, then back, so the let-go finds one.
      "renameSync(assembly, assembly + '.gone');",
      'const helper = start.child.pid;',
      'process.kill(helper);',
      'await until(() => { try { process.kill(helper, 0); return undefined; } catch { return true; } });',
      'await new Promise((r) => setTimeout(r, 1000));',
      "renameSync(assembly + '.gone', assembly);",
      // A later start that has ended leaves its helper running and idle, which is then the helper
      // told to let go.
      "if (process.argv[4] === 'idle') {",
      "  mkdirSync(join(root, 'scratch-later'));",
      "  const later = spawnOnDesktop({ directory: root, endsWithHelper: true, scratch: join(root, 'scratch-later') }, process.execPath, ['-e', 'undefined'], { stdio: ['ignore', 'ignore', 'ignore'] }, assembly);",
      '  await until(() => (later.child.exitCode === null ? undefined : true));',
      '  await new Promise((r) => setTimeout(r, 1000));',
      '}',
      "writeFileSync(release, '');",
    ].join('\n'),
  );
  try {
    for (const helper of ['started for the let-go', 'idle']) {
      rmSync(grandchild, { force: true });
      rmSync(join(root, 'release'), { force: true });
      rmSync(join(root, 'scratch'), { recursive: true, force: true });
      rmSync(join(root, 'scratch-later'), { recursive: true, force: true });
      const run = spawnSyncHidden(process.execPath, [oneShot, root, engineScript, helper], {
        encoding: 'utf8',
        timeout: 120_000,
      });
      assert.equal(
        run.status,
        0,
        `${helper}: the process runs its start and ends: ${run.stdout} ${run.stderr}`,
      );
      const child = Number(readFileSync(grandchild, 'utf8'));
      pids.push(child, Number(readFileSync(join(root, 'engine'), 'utf8')));
      assert.ok(
        alive(child),
        `${helper}: what the engine started runs on after the process that ran it has ended`,
      );
    }
  } finally {
    for (const pid of pids.filter((each) => each > 0 && alive(each))) {
      process.kill(pid);
    }
    sweep(root);
  }
}

/**
 * An engine's job gives up its name while the helper still holds the engine's process, whether that
 * helper started the engine or took it over from one that died. Windows hands a pid to a later
 * process once the last handle to its owner is closed, and a job name still taken then fails that
 * process's start.
 */
export async function testAnEnginesJobNameIsFreeBeforeItsPidCanBeGivenAgain(): Promise<void> {
  if (process.platform !== 'win32') {
    return;
  }
  const { openJob } = await import('../support/job-objects.js');
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-engine-freed-'));
  const own = join(root, 'holding-own');
  const taken = join(root, 'holding-taken');
  const adopting = join(root, 'adopting');
  // The moment a helper lets go of an ended engine's process is over in microseconds, so this copy
  // says when it is there and stays until the test has looked, for a minute at most.
  const held = (file: string): string =>
    `WriteText(${JSON.stringify(file)}, "holding");\n` +
    `for (int waited = 0; waited < 1200 && !File.Exists(${JSON.stringify(`${file}-seen`)}); waited++) { Thread.Sleep(50); }\n`;
  const adopts = 'static void Adopt(';
  let slowed = withAddedBefore(HELPER_SOURCE, '', 'CloseHandle(started.process);', held(own));
  slowed = withAddedBefore(slowed, adopts, 'CloseHandle(process);', held(taken));
  slowed = withAddedBefore(
    slowed,
    adopts,
    'uint code = 1;',
    `WriteText(${JSON.stringify(adopting)}, "adopting");\n`,
  );
  const copy = new CompiledHelper('slow close helper', 'gdharness-slow-close', slowed, { program: true });
  const engines: number[] = [];
  /** A stand-in engine that ends once [param release] exists, started through the copy. */
  const started = async (name: string, release: string): Promise<{ start: DesktopStart; pid: number }> => {
    mkdirSync(join(root, name));
    const start = spawnOnDesktop(
      { directory: root, endsWithHelper: true, scratch: join(root, name) },
      process.execPath,
      [
        '-e',
        "const fs = require('node:fs'); setInterval(() => fs.existsSync(process.argv[1]) && process.exit(0), 50)",
        release,
      ],
      { stdio: ['ignore', 'ignore', 'ignore'] },
      copy.assembly(root),
    );
    const pid = await answeredWithin(() => start.pid(), 60_000);
    assert.ok(pid !== undefined, `the ${name} engine starts`);
    engines.push(pid);
    return { start, pid };
  };
  /** Whether the job of [param pid] still has its name while a helper holds the ended process, which [param holding] says. */
  const namedWhileHeld = async (pid: number, holding: string): Promise<boolean> => {
    const reached = await answeredWithin(() => (existsSync(holding) ? true : undefined), 60_000);
    assert.ok(reached, `the helper comes to let go of the ended engine ${String(pid)}`);
    const job = openJob(engineJobName(pid));
    job?.close();
    writeFileSync(`${holding}-seen`, '');
    return job !== null;
  };
  const named = (pid: number): boolean => {
    const job = openJob(engineJobName(pid));
    job?.close();
    return job !== null;
  };
  try {
    assert.equal(await copy.ensure(root), null, 'the copy compiles');
    const first = await started('own', join(root, 'release-own'));
    assert.ok(named(first.pid), 'a job has its name while its engine runs');
    writeFileSync(join(root, 'release-own'), '');
    assert.equal(
      await namedWhileHeld(first.pid, own),
      false,
      'the name is free before the helper that started the engine lets go of its process',
    );
    await retireHelper();

    const second = await started('taken', join(root, 'release-taken'));
    const helper = second.start.child.pid;
    assert.ok(helper !== undefined, 'the start names its helper');
    await killTheHelper(helper);
    assert.ok(
      await answeredWithin(() => (existsSync(adopting) ? true : undefined), 60_000),
      'the next helper takes the engine over',
    );
    assert.ok(alive(second.pid), 'which runs on');
    assert.ok(named(second.pid), "with its job named still, through the served process's copy");
    writeFileSync(join(root, 'release-taken'), '');
    assert.equal(
      await namedWhileHeld(second.pid, taken),
      false,
      'the name is free before the helper that took the engine over lets go of its process',
    );
  } finally {
    for (const engine of engines.filter((pid) => alive(pid))) {
      process.kill(engine);
    }
    await retireHelper();
    sweep(root);
  }
}

/** [param source] with [param added] put before the first [param anchor] that follows [param after]. */
function withAddedBefore(source: string, after: string, anchor: string, added: string): string {
  const from = source.indexOf(after);
  const at = from === -1 ? -1 : source.indexOf(anchor, from);
  assert.notEqual(at, -1, `the helper has ${anchor} after ${after === '' ? 'its start' : after}`);
  return `${source.slice(0, at)}${added}${source.slice(at)}`;
}

/**
 * A helper told to take over a start whose engine has gone closes the served process's copy of that
 * engine's job and no other handle. The helper that died may have closed the copy already, and the
 * served process may hold something else under the copy's number since.
 */
export async function testAHelperTakingOverAnEndedStartClosesOnlyThatEnginesJob(): Promise<void> {
  if (process.platform !== 'win32') {
    return;
  }
  const { createJob, openJob } = await import('../support/job-objects.js');
  assert.equal(await ensureHelperCompiled(), null, 'the helper is compiled');
  // No process began at -1, so the helper finds no engine under this pid to wait on.
  const gone = process.pid;
  const otherName = `gdharness-test-other-${String(process.pid)}-${String(Date.now())}`;
  const other = createJob(otherName);
  const its = createJob(engineJobName(gone));
  const named = (name: string): boolean => {
    const job = openJob(name);
    job?.close();
    return job !== null;
  };
  const helper = spawnHidden(helperAssembly(), ['--serve', String(process.pid)], {
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  let said = '';
  helper.stdout.on('data', (chunk: Buffer) => {
    said += chunk.toString('utf8');
  });
  /** Has the helper take over the start [param id], whose job copy is said to be [param copy], and waits for its end. */
  const takenOver = async (id: string, copy: bigint): Promise<boolean> => {
    helper.stdin.write(`adopt ${id} ${String(gone)} -1 ${String(copy)}  0\n`);
    const ended = await answeredWithin(() => (said.includes(`ended ${id} 1\n`) ? true : undefined), 60_000);
    return ended === true;
  };
  try {
    assert.ok(
      named(otherName) && named(engineJobName(gone)),
      'both jobs have their names before the helper acts',
    );
    assert.ok(await takenOver('other', other.value), `the helper answers the start as ended: ${said}`);
    assert.ok(named(otherName), "a handle that is not the engine's job is left open");
    assert.ok(await takenOver('its', its.value), `the helper answers the second start as ended: ${said}`);
    assert.equal(
      named(engineJobName(gone)),
      false,
      "the copy of the engine's job is closed, and its name is free",
    );
  } finally {
    helper.stdin.end();
    const ended = await answeredWithin(
      () => (helper.exitCode !== null || helper.signalCode !== null ? true : undefined),
      30_000,
    );
    if (ended !== true) {
      helper.kill();
    }
    if (named(otherName)) {
      other.close();
    }
    if (named(engineJobName(gone))) {
      its.close();
    }
  }
}

/** A crash status whole, such as the one the engine's start race gives, arrives through a headless start. */
export async function testAWholeExitCodeArrivesThroughAHeadlessStart(): Promise<void> {
  if (process.platform !== 'win32') {
    return;
  }
  const ran = await runEngine(join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'cmd.exe'), [
    '/d',
    '/c',
    'exit',
    String(0xc06d007f - 0x1_0000_0000),
  ]);
  assert.equal(ran.exitCode, 0xc06d007f, `the whole code arrives: ${JSON.stringify(ran)}`);
}

/**
 * A kept stand-in started by a launcher that then ends, by exiting or by being killed. The kept
 * process runs until [code]release[/code] exists, and starts a console child of its own as an
 * engine's tool would. Hands back what a test needs to look at it.
 */
async function startedKept(
  root: string,
  after: 'exit' | 'stay',
  tool: string[],
): Promise<{ launcher: ReturnType<typeof spawnHidden>; pid: number; release: string }> {
  const release = join(root, 'release');
  const waits = [
    `const fs = require('node:fs');`,
    HIDDEN_SPAWN_PRELUDE,
    'const [releaseFile, toolList] = process.argv.slice(1);',
    'const tool = JSON.parse(toolList);',
    // Not hidden, as an engine's own child may not be: the point is that none of it shows.
    `if (tool.length > 0) { require('node:${['child', 'process'].join('_')}').spawn(tool[0], tool.slice(1), { stdio: 'ignore' }); }`,
    'const t = setInterval(() => { if (fs.existsSync(releaseFile)) { clearInterval(t); } }, 50);',
  ].join('\n');
  const launcher = spawnHidden(
    process.execPath,
    [
      join(process.cwd(), 'test', 'support', 'kept-launcher.ts'),
      root,
      process.execPath,
      JSON.stringify(['-e', waits, release, JSON.stringify(tool)]),
      after,
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let said = '';
  launcher.stdout.on('data', (chunk: Buffer) => {
    said += chunk.toString();
  });
  const pid = await answeredWithin(() => {
    const named = /pid (\d+) helper/.exec(said)?.[1];
    return named === undefined ? undefined : Number(named);
  }, 120_000);
  assert.ok(pid !== undefined, `the starter named the process: ${said}`);
  return { launcher, pid, release };
}

/**
 * A parent job with a UI limit is no reason for Windows to refuse the engine's own job: the engine
 * still runs, with no failure.
 */
export async function testAnEngineStartedUnderAUiLimitedParentJobStillRuns(): Promise<void> {
  if (process.platform !== 'win32') {
    return;
  }
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-ui-job-'));
  try {
    const nested = spawnHidden(
      process.execPath,
      [join(process.cwd(), 'test', 'support', 'nested-job.ts'), root, 'ui'],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let said = '';
    nested.stdout.on('data', (chunk: Buffer) => {
      said += chunk.toString();
    });
    assert.ok(await exitedWithin(nested, 180_000), 'the nested process ends');
    const answer: unknown = JSON.parse(said.trim().split('\n').at(-1) ?? '{}');
    assert.deepEqual(
      [get(answer, 'uiSet'), get(answer, 'joined'), get(answer, 'failure'), get(answer, 'ran')],
      [true, true, null, true],
      `the engine ran under the limited parent: ${said}`,
    );
  } finally {
    sweep(root);
  }
}

/** A start meant to outlive its starter keeps running when the starter exits, and keeps its job. */
export async function testAKeptStartOutlivesItsStarterInItsJob(): Promise<void> {
  if (process.platform !== 'win32') {
    return;
  }
  const { openJob } = await import('../support/job-objects.js');
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-kept-job-'));
  let kept: number | undefined;
  try {
    const started = await startedKept(root, 'exit', []);
    kept = started.pid;
    assert.ok(await exitedWithin(started.launcher, 120_000), 'the starter exits');
    await delay(1000);
    assert.ok(alive(started.pid), 'the process runs on after its starter exited');
    const job = openJob(engineJobName(started.pid));
    assert.ok(job !== null, 'and its job is still there');
    assert.ok(job.holds(started.pid), 'holding it');
    job.close();
    writeFileSync(started.release, '');
    assert.equal(
      await answeredWithin(() => (alive(started.pid) ? undefined : true), 30_000),
      true,
      'until it ends',
    );
  } finally {
    if (kept !== undefined && alive(kept)) {
      process.kill(kept);
    }
    sweep(root);
  }
}

/**
 * A server inside a job that ends its members and allows no breakaway, as a CI runner's or a gate
 * queue's may be, still gives an engine its named job, and still starts a kept process.
 */
export async function testAnEngineStartedInsideAParentJobStillGetsItsJob(): Promise<void> {
  if (process.platform !== 'win32') {
    return;
  }
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-nested-job-'));
  mkdirSync(join(root, 'kept'));
  try {
    const nested = spawnHidden(
      process.execPath,
      [join(process.cwd(), 'test', 'support', 'nested-job.ts'), root],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let said = '';
    nested.stdout.on('data', (chunk: Buffer) => {
      said += chunk.toString();
    });
    assert.ok(await exitedWithin(nested, 180_000), 'the nested process ends');
    const answer: unknown = JSON.parse(said.trim().split('\n').at(-1) ?? '{}');
    assert.deepEqual(
      [get(answer, 'limited'), get(answer, 'joined')],
      [true, true],
      `the parent job was made and joined: ${said}`,
    );
    assert.deepEqual(
      [get(answer, 'named'), get(answer, 'holds'), get(answer, 'exitCode'), get(answer, 'failure')],
      [true, true, 0, null],
      `the engine has its named job under the parent: ${said}`,
    );
    assert.equal(get(answer, 'keptNamed'), true, `and so does a kept start: ${said}`);
  } finally {
    sweep(root);
  }
}

/** A kept start whose starter is killed outright runs on, and its job is still there. */
export async function testAKeptStartOutlivesAKilledStarter(): Promise<void> {
  if (process.platform !== 'win32') {
    return;
  }
  const { openJob } = await import('../support/job-objects.js');
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-kept-killed-'));
  let kept: number | undefined;
  try {
    const started = await startedKept(root, 'stay', []);
    kept = started.pid;
    started.launcher.kill();
    assert.ok(await exitedWithin(started.launcher, 60_000), 'the starter is killed');
    await delay(1000);
    assert.ok(alive(started.pid), 'the process runs on after its starter was killed');
    const job = openJob(engineJobName(started.pid));
    assert.ok(job !== null, 'and its job is still there');
    assert.ok(job.holds(started.pid), 'holding it');
    job.close();
  } finally {
    if (kept !== undefined && alive(kept)) {
      process.kill(kept);
    }
    sweep(root);
  }
}

/**
 * A kept engine runs on when its helper is killed. The engine leaves the helper's kill-on-close
 * job once the start is said to be made, so the helper's end takes nothing with it.
 */
export async function testAKeptStartOutlivesItsKilledHelper(): Promise<void> {
  if (process.platform !== 'win32') {
    return;
  }
  assert.equal(await ensureHelperCompiled(), null, 'the helper compiles');
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-kept-helper-killed-'));
  let engine: number | undefined;
  try {
    const start = spawnOnDesktop(
      { directory: root, endsWithHelper: false, scratch: root },
      process.execPath,
      ['-e', 'setTimeout(() => undefined, 600000)'],
      { stdio: ['ignore', 'ignore', 'ignore'] },
    );
    engine = await answeredWithin(() => pidTheHelperWrote(start.files.pid), 60_000);
    assert.ok(engine !== undefined, 'the kept engine started');
    assert.ok(alive(engine), 'and runs');
    const helper = start.child.pid;
    assert.ok(helper !== undefined && alive(helper), 'the helper runs');
    process.kill(helper);
    assert.ok(await answeredWithin(() => (alive(helper) ? undefined : true), 30_000), 'the helper is killed');
    await delay(2000);
    assert.ok(alive(engine), 'the kept engine runs on after its helper was killed');
  } finally {
    if (engine !== undefined && alive(engine)) {
      process.kill(engine);
    }
    sweep(root);
  }
}
