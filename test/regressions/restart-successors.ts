import assert from 'node:assert/strict';
import { closeSync, mkdtempSync, openSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { startTimesOf } from '../../src/process-children.js';
import type { ChildProcess } from '../../src/spawn.js';
import { spawnHidden } from '../../src/spawn.js';
import {
  exitDateOf,
  followSuccessor,
  RESTARTED_WITHIN_MS,
  successorAmong,
  watchExit,
} from '../../src/successor.js';
import { delay } from '../support/regression/waiting.js';

export async function testASuccessorIsTheEngineStartedAsTheGameExited(): Promise<void> {
  const engine = process.platform === 'win32' ? 'C:\\Godot\\Godot_v4.exe' : '/opt/godot/godot';
  const run = (rest: string): string =>
    process.platform === 'win32' ? `"C:\\Godot\\Godot_v4.exe" ${rest}` : `/opt/godot/godot ${rest}`;
  const exitedAt = 1_000_000;
  const notBefore = 900_000;
  const restarted = { pid: 22, startedAt: exitedAt - 50, command: run('--path /p -- --restarted') };
  const worker = { pid: 23, startedAt: exitedAt - 30_000, command: run('--path /p -- --worker') };
  const other = { pid: 24, startedAt: exitedAt - 40, command: 'node helper.js' };
  const orphan = { pid: 25, startedAt: notBefore - 5, command: run('--path /p') };
  assert.deepEqual(
    successorAmong([worker, restarted, other, orphan], 11, engine, notBefore, exitedAt, 0),
    restarted,
    'the engine started as the game exited',
  );
  assert.equal(
    successorAmong([worker, other], 11, engine, notBefore, exitedAt, 0),
    null,
    'a worker started long before the exit is not the successor',
  );
  const late = { ...worker, startedAt: exitedAt - RESTARTED_WITHIN_MS };
  assert.deepEqual(
    successorAmong([late], 11, engine, notBefore, exitedAt, 0),
    late,
    'the edge of the window',
  );
  assert.equal(
    successorAmong([{ ...late, startedAt: late.startedAt - 1 }], 11, engine, notBefore, exitedAt, 0),
    null,
    'and one before it',
  );
  const close = { ...orphan, startedAt: exitedAt - 10 };
  assert.equal(
    successorAmong([{ ...close, startedAt: notBefore - 1 }], 11, engine, notBefore, notBefore + 100, 0),
    null,
    'a process older than the game is no successor of it, however near its exit',
  );
  assert.equal(
    successorAmong([restarted, { ...restarted, pid: 26 }], 11, engine, notBefore, exitedAt, 0),
    null,
    'two candidates are not chosen between',
  );
  assert.equal(
    successorAmong([{ ...restarted, pid: 11 }], 11, engine, notBefore, exitedAt, 0),
    null,
    'the exited process is not its own successor',
  );
  const spaced = '/home/me/.local/share/Steam/steamapps/common/Godot Engine/godot.x11.opt.tools.64';
  const spacedRun = { ...restarted, command: `${spaced} --path /p -- --restarted` };
  assert.deepEqual(
    successorAmong([spacedRun], 11, spaced, notBefore, exitedAt, 0),
    spacedRun,
    'an engine in a folder with a space is found',
  );
  assert.equal(
    successorAmong(
      [{ ...spacedRun, command: '/opt/Godot Engine/other --path /p' }],
      11,
      spaced,
      notBefore,
      exitedAt,
      0,
    ),
    null,
    'while another program in such a folder is not',
  );
  const quoted = { ...restarted, command: '"C:\\Program Files\\Godot Engine\\Godot_v4.exe" --path /p' };
  assert.deepEqual(
    successorAmong([quoted], 11, 'C:\\Program Files\\Godot Engine\\Godot_v4.exe', notBefore, exitedAt, 0),
    quoted,
    'a quoted line is read to its closing quote',
  );
  const cut = { ...restarted, startedAt: exitedAt - RESTARTED_WITHIN_MS - 900 };
  assert.equal(successorAmong([cut], 11, engine, notBefore, exitedAt, 0), null, 'to the millisecond');
  assert.deepEqual(
    successorAmong([cut], 11, engine, notBefore, exitedAt, 1000),
    cut,
    'and a second of slack where starts are cut to the second',
  );
  const ticked = { ...restarted, startedAt: exitedAt - RESTARTED_WITHIN_MS - 1008 };
  assert.equal(successorAmong([ticked], 11, engine, notBefore, exitedAt, 1000), null, 'past a second');
  assert.deepEqual(
    successorAmong([ticked], 11, engine, notBefore, exitedAt, 1010),
    ticked,
    'is within the second and the tick that reading can be early by',
  );
  if (process.platform === 'win32') {
    console.log(
      'successor listing regression skipped for the POSIX half (Windows lists it through the table)',
    );
    return;
  }
  const folder = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-successor-'));
  const transcript = join(folder, 'transcript.log');
  const output = openSync(transcript, 'w');
  const standIns: ChildProcess[] = [];
  const standIn = (): number => {
    const child = spawnHidden(process.execPath, ['--eval', 'setInterval(() => undefined, 1000)'], {
      stdio: ['ignore', output, 'ignore'],
    });
    standIns.push(child);
    assert.ok(typeof child.pid === 'number', 'the stand-in engine started');
    return child.pid;
  };
  try {
    const earlier = standIn();
    await delay(RESTARTED_WITHIN_MS + 1500);
    const successor = standIn();
    const leftAt = Date.now();
    const followed = await followSuccessor(
      process.pid,
      process.execPath,
      leftAt - 60_000,
      leftAt,
      transcript,
    );
    assert.equal(followed?.successor.pid, successor, 'the stand-in started as the game exited is followed');
    assert.ok(followed.successor.command.includes('--eval'), 'with the command line it was started as');
    const [began] = (await startTimesOf([successor])).values();
    assert.equal(followed.successor.startedAt, began, 'and the start the table dates it by');
    assert.notEqual(followed.successor.pid, earlier, 'the one started two seconds before the exit is not');
  } finally {
    for (const child of standIns) {
      child.kill();
    }
    closeSync(output);
    rmSync(folder, { recursive: true, force: true });
  }
}

export async function testALateSightingOfAnExitDoesNotLoseTheSuccessor(): Promise<void> {
  if (process.platform !== 'win32') {
    console.log('exit time regression skipped (the kernel dates an exit only on Windows)');
    return;
  }
  const standIns: ChildProcess[] = [];
  const standIn = (): ChildProcess => {
    const child = spawnHidden(process.execPath, ['--eval', 'setInterval(() => undefined, 1000)'], {
      stdio: 'ignore',
    });
    standIns.push(child);
    assert.ok(typeof child.pid === 'number', 'the stand-in started');
    return child;
  };
  try {
    const spawnedAt = Date.now();
    const game = standIn();
    const watch = watchExit(game.pid ?? 0, spawnedAt);
    const worker = standIn();
    await delay(RESTARTED_WITHIN_MS + 1500);
    const successor = standIn();
    await delay(300);
    game.kill();
    const seenAt = Date.now() + 9000;
    const endedAt = await watch.endedBy(seenAt);
    assert.ok(
      endedAt < seenAt - 8000,
      `dated by the kernel: ${String(seenAt - endedAt)} ms before the sighting`,
    );
    const follow = (): ReturnType<typeof followSuccessor> =>
      followSuccessor(process.pid, process.execPath, spawnedAt - 1000, seenAt, undefined, watch);
    const followed = await follow();
    assert.notEqual(followed?.successor.pid, worker.pid, 'the worker is not followed');
    assert.equal(
      followed?.successor.pid,
      successor.pid,
      'the successor is, nine seconds before the sighting',
    );
    successor.kill();
    await new Promise<void>((over) => {
      successor.once('exit', () => {
        over();
      });
    });
    assert.equal(await follow(), null, 'a worker started seconds before is not taken for a restart');
    standIn();
    standIn();
    assert.equal(await follow(), null, 'two engines started beside each other are not chosen between');
  } finally {
    for (const child of standIns) {
      child.kill();
    }
  }
}

export async function testAnExitTimeIsTakenOnlyWhereItCanBeTheGames(): Promise<void> {
  const told = (at: number | null): Promise<number | null> => Promise.resolve(at);
  assert.equal(await exitDateOf(told(5000), 1000, 9000), 5000, 'an exit time between the two is taken');
  assert.equal(await exitDateOf(told(900), 1000, 9000), 9000, 'one before the start is not');
  assert.equal(await exitDateOf(told(9100), 1000, 9000), 9000, 'nor one after the sighting');
  assert.equal(await exitDateOf(told(null), 1000, 9000), 9000, 'nor none');
  const started = Date.now();
  assert.equal(
    await exitDateOf(
      new Promise<number | null>(() => {
        // Never settles.
      }),
      1000,
      9000,
      100,
    ),
    9000,
    'one never told is not waited for past the limit',
  );
  assert.ok(Date.now() - started < 4000, 'and the limit is short');
  if (process.platform !== 'win32') {
    assert.equal(await watchExit(process.pid, started).endedBy(started + 5), started + 5, 'off Windows');
    return;
  }
  const old = spawnHidden(process.execPath, ['--eval', 'setInterval(() => undefined, 1000)'], {
    stdio: 'ignore',
  });
  try {
    await delay(1500);
    const watch = watchExit(old.pid ?? 0, Date.now());
    await delay(2000);
    old.kill();
    const seenAt = Date.now() + 9000;
    assert.equal(await watch.endedBy(seenAt), seenAt, 'a process older than the start is not dated');
  } finally {
    old.kill();
  }
}
