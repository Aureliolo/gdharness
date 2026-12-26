import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { linuxStartEarliest, startTimesOf } from '../../src/process-children.js';
import {
  CONFIRMED_FOR_MS,
  discoverRuntimes,
  JUDGED_AFTER_MS,
  RUNTIME_PROTOCOL,
  runtimesAnnounced,
  STARTED_AFTER_ANNOUNCING_MS,
  strangersAmong,
  untilJudged,
} from '../../src/runtime-announcements.js';
import { chooseRuntime } from '../../src/runtime-choice.js';
import { runtimeDirectories } from '../../src/runtime-directories.js';
import { SERVER_VERSION } from '../../src/server-version.js';
import { shippedRuntimeDigest } from '../../src/setup.js';
import type { SpawnSyncReturns } from '../../src/spawn.js';
import { spawnHidden, spawnSyncHidden } from '../../src/spawn.js';
import { delay } from '../support/regression/waiting.js';
import { sweep } from '../support/sweep.js';

export function testAGameIsFoundWhereverItAnnounced(): void {
  const withOverride = runtimeDirectories({ GDHARNESS_RUNTIME_DIR: join(tmpdir(), 'chosen') });
  assert.equal(withOverride[0], resolve(join(tmpdir(), 'chosen')), 'an explicit directory leads');

  const directories = runtimeDirectories({});
  assert.ok(directories.length > 1, 'and the places a differently started editor would put one follow');
  assert.equal(new Set(directories).size, directories.length, 'each listed once');
  for (const directory of directories) {
    assert.equal(basename(directory), 'gdharness', `${directory} is a gdharness directory`);
  }

  const root = mkdtempSync(join(tmpdir(), 'gdharness-announce-'));
  try {
    const elsewhere = join(root, 'elsewhere', 'gdharness');
    mkdirSync(elsewhere, { recursive: true });
    writeFileSync(
      join(elsewhere, `runtime-${process.pid}.json`),
      JSON.stringify({
        protocol: RUNTIME_PROTOCOL,
        pid: process.pid,
        port: 51_234,
        address: '127.0.0.1',
        project: { name: 'Fixture', path: root },
        addon_version: SERVER_VERSION,
        addon_digest: shippedRuntimeDigest(),
      }),
      'utf8',
    );

    const empty = join(root, 'empty', 'gdharness');
    assert.deepEqual(discoverRuntimes([empty]), [], 'the directory this server watches holds nothing');
    const found = discoverRuntimes([empty, elsewhere]);
    assert.equal(found.length, 1, 'and the one the editor actually used is read as well');
    assert.equal(found[0]?.port, 51_234);
    assert.equal(
      discoverRuntimes([elsewhere, elsewhere]).length,
      1,
      'a game announced once is one game however many directories are searched',
    );
  } finally {
    sweep(root);
  }
}

