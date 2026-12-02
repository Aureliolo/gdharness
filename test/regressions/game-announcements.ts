import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import type { Server } from 'node:net';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import {
  linuxStartEarliest,
  processTree,
  startTimesOf,
  whyTheProcessTreeFailed,
} from '../../src/process-children.js';
import { runRecordPath } from '../../src/run-record.js';
import {
  CONFIRMED_FOR_MS,
  chooseRuntime,
  discoverRuntimes,
  JUDGED_AFTER_MS,
  RUNTIME_PROTOCOL,
  runtimesAnnounced,
  STARTED_AFTER_ANNOUNCING_MS,
  strangersAmong,
  untilJudged,
} from '../../src/runtime-client.js';
import { runtimeDirectories } from '../../src/runtime-directories.js';
import { SERVER_VERSION } from '../../src/server-version.js';
import { shippedRuntimeDigest } from '../../src/setup.js';
import type { ChildProcess, SpawnSyncReturns } from '../../src/spawn.js';
import { spawnHidden, spawnSyncHidden } from '../../src/spawn.js';
import { asNumber, get, text } from '../support/json.js';
import { parseTextContent, textOf } from '../support/json-rpc.js';
import { MetProcesses } from '../support/met.js';
import { portOf } from '../support/regression/fake-language-server.js';
import { ENGINE_CALL_TIMEOUT_MS, stopItsRun } from '../support/regression/played-games.js';
import { FAKE_EDITOR_PID, withAPlayingEditor } from '../support/regression/playing-editor.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { delay } from '../support/regression/waiting.js';
import { listenOnAReservedPort, ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

/**
 * A server set up for a project answers about that project's game and no other.
 *
 * Two projects open in two harness sessions are two games announced on the same machine, and a
 * server that took whichever one it found would answer about somebody else's project with nothing
 * in the answer saying so. A caller naming a project still wins. This is only the default.
 */
export async function testAServerOnlyAnswersAboutItsOwnGame(): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'gdharness-own-'));
  const announced = join(root, 'announced');
  const mine = join(root, 'mine');
  mkdirSync(announced, { recursive: true });
  mkdirSync(mine, { recursive: true });
  writeFileSync(
    join(announced, `runtime-${process.pid}.json`),
    JSON.stringify({
      protocol: RUNTIME_PROTOCOL,
      pid: process.pid,
      port: 51_234,
      address: '127.0.0.1',
      project: { name: 'Elsewhere', path: join(root, 'elsewhere') },
      addon_version: SERVER_VERSION,
      addon_digest: shippedRuntimeDigest(),
    }),
    'utf8',
  );

  const server = new ServerProcess({
    env: {
      GDHARNESS_PROJECT: mine,
      GDHARNESS_RUNTIME_DIR: announced,
      GDHARNESS_RUNTIME_TIMEOUT_MS: '1500',
    },
  });
  try {
    await server.initialize('regression-test');
    const said = textOf(await server.request('tools/call', { name: 'runtime_inspect', arguments: {} })) ?? '';
    assert.match(
      said,
      /No running game is from /,
      `the one game running is another project's and should not be answered about: ${said}`,
    );
    assert.match(said, /Elsewhere/, 'and the refusal names the game that is running');
  } finally {
    await server.stop();
    sweep(root);
  }
}

/**
 * A runtime call naming no project reaches the game this server started from a git worktree.
 *
 * A worktree is another folder than the project the server was set up for. A bare call went to the
 * main checkout's game, another session's, and the worktree game's own pid was refused as another
 * project's. Reported by a game whose builder works in a worktree. The main checkout's game here is
 * an announcement nobody answers, so a call that reaches it fails, and naming the worktree is the
 * positive that always worked.
 */
