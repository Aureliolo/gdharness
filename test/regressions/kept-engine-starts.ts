import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { alive } from '../../src/alive.js';
import { engineJobName, ensureHelperCompiled, spawnOnDesktop } from '../../src/desktop.js';
import { helperPid as pidTheHelperWrote } from '../../src/helper-files.js';
import { spawnHidden } from '../../src/spawn.js';
import { HIDDEN_SPAWN_PRELUDE } from '../support/hidden-spawn.js';
import { exitedWithin } from '../support/regression/desktop-helper-fixtures.js';
import { answeredWithin, delay } from '../support/regression/waiting.js';
import { sweep } from '../support/sweep.js';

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
    // Not hidden, as an engine's own child may not be: the test is that none of it shows.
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