export function testAGameThatAnnouncedAndWentIsSaidSo(): void {
  const root = mkdtempSync(join(tmpdir(), 'gdharness-went-'));
  try {
    const directory = join(root, 'gdharness');
    mkdirSync(directory, { recursive: true });
    const ended: SpawnSyncReturns<string> = spawnSyncHidden(process.execPath, ['--eval', ''], {
      encoding: 'utf8',
    });
    assert.ok(ended.pid > 0, 'the fixture needs a process that has been and gone');
    const announcement = join(directory, `runtime-${ended.pid}.json`);
    writeFileSync(
      announcement,
      JSON.stringify({
        protocol: RUNTIME_PROTOCOL,
        pid: ended.pid,
        port: 51_777,
        address: '127.0.0.1',
        project: { name: 'Went', path: root },
        addon_version: SERVER_VERSION,
        addon_digest: shippedRuntimeDigest(),
      }),
      'utf8',
    );

    const announced = runtimesAnnounced([directory]);
    assert.deepEqual(announced.running, [], 'a game whose process is gone is not one to talk to');
    assert.equal(existsSync(announcement), false, 'and its announcement is swept');

    const choice = chooseRuntime(announced.running, root, announced.unspoken);
    assert.ok('problem' in choice, 'the call still fails, because there is nothing to talk to');
    const problem = 'problem' in choice ? choice.problem : '';
    assert.match(
      problem,
      new RegExp(`announced itself and its process is gone: pid ${ended.pid}(?!\\d)`),
      `the game that went is named: ${problem}`,
    );
    assert.match(problem, /quit or was ended rather than never starting/, `and told apart: ${problem}`);
    assert.match(problem, /editor_output/, `with where its output is: ${problem}`);
    assert.doesNotMatch(problem, /earlier/, `one gone game is reported as one: ${problem}`);

    const again: SpawnSyncReturns<string> = spawnSyncHidden(process.execPath, ['--eval', ''], {
      encoding: 'utf8',
    });
    const third: SpawnSyncReturns<string> = spawnSyncHidden(process.execPath, ['--eval', ''], {
      encoding: 'utf8',
    });
    for (const pid of [again.pid, third.pid]) {
      writeFileSync(
        join(directory, `runtime-${pid}.json`),
        JSON.stringify({
          protocol: RUNTIME_PROTOCOL,
          pid,
          port: 51_777,
          address: '127.0.0.1',
          project: { name: 'Went', path: root },
          addon_version: SERVER_VERSION,
          addon_digest: shippedRuntimeDigest(),
        }),
        'utf8',
      );
      runtimesAnnounced([directory]);
    }
    const repeated = chooseRuntime([], root, []);
    const thrice = 'problem' in repeated ? repeated.problem : '';
    assert.match(
      thrice,
      new RegExp(`gone: pid ${third.pid}(?!\\d)`),
      `the most recent is the one named: ${thrice}`,
    );
    assert.match(thrice, /2 earlier ones went the same way/, `and the others are counted: ${thrice}`);

    const elsewhere = chooseRuntime([], join(root, 'another'), []);
    const other = 'problem' in elsewhere ? elsewhere.problem : '';
    assert.match(
      other,
      /No game with the runtime addon is running/,
      `a project this game did not belong to gets the ordinary answer: ${other}`,
    );
  } finally {
    sweep(root);
  }
}

export async function testAnAnnouncementIsItsOwnProcess(): Promise<void> {
  const now = Date.now();
  const asked: number[][] = [];
  const began = new Map<number, number>();
  const startTimes = async (pids: readonly number[]): Promise<Map<number, number>> => {
    asked.push([...pids]);
    await delay(0);
    return new Map([...pids].filter((pid) => began.has(pid)).map((pid) => [pid, began.get(pid) ?? 0]));
  };
  const file = (pid: number): string => join('announced', `runtime-${pid}.json`);
  const anHourAgo = now - 60 * 60 * 1000;
  const twoMinutesAgo = now - 2 * JUDGED_AFTER_MS;
  const candidates = [
    { file: file(101), pid: 101, writtenAt: anHourAgo },
    { file: file(102), pid: 102, writtenAt: twoMinutesAgo },
    { file: file(103), pid: 103, writtenAt: twoMinutesAgo },
    { file: file(104), pid: 104, writtenAt: twoMinutesAgo },
    { file: file(105), pid: 105, writtenAt: now - 10_000 },
  ];
  began.set(101, now - 10 * 60 * 1000);
  began.set(102, twoMinutesAgo - 5_000);
  began.set(103, twoMinutesAgo + STARTED_AFTER_ANNOUNCING_MS - 500);
  began.set(105, now - 1_000);

  assert.deepEqual(
    [...strangersAmong(candidates, now, startTimes)],
    [],
    'the first look believes every announcement while the question is out',
  );
  await untilJudged();
  const strangers = strangersAmong(candidates, now, startTimes);
  assert.deepEqual(
    [...strangers],
    [file(101)],
    'the announcement whose process began after it was written is the stranger, and only it',
  );
  assert.deepEqual(
    asked,
    [[101, 102, 103, 104]],
    'every aged announcement is asked about in one question, and the fresh one is not asked about at all',
  );

  const again = strangersAmong(candidates, now + 1_000, startTimes);
  assert.deepEqual([...again], [file(101)], 'a verdict holds without being asked again');
  assert.equal(asked.length, 1, 'nobody is asked again inside the window');

  strangersAmong(candidates, now + CONFIRMED_FOR_MS + 1_000, startTimes);
  await untilJudged();
  const later = strangersAmong(candidates, now + CONFIRMED_FOR_MS + 1_000, startTimes);
  assert.deepEqual(
    [...later],
    [file(101), file(105)],
    'the stranger is still one, and the aged one is judged',
  );
  assert.deepEqual(
    asked[1],
    [102, 103, 104, 105],
    `the confirmed announcements are asked about again, the stranger is not, and the fresh one is now aged into the question: ${JSON.stringify(asked)}`,
  );
  assert.equal(asked.length, 2, JSON.stringify(asked));

  began.set(101, now - 30_000);
  const rewritten = [{ file: file(101), pid: 101, writtenAt: now - 20_000 }];
  const afterwards = now + CONFIRMED_FOR_MS + 2_000;
  assert.deepEqual(
    [...strangersAmong(rewritten, afterwards, startTimes)],
    [],
    "a rewritten announcement is not judged by the old file's verdict",
  );
  await untilJudged();
  assert.deepEqual(
    [...strangersAmong(rewritten, afterwards, startTimes)],
    [],
    'an announcement written after the verdict is judged afresh, and a process older than it is its game',
  );
  assert.deepEqual(asked[2], [101], JSON.stringify(asked));
}