export async function testARuntimeCallReachesTheGameStartedFromAWorktree(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('worktree runtime call regression skipped (Godot not found)');
    return;
  }
  const checkout = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-checkout-'));
  const worktree = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-worktree-'));
  const runtime = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-worktree-rt-'));
  writeFileSync(
    join(runtime, `runtime-${process.pid}.json`),
    JSON.stringify({
      protocol: RUNTIME_PROTOCOL,
      pid: process.pid,
      port: 51_235,
      address: '127.0.0.1',
      project: { name: 'Checkout', path: checkout },
      addon_version: SERVER_VERSION,
      addon_digest: shippedRuntimeDigest(),
    }),
    'utf8',
  );
  const server = new ServerProcess({
    env: {
      GODOT_PATH: godotPath,
      GDHARNESS_PROJECT: checkout,
      GDHARNESS_RUNTIME_DIR: runtime,
      GDHARNESS_RUNTIME_TIMEOUT_MS: '3000',
    },
  });
  const games = new MetProcesses();
  try {
    writeFileSync(
      join(worktree, 'project.godot'),
      '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Checkout"\n' +
        'run/main_scene="res://main.tscn"\n\n[autoload]\n\n' +
        'GdharnessRuntime="*res://addons/gdharness_runtime/runtime_autoload.gd"\n',
    );
    writeFileSync(join(worktree, 'main.tscn'), '[gd_scene format=3]\n\n[node name="Main" type="Node"]\n');
    cpSync(
      join('src', 'godot', 'addons', 'gdharness_runtime'),
      join(worktree, 'addons', 'gdharness_runtime'),
      { recursive: true },
    );
    await server.initialize('regression-test');
    const started = parseTextContent(
      await server.request(
        'tools/call',
        { name: 'editor_run', arguments: { projectPath: worktree, op: 'start', headless: true } },
        ENGINE_CALL_TIMEOUT_MS,
      ),
    );
    assert.equal(get(started, 'runtime', 'listening'), true, JSON.stringify(started));
    const game = asNumber(get(started, 'runtime', 'pid'));
    await games.meet(game);
    const answers: string[] = [];
    for (const which of [{}, { pid: game }, { projectPath: worktree }]) {
      const said =
        textOf(
          await server.request(
            'tools/call',
            { name: 'runtime_inspect', arguments: { depth: 1, ...which } },
            ENGINE_CALL_TIMEOUT_MS,
          ),
        ) ?? '';
      answers.push(`${JSON.stringify(which)}: ${said}`);
    }
    await stopItsRun(server);
    for (const answer of answers) {
      assert.match(answer, /"type":\s*"tree"/, `each call is answered by the worktree's game: ${answer}`);
    }
  } finally {
    await games.end();
    await server.stop();
    sweep(checkout);
    sweep(worktree);
    sweep(runtime);
  }
}

/**
 * A game is found wherever it announced itself, not only where this server would have.
 *
 * The two sides derive the path the same way and do not share an environment, which is the whole
 * bug: a game is started by the editor and inherits its variables, not the server's. Measured on
 * Windows, where an editor opened without TMP or TEMP set put its games in the Windows directory
 * while the server watched the user's and answered that no game was running.
 */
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

/**
 * A game that announced and went is not a project that never had one.
 *
 * Those are the same sentence today, and only one of them is something a caller can act on: the
 * game was there, it quit or was ended, and what it printed on the way is worth reading. A run
 * downstream announced on a port and its process was gone seconds later, and all the answer said
 * was that no game with the runtime addon is running, which is also what a project with no addon
 * installed is told.
 *
 * The sweep is what destroys the evidence. An announcement whose process has gone is deleted on the
 * way past, correctly, and after that nothing anywhere knows a game was ever there. So the going is
 * remembered as it happens rather than reconstructed, and the refusal reads that.
 *
 * A dead pid is the whole setup: no engine, and nothing that could still be running when the
 * assertions are made.
 */
