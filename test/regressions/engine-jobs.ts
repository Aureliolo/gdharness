import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { constants, getPriority, setPriority, tmpdir } from 'node:os';
import { join } from 'node:path';
import { CompiledHelper } from '../../src/compiled-helper.js';
import type { DesktopStart } from '../../src/desktop.js';
import { engineJobName, ensureHelperCompiled, spawnOnDesktop } from '../../src/desktop.js';
import { retireHelper } from '../../src/desktop-process.js';
import { HELPER_SOURCE } from '../../src/desktop-source.js';
import { runEngine } from '../../src/engine-run.js';
import { helperFailure } from '../../src/helper-files.js';
import { spawnHidden } from '../../src/spawn.js';
import { HIDDEN_SPAWN_PRELUDE } from '../support/hidden-spawn.js';
import { get } from '../support/json.js';
import { exitedWithin } from '../support/regression/desktop-helper-fixtures.js';
import { answeredWithin, delay } from '../support/regression/waiting.js';
import { sweep } from '../support/sweep.js';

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

export function testTheHelperPutsThePriorityClassLimitOnItsJobs(): void {
  assert.match(HELPER_SOURCE, /const uint PriorityClassLimit = 0x20;/);
  assert.match(
    HELPER_SOURCE,
    /limits\.flags = KillOnJobClose \| PriorityClassLimit \| BreakawayOk;/,
    'the job the process is made in',
  );
  assert.match(
    HELPER_SOURCE,
    /limits\.flags = \(endsWithThis \? KillOnJobClose : 0u\) \| PriorityClassLimit \| BreakawayOk;/,
    'the job named for its pid',
  );
  assert.equal(
    HELPER_SOURCE.split('limits.priorityClass = GetPriorityClass(GetCurrentProcess());').length,
    3,
  );
}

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

function helperNamingEveryJob(name: string): CompiledHelper {
  const fixed = HELPER_SOURCE.replace('JobNamePrefix + started.processId', JSON.stringify(name));
  assert.notEqual(fixed, HELPER_SOURCE, 'the helper names its job in the place this test reaches');
  return new CompiledHelper('collision helper', 'gdharness-collision', fixed, { program: true });
}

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