export async function testAStaleAnnouncementWhoseNumberCameRoundIsSwept(): Promise<void> {
  const before = Date.now();
  const newcomer = spawnHidden(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  const root = mkdtempSync(join(tmpdir(), 'gdharness-came-round-'));
  try {
    const pid = newcomer.pid;
    assert.ok(typeof pid === 'number', 'the fixture needs a live process to have taken the number');
    // Three, since Windows can hand a number just freed to a new process before the question is asked.
    const ended = [1, 2, 3].map(() => spawnSyncHidden(process.execPath, ['--eval', '']).pid);
    assert.ok(
      ended.every((one) => one > 0),
      'and some that have gone, to be left out of the answer',
    );

    const said = await startTimesOf([pid, process.pid, ...ended]);
    const at = said.get(pid);
    assert.ok(at !== undefined, `the platform says when pid ${pid} started: ${JSON.stringify([...said])}`);
    assert.ok(
      at >= before - STARTED_AFTER_ANNOUNCING_MS && at <= Date.now() + STARTED_AFTER_ANNOUNCING_MS,
      `and the start it gives is the one just seen, to the second the platform rounds to: ${at} against ${before}`,
    );
    // ps on Linux dates a start from the boot time in whole seconds, up to 2 s early, and /proc's is cut to the tick. macOS's ps cuts to the second.
    const after = Date.now();
    const early =
      process.platform === 'win32' ? 50 : process.platform === 'linux' ? await linuxStartEarliest() : 1000;
    assert.ok(
      at >= before - early && at <= after,
      `dated no more than ${early} ms early and never late: ${at} against ${before} to ${after}`,
    );
    const own = said.get(process.pid);
    assert.ok(own !== undefined, 'this process is answered about in the same question');
    assert.ok(own <= at, 'and began no later than the child it just started');
    assert.ok(
      ended.some((one) => !said.has(one)),
      `a process that has gone is left out rather than made up: ${JSON.stringify([ended, [...said]])}`,
    );

    const directory = join(root, 'gdharness');
    mkdirSync(directory, { recursive: true });
    const announcement = join(directory, `runtime-${pid}.json`);
    const announce = (): void => {
      writeFileSync(
        announcement,
        JSON.stringify({
          protocol: RUNTIME_PROTOCOL,
          pid,
          port: 51_778,
          address: '127.0.0.1',
          project: { name: 'CameRound', path: root },
          addon_version: SERVER_VERSION,
          addon_digest: shippedRuntimeDigest(),
        }),
        'utf8',
      );
    };
    announce();
    const anHourAgo = new Date(Date.now() - 60 * 60 * 1000);
    utimesSync(announcement, anHourAgo, anHourAgo);
    assert.equal(
      runtimesAnnounced([directory]).running.length,
      1,
      'the look that asks answers before the question is back',
    );
    await untilJudged();
    const swept = runtimesAnnounced([directory]);
    assert.deepEqual(
      swept.running,
      [],
      `a process that began after the announcement is not its game: ${JSON.stringify(swept)}`,
    );
    assert.equal(existsSync(announcement), false, 'and the announcement is swept');
    const choice = chooseRuntime(swept.running, root, swept.unspoken);
    assert.match(
      'problem' in choice ? choice.problem : '',
      new RegExp(`announced itself and its process is gone: pid ${pid}(?!\\d)`),
      `the game that went is reported as gone: ${JSON.stringify(choice)}`,
    );

    announce();
    const listed = runtimesAnnounced([directory]);
    assert.deepEqual(
      listed.running.map((one) => one.pid),
      [pid],
      `a fresh announcement of the same process is listed: ${JSON.stringify(listed)}`,
    );
  } finally {
    newcomer.kill();
    sweep(root);
  }
}

export function testAnAnnouncementWithoutItsAddonIsNotAGame(): void {
  const root = mkdtempSync(join(tmpdir(), 'gdharness-addonless-'));
  try {
    const announcement = join(root, `runtime-${process.pid}.json`);
    const identity = {
      protocol: RUNTIME_PROTOCOL,
      pid: process.pid,
      port: 51_780,
      address: '127.0.0.1',
      project: { name: 'Addonless', path: root },
    };
    writeFileSync(
      announcement,
      JSON.stringify({ ...identity, addon_version: SERVER_VERSION, addon_digest: shippedRuntimeDigest() }),
      'utf8',
    );
    const whole = runtimesAnnounced([root]);
    assert.deepEqual(
      whole.running.map((endpoint) => [endpoint.pid, endpoint.addon.version]),
      [[process.pid, SERVER_VERSION]],
      `the announcement with its addon is the game: ${JSON.stringify(whole)}`,
    );
    for (const left of ['addon_version', 'addon_digest']) {
      const short = Object.fromEntries(
        Object.entries({
          ...identity,
          addon_version: SERVER_VERSION,
          addon_digest: shippedRuntimeDigest(),
        }).filter(([field]) => field !== left),
      );
      writeFileSync(announcement, JSON.stringify(short), 'utf8');
      const found = runtimesAnnounced([root]);
      assert.deepEqual(
        found,
        { running: [], unspoken: [] },
        `without ${left} it is no game: ${JSON.stringify(found)}`,
      );
    }
  } finally {
    sweep(root);
  }
}

export function testAnAnnouncementBeingWrittenIsNotSwept(): void {
  const root = mkdtempSync(join(tmpdir(), 'gdharness-being-written-'));
  try {
    const directory = join(root, 'gdharness');
    mkdirSync(directory, { recursive: true });
    const ended: SpawnSyncReturns<string> = spawnSyncHidden(process.execPath, ['--eval', ''], {
      encoding: 'utf8',
    });
    assert.ok(ended.pid > 0, 'the fixture needs a number nobody holds');
    const beingWritten = join(directory, `runtime-${process.pid}.json`);
    const abandoned = join(directory, `runtime-${ended.pid}.json`);
    const identity = {
      protocol: RUNTIME_PROTOCOL,
      pid: process.pid,
      port: 51_779,
      address: '127.0.0.1',
      project: { name: 'BeingWritten', path: root },
      addon_version: SERVER_VERSION,
      addon_digest: shippedRuntimeDigest(),
    };
    for (const torn of ['', JSON.stringify(identity).slice(0, 20)]) {
      writeFileSync(beingWritten, torn, 'utf8');
      writeFileSync(abandoned, torn, 'utf8');
      const looked = runtimesAnnounced([directory]);
      assert.deepEqual(
        looked.running,
        [],
        `nothing is listed from a file that will not parse yet: ${JSON.stringify(looked)}`,
      );
      assert.equal(existsSync(abandoned), false, 'an unreadable file under a number nobody holds is swept');
      assert.equal(
        existsSync(beingWritten),
        true,
        `and one under a live number is left for the next look: ${JSON.stringify(torn)}`,
      );
    }
    writeFileSync(beingWritten, JSON.stringify(identity), 'utf8');
    const whole = runtimesAnnounced([directory]);
    assert.deepEqual(
      whole.running.map((one) => one.pid),
      [process.pid],
      `the same file read whole is the game: ${JSON.stringify(whole)}`,
    );
  } finally {
    sweep(root);
  }
}