export function testAGameThatAnnouncedAndWentIsSaidSo(): void {
  const root = mkdtempSync(join(tmpdir(), 'gdharness-went-'));
  try {
    const directory = join(root, 'gdharness');
    mkdirSync(directory, { recursive: true });
    // A process that has certainly ended: spawned to exit at once and waited for right here, so the
    // number names nothing by the time the sweep reads it.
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
    // The instrument: the sweep ran and did its job. Without this the refusal below could be the
    // one for an announcement nobody ever wrote.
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

    // A second and a third that went the same way are counted, so a game crashing three times in a
    // minute is not answered as one crash. The most recent is still the one named, because its
    // output is the one worth reading, and the count is what says the others happened.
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

    // The other project's game is not this project's answer. These directories are shared, and a
    // refusal about somebody else's crash would be the right shape about the wrong game.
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

/**
 * An announcement whose number has come round again is not a running game.
 *
 * The sweep read "a process with this pid exists" as "the game that wrote this is running", and
 * a number the operating system has handed out again satisfies the first exactly as the game did.
 * A shell downstream took the number of a game ended an hour before, and `editor_status` listed
 * that game as "still starting, or shutting down" through two further runs and a restart of the
 * editor. What a newcomer cannot have is the game's start: a game starts, boots and announces, so
 * its process began before its file was written, and a process that began after the file is one
 * that took the number afterwards.
 *
 * The operating system's answer is handed in, so the disagreement is supplied rather than waited
 * for. The rest of the judgement is held here too: the second the platforms round a start to
 * does not make a game a stranger, a platform that will not say leaves the announcement believed,
 * a fresh announcement is not asked about at all, a confirmation is believed for a while and asked
 * again once it has aged, a verdict is kept while the file is the same one, and a stranger stays
 * one without being asked again.
 */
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
    // Ended an hour ago. The number now belongs to something that started ten minutes ago.
    { file: file(101), pid: 101, writtenAt: anHourAgo },
    // Booted five seconds before it announced, the ordinary shape.
    { file: file(102), pid: 102, writtenAt: twoMinutesAgo },
    // Rounded to a second after its own announcement by a platform that rounds starts.
    { file: file(103), pid: 103, writtenAt: twoMinutesAgo },
    // A platform that will not say when it started.
    { file: file(104), pid: 104, writtenAt: twoMinutesAgo },
    // Announced ten seconds ago, by a process the platform would call a stranger if asked.
    { file: file(105), pid: 105, writtenAt: now - 10_000 },
  ];
  began.set(101, now - 10 * 60 * 1000);
  began.set(102, twoMinutesAgo - 5_000);
  began.set(103, twoMinutesAgo + STARTED_AFTER_ANNOUNCING_MS - 500);
  began.set(105, now - 1_000);

  // The look answers from what is decided, which is nothing yet, and does not wait for the question:
  // on Windows it is a query, and every discovery of the running games used to sit on it.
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

  // Believed for a while: the same sweep a second later asks nobody, and the stranger is still one.
  const again = strangersAmong(candidates, now + 1_000, startTimes);
  assert.deepEqual([...again], [file(101)], 'a verdict holds without being asked again');
  assert.equal(asked.length, 1, 'nobody is asked again inside the window');

  // Once the confirmation has aged, the confirmed ones are asked again and the stranger is not: a
  // number that was somebody else's does not become the game's by waiting. The fresh one has aged
  // into the question by now, and is judged the moment it is.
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

  // A file written again is a new announcement, whatever was decided about the old one: the game
  // that took the number back is asked about afresh, and it is the game.
  began.set(101, now - 30_000);
  const rewritten = [{ file: file(101), pid: 101, writtenAt: now - 20_000 }];
  const afterwards = now + CONFIRMED_FOR_MS + 2_000;
  // Not a stranger while its own question is out: the old file's verdict is not the new file's, and
  // the sweep deletes a stranger's announcement, which the game that took its number back would not
  // write again.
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

/**
 * The platform says when a process started, and the sweep acts on it.
 *
 * The case above supplies the operating system's answer. This one requires that there is one, for
 * a real process, on this platform. Every judgement above passes on a platform that never answers,
 * because an announcement nobody can judge is believed, so the answer is a dependency to assert
 * rather than assume. And the sweep is run against the real answer once: a live process whose
 * announcement is older than the process itself is swept as a game that has gone, and the same
 * process announced afresh is listed, so the sweep is what dropped it and not the file.
 */
export async function testAStaleAnnouncementWhoseNumberCameRoundIsSwept(): Promise<void> {
  const before = Date.now();
  const newcomer = spawnHidden(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  const root = mkdtempSync(join(tmpdir(), 'gdharness-came-round-'));
  try {
    const pid = newcomer.pid;
    assert.ok(typeof pid === 'number', 'the fixture needs a live process to have taken the number');
    const ended: SpawnSyncReturns<string> = spawnSyncHidden(process.execPath, ['--eval', ''], {
      encoding: 'utf8',
    });
    assert.ok(ended.pid > 0, 'and one that has gone, to be left out of the answer');

    const said = await startTimesOf([pid, process.pid, ended.pid]);
    const at = said.get(pid);
    assert.ok(at !== undefined, `the platform says when pid ${pid} started: ${JSON.stringify([...said])}`);
    assert.ok(
      at >= before - STARTED_AFTER_ANNOUNCING_MS && at <= Date.now() + STARTED_AFTER_ANNOUNCING_MS,
      `and the start it gives is the one just seen, to the second the platform rounds to: ${at} against ${before}`,
    );
    // And within what the platform's reading can be early by, and never late. ps dated a Linux start
    // from the boot time in whole seconds and then cut it to the second, up to two seconds early, and
    // a game's restart was refused as having begun before the run that made it. /proc's reading is
    // cut to the second and the tick, and a runner dated one 1008 ms early. macOS's ps cuts to the
    // second.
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
    assert.equal(said.has(ended.pid), false, 'a process that has gone is left out rather than made up');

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
    // The announcement of a game ended an hour ago, whose number the process above then took.
    announce();
    const anHourAgo = new Date(Date.now() - 60 * 60 * 1000);
    utimesSync(announcement, anHourAgo, anHourAgo);
    // Believed on the look that asks, and swept on the first look after the answer.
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

    // The same process announced now is a game: the sweep dropped the file for its age against the
    // process, not for the process or the file.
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

/**
 * An announcement on this protocol that does not say which addon wrote it is not a game.
 *
 * This release's runtime addon always names its version and digest, so a file without them was
 * written by something else, and a game asked on its word would be answered by code nothing here
 * can vouch for. The same file with both fields is the positive: the one difference between the two
 * is the pair.
 */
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

/**
 * An announcement that is still being written is left for the next look.
 *
 * The game opens its announcement empty and fills it in the same instant, and the start's wait
 * looks every fifty milliseconds. A look that landed between the two read nothing, and the sweep
 * took a file that would not parse for a game that had gone: the game then printed that it had
 * announced, the file was not there, and no wait ever found the run. A file that will not parse
 * under a live number is kept, and the same file read whole a moment later is the game. The
 * sweep still runs beside it: an unreadable file under a number nobody holds goes as before,
 * which is what shows the look happened at all.
 */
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

/**
 * The game's parent, or on Windows its grandparent, since the desktop helper starts the game.
 */
function keeperAbove(
  tree: NonNullable<Awaited<ReturnType<typeof processTree>>>,
  game: number,
): { command: string } | undefined {
  const parent = tree.get(tree.get(game)?.parent ?? 0);
  return parent?.command.includes('keeper.js') === true ? parent : tree.get(parent?.parent ?? 0);
}

/**
 * The environment a run is started with goes to it without passing through any command line.
 *
 * The launcher and the keeper were handed their spec as a command-line argument, base64 JSON, and
 * the spec carried the run's whole environment: the server's, API keys and harness tokens
 * included, readable by every process on the machine for as long as the keeper lived, which is as
 * long as the run. Reported by game-a as a security advisory against 1.0.30.
 *
 * A secret is put in the server's environment and a variable in the run's own. The game prints
 * both, which is the half that shows the environment still arrives. While the game is up, no
 * command line on the machine that runs the keeper carries either value, raw or in base64.
 */
export async function testARunsEnvironmentStaysOffCommandLines(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('environment off command lines regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-environment-'));
  const secret = `not-for-command-lines-${randomUUID()}`;
  const ownValue = `only-this-run-${randomUUID()}`;
  const server = new ServerProcess({
    env: { GODOT_PATH: godotPath, GDHARNESS_PROJECT: project, GDHARNESS_TEST_SECRET: secret },
  });
  let game: number;
  const met = new MetProcesses();
  try {
    writeFileSync(
      join(project, 'project.godot'),
      '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Environment"\n' +
        'run/main_scene="res://main.tscn"\n',
    );
    writeFileSync(
      join(project, 'main.gd'),
      'extends Node\n\n\nfunc _ready() -> void:\n' +
        '\tprint("secret=", OS.get_environment("GDHARNESS_TEST_SECRET"))\n' +
        '\tprint("own=", OS.get_environment("RUN_OWN_VALUE"))\n' +
        '\tget_tree().create_timer(20.0).timeout.connect(get_tree().quit)\n',
    );
    writeFileSync(
      join(project, 'main.tscn'),
      '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n' +
        '[node name="Main" type="Node"]\nscript = ExtResource("1")\n',
    );
    await server.initialize('regression-test');
    const started = await server.request(
      'tools/call',
      {
        name: 'editor_run',
        arguments: {
          projectPath: project,
          op: 'start',
          headless: true,
          runtimeWaitMs: 0,
          env: { RUN_OWN_VALUE: ownValue },
        },
      },
      ENGINE_CALL_TIMEOUT_MS,
    );
    const answer = parseTextContent(started);
    game = asNumber(get(answer, 'pid'));
    await met.meet(game);
    const transcript = text(get(answer, 'transcript'));

    let printed = '';
    for (let waited = 0; waited < 20_000 && !printed.includes('own='); waited += 250) {
      await delay(250);
      printed = existsSync(transcript) ? readFileSync(transcript, 'utf8') : '';
    }
    assert.match(
      printed,
      new RegExp(`secret=${secret}`),
      `the server's environment still reaches the game: ${printed}`,
    );
    assert.match(printed, new RegExp(`own=${ownValue}`), `and so does the run's own: ${printed}`);

    const tree = await processTree();
    assert.ok(
      tree !== undefined,
      `the platform should list its processes for this to prove anything: ${whyTheProcessTreeFailed() ?? 'no reason recorded'}`,
    );
    // The keeper holding this run: other keepers on the machine belong to other sessions' runs, and
    // one from an older version is exactly what this is about.
    const keeper = keeperAbove(tree, game);
    assert.ok(
      keeper?.command.includes('keeper.js') === true,
      `the keeper holding the run should be listed as the game's parent, or nothing was looked at: ${keeper?.command ?? 'none'}`,
    );
    const forms = [secret, ownValue].flatMap((value) => [
      value,
      Buffer.from(value, 'utf8').toString('base64url'),
      Buffer.from(value, 'utf8').toString('base64'),
    ]);
    for (const [pid, listed] of tree) {
      for (const form of forms) {
        assert.ok(
          !listed.command.includes(form),
          `pid ${pid}'s command line should not carry an environment value: ${listed.command.slice(0, 300)}`,
        );
      }
    }
    // Base64 of JSON does not line up with base64 of one value, so the spec's own shape is looked for
    // too: any long base64 run on the keeper's line is a spec being carried there.
    assert.doesNotMatch(
      keeper.command,
      /[A-Za-z0-9_-]{200,}/,
      `the keeper's command line should carry no encoded payload: ${keeper.command.slice(0, 300)}`,
    );
  } finally {
    await met.end();
    await server.stop();
    sweep(project);
  }
}

/**
 * A project's note is named the same before its directory exists and after, through a link.
 *
 * The name resolved links only in a path that existed, and a server creates its project's
 * directory as it starts by writing into `.godot`. Where the path ran through a link, as a macOS
 * temporary directory runs through `/var`, a note written before the server started and one read
 * after were two files, and the server said no game was running. Found on the macOS engine leg.
 */
export function testANoteIsNamedTheSameBeforeAndAfterItsProjectExists(): void {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'gdharness-note-name-')));
  try {
    const real = join(root, 'real');
    const link = join(root, 'link');
    mkdirSync(real);
    symlinkSync(real, link, 'junction');
    const before = runRecordPath(join(link, 'project'), root);
    mkdirSync(join(real, 'project'));
    assert.equal(
      runRecordPath(join(link, 'project'), root),
      before,
      'the note is the same file once the project directory exists',
    );
    assert.equal(
      runRecordPath(join(real, 'project'), root),
      before,
      'and the same file whichever spelling reaches the directory',
    );
  } finally {
    sweep(root);
  }
}

/**
 * A runtime call with no pid reaches the game this server holds when several are running.
 *
 * A bench fans out to workers from the same project, and every runtime call from the session that
 * started the bench was refused with "pass pid" from the moment the first worker announced: the
 * caller had started one game and was asked which of thirty-two it meant. The run this server
 * started or plays is the one meant when nothing says otherwise, and the answer says so under
 * `answeredBy` when it was a choice, so a worker's answer is never read as the bench's. A pid
 * still picks a worker.
 *
 * Fake games answer the calls: a socket each, since what is measured is which one was asked.
 */
export async function testARuntimeCallReachesThisServersOwnGame(): Promise<void> {
  const processes: ChildProcess[] = [];
  const sockets: Server[] = [];
  const aGame = async (name: string): Promise<{ pid: number; port: number }> => {
    const process_ = spawnHidden(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      stdio: 'ignore',
    });
    processes.push(process_);
    assert.ok(typeof process_.pid === 'number', 'the fixture needs live processes to announce');
    const answering = createServer((socket) => {
      socket.setEncoding('utf8');
      socket.write(`${JSON.stringify({ type: 'welcome', protocol: RUNTIME_PROTOCOL })}\n`);
      let buffered = '';
      socket.on('data', (chunk: string) => {
        buffered += chunk;
        let newline = buffered.indexOf('\n');
        while (newline !== -1) {
          const line = buffered.slice(0, newline);
          buffered = buffered.slice(newline + 1);
          newline = buffered.indexOf('\n');
          const asked: unknown = JSON.parse(line);
          // A capture is answered through the file the server named, as the addon answers it.
          const into = get(asked, 'params', 'output_path');
          if (get(asked, 'command') === 'capture_screenshot' && typeof into === 'string') {
            writeFileSync(into, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
            socket.write(
              `${JSON.stringify({ id: get(asked, 'id'), type: 'screenshot_file', path: into, width: 1, height: 1, format: 'png' })}\n`,
            );
            continue;
          }
          socket.write(`${JSON.stringify({ id: get(asked, 'id'), type: 'tree', game: name })}\n`);
        }
      });
      socket.on('error', () => undefined);
    });
    sockets.push(answering);
    await listenOnAReservedPort(answering);
    return { pid: process_.pid, port: portOf(answering) };
  };
  const announce = (runtimeDir: string, project: string, game: { pid: number; port: number }): void => {
    writeFileSync(
      join(runtimeDir, `runtime-${game.pid}.json`),
      JSON.stringify({
        protocol: RUNTIME_PROTOCOL,
        pid: game.pid,
        port: game.port,
        address: '127.0.0.1',
        project: { name: 'Played', path: project },
        addon_version: SERVER_VERSION,
        addon_digest: shippedRuntimeDigest(),
        editor_pid: FAKE_EDITOR_PID,
      }),
      'utf8',
    );
  };
  let bench: { pid: number; port: number } | null = null;
  let worker: { pid: number; port: number } | null = null;
  try {
    await withAPlayingEditor(
      ({ adapter, project, runtimeDir }) =>
        async (tool) => {
          if (tool === 'play_scene') {
            // The bench announces inside the wait and is tied to the run. Its worker, which it
            // opened for itself and which inherited the same mark, announces from the body once the
            // start has answered: on a timer from here both could be announced before the wait
            // began, when a loaded runner is slow over the rest of the start, and then which one
            // was tied would come down to the order the directory lists them in.
            bench = await aGame('bench');
            worker = await aGame('worker');
            const ours = bench;
            setTimeout(() => {
              announce(runtimeDir, project, ours);
            }, 100);
            return { ok: true, playing: true, scenePath: 'res://main.tscn', debugPort: adapter };
          }
          if (tool === 'playing_status') {
            return { ok: true, playing: true, scenePath: 'res://main.tscn', debugPort: adapter };
          }
          return { ok: true };
        },
      async ({ server, project, runtimeDir, start }) => {
        const started = await start(3_000);
        assert.ok(bench !== null && worker !== null, 'the play should have opened both games');
        assert.equal(get(started.answer, 'runtime', 'pid'), bench.pid, JSON.stringify(started.answer));
        announce(runtimeDir, project, worker);

        const inspect = async (extra: Record<string, unknown>): Promise<unknown> =>
          parseTextContent(
            await server.request(
              'tools/call',
              { name: 'runtime_inspect', arguments: { op: 'tree', nodePath: '/root', ...extra } },
              60_000,
            ),
          );
        const unnamed = await inspect({});
        assert.equal(
          get(unnamed, 'game'),
          'bench',
          `a call naming no pid reaches the game this server holds: ${JSON.stringify(unnamed)}`,
        );
        assert.equal(
          get(unnamed, 'answeredBy'),
          bench.pid,
          `and says which game that was, since there were several: ${JSON.stringify(unnamed)}`,
        );
        const named = await inspect({ pid: worker.pid });
        assert.equal(get(named, 'game'), 'worker', `a pid still picks the worker: ${JSON.stringify(named)}`);
        assert.equal(
          get(named, 'answeredBy'),
          undefined,
          `and a game the caller named is not reported as chosen for them: ${JSON.stringify(named)}`,
        );
        // A capture answers with an image and a sentence rather than a record, so the sentence
        // says which game it came from when that was a choice.
        const captured = await server.request(
          'tools/call',
          { name: 'runtime_capture', arguments: { op: 'screenshot' } },
          60_000,
        );
        assert.match(
          textOf(captured) ?? '',
          new RegExp(`Screenshot captured: 1x1 png from pid ${bench.pid}, the game this server holds`),
          `a capture names the game it came from: ${textOf(captured)}`,
        );

        // Issue #614: the picture saved as a file for somebody to open later, outside the project.
        const kept = mkdtempSync(join(tmpdir(), 'gdharness-kept-capture-'));
        try {
          const saveAt = join(kept, 'screen.png');
          const capture = async (outputPath: string): Promise<string> =>
            textOf(
              await server.request(
                'tools/call',
                { name: 'runtime_capture', arguments: { op: 'screenshot', outputPath } },
                60_000,
              ),
            ) ?? '';
          const saved = await capture(saveAt);
          assert.match(saved, /Saved to .*screen\.png/, saved);
          assert.ok(existsSync(saveAt), `the capture was written where it says: ${saved}`);
          assert.deepEqual(
            [...readFileSync(saveAt)],
            [0x89, 0x50, 0x4e, 0x47],
            'the file holds the picture the game wrote',
          );
          const again = await capture(saveAt);
          assert.match(again, /already exists\. A capture is not written over a file/, again);
          const intoTheGame = await capture(join(project, 'screen.png'));
          assert.match(intoTheGame, /is inside the project/, intoTheGame);
          assert.equal(existsSync(join(project, 'screen.png')), false, 'and nothing was written there');
        } finally {
          sweep(kept);
        }
      },
      { realAddon: true },
    );
  } finally {
    for (const answering of sockets) {
      answering.close();
    }
    for (const process_ of processes) {
      if (process_.exitCode === null) {
        process_.kill();
      }
    }
  }
}
