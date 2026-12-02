import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  closeSync,
  cpSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import type { Server } from 'node:net';
import { createConnection, createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { WebSocket } from 'ws';
import { alive, exitOf } from '../../src/alive.js';
import { bootNotePath, MAIN_SCENE, readBootNote } from '../../src/boot-note.js';
import { engineJobName, retireHelper } from '../../src/desktop.js';
import { heldRunSaid, KEPT_RUN_DIRECTORIES, sweepRunDirectories } from '../../src/engine-launch.js';
import { SLOT_COUNT_VARIABLE } from '../../src/engine-slots.js';
import type { DebugRequest } from '../../src/game-debugger.js';
import {
  DEBUG_REQUESTS,
  debugRequestOf,
  framesOf,
  GameDebugger,
  shownValue,
} from '../../src/game-debugger.js';
import { GameLog } from '../../src/game-log.js';
import type { GodotProcess } from '../../src/godot-process.js';
import type { DebuggerMessage, SentValue } from '../../src/godot-variant.js';
import { DebuggerStream, framedCommand } from '../../src/godot-variant.js';
import {
  askTheKeepersDebugger,
  askTheKeeperToStop,
  endedOnce,
  listenForTheServer,
} from '../../src/keeper-channel.js';
import { isSameDirectory } from '../../src/paths.js';
import {
  descendantsIn,
  linuxStartEarliest,
  processTree,
  readCommandLine,
  startTimesOf,
  whyTheProcessTreeFailed,
} from '../../src/process-children.js';
import {
  judgeAnnouncedGame,
  judgeRun,
  readLatestRun,
  runningAs,
  runRecordPath,
} from '../../src/run-record.js';
import { currentRunner, runLine } from '../../src/runner.js';
import type { RuntimeEndpoint } from '../../src/runtime-client.js';
import {
  CONFIRMED_FOR_MS,
  CONSOLE_BOUNDARY,
  chooseRuntime,
  consoleBoundaryAt,
  discoverRuntimes,
  errorReportOf,
  JUDGED_AFTER_MS,
  RUNTIME_PROTOCOL,
  reportAlreadyInTranscript,
  runtimesAnnounced,
  STARTED_AFTER_ANNOUNCING_MS,
  strangersAmong,
  untilJudged,
} from '../../src/runtime-client.js';
import { runtimeDirectories } from '../../src/runtime-directories.js';
import {
  endedPreviousRun,
  endedToStartThis,
  leftRunningNote,
  previousRunHow,
  previousRunLeft,
  runtimeVerdict,
} from '../../src/server/game-start.js';
import { stopVerdict } from '../../src/server/project-stop.js';
import { enterASilentCrash } from '../../src/server/run-facts.js';
import { endedWithoutACode, noCodeWillCome } from '../../src/server/run-output.js';
import { PLAY_STARTS_WITHIN_MS, runIsUp } from '../../src/server/run-wait.js';
import { ourRunEnded } from '../../src/server/runtime-calls.js';
import { runtimeMismatch, SERVER_VERSION } from '../../src/server-version.js';
import {
  installAddons,
  installedEditorDigest,
  installedRuntimeDigest,
  shippedEditorDigest,
  shippedRuntimeDigest,
} from '../../src/setup.js';
import type { ChildProcess, SpawnSyncReturns } from '../../src/spawn.js';
import { runHidden, spawnHidden, spawnSyncHidden } from '../../src/spawn.js';
import {
  exitDateOf,
  followSuccessor,
  RESTARTED_WITHIN_MS,
  successorAmong,
  watchExit,
} from '../../src/successor.js';
import { theGamePicked } from '../../src/tool-definitions.js';
import { greeting } from '../support/greeting.js';
import { asArray, asNumber, asObject, get, text } from '../support/json.js';
import { isRecord, parseTextContent, textOf } from '../support/json-rpc.js';
import { endWhatAnnouncedIn, MetProcesses } from '../support/met.js';
import { runnerPrefix } from '../support/regression/class-lists.js';
import { frameJsonRpc, portOf } from '../support/regression/fake-language-server.js';
import { killTheTree } from '../support/regression/other-project-editor.js';
import { ENGINE_CALL_TIMEOUT_MS, stopItsRun, WINDOWED_BOOT_MS } from '../support/regression/played-games.js';
import { FAKE_EDITOR_PID, standInEngine, withAPlayingEditor } from '../support/regression/playing-editor.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { cameTrue, lockIsHeld } from '../support/regression/stand-in-engines.js';
import { withStdioServer } from '../support/regression/stdio-server.js';
import { answeredWithin, delay, isAlive, sweepAKeeperCase } from '../support/regression/waiting.js';
import { listenOnAReservedPort, reservePort, ServerProcess } from '../support/server.js';
import { slotCountForEngines } from '../support/slots.js';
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
 * How long three engines of one bench are given to announce between them.
 *
 * Thirty seconds was sized to a machine doing nothing else, and this machine does: another
 * project's six headless engines were running when this failed, with the commit charge at 55 GB
 * of an 85 GB limit, and nothing announced in the window at all. What binds an engine starting is
 * the commit charge rather than free memory, measured downstream on the same machine the same
 * day, and an engine that cannot commit either starts slowly or comes up with nothing loaded. So
 * this is sized to three cold boots on a machine under load rather than to three on a quiet one:
 * the assertion is unchanged, and what it no longer does is fail about the neighbours.
 */
const BENCH_ANNOUNCE_MS = 90_000;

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
  let game = 0;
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
 * A stop that signalled nothing says so in the fields a caller reads, and so does a start.
 *
 * The stop refuses to signal a pid that no longer answers as the process the run was started as,
 * and said so only in a warning among the entries, beside `stopped: true`, an `endedPid` and a
 * note saying the process was ended. Reported by game-b: the game went on running after two
 * stops that both said it had been ended. A refusal needs a recycled pid to reach through a
 * server, which no fixture can arrange, so the verdict is rendered for every ending instead.
 */
export function testAStopThatSignalsNothingSaysSo(): void {
  const refused = stopVerdict({
    wasRunning: true,
    ending: 'refused',
    endedPid: 4242,
    throughEditor: false,
    exitSignal: null,
    clean: true,
  });
  assert.equal(refused.stopped, false, 'a stop that signalled nothing did not stop anything');
  assert.equal(refused.notSignalled, 4242, 'and names the pid it left alone');
  assert.equal(refused.endedPid, undefined, 'which it does not call ended');
  assert.equal(refused.clean, undefined, 'and gives no verdict on a run that is still going');
  assert.match(
    refused.note,
    /^Nothing was ended: pid 4242 /,
    `the note says nothing was ended: ${refused.note}`,
  );
  assert.doesNotMatch(refused.note, /was ended\./, `and nowhere that it was: ${refused.note}`);
  const why = 'that process started 14 seconds after the run had';
  const said = stopVerdict({
    wasRunning: true,
    ending: 'refused',
    endedPid: 4242,
    throughEditor: false,
    exitSignal: null,
    clean: true,
    notEndedBecause: why,
  }).note;
  assert.ok(said.includes(`(${why})`), `a refusal names the property the pid failed on: ${said}`);

  // A start that ends the run before it says the same two things a stop does.
  assert.deepEqual(previousRunHow({ pid: 7, ending: 'gone', through: 'keeper' }), {
    endedPreviousRunThrough: 'keeper',
  });
  assert.deepEqual(previousRunHow({ pid: 7, ending: 'lingering', through: 'signal' }), {
    endedPreviousRunThrough: 'signal',
  });
  assert.deepEqual(previousRunHow({ pid: 7, ending: 'refused', notEndedBecause: why }), {
    previousRunLeftBecause: why,
  });
  assert.deepEqual(previousRunHow(null), {}, 'a start with no run before it says nothing of one');

  const gone = stopVerdict({
    wasRunning: true,
    ending: 'gone',
    endedPid: 4242,
    throughEditor: false,
    exitSignal: 'SIGTERM',
    clean: false,
  });
  assert.equal(gone.stopped, true, 'a run the signal ended is stopped');
  assert.equal(gone.endedPid, 4242, 'under the pid it was ended by');
  assert.equal(gone.notSignalled, undefined, 'with nothing left unsignalled');
  assert.equal(gone.clean, false, 'and its verdict counts its errors');
  assert.match(gone.note, /^The process named under endedPid was ended\. It was ended by SIGTERM/, gone.note);
  assert.equal(gone.withChildren, true, 'and goes on to say what became of what it started');

  const lingering = stopVerdict({
    wasRunning: true,
    ending: 'lingering',
    endedPid: 4242,
    throughEditor: false,
    exitSignal: null,
    clean: true,
  });
  assert.equal(lingering.stopped, false, 'a run still going after the wait has not stopped');
  assert.equal(lingering.stillGoing, 4242, 'and the process still going is named');
  assert.equal(lingering.endedPid, undefined, 'and not as ended');
  assert.equal(lingering.clean, undefined, 'with no verdict on a run that is not over');
  assert.match(
    lingering.note,
    /^pid 4242 was told to end and was still running \d+ seconds later/,
    lingering.note,
  );

  const over = stopVerdict({
    wasRunning: false,
    ending: 'gone',
    endedPid: 4242,
    throughEditor: false,
    exitSignal: null,
    clean: true,
  });
  assert.match(over.note, /^This run was over before the stop/, over.note);
  assert.equal(over.withChildren, false, 'a run already over says nothing about what it started');

  const played = stopVerdict({
    wasRunning: true,
    ending: 'gone',
    endedPid: null,
    throughEditor: true,
    exitSignal: null,
    clean: true,
  });
  assert.match(
    played.note,
    /^The editor was asked to stop the scene it is playing\. Its game had not announced/,
    played.note,
  );

  // The start that tried to end the run before it.
  const left = { pid: 4242, ending: 'refused' } as const;
  assert.equal(endedPreviousRun(left), undefined, 'a start that ended nothing says it ended nothing');
  assert.equal(previousRunLeft(left), 4242, 'and names the run it left going');
  assert.match(
    endedToStartThis(left),
    /pid 4242, was not ended: .*nothing was signalled/,
    endedToStartThis(left),
  );
  const ended = { pid: 4242, ending: 'gone' } as const;
  assert.equal(endedPreviousRun(ended), 4242, 'a start that ended a run names it');
  assert.equal(previousRunLeft(ended), undefined, 'and leaves nothing going');
  assert.match(endedToStartThis(ended), /pid 4242, was ended to start this one/, endedToStartThis(ended));
  const slow = { pid: 4242, ending: 'lingering' } as const;
  assert.equal(endedPreviousRun(slow), undefined, 'a run still going after the wait was not ended');
  assert.equal(previousRunLeft(slow), 4242, 'and is named as left going beside the new one');
  assert.match(
    endedToStartThis(slow),
    /pid 4242, was told to end to start this one and was still running \d+ seconds later, so it is running beside this one/,
    endedToStartThis(slow),
  );
  const unnumbered = { pid: null, ending: 'refused' } as const;
  assert.equal(previousRunLeft(unnumbered), undefined, 'a run with no number has none to name');
  assert.equal(
    endedPreviousRun({ pid: null, ending: 'gone' }),
    true,
    'and one ended with none is still said',
  );
}

/**
 * A game given `-e` or `--editor` as its own argument is not an editor.
 *
 * The identity check refuses a process whose command line carries the editor flag, and read the
 * whole line, so a run started with `args: ["-e"]`, which the engine puts after `--` for the game,
 * could never be stopped: it read as the editor of its own project.
 */
export function testAGamesOwnArgumentsDoNotMakeItAnEditor(): void {
  const project = join(tmpdir(), 'identity-project');
  const record = {
    pid: 1,
    transcript: join(tmpdir(), 'none.log'),
    startedAt: Date.now(),
    startedBy: Date.now(),
    projectPath: project,
    arguments: [],
    command: join(tmpdir(), 'godot.exe'),
  };
  const line = (rest: string) =>
    ({ kind: 'commandLine', text: `${record.command} --path ${project}${rest}` }) as const;
  assert.equal(judgeRun(record, line(' -- -e'), 'confirmed'), true, 'the game given -e is still the run');
  assert.equal(judgeRun(record, line(' -- --editor'), 'confirmed'), true, 'and given --editor');
  assert.equal(judgeRun(record, line(' -e'), 'confirmed'), false, 'the engine given -e is the editor');
  assert.equal(judgeRun(record, line(' --editor -- x'), 'confirmed'), false, 'before the separator too');

  // The project as a path rather than as text: as globalize_path spells it, which is how a game that
  // restarts itself names it, and not a project whose name merely begins with this one's.
  const named = (path: string) =>
    ({ kind: 'commandLine', text: `${record.command} --path ${path}` }) as const;
  const forward = `${project.replaceAll('\\', '/')}/`;
  assert.equal(judgeRun(record, named(forward), 'confirmed'), true, `${forward} is the project`);
  if (process.platform === 'win32') {
    assert.equal(judgeRun(record, named(forward.toUpperCase()), 'confirmed'), true, 'in any case on Windows');
  }
  assert.equal(judgeRun(record, named(`${project}-other`), 'confirmed'), false, 'a project beside it is not');
  assert.equal(
    judgeRun(record, { kind: 'commandLine', text: `${record.command} ${project}` }, 'confirmed'),
    true,
    'a line without --path is still searched',
  );

  // The same reading where a command line is taken apart rather than searched.
  assert.equal(
    readCommandLine(`godot --path ${project} -- -e`).editor,
    false,
    'a game given -e is not an editor',
  );
  assert.equal(readCommandLine(`godot -e --path ${project}`).editor, true, 'an engine given it is');
  assert.equal(
    readCommandLine(`godot --headless -- --path ${project}`).projectPath,
    null,
    "and a --path among the game's own arguments points the engine nowhere",
  );
  assert.equal(
    readCommandLine('godot --path C:/Games/My%20Game --remote-debug tcp://127.0.0.1:6007').projectPath,
    'C:/Games/My Game',
    'the editor writes a space in the project path as %20, and the engine reads it back as a space',
  );

  // Whether the run is one job that quits, which is what tells a gate's import from an editor.
  assert.equal(readCommandLine(`godot --headless --path ${project} --import`).oneShot, '--import');
  assert.equal(
    readCommandLine(`godot -e --headless --path ${project} --quit-after 600`).oneShot,
    '--quit-after',
  );
  assert.equal(
    readCommandLine(`godot -e --headless --path ${project}`).oneShot,
    null,
    'an editor is not one',
  );
  assert.equal(
    readCommandLine(`godot --path ${project} -- --import`).oneShot,
    null,
    "and an option among the game's own arguments is not the engine's",
  );
}

/**
 * A game a stop is asked to end by its number is judged from its announcement and its command line.
 *
 * There is no record of how such a game was started, so the judgement is stricter than a run's:
 * the whole command line, this project's engine run with no editor flag, and a start no later than
 * the announcement allows. Every way it can fail is a way a number can belong to something else.
 */
export function testAnAnnouncedGameIsJudgedBeforeItIsEnded(): void {
  const project = join(tmpdir(), 'announced-project');
  const announcedAt = Date.now();
  const running = (line: string, startedAt: number | null = announcedAt - 3_000) =>
    ({ kind: 'commandLine', text: line, ...(startedAt === null ? {} : { startedAt }) }) as const;
  const game = `godot.exe --path ${project} --remote-debug tcp://127.0.0.1:6007`;
  assert.equal(
    judgeAnnouncedGame(running(game), project, announcedAt)?.executable,
    'godot.exe',
    "this project's engine run, started before it announced, is the game",
  );
  assert.equal(
    judgeAnnouncedGame(running(`${game} -- -e`), project, announcedAt)?.executable,
    'godot.exe',
    'and stays one when its own arguments carry -e',
  );
  assert.equal(
    judgeAnnouncedGame(running(game, announcedAt + 60_000), project, announcedAt),
    null,
    'a process that started after the announcement took the number from the game',
  );
  assert.equal(
    judgeAnnouncedGame(running(game, null), project, announcedAt),
    null,
    'a platform that will not say when it started has not said yes',
  );
  assert.equal(
    judgeAnnouncedGame(running(`godot.exe -e --path ${project}`), project, announcedAt),
    null,
    "the project's editor is not its game",
  );
  assert.equal(
    judgeAnnouncedGame(running(`godot.exe --path ${join(tmpdir(), 'elsewhere')}`), project, announcedAt),
    null,
    "another project's game is not this one's",
  );
  assert.equal(
    judgeAnnouncedGame(
      { kind: 'image', text: 'godot.exe', startedAt: announcedAt - 3_000 },
      project,
      announcedAt,
    ),
    null,
    'an executable name says nothing about the project',
  );
  assert.equal(judgeAnnouncedGame(null, project, announcedAt), null, 'nor does no answer');
}

/**
 * Another project's run leaves ours stoppable, by the server that started it and by the next.
 *
 * When every run on the machine wrote one note, a run started for another project overwrote ours.
 * The server that started ours then checked the pid against that note, found another project's
 * run, and signalled nothing. A server started after a reconnect found no run of ours at all.
 * Reported by game-a and by game-b, whose sessions run side by side.
 *
 * The other project's run is written into its own note. Then one run of ours is stopped by a
 * server that never saw it start, and a second by the server that started it with its own note
 * gone, which leaves only what that server holds to say the pid is still the run.
 */
export async function testAnotherProjectsRunLeavesOursStoppable(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('another project run regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-ours-'));
  const theirs = join(realpathSync(tmpdir()), 'gdharness-theirs-not-created');
  const runtime = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-ours-runtime-'));
  const env = { GODOT_PATH: godotPath, GDHARNESS_PROJECT: project, GDHARNESS_RUNTIME_DIR: runtime };
  const first = new ServerProcess({ env });
  let second: ServerProcess | null = null;
  const games = new MetProcesses();
  const began = Date.now();
  const theirNote = JSON.stringify({
    pid: process.pid,
    transcript: join(runtime, 'theirs.log'),
    startedAt: began,
    startedBy: began,
    projectPath: theirs,
    arguments: ['--path', theirs],
    command: godotPath,
  });
  const theirRunStarts = (): void => {
    const own = runRecordPath(theirs, runtime);
    mkdirSync(dirname(own), { recursive: true });
    writeFileSync(own, theirNote);
  };
  const start = async (server: ServerProcess): Promise<number> => {
    const started = await server.request(
      'tools/call',
      {
        name: 'editor_run',
        arguments: { projectPath: project, op: 'start', headless: true, runtimeWaitMs: 0 },
      },
      ENGINE_CALL_TIMEOUT_MS,
    );
    const pid = asNumber(get(parseTextContent(started), 'pid'));
    await games.meet(pid);
    assert.ok(isAlive(pid), `the run should be going: ${textOf(started)}`);
    return pid;
  };
  const stop = async (server: ServerProcess, pid: number, what: string): Promise<void> => {
    const stopped = await server.request(
      'tools/call',
      { name: 'editor_run', arguments: { op: 'stop' } },
      ENGINE_CALL_TIMEOUT_MS,
    );
    const answer = parseTextContent(stopped);
    assert.equal(
      get(answer, 'stopped'),
      true,
      `${what}: the stop should have ended the run: ${textOf(stopped)}`,
    );
    assert.equal(get(answer, 'endedPid'), pid, `${what}: and named it: ${textOf(stopped)}`);
    for (let waited = 0; waited < 10_000 && isAlive(pid); waited += 250) {
      await delay(250);
    }
    assert.equal(isAlive(pid), false, `${what}: and pid ${pid} should be gone`);
  };
  try {
    writeFileSync(
      join(project, 'project.godot'),
      '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Ours"\n' +
        'run/main_scene="res://main.tscn"\n',
    );
    writeFileSync(
      join(project, 'main.gd'),
      'extends Node\n\n\nfunc _ready() -> void:\n\tget_tree().create_timer(90.0).timeout.connect(get_tree().quit)\n',
    );
    writeFileSync(
      join(project, 'main.tscn'),
      '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n' +
        '[node name="Main" type="Node"]\nscript = ExtResource("1")\n',
    );
    await first.initialize('regression-test');

    const firstGame = await start(first);
    theirRunStarts();
    const serverPid = first.child.pid;
    assert.ok(serverPid !== undefined, 'the server should have a pid');
    await killTheTree(serverPid);
    await delay(1_000);
    assert.ok(isAlive(firstGame), `the run should outlive its server: pid ${firstGame}`);
    second = new ServerProcess({ env });
    await second.initialize('regression-test');
    await stop(second, firstGame, 'a server that never saw it start');

    const secondGame = await start(second);
    theirRunStarts();
    const ours = runRecordPath(project, runtime);
    assert.ok(existsSync(ours), `the run should have left its note at ${ours}`);
    // When its pid came back, which the judging cases all hand in: a keeper that stopped writing it
    // would leave every stop of a slow launch refusing its own game, and pass all of them.
    const note: unknown = JSON.parse(readFileSync(ours, 'utf8'));
    const asked = asNumber(get(note, 'startedAt'));
    const by = asNumber(get(note, 'startedBy'));
    assert.ok(
      by >= asked && by <= Date.now(),
      `the note says when the pid came back: ${JSON.stringify(note)}`,
    );
    rmSync(ours);
    await stop(second, secondGame, 'the server that started it');
    assert.equal(
      readFileSync(runRecordPath(theirs, runtime), 'utf8'),
      theirNote,
      "and the other project's note is left as it was",
    );
  } finally {
    await games.end();
    await first.stop().catch(() => undefined);
    await second?.stop();
    sweep(project);
    sweep(runtime);
  }
}

/**
 * A run can be started on an engine other than the server's, named by godot, so a patched engine
 * can be proved on a game. editor_run took none, and changing GODOT_PATH swapped the whole server.
 * The other engine here is the same binary at another path, which only that run's process can have.
 */
export async function testARunCanBeStartedOnAnotherEngine(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('another engine regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-other-engine-'));
  const runtime = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-other-engine-runtime-'));
  const other = join(
    mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-other-godot-')),
    basename(godotPath),
  );
  const server = new ServerProcess({
    env: { GODOT_PATH: godotPath, GDHARNESS_PROJECT: project, GDHARNESS_RUNTIME_DIR: runtime },
  });
  const games = new MetProcesses();
  const run = async (args: Record<string, unknown>): ReturnType<ServerProcess['request']> =>
    await server.request(
      'tools/call',
      {
        name: 'editor_run',
        arguments: {
          projectPath: project,
          ...(args['op'] === 'start' ? { headless: true, runtimeWaitMs: 0 } : {}),
          ...args,
        },
      },
      ENGINE_CALL_TIMEOUT_MS,
    );
  const startedOn = async (godot?: string): Promise<{ answer: unknown; line: string }> => {
    const started = await run({ op: 'start', ...(godot === undefined ? {} : { godot }) });
    const answer = parseTextContent(started);
    const pid = asNumber(get(answer, 'pid'));
    await games.meet(pid);
    const line = (await runningAs(pid))?.text ?? '';
    const stopped = parseTextContent(
      await server.request(
        'tools/call',
        { name: 'editor_run', arguments: { op: 'stop' } },
        ENGINE_CALL_TIMEOUT_MS,
      ),
    );
    assert.equal(get(stopped, 'endedPid'), pid, `the stop ends that run: ${JSON.stringify(stopped)}`);
    return { answer, line };
  };
  try {
    try {
      linkSync(godotPath, other);
    } catch {
      cpSync(godotPath, other);
    }
    writeFileSync(
      join(project, 'project.godot'),
      'config_version=5\n\n[application]\nconfig/name="Other"\nrun/main_scene="res://main.tscn"\n',
    );
    writeFileSync(
      join(project, 'main.gd'),
      'extends Node\n\n\nfunc _ready() -> void:\n\tget_tree().create_timer(90.0).timeout.connect(get_tree().quit)\n',
    );
    writeFileSync(
      join(project, 'main.tscn'),
      '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n' +
        '[node name="Main" type="Node"]\nscript = ExtResource("1")\n',
    );
    await server.initialize('regression-test');

    const onOther = await startedOn(other);
    assert.ok(onOther.line.includes(other), `the run's process is the other engine: ${onOther.line}`);
    const named = String(get(onOther.answer, 'engineNote'));
    assert.ok(
      /^This ran Godot \d+\.\d+/.test(named) && named.endsWith(` at ${other}, which godot names.`),
      `the answer names the engine and its version: ${named}`,
    );
    const onOwn = await startedOn();
    assert.ok(
      onOwn.line.includes(godotPath) && !onOwn.line.includes(other),
      `the next run is on the server's engine again: ${onOwn.line}`,
    );
    assert.equal(get(onOwn.answer, 'engineNote'), undefined, 'and names none');

    const check = await run({ op: 'check', godot: other });
    const checked = parseTextContent(check);
    assert.equal(get(checked, 'booted'), true, textOf(check) ?? '');
    assert.match(String(get(checked, 'engineNote')), /which godot names\.$/, 'a check names it too');

    const bare = textOf(await run({ op: 'start', godot: 'godot.exe' })) ?? '';
    assert.match(bare, /godot must be an absolute path, not "godot\.exe"/);
    const missing = join(dirname(other), 'none', basename(other));
    const absent = textOf(await run({ op: 'start', godot: missing })) ?? '';
    assert.ok(absent.includes(`godot names ${missing}, which does not exist.`), absent);
    const folder = dirname(other);
    const inFolder = textOf(await run({ op: 'start', godot: folder })) ?? '';
    assert.ok(inFolder.includes(`godot names ${folder}, which is a folder, not a program.`), inFolder);
    const printed = (await runHidden(process.execPath, ['--version'])).stdout.trim();
    const noEngine = textOf(await run({ op: 'start', godot: process.execPath })) ?? '';
    assert.ok(
      noEngine.includes(
        `godot names ${process.execPath}, which is not a Godot engine: --version printed ${JSON.stringify(printed)}.`,
      ),
      noEngine,
    );
  } finally {
    await games.end();
    await server.stop();
    sweep(project);
    sweep(runtime);
    sweep(dirname(other));
  }
}

/**
 * A game of this project that no note names is ended by its number, and nothing else is.
 *
 * A server before a reconnect that left no note, which every server before per-project notes could
 * do by having its note overwritten, left a game the next server could see announced and could not
 * end: `editor_run stop` took no pid, and the refusal told the caller to end it by hand. Reported
 * by game-a, who ended it by asking it to quit through runtime_invoke, which a game
 * held at a breakpoint would not have answered.
 *
 * The run is started and its server killed, and the note is taken away, so the next server finds
 * the game only by its announcement. A stop without the number is refused and names it. A number
 * that is not a game of this project is refused and signals nothing, and so is one announced for
 * this project whose process is not its engine. The game's number ends it.
 */
export async function testAGameNoNoteNamesIsStoppedByItsNumber(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('stopped by its number regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-by-number-'));
  const runtime = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-by-number-runtime-'));
  const env = { GODOT_PATH: godotPath, GDHARNESS_PROJECT: project, GDHARNESS_RUNTIME_DIR: runtime };
  // Something alive whose number is not a game of this project, to be refused.
  const bystander = spawnHidden(process.execPath, ['--eval', 'setTimeout(() => {}, 120_000)', project], {
    stdio: 'ignore',
  });
  // The first server is started as one started from an editor's terminal would be, with that
  // editor's pid in its environment. A game it starts is not that editor's, and announced as its.
  const first = new ServerProcess({ env: { ...env, GDHARNESS_EDITOR_PID: String(bystander.pid ?? 0) } });
  let second: ServerProcess | null = null;
  let game = 0;
  const met = new MetProcesses();
  try {
    writeFileSync(
      join(project, 'project.godot'),
      '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="By number"\n' +
        'run/main_scene="res://main.tscn"\n\n[autoload]\n\n' +
        'GdharnessRuntime="*res://addons/gdharness_runtime/runtime_autoload.gd"\n',
    );
    writeFileSync(join(project, 'main.tscn'), '[gd_scene format=3]\n\n[node name="Main" type="Node"]\n');
    cpSync(
      join('src', 'godot', 'addons', 'gdharness_runtime'),
      join(project, 'addons', 'gdharness_runtime'),
      {
        recursive: true,
      },
    );
    await first.initialize('regression-test');
    const started = await first.request(
      'tools/call',
      {
        name: 'editor_run',
        arguments: { projectPath: project, op: 'start', headless: true, runtimeWaitMs: 30_000 },
      },
      ENGINE_CALL_TIMEOUT_MS,
    );
    const startedAnswer = parseTextContent(started);
    assert.equal(
      get(get(startedAnswer, 'runtime'), 'listening'),
      true,
      `the game should have announced its runtime: ${textOf(started)}`,
    );
    assert.equal(
      get(startedAnswer, 'scene'),
      'res://main.tscn',
      `a start that names no scene says which the project started in: ${textOf(started)}`,
    );
    // The number the game announced, which is the engine. The run's own number is the process the
    // server launched, and under the Windows console build that is a wrapper whose child is the
    // engine: taken from the run, this case expected a number the next server has no way to know.
    game = asNumber(get(startedAnswer, 'runtime', 'pid'));
    await met.meet(game);
    const announced: unknown = JSON.parse(readFileSync(join(runtime, `runtime-${game}.json`), 'utf8'));
    assert.equal(
      get(announced, 'pid'),
      game,
      `the announcement read is the game's: ${JSON.stringify(announced)}`,
    );
    assert.equal(
      get(announced, 'editor_pid'),
      undefined,
      `a game this server started names no editor: ${JSON.stringify(announced)}`,
    );
    // Copied without the markers an install writes, so the game can say only that it cannot say.
    assert.equal(get(announced, 'addon_version'), '', JSON.stringify(announced));
    assert.equal(get(announced, 'addon_digest'), '', JSON.stringify(announced));
    const serverPid = first.child.pid;
    assert.ok(serverPid !== undefined, 'the server should have a pid');
    await killTheTree(serverPid);
    await delay(1_000);
    assert.ok(isAlive(game), `the run should outlive its server: pid ${game}`);
    rmSync(runRecordPath(project, runtime));

    second = new ServerProcess({ env });
    await second.initialize('regression-test');
    const unnamed = await second.request('tools/call', { name: 'editor_run', arguments: { op: 'stop' } });
    assert.match(
      textOf(unnamed) ?? '',
      new RegExp(`editor_run stop with pid ${game} ends it`),
      `a stop that cannot find the run names the number that would end it: ${textOf(unnamed)}`,
    );
    assert.ok(isAlive(game), 'and ends nothing');

    const stranger = bystander.pid ?? 0;
    assert.ok(stranger > 0, 'the fixture needs a process that is not a game');
    const refused = await second.request('tools/call', {
      name: 'editor_run',
      arguments: { op: 'stop', pid: stranger },
    });
    assert.match(
      textOf(refused) ?? '',
      new RegExp(`^pid ${stranger} is not a game announced for this project, so nothing was signalled`),
      `a number that is no game of this project is refused: ${textOf(refused)}`,
    );
    assert.ok(isAlive(stranger), 'and left alone');

    // Announced for this project under the bystander's number, which is what a game that went and
    // had its number taken leaves behind until a sweep notices: the announcement says it is ours
    // and only the process can say it is not.
    writeFileSync(
      join(runtime, `runtime-${stranger}.json`),
      JSON.stringify({
        protocol: RUNTIME_PROTOCOL,
        pid: stranger,
        port: 51_234,
        address: '127.0.0.1',
        project: { name: 'By number', path: project },
        addon_version: SERVER_VERSION,
        addon_digest: shippedRuntimeDigest(),
      }),
      'utf8',
    );
    const unlike = await second.request('tools/call', {
      name: 'editor_run',
      arguments: { op: 'stop', pid: stranger },
    });
    assert.match(
      textOf(unlike) ?? '',
      new RegExp(
        `^pid ${stranger} announced itself as a game of this project, but the operating system does not describe it as this project's engine run`,
      ),
      `an announced number whose process is not this project's engine is refused: ${textOf(unlike)}`,
    );
    assert.ok(isAlive(stranger), 'and left alone as well');

    const named = await second.request(
      'tools/call',
      { name: 'editor_run', arguments: { op: 'stop', pid: game } },
      ENGINE_CALL_TIMEOUT_MS,
    );
    const answer = parseTextContent(named);
    assert.equal(get(answer, 'stopped'), true, `the game's own number ends it: ${textOf(named)}`);
    assert.equal(get(answer, 'endedPid'), game, `and names it: ${textOf(named)}`);
    assert.match(
      text(get(answer, 'note')),
      /identified by its announcement and by its command line/,
      `and says what identified it: ${textOf(named)}`,
    );
    assert.equal(await met.gone(game, 10_000), true, `pid ${game} should be gone`);
  } finally {
    bystander.kill();
    await met.end();
    await first.stop().catch(() => undefined);
    await second?.stop();
    sweep(project);
    sweep(runtime);
  }
}

/**
 * A server of one project, with no editor connected, reaches the games of another project a call
 * names. Such a call looked among the server's own project's games unless an editor of another
 * project was connected, so a stop by number refused a worktree's game that editor_status listed.
 *
 * A server of the game's project starts it and is killed, and its note is taken away. A server of
 * another project then names the game's project: a stop without a number names the number, a start
 * says the game was already running, and the number with the project ends it.
 */
export async function testAStopByNumberReachesAnotherProjectsGameWithNoEditor(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('another project stopped by its number regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-other-number-'));
  const own = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-other-number-own-'));
  const runtime = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-other-number-runtime-'));
  // Each project's game is up at once.
  const shared = {
    GODOT_PATH: godotPath,
    GDHARNESS_RUNTIME_DIR: runtime,
    [SLOT_COUNT_VARIABLE]: slotCountForEngines(2),
  };
  const first = new ServerProcess({ env: { ...shared, GDHARNESS_PROJECT: project } });
  let second: ServerProcess | null = null;
  const met = new MetProcesses();
  const start = { projectPath: project, op: 'start', headless: true, runtimeWaitMs: 30_000 };
  try {
    writeFileSync(
      join(own, 'project.godot'),
      '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Own"\n',
    );
    writeFileSync(
      join(project, 'project.godot'),
      '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Other number"\n' +
        'run/main_scene="res://main.tscn"\n\n[autoload]\n\n' +
        'GdharnessRuntime="*res://addons/gdharness_runtime/runtime_autoload.gd"\n',
    );
    writeFileSync(join(project, 'main.tscn'), '[gd_scene format=3]\n\n[node name="Main" type="Node"]\n');
    cpSync(
      join('src', 'godot', 'addons', 'gdharness_runtime'),
      join(project, 'addons', 'gdharness_runtime'),
      { recursive: true },
    );
    await first.initialize('regression-test');
    const started = await first.request(
      'tools/call',
      { name: 'editor_run', arguments: start },
      ENGINE_CALL_TIMEOUT_MS,
    );
    const game = asNumber(get(parseTextContent(started), 'runtime', 'pid'));
    await met.meet(game);
    const serverPid = first.child.pid;
    assert.ok(serverPid !== undefined, 'the server should have a pid');
    await killTheTree(serverPid);
    await delay(1_000);
    assert.ok(isAlive(game), `the run should outlive its server: pid ${game}`);
    rmSync(runRecordPath(project, runtime));

    const beside = new ServerProcess({ env: { ...shared, GDHARNESS_PROJECT: own } });
    second = beside;
    await beside.initialize('regression-test');
    const stop = async (args: Record<string, unknown>): ReturnType<ServerProcess['request']> =>
      await beside.request(
        'tools/call',
        { name: 'editor_run', arguments: { op: 'stop', ...args } },
        ENGINE_CALL_TIMEOUT_MS,
      );

    const unnamed = await stop({ projectPath: project });
    assert.ok(
      (textOf(unnamed) ?? '').includes(`editor_run stop with pid ${game} and projectPath ${project} ends it`),
      `a stop naming the project names the number and the project: ${textOf(unnamed)}`,
    );
    const ownOnly = await stop({ pid: game });
    assert.match(
      textOf(ownOnly) ?? '',
      new RegExp(`^pid ${game} is not a game announced for this project, so nothing was signalled`),
      `the number alone is looked for among this server's project's games: ${textOf(ownOnly)}`,
    );
    assert.ok(isAlive(game), 'and neither ended it');

    const again = await beside.request(
      'tools/call',
      { name: 'editor_run', arguments: start },
      ENGINE_CALL_TIMEOUT_MS,
    );
    const later = asNumber(get(parseTextContent(again), 'runtime', 'pid'));
    await met.meet(later);
    assert.ok(
      text(get(parseTextContent(again), 'message')).includes(
        `editor_run stop with pid ${game} and projectPath ${project} ends it and leaves this run going.`,
      ),
      `a start says the project's game was already running: ${textOf(again)}`,
    );

    const answer = parseTextContent(await stop({ pid: game, projectPath: project }));
    assert.deepEqual(
      [get(answer, 'stopped'), get(answer, 'endedPid')],
      [true, game],
      `the number with its project ends the game: ${JSON.stringify(answer)}`,
    );
    assert.equal(await met.gone(game, 10_000), true, `pid ${game} should be gone`);
    assert.ok(isAlive(later), 'and the run started here goes on');
    const held = parseTextContent(await stop({ projectPath: project }));
    assert.equal(get(held, 'stopped'), true, `the run held here stops as before: ${JSON.stringify(held)}`);
    assert.equal(await met.gone(later, 10_000), true, `pid ${later} should be gone`);
  } finally {
    await met.end();
    await first.stop().catch(() => undefined);
    await second?.stop();
    sweep(project);
    sweep(own);
    sweep(runtime);
  }
}

/**
 * A stop by the number of this project's own game that names another project says the number is
 * this project's game and the call names another one. The server holds no run at that point, and
 * the wording for a held run of another project told of a run it did not hold. Checked with no
 * editor, with an editor of this project and with one and no project of the server's own.
 */
export async function testAStopByNumberNamingAnotherProjectSaysWhoseGameItIs(): Promise<void> {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-number-names-'));
  const projectOf = (name: string): string => {
    const dir = join(root, name);
    mkdirSync(dir);
    writeFileSync(
      join(dir, 'project.godot'),
      `; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="${name}"\n`,
    );
    return dir;
  };
  const here = projectOf('here');
  const there = projectOf('there');
  const games: ChildProcess[] = [];
  const cases = [
    { label: 'no editor', own: here, editor: undefined },
    { label: 'an editor of the game', own: here, editor: here },
    { label: 'an editor and no project of its own', own: undefined, editor: here },
  ];
  try {
    for (const one of cases) {
      const runtimeDir = mkdtempSync(join(root, 'runtime-'));
      const game = spawnHidden(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
      games.push(game);
      const pid = game.pid ?? 0;
      assert.ok(pid > 0, 'the fixture needs a stand-in game');
      writeFileSync(
        join(runtimeDir, `runtime-${pid}.json`),
        JSON.stringify({
          protocol: RUNTIME_PROTOCOL,
          pid,
          port: 51_997,
          address: '127.0.0.1',
          project: { name: 'Stand-in', path: here },
          addon_version: SERVER_VERSION,
          addon_digest: shippedRuntimeDigest(),
        }),
        'utf8',
      );
      const port = await reservePort();
      const server = new ServerProcess({
        env: {
          GDHARNESS_BRIDGE_PORT: String(port),
          GDHARNESS_RUNTIME_DIR: runtimeDir,
          ...(one.own === undefined ? {} : { GDHARNESS_PROJECT: one.own }),
        },
      });
      let socket: WebSocket | null = null;
      try {
        await server.initialize('regression-test');
        if (one.editor !== undefined) {
          const editor = one.editor;
          socket = new WebSocket(`ws://127.0.0.1:${port}/godot`);
          const open = socket;
          await new Promise<void>((settle, reject) => {
            open.once('open', () => {
              settle();
            });
            open.once('error', reject);
          });
          open.on('message', (raw: Buffer) => {
            const message = asObject(JSON.parse(String(raw)) as unknown);
            if (message['type'] === 'tool_invoke') {
              open.send(
                JSON.stringify({
                  type: 'tool_result',
                  id: message['id'],
                  success: true,
                  result: { ok: true, playing: false },
                }),
              );
            }
          });
          open.send(JSON.stringify(greeting(editor)));
          let greeted = false;
          for (let waited = 0; waited < 10_000 && !greeted; waited += 100) {
            await delay(100);
            const seen = parseTextContent(
              await server.request('tools/call', { name: 'editor_status', arguments: {} }),
            );
            greeted = text(get(seen, 'editor', 'projectPath')) === editor;
          }
          assert.ok(greeted, `${one.label}: the editor should have been greeted`);
        }
        const answer = await server.request(
          'tools/call',
          { name: 'editor_run', arguments: { op: 'stop', pid, projectPath: there } },
          60_000,
        );
        assert.equal(
          textOf(answer),
          `pid ${pid} is a game of ${here}, and this call names ${there}, so nothing was signalled. Stop it with editor_run stop and that pid, without projectPath or with projectPath ${here}.`,
          one.label,
        );
        assert.ok(isAlive(pid), `${one.label}: and the game was left alone`);
      } finally {
        socket?.terminate();
        await server.stop();
      }
    }
  } finally {
    for (const game of games) {
      game.kill();
    }
    await delay(500);
    rmSync(root, { recursive: true, force: true });
  }
}

/**
 * A run outlives the harness's tree kill of the server that started it, and the next server reads
 * its exit code.
 *
 * The run is held by a keeper rather than by the server, and the keeper writes the exit into the
 * run's note as the game ends. Before, the run was the server's child: a `taskkill /T` of a real
 * server took a ninety-second run with it two seconds later. The game quits with 7 once told to,
 * after its survival has been checked, so the code a later server reports can only be the one the
 * keeper wrote. Told rather than timed: a game that quit after six seconds had quit on its own by
 * the time a slow process listing on a loaded Windows runner let the check look at it.
 */
export async function testARunOutlivesItsServersTree(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('run outlives its server regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-outlives-'));
  const runtime = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-outlives-runtime-'));
  const env = { GODOT_PATH: godotPath, GDHARNESS_PROJECT: project, GDHARNESS_RUNTIME_DIR: runtime };
  const first = new ServerProcess({ env });
  let second: ServerProcess | null = null;
  let game = 0;
  const met = new MetProcesses();
  try {
    writeFileSync(
      join(project, 'project.godot'),
      '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Outlives"\n' +
        'run/main_scene="res://main.tscn"\n',
    );
    writeFileSync(
      join(project, 'main.gd'),
      'extends Node\n\n\nfunc _process(_delta: float) -> void:\n\tif FileAccess.file_exists("res://quit_now"):\n\t\tget_tree().quit(7)\n',
    );
    writeFileSync(
      join(project, 'main.tscn'),
      '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n' +
        '[node name="Main" type="Node"]\nscript = ExtResource("1")\n',
    );
    await first.initialize('regression-test');
    const started = await first.request(
      'tools/call',
      {
        name: 'editor_run',
        arguments: { projectPath: project, op: 'start', headless: true, runtimeWaitMs: 0 },
      },
      ENGINE_CALL_TIMEOUT_MS,
    );
    game = asNumber(get(parseTextContent(started), 'pid'));
    await met.meet(game);
    assert.ok(isAlive(game), `the run should be going: ${textOf(started)}`);

    const serverPid = first.child.pid;
    assert.ok(serverPid !== undefined, 'the server should have a pid');
    await killTheTree(serverPid);
    await delay(1_000);
    assert.equal(isAlive(serverPid), false, 'the tree kill should have ended the server');
    assert.ok(isAlive(game), `and left its run going: pid ${game}`);

    second = new ServerProcess({ env });
    await second.initialize('regression-test');
    writeFileSync(join(project, 'quit_now'), '');
    let answer: unknown = null;
    let said = '';
    for (let waited = 0; waited < 30_000; waited += 500) {
      const read = await second.request('tools/call', { name: 'editor_output', arguments: {} });
      said = textOf(read) ?? '';
      answer = parseTextContent(read);
      if (get(answer, 'running') === false) {
        break;
      }
      await delay(500);
    }
    assert.equal(get(answer, 'running'), false, `the run should have ended: ${said}`);
    assert.equal(
      get(answer, 'exitCode'),
      7,
      `and the next server should read the code its keeper wrote: ${said}`,
    );
  } finally {
    await met.end();
    await first.stop().catch(() => undefined);
    await second?.stop();
    sweep(project);
    sweep(runtime);
  }
}

/**
 * The process a game restarts itself into is picked out by when it started and what it runs.
 *
 * `OS.set_restart_on_exit` has the engine start itself again at the end of its teardown, so the
 * successor starts moments before its parent exits. A worker the game started earlier is not it,
 * nor a process of another executable, nor an orphan of an earlier holder of the number, which
 * started before the game existed. Two candidates are one too many to choose between. On POSIX the
 * listing gives starts to the second, cut down, so a successor listed up to a second early is kept.
 */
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
  // `ps` prints no quotes, so the engine's folder runs to the first option.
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
  // Linux's reading is cut twice, the boot time to the second and the start to the tick, and a CI
  // runner dated a start 1008 ms early.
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
  // The listing itself: stand-ins of this runtime that write to the run's transcript, one of them
  // older than the window, and each read through the process table and the dated starts.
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

/**
 * A game's exit is dated by the kernel, so a sighting that comes late does not lose its successor.
 *
 * The keeper saw an exit up to a second or two after the successor started, and under load seconds
 * more, so a window measured back from the sighting refused the one candidate. The stand-ins here
 * are the game, a worker it started earlier, and the process it restarted into, and the sighting is
 * given as nine seconds late. A worker started beside the successor is still a second candidate.
 */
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

/**
 * The kernel's exit time is taken only where it can be this game's: told in time, and between the
 * start and the sighting. Anything else is another process under a number handed on, or a sighting
 * that came before the exit, and the sighting stands.
 */
export async function testAnExitTimeIsTakenOnlyWhereItCanBeTheGames(): Promise<void> {
  const told = (at: number | null): Promise<number | null> => Promise.resolve(at);
  assert.equal(await exitDateOf(told(5000), 1000, 9000), 5000, 'an exit time between the two is taken');
  assert.equal(await exitDateOf(told(900), 1000, 9000), 9000, 'one before the start is not');
  assert.equal(await exitDateOf(told(9100), 1000, 9000), 9000, 'nor one after the sighting');
  assert.equal(await exitDateOf(told(null), 1000, 9000), 9000, 'nor none');
  const started = Date.now();
  assert.equal(
    await exitDateOf(new Promise<number | null>(() => undefined), 1000, 9000, 100),
    9000,
    'one never told is not waited for past the limit',
  );
  assert.ok(Date.now() - started < 4000, 'and the limit is short');
  if (process.platform !== 'win32') {
    assert.equal(await watchExit(process.pid, started).endedBy(started + 5), started + 5, 'off Windows');
    return;
  }
  // A game already running when the holder starts is no game this keeper started, however its number
  // came about, so a process older than the start is refused.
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

/**
 * A game that restarts itself with `OS.set_restart_on_exit` stays one run, which a stop ends.
 *
 * The keeper saw the first process exit 0 and recorded the run as over, cleanly. The process it had
 * restarted into went on untracked: `editor_run stop` answered that the run was over before the
 * stop, `andChildren` listed nothing, and one such successor sat on a hidden desktop for hours
 * holding a file a later export needed. The keeper now follows the successor: the run reads as going
 * in it, a replacement server picks it up there, a stop ends it, and an end of its own is the run's
 * end, with its exit code where the platform tells the keeper one.
 */
export async function testARunFollowsTheGamesRestart(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('restarted run regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-restart-'));
  const runtime = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-restart-runtime-'));
  const env = { GODOT_PATH: godotPath, GDHARNESS_PROJECT: project, GDHARNESS_RUNTIME_DIR: runtime };
  const run: RestartRun = {
    godotPath,
    project,
    runtime,
    env,
    first: new ServerProcess({ env }),
    second: null,
    met: new MetProcesses(),
    mark: join(project, 'successor_pid'),
    decoyProject: mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-restart-decoy-')),
  };
  try {
    writeTheGameThatRestartsItself(project);
    await runADecoyBesideTheRestartingGame(run);
    const one = await assertARunFollowsTheGamesRestartIntoItsSuccessor(run);
    const second = await assertAReplacementServerEndsTheRunInTheSuccessor(run, one);
    await assertAnEndOfTheSuccessorsOwnIsTheRunsEnd(run, second);
    await assertAStopFollowsAGameThatRestartsAsItCloses(run, second);
    await assertAStopLeavesNothingOfARunWhoseSignalRestartsIt(run, second);
    await assertAWorkerStartedAtTheEndIsNotFollowed(run, second);
  } finally {
    await run.met.end();
    sweep(run.decoyProject);
    await run.first.stop().catch(() => undefined);
    await run.second?.stop();
    await retireHelper();
    sweep(project);
    sweep(runtime);
  }
}

/** What the phases of the case of the game that restarts itself share. */
interface RestartRun {
  readonly godotPath: string;
  readonly project: string;
  readonly runtime: string;
  readonly env: Record<string, string>;
  readonly first: ServerProcess;
  second: ServerProcess | null;
  readonly met: MetProcesses;
  /** The file the successor writes its pid to. */
  readonly mark: string;
  readonly decoyProject: string;
}

/** Writes the game: a script that restarts itself, starts a worker or quits on request, by what is beside it. */
function writeTheGameThatRestartsItself(project: string): void {
  writeFileSync(
    join(project, 'project.godot'),
    '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Restarts"\n' +
      'run/main_scene="res://main.tscn"\n',
  );
  writeFileSync(
    join(project, 'main.gd'),
    [
      'extends Node',
      '',
      '',
      'func _ready() -> void:',
      '\tif "--restarted" in OS.get_cmdline_user_args():',
      '\t\tprint("the successor is up")',
      '\t\tvar lock := FileAccess.open("res://successor_lock", FileAccess.WRITE)',
      '\t\tlock.store_string(OS.get_environment("GODOT_ENGINE_HELD"))',
      '\t\tlock.close()',
      // Written whole under another name and renamed: a stop can end the successor between
      // opening its mark and writing it, which left an empty mark that read as pid 0.
      '\t\tvar mark := FileAccess.open("res://successor_pid.part", FileAccess.WRITE)',
      '\t\tmark.store_string(str(OS.get_process_id()))',
      '\t\tmark.close()',
      '\t\tDirAccess.rename_absolute(',
      '\t\t\tProjectSettings.globalize_path("res://successor_pid.part"),',
      '\t\t\tProjectSettings.globalize_path("res://successor_pid")',
      '\t\t)',
      '\t\treturn',
      '\tif "--worker" in OS.get_cmdline_user_args():',
      '\t\treturn',
      '\tif FileAccess.file_exists("res://worker_on_start"):',
      '\t\tvar worker := OS.create_process(',
      '\t\t\tOS.get_executable_path(),',
      '\t\t\t["--headless", "--path", ProjectSettings.globalize_path("res://"), "--", "--worker"]',
      '\t\t)',
      '\t\tvar noted := FileAccess.open("res://worker_pid", FileAccess.WRITE)',
      '\t\tnoted.store_string(str(worker))',
      '\t\tnoted.close()',
      '\t\tget_tree().quit.call_deferred()',
      '\t\treturn',
      '\tprint("the first process restarts")',
      '\tvar again: PackedStringArray = [',
      '\t\t"--headless", "--path", ProjectSettings.globalize_path("res://"), "--", "--restarted"',
      '\t]',
      '\tOS.set_restart_on_exit(true, again)',
      '\tif FileAccess.file_exists("res://restart_on_close"):',
      '\t\treturn',
      '\tget_tree().quit.call_deferred()',
      '',
      '',
      'func _process(_delta: float) -> void:',
      '\tif FileAccess.file_exists("res://quit_now"):',
      '\t\tget_tree().quit(5)',
      '',
    ].join('\n'),
  );
  writeFileSync(
    join(project, 'main.tscn'),
    '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n' +
      '[node name="Main" type="Node"]\nscript = ExtResource("1")\n',
  );
}

/** Starts the game on [server] and waits for it to restart itself into a successor, which is met. */
async function startTheGameThatRestartsItself(
  { project, mark, met }: RestartRun,
  server: ServerProcess,
): Promise<{ first: number; successor: number }> {
  rmSync(mark, { force: true });
  const started = parseTextContent(
    await server.request(
      'tools/call',
      {
        name: 'editor_run',
        arguments: { projectPath: project, op: 'start', headless: true, runtimeWaitMs: 0 },
      },
      ENGINE_CALL_TIMEOUT_MS,
    ),
  );
  const firstPid = asNumber(get(started, 'pid'));
  for (let waited = 0; waited < 30_000 && !existsSync(mark); waited += 250) {
    await delay(250);
  }
  assert.ok(existsSync(mark), `the game should have restarted itself: ${JSON.stringify(started)}`);
  await delay(250);
  const successor = Number(readFileSync(mark, 'utf8'));
  await met.meet(successor);
  assert.notEqual(successor, firstPid, 'into another process');
  return { first: firstPid, successor };
}

/** What `editor_output` answers on [server], parsed, with the text it came as. */
async function outputOfTheRestartingGame(server: ServerProcess): Promise<{ answer: unknown; said: string }> {
  const read = await server.request('tools/call', { name: 'editor_output', arguments: {} });
  return { answer: parseTextContent(read), said: textOf(read) ?? '' };
}

/** Starts the first server and an engine beside the game, which is the closest thing to the successor that is not it. */
async function runADecoyBesideTheRestartingGame({
  godotPath,
  decoyProject,
  first,
  met,
}: RestartRun): Promise<void> {
  const meet = (pid: number): Promise<void> => met.meet(pid);
  await first.initialize('regression-test');
  // The closest thing to the successor that is not it: the same engine, started in the same
  // moments, with its output somewhere else. Taken for it, it is one of two and neither is
  // followed.
  writeFileSync(
    join(decoyProject, 'project.godot'),
    '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Decoy"\n' +
      'run/main_scene="res://decoy.tscn"\n',
  );
  writeFileSync(
    join(decoyProject, 'decoy.gd'),
    'extends Node\n\n\nfunc _ready() -> void:\n\tawait get_tree().create_timer(30.0).timeout\n\tget_tree().quit()\n',
  );
  writeFileSync(
    join(decoyProject, 'decoy.tscn'),
    '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://decoy.gd" id="1"]\n\n' +
      '[node name="Decoy" type="Node"]\nscript = ExtResource("1")\n',
  );
  const decoy = spawnHidden(godotPath, ['--headless', '--path', decoyProject], {
    detached: true,
    stdio: 'ignore',
  });
  if (decoy.pid !== undefined) {
    await meet(decoy.pid);
  }
}

/** A run that goes on in the successor of a game that restarted itself reads as going, with where it came from. */
async function assertARunFollowsTheGamesRestartIntoItsSuccessor(
  run: RestartRun,
): Promise<{ first: number; successor: number }> {
  const { godotPath, project, first } = run;
  const output = outputOfTheRestartingGame;
  const one = await startTheGameThatRestartsItself(run, first);
  const going = await output(first);
  // What the keeper's search met, read once it has answered, for a run that was not followed: the
  // engines listed with their starts, and where the successor writes its output.
  const searched = (): string => {
    if (process.platform === 'win32') {
      return '';
    }
    const listed = spawnSyncHidden('ps', ['-e', '-o', 'pid=,lstart=,args='], {
      encoding: 'utf8',
      env: { ...process.env, LC_ALL: 'C' },
    }).stdout;
    const engines = listed
      .split('\n')
      .filter((line) => line.includes(basename(godotPath)))
      .join('\n');
    let writing = 'unread';
    try {
      writing = readlinkSync(`/proc/${String(one.successor)}/fd/1`);
    } catch (error) {
      writing = String(error);
    }
    return `\nengines listed at ${new Date().toISOString()}:\n${engines}\nthe successor writes to ${writing}`;
  };
  assert.equal(
    get(going.answer, 'running'),
    true,
    `the run goes on in the successor: ${going.said}${get(going.answer, 'running') === true ? '' : searched()}`,
  );
  assert.equal(get(going.answer, 'pid'), one.successor, going.said);
  // The slot its keeper holds stays locked while the successor runs, so what it starts rides it.
  const successorLock = readFileSync(join(project, 'successor_lock'), 'utf8');
  const successorHeld = (): boolean => lockIsHeld(successorLock);
  await cameTrue(successorHeld, 10_000);
  assert.ok(successorHeld(), `the slot stays held while the successor runs: ${successorLock}`);
  assert.deepEqual(
    asArray(get(going.answer, 'restartedFrom')).map((before) => [
      get(before, 'pid'),
      get(before, 'exitCode'),
    ]),
    [[one.first, 0]],
    `naming the first process and its clean exit: ${going.said}`,
  );
  assert.match(
    text(get(going.answer, 'note')),
    new RegExp(
      `restarted itself with OS\\.set_restart_on_exit \\(pid ${String(one.first)} into ${String(one.successor)}\\)`,
    ),
    going.said,
  );
  const printed = asArray(get(going.answer, 'entries')).map((entry) => text(get(entry, 'text')));
  assert.ok(
    printed.some((line) => line.includes('the first process restarts')),
    `the first process's lines are read: ${going.said}`,
  );
  if (process.platform === 'win32') {
    assert.ok(
      !printed.some((line) => line.includes('the successor is up')),
      `and on Windows none of the successor's, as the note says: ${going.said}`,
    );
  } else {
    // The output it inherited is what ties the successor to the run there.
    assert.ok(
      printed.some((line) => line.includes('the successor is up')),
      `and elsewhere the successor's as well, into the run's transcript: ${going.said}`,
    );
  }
  const status = parseTextContent(
    await first.request('tools/call', { name: 'editor_status', arguments: {} }),
  );
  assert.equal(get(status, 'game', 'processActive'), true, JSON.stringify(status));
  assert.equal(get(status, 'game', 'run', 'pid'), one.successor, JSON.stringify(status));
  assert.equal(get(status, 'game', 'run', 'restartedFrom', 0, 'pid'), one.first, JSON.stringify(status));

  return one;
}

/** A replacement server picks the run up in the successor and ends it there. Answers that server. */
async function assertAReplacementServerEndsTheRunInTheSuccessor(
  run: RestartRun,
  one: { first: number; successor: number },
): Promise<ServerProcess> {
  const { env, first, met } = run;
  const output = outputOfTheRestartingGame;
  const runs = (pid: number): Promise<boolean | 'unsaid'> => met.runs(pid);
  await first.stop();
  const second = new ServerProcess({ env });
  run.second = second;
  await second.initialize('regression-test');
  const picked = await output(second);
  assert.equal(get(picked.answer, 'running'), true, `picked up going: ${picked.said}`);
  assert.equal(get(picked.answer, 'pid'), one.successor, picked.said);
  const stopped = parseTextContent(
    await second.request(
      'tools/call',
      { name: 'editor_run', arguments: { op: 'stop', graceful: false } },
      ENGINE_CALL_TIMEOUT_MS,
    ),
  );
  assert.equal(
    get(stopped, 'endedPid'),
    one.successor,
    `the stop ends the successor: ${JSON.stringify(stopped)}`,
  );
  assert.notEqual(get(stopped, 'exitedBeforeStop'), true, JSON.stringify(stopped));
  for (let waited = 0; waited < 10_000 && (await runs(one.successor)) !== false; waited += 250) {
    await delay(250);
  }
  assert.equal(
    await runs(one.successor),
    false,
    `pid ${String(one.successor)} should be gone after the stop`,
  );
  return second;
}

/** An end of the successor's own is the run's end. */
async function assertAnEndOfTheSuccessorsOwnIsTheRunsEnd(
  run: RestartRun,
  second: ServerProcess,
): Promise<void> {
  const { project, met } = run;
  const output = outputOfTheRestartingGame;
  const runs = (pid: number): Promise<boolean | 'unsaid'> => met.runs(pid);
  // An end of the successor's own is the run's end.
  // Once the run is in the successor: a successor gone before the keeper's listing saw it is not
  // followed, and the run then ends with the first process's exit.
  const two = await startTheGameThatRestartsItself(run, second);
  let carried = await output(second);
  for (let waited = 0; waited < 30_000 && get(carried.answer, 'pid') !== two.successor; waited += 250) {
    await delay(250);
    carried = await output(second);
  }
  assert.equal(get(carried.answer, 'pid'), two.successor, carried.said);
  writeFileSync(join(project, 'quit_now'), '');
  let ended = await output(second);
  for (let waited = 0; waited < 30_000 && get(ended.answer, 'running') !== false; waited += 500) {
    await delay(500);
    ended = await output(second);
  }
  assert.equal(get(ended.answer, 'running'), false, `the run ends with its successor: ${ended.said}`);
  assert.equal(await runs(two.successor), false, ended.said);
  if (process.platform === 'win32') {
    assert.equal(get(ended.answer, 'exitCode'), 5, `with the successor's own exit code: ${ended.said}`);
    assert.match(text(get(ended.answer, 'note')), /quit on its own|Nothing here ended this run/, ended.said);
  } else {
    assert.equal(get(ended.answer, 'exitNotTold'), true, ended.said);
    assert.match(
      text(get(ended.answer, 'note')),
      /this platform tells a process's exit code only to its parent/,
      ended.said,
    );
  }
  assert.equal(get(ended.answer, 'endedUnwatched'), undefined, ended.said);
}

/** A game that restarts as it is asked to close, as a stop asks first: the close starts the successor, and the stop ends that. */
async function assertAStopFollowsAGameThatRestartsAsItCloses(
  run: RestartRun,
  second: ServerProcess,
): Promise<void> {
  const { project, mark, met } = run;
  const meet = (pid: number): Promise<void> => met.meet(pid);
  const runs = (pid: number): Promise<boolean | 'unsaid'> => met.runs(pid);
  // A game that restarts as it is asked to close, as a stop asks first: the close starts the
  // successor, and the stop goes on to end that.
  rmSync(join(project, 'quit_now'), { force: true });
  rmSync(mark, { force: true });
  writeFileSync(join(project, 'restart_on_close'), '');
  cpSync(join('src', 'godot', 'addons', 'gdharness_runtime'), join(project, 'addons', 'gdharness_runtime'), {
    recursive: true,
  });
  writeFileSync(
    join(project, 'project.godot'),
    '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Restarts"\n' +
      'run/main_scene="res://main.tscn"\n\n[autoload]\n\n' +
      'GdharnessRuntime="*res://addons/gdharness_runtime/runtime_autoload.gd"\n',
  );
  const closing = parseTextContent(
    await second.request(
      'tools/call',
      {
        name: 'editor_run',
        arguments: { projectPath: project, op: 'start', headless: true, runtimeWaitMs: 20_000 },
      },
      ENGINE_CALL_TIMEOUT_MS,
    ),
  );
  assert.equal(get(closing, 'runtime', 'listening'), true, JSON.stringify(closing));
  const closedFirst = asNumber(get(closing, 'pid'));
  await meet(closedFirst);
  assert.equal(
    await runs(closedFirst),
    true,
    `pid ${String(closedFirst)} is met with its start while it runs`,
  );
  const closed = parseTextContent(
    await second.request(
      'tools/call',
      { name: 'editor_run', arguments: { op: 'stop' } },
      ENGINE_CALL_TIMEOUT_MS,
    ),
  );
  // The keeper can end the successor before its script has run, so its mark is not required.
  // A successor that lived long enough to write one must be the process the stop ended.
  const closedSuccessor = asNumber(get(closed, 'endedPid'));
  await meet(closedSuccessor);
  assert.notEqual(
    closedSuccessor,
    closedFirst,
    `the stop ended the process the close restarted it into: ${JSON.stringify(closed)}`,
  );
  assert.equal(
    await runs(closedFirst),
    false,
    `the first process is gone once the stop answers: ${JSON.stringify(closed)}`,
  );
  assert.equal(get(closed, 'stopped'), true, JSON.stringify(closed));
  for (let waited = 0; waited < 10_000 && (await runs(closedSuccessor)) !== false; waited += 250) {
    await delay(250);
  }
  assert.equal(await runs(closedSuccessor), false, `pid ${String(closedSuccessor)} should be gone`);
  await delay(5000);
  if (existsSync(mark)) {
    const marked = Number(readFileSync(mark, 'utf8'));
    await meet(marked);
    assert.equal(
      marked,
      closedSuccessor,
      `the successor that ran is the one ended: ${JSON.stringify(closed)}`,
    );
    assert.equal(await runs(marked), false, `pid ${String(marked)} should be gone`);
  }
  assert.match(
    text(get(closed, 'note')),
    /restarted itself as it closed/,
    `the answer says why the close did not end it: ${JSON.stringify(closed)}`,
  );
}

/** A run ended without the close leaves nothing of itself, whether or not the engine restarts on the keeper's signal. */
async function assertAStopLeavesNothingOfARunWhoseSignalRestartsIt(
  run: RestartRun,
  second: ServerProcess,
): Promise<void> {
  const { project, mark, met } = run;
  const meet = (pid: number): Promise<void> => met.meet(pid);
  const runs = (pid: number): Promise<boolean | 'unsaid'> => met.runs(pid);
  // Ended without the close: whatever the engine makes of the keeper's signal, nothing of the
  // run is left. Where a signal ends the engine at once there is no restart. Where the engine
  // treats it as a quit, it restarts, and the stop ends that too.
  rmSync(mark, { force: true });
  const killing = parseTextContent(
    await second.request(
      'tools/call',
      {
        name: 'editor_run',
        arguments: { projectPath: project, op: 'start', headless: true, runtimeWaitMs: 20_000 },
      },
      ENGINE_CALL_TIMEOUT_MS,
    ),
  );
  assert.equal(get(killing, 'runtime', 'listening'), true, JSON.stringify(killing));
  const killed = parseTextContent(
    await second.request(
      'tools/call',
      { name: 'editor_run', arguments: { op: 'stop', graceful: false } },
      ENGINE_CALL_TIMEOUT_MS,
    ),
  );
  assert.equal(get(killed, 'stopped'), true, JSON.stringify(killed));
  await delay(3_000);
  const restartedAnyway = existsSync(mark) ? Number(readFileSync(mark, 'utf8')) : null;
  if (restartedAnyway !== null) {
    await meet(restartedAnyway);
  }
  assert.ok(
    restartedAnyway === null || (await runs(restartedAnyway)) === false,
    `nothing of the run is left after the stop: ${JSON.stringify(killed)}`,
  );
}

/** A worker the game started in its last moments is not followed: the run ends with the game. */
async function assertAWorkerStartedAtTheEndIsNotFollowed(
  run: RestartRun,
  second: ServerProcess,
): Promise<void> {
  const { project, met } = run;
  const output = outputOfTheRestartingGame;
  const meet = (pid: number): Promise<void> => met.meet(pid);
  const runs = (pid: number): Promise<boolean | 'unsaid'> => met.runs(pid);
  // A worker the game started in its last moments is the same engine, started in the same window,
  // writing into the same transcript, and the only candidate there is. The game says as it exits
  // that it set no restart, so the run ends with it and the worker is left to the game's own.
  rmSync(join(project, 'restart_on_close'), { force: true });
  writeFileSync(join(project, 'worker_on_start'), '');
  const workerMark = join(project, 'worker_pid');
  const working = parseTextContent(
    await second.request(
      'tools/call',
      {
        name: 'editor_run',
        arguments: { projectPath: project, op: 'start', headless: true, runtimeWaitMs: 0 },
      },
      ENGINE_CALL_TIMEOUT_MS,
    ),
  );
  const worked = asNumber(get(working, 'pid'), JSON.stringify(working));
  for (let waited = 0; waited < 30_000 && !existsSync(workerMark); waited += 250) {
    await delay(250);
  }
  assert.ok(existsSync(workerMark), `the game started its worker: ${JSON.stringify(working)}`);
  const worker = Number(readFileSync(workerMark, 'utf8'));
  await meet(worker);
  let left = await output(second);
  for (let waited = 0; waited < 30_000 && get(left.answer, 'running') !== false; waited += 500) {
    await delay(500);
    left = await output(second);
  }
  assert.deepEqual(
    [get(left.answer, 'running'), get(left.answer, 'pid'), get(left.answer, 'restartedFrom')],
    [false, worked, undefined],
    `the run ends with the game, not in its worker: ${left.said}`,
  );
  assert.equal(await runs(worker), true, `and nothing ended the worker: ${left.said}`);
}

/**
 * A call the client cancels takes the engine it started with it.
 *
 * Reported twice by game-b: a project_test cancelled from the client left GdUnitCmdTool's engine
 * running until the call's own ten-minute timeout. The handler never read the cancellation, so an
 * engine held for a reader went on with no reader. A boot check is the same kind of run through the
 * same spawn, and is driven here because it needs nothing but the engine: a scene that blocks in
 * _ready keeps it alive, the check is given two minutes, and the call is cancelled once the engine
 * is seen. The engine is found by the fixture's own project path on its command line, which is
 * nothing else's on this machine.
 */
export async function testACancelledCallEndsTheEngineItStarted(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('cancelled call regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(tmpdir(), 'gdharness-cancelled-'));
  const server = new ServerProcess({ env: { GODOT_PATH: godotPath } });
  const ours = async (): Promise<number[]> => {
    const tree = await processTree();
    assert.ok(
      tree !== undefined,
      `the platform should list its processes for this to prove anything: ${whyTheProcessTreeFailed() ?? 'no reason recorded'}`,
    );
    return [...tree].filter(([, one]) => one.command.includes(project)).map(([pid]) => pid);
  };
  let seen: number[] = [];
  try {
    writeFileSync(
      join(project, 'project.godot'),
      '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Cancelled"\n' +
        'run/main_scene="res://main.tscn"\n',
    );
    writeFileSync(
      join(project, 'hold.gd'),
      'extends Node\n\n\nfunc _ready() -> void:\n\tOS.delay_msec(120000)\n',
    );
    writeFileSync(
      join(project, 'main.tscn'),
      '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://hold.gd" id="1"]\n\n' +
        '[node name="Main" type="Node"]\nscript = ExtResource("1")\n',
    );
    await server.initialize('regression-test');

    const id = server.nextRequestId;
    void server
      .request(
        'tools/call',
        { name: 'editor_run', arguments: { projectPath: project, op: 'check', timeoutMs: 110_000 } },
        130_000,
      )
      .catch(() => {
        // A cancelled request is not answered. The fixture reads the process table instead.
      });
    for (let waited = 0; waited < 30_000 && seen.length === 0; waited += 500) {
      await delay(500);
      seen = await ours();
    }
    assert.ok(seen.length > 0, 'the check should have started an engine on the fixture project');

    server.notify('notifications/cancelled', { requestId: id, reason: 'the caller stopped waiting' });
    let left = seen;
    for (let waited = 0; waited < 10_000 && left.length > 0; waited += 500) {
      await delay(500);
      left = await ours();
    }
    assert.deepEqual(
      left,
      [],
      `the engine should end with the call, not at its own timeout: pid ${seen.join(', ')}`,
    );
  } finally {
    for (const pid of await ours()) {
      try {
        process.kill(pid);
      } catch {
        // Gone between the listing and the signal.
      }
    }
    await server.stop();
    sweep(project);
  }
}

/**
 * A game too new to talk to is still a game, and its announcement survives being read.
 *
 * The upgrade path makes this state. `setup.py` writes the new addon the moment a pin moves. The
 * server a session already spawned stays as it was until the harness reconnects, so every upgrade
 * has a window where the game speaks a protocol the server does not. Deleting that announcement on
 * the way past and answering that nobody is playing anything is the one answer that is certainly
 * false, and the deletion takes the game away from the newer server about to replace this one.
 */
export function testAGameTooNewToTalkToIsStillAGame(): void {
  const root = mkdtempSync(join(tmpdir(), 'gdharness-unspoken-'));
  try {
    const directory = join(root, 'gdharness');
    mkdirSync(directory, { recursive: true });
    const announcement = join(directory, `runtime-${process.pid}.json`);
    writeFileSync(
      announcement,
      JSON.stringify({
        protocol: RUNTIME_PROTOCOL + 1,
        pid: process.pid,
        port: 51_235,
        address: '127.0.0.1',
        project: { name: 'Fixture', path: root },
        addon_version: SERVER_VERSION,
        addon_digest: shippedRuntimeDigest(),
      }),
      'utf8',
    );

    const announced = runtimesAnnounced([directory]);

    assert.deepEqual(announced.running, [], 'there is nothing this server can talk to');
    assert.equal(announced.unspoken.length, 1, 'but the game is reported rather than dropped');
    assert.equal(announced.unspoken[0]?.protocol, RUNTIME_PROTOCOL + 1);
    assert.ok(existsSync(announcement), 'and its announcement is still there for the next server');

    const choice = chooseRuntime(announced.running, undefined, announced.unspoken);
    assert.ok('problem' in choice, 'the call still fails');
    const problem = 'problem' in choice ? choice.problem : '';
    assert.ok(!problem.includes('No game'), `the answer does not claim nobody is playing: ${problem}`);
    assert.ok(problem.includes('this server is the older half'), `it names the older half: ${problem}`);

    // Games on both sides of this server at once, which one upgrade produces: an editor-played
    // game from an older addon outliving a pin that moved, and a game started after it. One
    // remedy cannot serve both, and the branch was never rendered because every case had one
    // game in it.
    const game = (
      pid: number,
      protocol: number,
    ): { pid: number; protocol: number; project: { name: string; path: string } } => ({
      pid,
      protocol,
      project: { name: 'Fixture', path: root },
    });
    const bothSides = chooseRuntime([], undefined, [
      game(41, RUNTIME_PROTOCOL + 1),
      game(42, RUNTIME_PROTOCOL - 1),
    ]);
    const said = text(get(bothSides, 'problem'));
    assert.match(said, /reconnect this server for pid 41/, said);
    assert.match(said, /reinstall the addon and restart pid 42/, said);
    assert.match(said, /in protocols this server does not speak/, `two numbers are not one: ${said}`);

    const bothOlder = chooseRuntime([], undefined, [
      game(43, RUNTIME_PROTOCOL - 1),
      game(44, RUNTIME_PROTOCOL - 1),
    ]);
    const older = text(get(bothOlder, 'problem'));
    assert.match(older, /2 games are running, in a protocol this server does not speak/, older);
    assert.match(older, /reinstall it and restart those games/, older);

    // A pid nobody is running, with games announcing a protocol this server cannot read. The
    // answer used to be "No game with the runtime addon is running", which is false while those
    // games are up and sends the reader to start another beside them.
    const strayPid = chooseRuntime([], undefined, [game(45, RUNTIME_PROTOCOL + 1)], 999);
    const stray = text(get(strayPid, 'problem'));
    assert.match(stray, /No game reachable from here has pid 999/, stray);
    assert.match(stray, /pid 45 speaks/, `and the game that is running is named: ${stray}`);
    assert.doesNotMatch(stray, /Start one with editor_run/, stray);

    // The check earning its keep: a dead process's announcement is still rubbish, and is still
    // swept. Without this the one above passes on a function that never deletes anything.
    const dead = join(directory, 'runtime-999999999.json');
    writeFileSync(dead, '{}', 'utf8');
    runtimesAnnounced([directory]);
    assert.ok(!existsSync(dead), 'an announcement nobody is behind is still deleted');
  } finally {
    sweep(root);
  }
}

/**
 * A game's error report outlives the game by an hour, and no longer.
 *
 * The announcement goes the moment the game does, because it is what says a game is there to
 * talk to. The report is different: it is what the run's last errors are read from, and the
 * server reading the run may not look until after the game has gone, so a report is kept until
 * its game has been gone for an hour. One belonging to a live process is never touched, whatever
 * its age. Found by `errorReportOf` in whichever directory the game announced in.
 */
export function testAnErrorReportOutlivesItsGameForAnHour(): void {
  const root = mkdtempSync(join(tmpdir(), 'gdharness-report-sweep-'));
  try {
    const directory = join(root, 'gdharness');
    mkdirSync(directory, { recursive: true });
    const hoursAgo = (hours: number): Date => new Date(Date.now() - hours * 60 * 60 * 1000);
    const stale = join(directory, 'runtime-999999998.log');
    const recent = join(directory, 'runtime-999999999.log');
    const living = join(directory, `runtime-${process.pid}.log`);
    for (const [path, age] of [
      [stale, 2],
      [recent, 0.5],
      [living, 48],
    ] as const) {
      writeFileSync(path, 'ERROR: something\n   at: somewhere (res://x.gd:1)\n', 'utf8');
      utimesSync(path, hoursAgo(age), hoursAgo(age));
    }
    assert.equal(errorReportOf(process.pid, [join(root, 'elsewhere'), directory]), living);
    assert.equal(errorReportOf(999999997, [directory]), null, 'a game that reported nothing has no file');

    const announced = runtimesAnnounced([directory]);
    assert.deepEqual(announced.running, [], 'a report is not an announcement');
    assert.ok(!existsSync(stale), 'a report whose game has been gone for two hours is swept');
    assert.ok(existsSync(recent), 'one whose game went half an hour ago is kept for the reader');
    assert.ok(existsSync(living), "a live game's report is kept whatever its age");
  } finally {
    sweep(root);
  }
}

/**
 * A process id picks one game out of several running from one project.
 *
 * A bench fans out to thirty-one workers from the same project, every one of them announcing, and
 * a runtime call with the project path was refused with "stop all but one", which is not advice a
 * bench can take. The pid on every runtime tool is what picks one, and the refusals name it. A pid
 * nobody is running, or one running another project than the path names, is refused with what is
 * running, since a number guessed from a stale listing must not reach a different game.
 *
 * Each refusal is held to asking for something that settles the shape it is refusing. Several
 * games of one project with nothing named led with `projectPath`, which reaches the refusal for
 * several games of one project rather than a game, and put the argument that does settle it second
 * and behind a condition the reader had to check. Every case here named something, so that branch
 * was the one nothing rendered.
 */
export function testAPidPicksOneOfSeveralGames(): void {
  const project = join(tmpdir(), 'gdharness-bench');
  const other = join(tmpdir(), 'gdharness-other');
  const game = (pid: number, path: string): RuntimeEndpoint => ({
    pid,
    port: 50_000 + pid,
    address: '127.0.0.1',
    project: { name: basename(path), path },
    file: join(path, `runtime-${pid}.json`),
    addon: { version: SERVER_VERSION, digest: '' },
  });
  const workers = [game(11, project), game(12, project), game(13, project)];
  const all = [...workers, game(21, other)];

  const several = chooseRuntime(all, project);
  assert.ok('problem' in several, 'three games from one project is a question the path cannot settle');
  assert.match(text(get(several, 'problem')), /^3 games are running from .*Pass pid to choose one/);

  // The same three with nothing named at all, which is what a bench asking a runtime call gets
  // and what no case here rendered. Leading with projectPath sent the caller to the refusal
  // above, so the one argument that settles it is what this asserts, by its own name.
  const benchAlone = chooseRuntime(workers);
  assert.ok('problem' in benchAlone, 'three games of one project settle no better unasked');
  const unasked = text(get(benchAlone, 'problem'));
  assert.match(unasked, /^3 games are running from /, unasked);
  assert.match(unasked, /Pass pid to choose one\. projectPath cannot/, unasked);
  for (const worker of workers) {
    assert.match(unasked, new RegExp(`pid ${worker.pid} on 127\\.0\\.0\\.1:${worker.port}`), unasked);
  }
  // Once in the sentence rather than beside every game: thirty-one workers of one project put
  // three kilobytes of the same path into the answer a bench is the one reading. Counted by its own
  // folder's name, since the path is said with its links resolved: an 8.3 short name in the
  // temporary directory comes back long on a Windows runner.
  assert.equal(unasked.split(basename(project)).length - 1, 1, `the project is named once: ${unasked}`);

  // A game whose announcement carried no project path is parsed as an empty one, and an empty
  // path resolves to wherever this server was started. Two of those agree on a directory neither
  // game has heard of, and saying they are both running from it would be an answer made up out
  // of this process's own state.
  const pathless = (pid: number): RuntimeEndpoint => ({
    pid,
    port: 50_000 + pid,
    address: '127.0.0.1',
    project: { name: '', path: '' },
    file: join(tmpdir(), `runtime-${pid}.json`),
    addon: { version: SERVER_VERSION, digest: '' },
  });
  const unnamed = text(get(chooseRuntime([pathless(61), pathless(62)]), 'problem'));
  assert.doesNotMatch(unnamed, new RegExp(resolve('.').replaceAll('\\', '\\\\')), unnamed);
  assert.match(unnamed, /^Several games are running: /, `they are listed one by one instead: ${unnamed}`);
  for (const pid of [61, 62]) {
    assert.match(unnamed, new RegExp(`pid ${pid} on `), unnamed);
  }
  // Nor is a pathless game the game of the folder this server started in, asked by path or by pid.
  const here = resolve('.');
  const byPath = text(get(chooseRuntime([pathless(61)], here), 'problem'));
  assert.match(byPath, /^No running game is from /, `a pathless game is not this folder's: ${byPath}`);
  const byPid = text(get(chooseRuntime([pathless(61)], here, [], 61), 'problem'));
  assert.match(
    byPid,
    /^The game with pid 61 announced no project path, not /,
    `nor when its pid is named: ${byPid}`,
  );
  assert.equal(isSameDirectory('', here), false, 'an empty path names no directory');
  assert.equal(isSameDirectory(here, ''), false, 'on either side');
  assert.equal(isSameDirectory('.', here), true, 'while a relative path still resolves');

  // Two projects is the other side of that, where projectPath is worth offering because it does
  // narrow, and pid still settles it outright.
  const none = chooseRuntime(all);
  assert.match(
    text(get(none, 'problem')),
    /Pass pid to choose one, or projectPath when the project you mean is running only one/,
    text(get(none, 'problem')),
  );

  const picked = chooseRuntime(all, project, [], 12);
  assert.deepEqual(picked, { endpoint: workers[1] }, 'the pid picks the worker, with the path agreeing');
  const alone = chooseRuntime(all, undefined, [], 13);
  assert.deepEqual(alone, { endpoint: workers[2] }, 'and on its own');

  const wrong = chooseRuntime(all, project, [], 21);
  assert.match(
    text(get(wrong, 'problem')),
    /pid 21 is running .*gdharness-other, not .*gdharness-bench/,
    `a pid from another project is refused rather than reached: ${JSON.stringify(wrong)}`,
  );
  const gone = chooseRuntime(all, project, [], 99);
  assert.match(
    text(get(gone, 'problem')),
    /No running game has pid 99\. Running: pid 11/,
    JSON.stringify(gone),
  );
  const nothing = chooseRuntime([], undefined, [], 99);
  assert.match(text(get(nothing, 'problem')), /none with pid 99/, JSON.stringify(nothing));
  const tooNewOne = chooseRuntime(
    [],
    undefined,
    [{ pid: 7, protocol: RUNTIME_PROTOCOL + 1, project: { name: 'x', path: project } }],
    7,
  );
  assert.match(
    text(get(tooNewOne, 'problem')),
    /protocol this server does not speak/,
    JSON.stringify(tooNewOne),
  );

  // The sentence the reference and the schema both give for a call that names neither, held
  // against what the pick does rather than against itself. A session downstream saw a second
  // project's game listed beside its own, read "not needed with one game" and could not tell
  // what it was being answered by. Both documents say the order, and the middle step, the
  // server's own game, is the one this function never sees, so it is named as belonging to the
  // caller above rather than left to look like a branch in here.
  // The sentence names an argument for each shape, and three copies of one sentence agree with
  // each other whatever it says, so each claim is put to the thing it describes: `pid` settles a
  // bench, and `projectPath` settles two projects running one game each.
  const sentence = theGamePicked();
  assert.match(sentence, /`pid` within one project/, sentence);
  assert.match(sentence, /`projectPath` across projects/, sentence);
  assert.deepEqual(
    chooseRuntime([game(51, project), game(52, other)], other),
    { endpoint: game(52, other) },
    'the project path settles it when the project named is running one game',
  );

  const theOnlyOne = chooseRuntime([game(31, other)]);
  assert.deepEqual(theOnlyOne, { endpoint: game(31, other) }, 'the only game there is answers');
  const twoProjects = chooseRuntime([game(41, project), game(42, other)]);
  assert.ok('problem' in twoProjects, 'two projects and nothing to tell them apart is a refusal');
  for (const named of [project, other]) {
    assert.match(
      text(get(twoProjects, 'problem')),
      new RegExp(named.replaceAll('\\', '\\\\')),
      `and it names every game running: ${JSON.stringify(twoProjects)}`,
    );
  }
}

/**
 * A run that ended in a crash it printed no report of is an error, so editor_run stop and
 * editor_output never answer it clean. Godot on Windows was measured exiting 0xC0000005 as a game
 * closed, with nothing printed. A stop's own endings and a closed console are not crashes.
 */
export function testACrashWithNoReportIsAnError(): void {
  const entered = (exitCode: number | null, exitSignal: string | null, printed = ''): GameLog => {
    const log = new GameLog();
    if (printed !== '') {
      log.append('stderr', printed);
    }
    enterASilentCrash({ exitCode, exitSignal, log });
    return log;
  };
  const errorsOf = (log: GameLog): string[] =>
    log.all.filter((entry) => entry.severity === 'error').map((entry) => entry.text);

  const violation = entered(0xc0000005, null);
  assert.deepEqual(errorsOf(violation), [
    'The engine ended with exit code 0xC0000005, a crash on an access violation. It printed no crash report.',
  ]);
  enterASilentCrash({ exitCode: 0xc0000005, exitSignal: null, log: violation });
  assert.equal(violation.count('error'), 1, 'entered once, however often a verdict is read');
  assert.deepEqual(
    errorsOf(entered(-1073741819, null)),
    errorsOf(violation),
    'a status read signed is the same crash',
  );
  assert.deepEqual(errorsOf(entered(0xc0000123, null)), [
    'The engine ended with exit code 0xC0000123, a Windows error status. It printed no crash report.',
  ]);
  assert.deepEqual(errorsOf(entered(null, 'SIGSEGV')), [
    'The engine crashed on SIGSEGV. It printed no crash report.',
  ]);

  for (const [exitCode, exitSignal, why] of [
    [0, null, 'a game that quit'],
    [1, null, 'a game that quit with a code'],
    [0xc000013a, null, 'a console closed or sent Ctrl+C'],
    [null, 'SIGTERM', 'a stop by signal'],
    [null, 'SIGKILL', 'a stop that killed it'],
  ] as const) {
    assert.deepEqual(errorsOf(entered(exitCode, exitSignal)), [], `${why} is not a crash`);
  }
  const reported = entered(0xc0000005, null, 'CrashHandlerException: Program crashed\nEngine version: x\n');
  assert.ok(reported.crashReport() !== undefined, 'the crash handler report is read as the crash');
  assert.deepEqual(
    errorsOf(reported).filter((said) => said.includes('no crash report')),
    [],
    'and a crash with its report is not entered twice',
  );
}

/**
 * A runtime call after this server's run has ended says that run ended and how. The stop is
 * exercised with a real game in testAHeadlessGameSaysItHasNoWindow. The endings a stop never
 * produces are rendered here: a game that quit by itself, one a signal ended, a played run with no
 * pid, and one nobody saw end.
 */
export function testARuntimeCallAfterOurRunEndedSaysSo(): void {
  const base = { pid: 41, throughEditor: false, exitCode: null, exitSignal: null } as const;
  const quit = ourRunEnded({ ...base, exitCode: 3, endedAt: 10_000 }, 15_000);
  assert.equal(
    quit,
    'No game with the runtime addon is running: the game this server started (pid 41) ended 5s ago, and it exited by itself with exit code 3. editor_output has what it printed, and editor_run start runs it again.',
  );
  const crashed = ourRunEnded({ ...base, exitCode: 0xc0000005, endedAt: 10_000 }, 15_000);
  assert.match(
    crashed,
    /, and it exited by itself with exit code 0xC0000005, a crash on an access violation\. editor_output/,
    crashed,
  );
  const signalled = ourRunEnded({ ...base, exitSignal: 'SIGKILL', endedAt: 10_000 }, 10_000);
  assert.match(signalled, /ended 0s ago, and it was ended by SIGKILL\./, signalled);
  const played = ourRunEnded({ ...base, pid: null, throughEditor: true, endedThrough: 'editor' }, 0);
  assert.match(
    played,
    /the game this server played in the editor ended, and this server asked the editor to stop it\./,
    played,
  );
  const unseen = ourRunEnded(base, 0);
  assert.match(unseen, /\(pid 41\) ended, and it is no longer running\./, unseen);
}

/**
 * A run over with no exit code says why there is none, in terms of the run it was.
 *
 * One sentence served every such run and named a restart for all of them: a game the editor played
 * that died while starting on a loaded machine was reported as having outlived the server that
 * started it, by that same server, fifty seconds after it started it. Every branch is rendered,
 * since a reproduction reaches one of them: a spawned run this server started, whose keeper is
 * what should have written the code, is not "started by another server".
 */
export function testARunEndedWithoutACodeSaysWhy(): void {
  const other = endedWithoutACode({
    throughEditor: false,
    announced: true,
    couldAnnounce: true,
    endedHere: false,
    pickedUp: true,
  });
  assert.match(other, /^This run was started by another server/, other);
  const ours = endedWithoutACode({
    throughEditor: false,
    announced: true,
    couldAnnounce: true,
    endedHere: false,
    pickedUp: false,
  });
  assert.match(ours, /^This run was started here, and the keeper holding it wrote no exit code/, ours);
  assert.doesNotMatch(ours, /another server/, ours);
  const starting = endedWithoutACode({
    throughEditor: true,
    announced: false,
    couldAnnounce: true,
    endedHere: false,
    pickedUp: false,
  });
  assert.match(
    starting,
    /^The editor stopped playing this run before its game announced a runtime, so the game ended while it was starting or was closed in the editor\. /,
    starting,
  );
  assert.match(starting, /exit code stays with the editor/, starting);
  assert.match(starting, /editor_output with op "editor"/, starting);
  // A project without the runtime addon never announces, so its game not having done so says
  // nothing about when it ended. And a game that did announce was past starting.
  for (const [announced, couldAnnounce] of [
    [true, true],
    [false, false],
  ] as const) {
    const said = endedWithoutACode({
      throughEditor: true,
      announced,
      couldAnnounce,
      endedHere: false,
      pickedUp: false,
    });
    assert.equal(
      said,
      "The editor stopped playing this run. A game the editor plays is the editor's own child, so its exit code stays with the editor and none was collected here. What it printed is below.",
      `announced ${String(announced)}, could announce ${String(couldAnnounce)}: ${said}`,
    );
  }
  // Ended here, the answer says so in a sentence of its own, so this one only says why there is no
  // code: a played game stopped before it announced did not end "while it was starting", this
  // server ended it, and a run another server started was not waited on by anybody here.
  const stoppedHere = endedWithoutACode({
    throughEditor: true,
    announced: false,
    couldAnnounce: true,
    endedHere: true,
    pickedUp: false,
  });
  assert.equal(
    stoppedHere,
    "A game the editor plays is the editor's own child, so its exit code stays with the editor and none was collected here. What it printed is below.",
    stoppedHere,
  );
  const otherEndedHere = endedWithoutACode({
    throughEditor: false,
    announced: false,
    couldAnnounce: true,
    endedHere: true,
    pickedUp: true,
  });
  assert.match(
    otherEndedHere,
    /^This run was started by another server, so nothing here held it/,
    otherEndedHere,
  );
  for (const said of [other, ours, starting, stoppedHere, otherEndedHere]) {
    assert.doesNotMatch(said, /outlived/, said);
  }

  assert.equal(noCodeWillCome({ exitCode: null, exitSignal: null }), true, 'nothing wrote this one down');
  assert.equal(noCodeWillCome({ exitCode: 0, exitSignal: null }), false, 'and this one has its code');
  assert.equal(
    noCodeWillCome({ exitCode: null, exitSignal: 'SIGTERM' }),
    false,
    'and this one has its ending, which was a signal',
  );
}

/**
 * A runtime that is not listening says whether that is the end of it.
 *
 * The wait has a budget, and a project whose first frame arrives after it was told `listening:
 * false` in the same words as a project with no addon installed: one wanted another call, the
 * other wanted an install, and the answer was the same sentence. A start on a big project is
 * exactly where the difference matters, since that is the boot most likely to outlast a budget.
 */
export function testANotYetRuntimeIsNotTheSameAsNoRuntime(): void {
  // Who is asked whether the game is still up, which is what "may yet announce" rests on. A run
  // the editor plays has no handle and no exit code here, so the record says "going" for as long
  // as it exists, including for a game that died in its first frame.
  const played: GodotProcess = {
    pid: null,
    log: new GameLog(),
    transcript: null,
    readOffset: 0,
    projectPath: '/p',
    startedAt: Date.now(),
    exitCode: null,
    exitSignal: null,
    throughEditor: true,
    brokeOn: null,
    seenPlaying: true,
  };
  assert.equal(runIsUp(played, false), false, 'the editor saying it is not playing settles it');
  assert.equal(runIsUp(played, true), true, 'and so does the editor saying it is');
  assert.equal(runIsUp(played, null), true, 'an editor that will not say leaves the record');

  // Only once the editor has reported the run playing. Before that, "not playing" is a play the
  // editor has not started yet, which a restarted editor answers until its scan is over, and it
  // is taken as the play still on its way for as long as a play can reasonably take to start.
  const unstarted = { ...played, seenPlaying: false };
  assert.equal(runIsUp(unstarted, false), true, 'a play the editor has not started yet is on its way');
  assert.equal(
    runIsUp(unstarted, false, null, played.startedAt + PLAY_STARTS_WITHIN_MS),
    false,
    'and an editor that has not started it within the grace is believed',
  );
  assert.equal(
    runIsUp(unstarted, false, null, played.startedAt + PLAY_STARTS_WITHIN_MS - 1),
    true,
    'up to the last moment of it',
  );

  // The number the game gave for itself, which a played run has whenever it carries the runtime
  // addon. It is the only thing here that can contradict the editor, and the editor needs
  // contradicting: downstream it went on reporting a game it was playing for fifteen seconds after
  // that process had been ended from outside, with an empty runtime list in the same answer.
  const announced = { ...played, announcedPid: 999_999_999 };
  assert.equal(
    runIsUp(announced, true),
    false,
    'a game whose own process is gone is over, whatever the editor still believes',
  );
  assert.equal(
    runIsUp(announced, null),
    false,
    'and an editor that will not say is not the last word either, once the game has announced',
  );
  // The other side, so this is not a check that simply answers false once the field is set: the
  // process asked about here is this one, which is certainly alive.
  assert.equal(
    runIsUp({ ...played, announcedPid: process.pid }, null),
    true,
    'a game whose process is still there stays up when nothing else can say',
  );
  assert.equal(
    runIsUp({ ...played, announcedPid: process.pid }, false),
    false,
    'and the editor saying it has stopped playing still settles it',
  );
  assert.equal(
    runIsUp({ ...played, throughEditor: false, pid: 999_999_999 }, true),
    false,
    'a run this server spawned is asked of the operating system, whatever the editor is playing',
  );
  assert.equal(runIsUp(null, true), false, 'and no run at all is not a run that is up');

  // Which play the editor is in, for a game that never announced and so has no process to ask. A
  // stop and a new play in one moment leave the editor saying "playing" throughout, and only the
  // play's number says the run being asked about is not the one it means.
  const third = { ...played, play: { play: 3, editorPid: 4242 } };
  assert.equal(runIsUp(third, true, { play: 3, editorPid: 4242 }), true, 'its own play is still going');
  assert.equal(
    runIsUp(third, true, { play: 4, editorPid: 4242 }),
    false,
    'a play the editor has begun since means this one is over, though the editor says playing',
  );
  assert.equal(
    runIsUp(third, true, { play: 3, editorPid: 4343 }),
    false,
    'and so does the same count from another editor, which a restart starts again from nothing',
  );
  assert.equal(
    runIsUp({ ...third, seenPlaying: false }, false, { play: 4, editorPid: 4242 }),
    false,
    'with no grace for a play still on its way, since a later play is never this one arriving',
  );
  assert.equal(
    runIsUp(third, true, null),
    true,
    'and an editor that does not number its plays leaves its word on playing as the answer',
  );
  assert.equal(
    runIsUp(played, true, { play: 4, editorPid: 4242 }),
    true,
    'as does a run that cannot say which play it is',
  );

  const listening = runtimeVerdict(
    {
      pid: 4242,
      port: 51_300,
      address: '127.0.0.1',
      project: { name: 'F', path: '/p' },
      file: 'runtime-4242.json',
      addon: { version: SERVER_VERSION, digest: '' },
    },
    { addon: true, budgetMs: 5_000, heldAt: null, running: true, withArgs: false, servesAProject: true },
  );
  assert.deepEqual(listening, { listening: true, pid: 4242, port: 51_300 }, 'a runtime that answered');

  const none = runtimeVerdict(null, {
    addon: false,
    budgetMs: 5_000,
    heldAt: null,
    running: true,
    withArgs: false,
    servesAProject: true,
  });
  assert.equal(none['listening'], false);
  assert.equal(none['mayYetAnnounce'], false, 'a project with no addon is never going to announce');

  const booting = runtimeVerdict(null, {
    addon: true,
    budgetMs: 5_000,
    heldAt: null,
    running: true,
    withArgs: false,
    servesAProject: true,
  });
  assert.equal(booting['listening'], false);
  assert.equal(booting['mayYetAnnounce'], true, 'a game still running may still announce');
  assert.match(String(booting['note']), /runtimeWaitMs/, 'and the answer names the way to wait longer');
  // What a call meets before the announce, which a start under load sent straight into: a server
  // for one project refuses, and a server for none reaches another project's game. Each says its
  // own, and neither says the other's.
  const unserved = runtimeVerdict(null, {
    addon: true,
    budgetMs: 5_000,
    heldAt: null,
    running: true,
    withArgs: false,
    servesAProject: false,
  });
  assert.match(
    String(booting['note']),
    /Until it does, a runtime_\* call for it waits briefly and is then refused/,
    String(booting['note']),
  );
  assert.match(
    String(unserved['note']),
    /Until it does, a runtime_\* call naming no projectPath reaches whichever game is the only one announced, another project's included/,
    String(unserved['note']),
  );
  assert.doesNotMatch(String(booting['note']), /reaches whichever game/, String(booting['note']));

  // The reason the wait ran out is often the caller's own arguments, and from where they sit that
  // is invisible: the same project answers straight away without them. Reported from a run given a
  // game argument that makes it simulate a long stretch before it draws anything.
  const carrying = runtimeVerdict(null, {
    addon: true,
    budgetMs: 5_000,
    heldAt: null,
    running: true,
    withArgs: true,
    servesAProject: true,
  });
  assert.match(
    String(carrying['note']),
    /arguments/,
    'a run given arguments of its own is told they are inside the wait',
  );
  assert.doesNotMatch(
    String(booting['note']),
    /arguments/,
    'and a run given none is not told about arguments it did not pass',
  );

  const over = runtimeVerdict(null, {
    addon: true,
    budgetMs: 5_000,
    heldAt: null,
    running: false,
    withArgs: false,
    servesAProject: true,
  });
  assert.equal(over['listening'], false);
  assert.equal(over['mayYetAnnounce'], false, 'a game that has ended is not going to announce');
  assert.match(String(over['note']), /editor_output/, 'and the answer says where its output went');
  assert.doesNotMatch(String(over['note']), /Until it does/, 'and is told nothing about waiting for it');
  assert.match(String(over['note']), /^nothing announced itself/, 'a game that ended without its runtime');
  // A game whose runtime came up and that quit in the next frame took its announcement with it
  // before the wait looked again, and was told nothing had announced. Its output says otherwise.
  const cameAndWent = runtimeVerdict(null, {
    addon: true,
    budgetMs: 5_000,
    heldAt: null,
    running: false,
    withArgs: false,
    servesAProject: true,
    runtimeCameUp: true,
  });
  assert.equal(cameAndWent['mayYetAnnounce'], false, 'is not going to announce again');
  assert.match(
    String(cameAndWent['note']),
    /^the game's runtime came up and the game quit before this start could reach it/,
    String(cameAndWent['note']),
  );
  assert.doesNotMatch(String(cameAndWent['note']), /nothing announced/, String(cameAndWent['note']));
  // While the game runs, the line is what a runtime announcing a moment later prints, and the wait
  // has not missed it: the usual answer stands.
  const stillUp = runtimeVerdict(null, {
    addon: true,
    budgetMs: 5_000,
    heldAt: null,
    running: true,
    withArgs: false,
    servesAProject: true,
    runtimeCameUp: true,
  });
  assert.equal(stillUp['mayYetAnnounce'], true, String(stillUp['note']));

  // Held at a breakpoint is the one case where waiting alone is not enough and the caller has
  // something to do, so it must not read as either of the two above.
  const held = runtimeVerdict(null, {
    addon: true,
    budgetMs: 5_000,
    heldAt: { reason: 'breakpoint', description: 'Paused on breakpoint', text: 'res://main.gd:12' },
    running: true,
    withArgs: false,
    servesAProject: true,
  });
  assert.equal(held['mayYetAnnounce'], true, 'a held game announces once it is let go');
  assert.match(String(held['note']), /debug_control continue/, 'and the answer says what lets it go');
}

/**
 * A start says what it left running, when it left something running.
 *
 * The refusal for a game this server cannot read is one call too late to help here: by the time it
 * is given, the caller has already started a second game. Measured before this: `editor_run start`
 * answered `started: true` with a new pid while the announced game went on running, with nothing in
 * the answer naming it, so the project had two games and the server could speak for one.
 *
 * The engine is this process, as the neighbouring bench fixture does it. What is under test is what
 * the answer says, and a start that reaches the answer has gone through every decision above it.
 * Needing a real engine would put this in the tier that only CI runs.
 */
export async function testAStartSaysWhatItLeftRunning(): Promise<void> {
  // Both protocols, because the two refusals that made this claim are different branches and both
  // were wrong the same way. A game this server cannot read and a game it can read but did not
  // start are the same thing to a spawned start: neither is replaced.
  for (const protocol of [RUNTIME_PROTOCOL, RUNTIME_PROTOCOL + 1]) {
    await aStartLeaves(protocol);
  }
  // The branches one announced game does not reach.
  assert.equal(leftRunningNote([]), '', 'nothing left running is nothing said');
  const two = leftRunningNote([
    { pid: 11, protocol: null },
    { pid: 12, protocol: RUNTIME_PROTOCOL + 1 },
  ]);
  assert.match(
    two,
    /^ 2 games of this project were already running and still are: pid 11, pid 12 on protocol \d+\. Starting this one did not end them/,
    two,
  );
  assert.match(two, /editor_run stop with the pid of each ends it and leaves this run going\.$/, two);
}

async function aStartLeaves(protocol: number): Promise<void> {
  const runtimeDir = mkdtempSync(join(tmpdir(), 'gdharness-stranded-'));
  const project = join(runtimeDir, 'mine');
  const announcements = join(runtimeDir, 'gdharness');
  mkdirSync(announcements, { recursive: true });
  mkdirSync(project, { recursive: true });
  writeFileSync(
    join(project, 'project.godot'),
    '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Mine"\n' +
      'run/main_scene="res://main.tscn"\n',
  );
  writeFileSync(join(project, 'main.gd'), 'extends Node\n');
  writeFileSync(
    join(project, 'main.tscn'),
    '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n' +
      '[node name="Main" type="Node"]\nscript = ExtResource("1")\n',
  );
  // This process's pid, so the announcement is of something genuinely alive: a dead one is swept by
  // the reader and the start would then have nothing to report, and pass for the wrong reason.
  writeFileSync(
    join(announcements, `runtime-${process.pid}.json`),
    JSON.stringify({
      protocol,
      pid: process.pid,
      port: 51_993,
      address: '127.0.0.1',
      project: { name: 'Mine', path: project },
      addon_version: SERVER_VERSION,
      addon_digest: shippedRuntimeDigest(),
    }),
    'utf8',
  );

  try {
    let answer = '';
    await withStdioServer(
      async (call) => {
        answer = await call('editor_run', { op: 'start', projectPath: project, headless: true });
      },
      {
        GDHARNESS_RUNTIME_DIR: announcements,
        GDHARNESS_PROJECT: project,
        GODOT_PATH: standInEngine(),
      },
    );

    // The positive first: the start went through, so the assertions below are about an answer that
    // was built rather than about a refusal that never reached them.
    assert.match(
      answer,
      /"started":\s*true/,
      `the start should have gone through on protocol ${protocol}: ${answer}`,
    );
    assert.match(
      answer,
      new RegExp(`"alsoRunning":\\s*\\[\\s*${process.pid}`),
      `and should name the game it left running on protocol ${protocol}: ${answer}`,
    );
    assert.match(
      answer,
      /Starting this one did not end it/,
      `and say that starting did not end it on protocol ${protocol}: ${answer}`,
    );
    assert.match(
      answer,
      new RegExp(`editor_run stop with pid ${process.pid} ends it`),
      `and what the caller can do about it on protocol ${protocol}: ${answer}`,
    );
    // The run it did start, named apart from the one it left, so an answer that reported the new
    // game as something stranded would fail rather than read as a pass.
    assert.doesNotMatch(
      answer,
      new RegExp(`"pid":\\s*${process.pid}\\b`),
      `and not report this process as the run it started: ${answer}`,
    );
  } finally {
    sweep(runtimeDir);
  }
}

/**
 * A refusal about a run this server cannot reach does not deny the runtime it can see.
 *
 * Reported from a project whose editor was playing a scene while its addon was a version behind the
 * server: the editor did not report `playingInEditor`, so both `editor_run stop` and `editor_output`
 * answered `No game is running. Start one with editor_run.`, in the same session where
 * `editor_status` listed that game's runtime as reachable and every `runtime_*` tool drove it.
 *
 * The advice is the part that had to change whatever puts a server in that state. `editor_run start`
 * replaces the game that is playing rather than adding one, measured downstream as one process
 * before and one after with the old pid gone, so a caller following the sentence ends the run it
 * has just been told is not there. A refusal that is merely unhelpful is a different thing from one
 * that hands out a destructive instruction.
 *
 * The runtime here is forged rather than played, because what is under test is what the server says
 * when it cannot see a game that has announced itself, and an engine is not needed to be unable to
 * see something. The pid is this process, so the announcement is of something genuinely alive: a
 * dead pid is swept by the reader and would leave this asserting the ordinary refusal by accident.
 */
export async function testARefusalDoesNotDenyTheRuntimeItCanSee(): Promise<void> {
  const project = mkdtempSync(join(tmpdir(), 'gdharness-adopted-'));
  const runtimeDir = mkdtempSync(join(tmpdir(), 'gdharness-adopted-rt-'));
  const announcements = join(runtimeDir, 'gdharness');
  mkdirSync(announcements, { recursive: true });
  const server = new ServerProcess({
    env: { GDHARNESS_PROJECT: project, GDHARNESS_RUNTIME_DIR: announcements },
  });
  try {
    writeFileSync(
      join(project, 'project.godot'),
      '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Adopted"\n',
    );
    writeFileSync(
      join(announcements, `runtime-${process.pid}.json`),
      JSON.stringify({
        protocol: RUNTIME_PROTOCOL,
        pid: process.pid,
        port: 51_987,
        address: '127.0.0.1',
        project: { name: 'Adopted', path: project },
        addon_version: SERVER_VERSION,
        addon_digest: shippedRuntimeDigest(),
      }),
      'utf8',
    );

    await server.initialize('regression-test');
    const refused = textOf(
      await server.request('tools/call', {
        name: 'editor_run',
        arguments: { op: 'stop' },
      }),
    );
    assert.ok(refused !== null, 'the refusal should say something');
    const said = refused;

    // What it must say: the game is there, which tools reach it, and what a start would leave.
    assert.match(said, /A game is running/, `the runtime it can see is not denied: ${said}`);
    assert.match(said, new RegExp(String(process.pid)), `and is named by its pid: ${said}`);
    assert.match(said, /runtime_\*/, `with the tools that do reach it: ${said}`);
    // Not that a start would end it. This branch is reached only when nothing here is holding the
    // game, so the start is spawned and a spawned start is a second process: measured, with a
    // runtime announced for this project and no editor, `started: true` with a new pid and the
    // announced game still running. The reading it used to carry came from a game the editor was
    // playing, which is the one case this branch cannot be about.
    assert.match(said, /leaves this game running as well/, `and what a start would leave: ${said}`);
    assert.doesNotMatch(
      said,
      /replaces the game that is playing/,
      `not the sentence for a game the editor is holding: ${said}`,
    );

    // And what it must not: the advice that ends the run. Paired with the four above rather than
    // standing alone, since a refusal that failed to render at all would satisfy this perfectly.
    assert.doesNotMatch(said, /Start one with editor_run/, `the advice that would end it is gone: ${said}`);

    // The other half, and the one that matters more: a runtime for somebody else's project is not
    // this server's to report on either. The containment this sits beside exists because a server
    // that adopted whatever it found in a shared runtime directory ended another project's bench
    // six times in fifty minutes, so a change widening what a server speaks for has to be shown not
    // to have widened that. Same directory, different project.
    const neighbour = mkdtempSync(join(tmpdir(), 'gdharness-neighbour-'));
    try {
      writeFileSync(
        join(announcements, `runtime-${process.pid}.json`),
        JSON.stringify({
          protocol: RUNTIME_PROTOCOL,
          pid: process.pid,
          port: 51_988,
          address: '127.0.0.1',
          project: { name: 'Neighbour', path: neighbour },
          addon_version: SERVER_VERSION,
          addon_digest: shippedRuntimeDigest(),
        }),
        'utf8',
      );
      const aboutTheirs = String(
        textOf(await server.request('tools/call', { name: 'editor_run', arguments: { op: 'stop' } })),
      );
      assert.match(
        aboutTheirs,
        /No game is running/,
        `a run of another project's is not one this server reports: ${aboutTheirs}`,
      );
      assert.doesNotMatch(
        aboutTheirs,
        new RegExp(neighbour.replaceAll('\\', '\\\\')),
        `and it is not named in the refusal either: ${aboutTheirs}`,
      );
    } finally {
      sweep(neighbour);
    }

    // The same game, announcing a protocol this server was not built to read, which is what an
    // upgrade window looks like from here: installing moves the addon on disk when the pin moves
    // and a server already spawned stays the version it was. The sweep that finds games to talk to
    // drops these, so the refusal could not see it and reached for the sentence that ends it.
    //
    // Found by bumping the protocol under the fixture above rather than by reading anything: the
    // arm only renders when the two halves disagree, and nothing that agrees will produce it.
    for (const protocol of [RUNTIME_PROTOCOL + 1, RUNTIME_PROTOCOL - 1]) {
      writeFileSync(
        join(announcements, `runtime-${process.pid}.json`),
        JSON.stringify({
          protocol,
          pid: process.pid,
          port: 51_989,
          address: '127.0.0.1',
          project: { name: 'Adopted', path: project },
          addon_version: SERVER_VERSION,
          addon_digest: shippedRuntimeDigest(),
        }),
        'utf8',
      );
      const far = String(
        textOf(await server.request('tools/call', { name: 'editor_run', arguments: { op: 'stop' } })),
      );
      assert.match(far, /A game is running/, `a game too far off to read is still running: ${far}`);
      assert.match(far, new RegExp(String(process.pid)), `and is named by its pid: ${far}`);
      assert.match(far, new RegExp(`protocol ${protocol}`), `with the protocol it speaks: ${far}`);
      assert.match(
        far,
        protocol > RUNTIME_PROTOCOL ? /this server is the older half/ : /the addon is the older half/,
        `and which half is behind: ${far}`,
      );
      // What a start actually does here, which is not what the branch above this one says. That one
      // is about a game the editor is playing, where a start replaces it. This game is announced
      // and unreadable, a run started here is a separate process, and the measurement was
      // `started: true` with a new pid while the announced game went on running.
      assert.match(
        far,
        /separate process rather than a replacement/,
        `and what a start would leave behind: ${far}`,
      );
      assert.doesNotMatch(
        far,
        /replaces the game that is playing/,
        `not the sentence for a game the editor is playing: ${far}`,
      );
      assert.doesNotMatch(
        far,
        /Start one with editor_run/,
        `the advice that would end it is gone here too: ${far}`,
      );

      // And the call an agent makes before any other says the same thing. Asserted from the answer
      // rather than from the sweep behind it: the two disagreed, `runtime_*` naming the game and
      // `editor_status` reporting an empty list of runtimes about the same moment, and reading
      // either one alone shows something that looks complete.
      const status = parseTextContent(
        await server.request('tools/call', { name: 'editor_status', arguments: {} }),
      );
      const unreadable = asArray(get(status, 'game', 'unreadable'));
      assert.equal(unreadable.length, 1, `the game it cannot read is reported: ${JSON.stringify(status)}`);
      assert.equal(asNumber(get(unreadable[0], 'pid')), process.pid, 'by its pid');
      assert.equal(asNumber(get(unreadable[0], 'protocol')), protocol, 'with the protocol it speaks');
      assert.equal(
        text(get(unreadable[0], 'behind')),
        protocol > RUNTIME_PROTOCOL ? 'server' : 'addon',
        'and which half is behind',
      );
      // Beside it rather than instead of it: a game this server cannot speak to is not a runtime it
      // can reach, and folding the two together would offer tools that do not work.
      assert.deepEqual(get(status, 'game', 'runtimes'), [], 'and is not counted among the ones it can reach');
      assert.equal(get(status, 'game', 'runtimeConnected'), false, 'nor reported as connected');
    }
  } finally {
    await server.stop();
    sweep(project);
    sweep(runtimeDir);
  }
}

/**
 * A game running a runtime addon other than this server's is named, with the fix its own project
 * needs.
 *
 * Reported from game-b: a git worktree of the project carried a runtime addon at 1.1.20 while the
 * server was on 1.1.22, and nothing said so, because only the protocol was compared and it had not
 * moved. Every branch of the note is rendered, since which remedy applies depends on what the
 * game's project holds on disk and a wrong one sends the reader to a restart that loads the same
 * code. Then the install: the runtime addon gets a digest of its own code, which the editor's
 * digest does not cover, so an edit to the runtime changes one and leaves the other.
 */
export function testAGameOnAnotherRuntimeAddonSaysSo(): void {
  const shipped = shippedRuntimeDigest();
  assert.match(shipped, /^[0-9a-f]{64}$/, 'the shipped runtime addon has a digest');
  const where = join(tmpdir(), 'a-worktree');
  const note = (
    addon: { version: string; digest: string },
    onDisk: string | null | undefined,
  ): string | undefined => runtimeMismatch(4242, addon, SERVER_VERSION, shipped, onDisk, where);

  assert.equal(note({ version: SERVER_VERSION, digest: shipped }, shipped), undefined, "this server's own");
  assert.equal(
    note({ version: '1.0.0', digest: shipped }, shipped),
    undefined,
    'an older version carrying the same code is not stale',
  );
  assert.equal(note({ version: '', digest: '' }, null), undefined, 'a game that could not read its markers');

  const older = note({ version: '1.1.20', digest: 'an older digest' }, null) ?? '';
  assert.match(
    older,
    /^The game \(pid 4242\) is running the 1\.1\.20 runtime addon, while this server ships /,
    older,
  );
  assert.ok(
    older.includes(
      `run  ${runLine(currentRunner(), SERVER_VERSION, `upgrade "${where}"`)}  in a shell, which installs the ${SERVER_VERSION} addons`,
    ),
    `a project holding the old addon is told to upgrade, by its own path: ${older}`,
  );
  const restartable = note({ version: '1.1.20', digest: 'an older digest' }, shipped) ?? '';
  assert.match(
    restartable,
    /The project holds this server's runtime addon, so the game picks it up when it next starts\./,
  );
  assert.doesNotMatch(restartable, /\bupgrade\b/, `a current project is not sent to upgrade: ${restartable}`);
  const unknownProject = note({ version: '1.1.20', digest: 'an older digest' }, undefined) ?? '';
  assert.ok(
    unknownProject.includes(
      `The game reported no project, so what it loads when it next starts is not known. Run  ${runLine(currentRunner(), SERVER_VERSION, 'upgrade')}  in a shell in its project directory`,
    ),
    unknownProject,
  );
  assert.doesNotMatch(
    unknownProject,
    /The project holds this server's runtime addon/,
    'a project nothing was read from is not called current',
  );

  const unmarked = note({ version: '', digest: 'an older digest' }, 'an older digest') ?? '';
  assert.match(
    unmarked,
    /is running a runtime addon with no version marker, while this server ships /,
    unmarked,
  );
  assert.match(unmarked, new RegExp(`${runnerPrefix()} gdharness@\\S+ upgrade "`), unmarked);

  const rebuilt = note({ version: SERVER_VERSION, digest: 'another build' }, shipped) ?? '';
  assert.match(
    rebuilt,
    new RegExp(`a different build of the ${SERVER_VERSION.replaceAll('.', '\\.')} runtime addon`),
    rebuilt,
  );

  const newer = note({ version: '99.0.0', digest: 'a newer digest' }, 'a newer digest') ?? '';
  assert.match(
    newer,
    /running the 99\.0\.0 runtime addon while this server ships .*This server is the older half: reconnect it in your harness so it spawns 99\.0\.0\./,
    newer,
  );
  assert.doesNotMatch(
    newer,
    /upgrade|next starts/,
    `a newer game is not sent anywhere but the reconnect: ${newer}`,
  );

  const from = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-runtime-digest-from-'));
  const into = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-runtime-digest-into-'));
  try {
    installAddons(into);
    assert.equal(installedRuntimeDigest(into), shipped, 'the install writes the shipped runtime digest');
    assert.notEqual(
      installedRuntimeDigest(into),
      installedEditorDigest(into),
      'the two addons have digests of their own',
    );
    cpSync(join('src', 'godot', 'addons'), from, { recursive: true });
    const autoload = join(from, 'gdharness_runtime', 'runtime_autoload.gd');
    writeFileSync(autoload, `${readFileSync(autoload, 'utf8')}\n# changed\n`);
    installAddons(into, from);
    const changed = installedRuntimeDigest(into);
    assert.ok(changed !== null && changed !== shipped, `an edit to the runtime moves its digest: ${changed}`);
    assert.equal(installedEditorDigest(into), shippedEditorDigest(), 'and leaves the editor digest alone');
  } finally {
    rmSync(from, { recursive: true, force: true });
    rmSync(into, { recursive: true, force: true });
  }
}

/**
 * What an exiting game sent last is read before its keeper finishes with it.
 *
 * The process exit is told before the socket's last reads, and a profile finished on the exit
 * alone was summed from twenty frames of a thirty-frame scene. The keeper waits for the connection
 * to close, which comes after everything the game sent.
 */
export async function testAnExitedGamesLastMessagesAreRead(): Promise<void> {
  const seen: string[] = [];
  let accepted: () => void = () => undefined;
  const taken = new Promise<void>((settle) => {
    accepted = settle;
  });
  const peer = await GameDebugger.open(
    [],
    [
      {
        connected: () => {
          accepted();
        },
        message: (received) => {
          if ('message' in received) {
            seen.push(received.message);
          }
        },
      },
    ],
  );
  try {
    const game = createConnection({ host: '127.0.0.1', port: peer.port });
    // Accepted on the debugger's side, which the game's side can learn of first: a game that exits
    // that early is one that never connected, and the drain rightly settles for it at once.
    await taken;
    for (let frame = 0; frame < 50; frame += 1) {
      game.write(framedCommand('servers:profile_frame', [frame]));
    }
    game.end();
    // Asked straight after the game hung up, as the keeper asks when it is told the game exited.
    await peer.drained(5000);
    assert.equal(
      seen.filter((name) => name === 'servers:profile_frame').length,
      50,
      `every frame sent before the game closed is read before the drain settles: ${seen.length}`,
    );
  } finally {
    peer.close();
  }
}

/**
 * A kept game's stack and values read as the debugger sends them. A stack dump is its size and then
 * three entries a frame, and a value is shown as text a caller can read: an object by the class the
 * game named it with, a long list cut with how much more there was.
 */
export function testAKeptGamesStackAndValuesRead(): void {
  assert.deepEqual(framesOf([6, 'res://a.gd', 12, 'inner', 'res://b.gd', 3, '_ready']), [
    { id: 0, name: 'inner', line: 12, script: 'res://a.gd' },
    { id: 1, name: '_ready', line: 3, script: 'res://b.gd' },
  ]);
  assert.deepEqual(framesOf([0]), [], 'a game held where no script runs has no frames');
  assert.equal(shownValue({ kind: 'Object', values: [26642220497] }, 'Node'), '<Node#26642220497>');
  assert.equal(shownValue({ kind: 'Object', values: [7] }), '<Object#7>', 'an object with no class named');
  assert.equal(shownValue({ kind: 'Vector2', values: [1, 2.5] }), 'Vector2(1, 2.5)');
  assert.equal(
    shownValue({
      kind: 'dictionary',
      entries: [
        ['hp', 3],
        ['name', 'Ada'],
      ],
    }),
    '{"hp": 3, "name": "Ada"}',
  );
  // Text inside a container is quoted as the engine prints it, so the key "4" is not the key 4, and
  // a whole float keeps its .0. On its own a value is its text.
  assert.equal(
    shownValue({
      kind: 'dictionary',
      entries: [
        ['4', { kind: 'float', values: [1] }],
        [4, [{ kind: 'StringName', values: ['sn'] }, { kind: 'NodePath', values: ['a/b'] }, 'say "hi"']],
      ],
    }),
    '{"4": 1.0, 4: [&"sn", ^"a/b", "say \\"hi\\""]}',
  );
  assert.deepEqual(
    [
      shownValue('Ada'),
      shownValue({ kind: 'StringName', values: ['sn'] }),
      shownValue({ kind: 'NodePath', values: ['a/b'] }),
      shownValue({ kind: 'float', values: [2.5] }),
      shownValue({ kind: 'float', values: [Number.POSITIVE_INFINITY] }),
    ],
    ['Ada', 'sn', 'a/b', '2.5', 'inf'],
  );
  assert.equal(
    shownValue(Array.from({ length: 25 }, (_, at) => at)),
    `[${Array.from({ length: 20 }, (_, at) => at).join(', ')}, and 5 more]`,
    'a long list is cut, and says how much was left out',
  );
  assert.equal(shownValue(null), 'null');
}

/**
 * A pause answers with the game's own script, and a step from where no script runs stops at the
 * next line.
 *
 * The runtime addon is an autoload whose _process runs first in every frame, and the engine takes a
 * pause every 2048 lines of script wherever they fall, so an idle game paused in gdharness's code.
 * A Windows runner caught one in the addon's note_frame. The case wanting _process passed otherwise
 * only because the addon's frame is called that too. And a game held where no script runs, as one
 * is when it takes a pause asked for long before, ran on for good after a step over or out, which
 * count lines only at the depth they start from.
 */
export async function testAPauseAnswersWithTheGamesOwnScript(): Promise<void> {
  const addon = 'res://addons/gdharness_runtime/runtime_autoload.gd';
  const moved: string[] = [];
  // The stacks the stand-in game stops at, one for each break or step, the last kept once they run
  // out. And the stack it holds now, [0] where no script runs.
  let stops: SentValue[][] = [];
  let now: SentValue[] = [0];
  // The addon's last line in a frame, found by its text: a continue with a breakpoint there stops on
  // it, unless the frame stops short of it on one of these first.
  const frameEnd =
    readFileSync('src/godot/addons/gdharness_runtime/runtime_autoload.gd', 'utf8')
      .split('\n')
      .findIndex((line) => line.includes('if what == NOTIFICATION_WM_CLOSE_REQUEST')) + 1;
  assert.ok(frameEnd > 0, 'the runtime addon has its frame end');
  const armed = new Set<string>();
  let short: SentValue[][] = [];
  let accepted: () => void = () => undefined;
  const taken = new Promise<void>((settle) => {
    accepted = settle;
  });
  const peer = await GameDebugger.open(
    [],
    [
      {
        connected: () => {
          accepted();
        },
        message: () => undefined,
      },
    ],
  );
  const game = createConnection({ host: '127.0.0.1', port: peer.port });
  try {
    const stream = new DebuggerStream();
    const view: PausedGameView = {
      moved,
      armed,
      addon,
      frameEnd,
      stepToTheNextStop: () => {
        now = stops.shift() ?? now;
        return now;
      },
      currentStack: () => now,
      stopAtTheFrameEnd: () => {
        now = short.shift() ?? [3, addon, frameEnd, '_notification'];
        return now;
      },
    };
    game.on('data', (chunk: Buffer) => {
      for (const received of stream.push(chunk)) {
        if ('message' in received) {
          answerAsAPausedGame(received, game, view);
        }
      }
    });
    await taken;
    const top = (answer: unknown): string =>
      `${text(get(answer, 'stack', 0, 'script'))}:${String(get(answer, 'stack', 0, 'line'))}`;

    // Caught in the addon partway through its frame, let go to the end of it, then stepped once.
    stops = [
      [6, addon, 677, 'note_frame', addon, 364, '_process'],
      [3, 'res://main.gd', 7, '_process'],
    ];
    const paused = await peer.ask({ op: 'pause' });
    assert.equal(
      top(paused),
      'res://main.gd:7',
      `the pause shows the game's own line: ${JSON.stringify(paused)}`,
    );
    assert.deepEqual(
      moved,
      ['break', `set ${String(frameEnd)}`, 'continue', `clear ${String(frameEnd)}`, 'step'],
      'let go to the frame end and stepped from there',
    );
    assert.equal(get(paused, 'note'), undefined, JSON.stringify(paused));
    await peer.ask({ op: 'resume', how: 'continue' });

    // Caught at the frame end itself, which is outside _process: a step is all it takes.
    moved.length = 0;
    stops = [
      [3, addon, frameEnd, '_notification'],
      [3, 'res://main.gd', 7, '_process'],
    ];
    assert.equal(top(await peer.ask({ op: 'pause' })), 'res://main.gd:7');
    assert.deepEqual(moved, ['break', 'step'], 'stepped from the frame end');
    await peer.ask({ op: 'resume', how: 'continue' });

    // A breakpoint in what the frame runs stops it short of the end, and that is where it is held.
    moved.length = 0;
    stops = [[3, addon, 362, '_process']];
    short = [[6, 'res://main.gd', 11, 'add', addon, 380, '_process']];
    const held = await peer.ask({ op: 'pause' });
    assert.equal(top(held), 'res://main.gd:11', JSON.stringify(held));
    assert.deepEqual(
      moved,
      ['break', `set ${String(frameEnd)}`, 'continue', `clear ${String(frameEnd)}`],
      'not stepped on from where it stopped short',
    );
    assert.equal(get(held, 'note'), undefined, JSON.stringify(held));
    await peer.ask({ op: 'resume', how: 'continue' });

    // A caller's own breakpoint on that line is left where it is.
    assert.equal(
      get(await peer.ask({ op: 'breakpoint', script: addon, line: frameEnd, set: true }), 'sent'),
      true,
    );
    moved.length = 0;
    stops = [
      [3, addon, 362, '_process'],
      [3, 'res://main.gd', 7, '_process'],
    ];
    assert.equal(top(await peer.ask({ op: 'pause' })), 'res://main.gd:7');
    assert.deepEqual(moved, ['break', 'continue', 'step'], 'the caller keeps their breakpoint');
    await peer.ask({ op: 'breakpoint', script: addon, line: frameEnd, set: false });
    await peer.ask({ op: 'resume', how: 'continue' });

    // A game with no script of its own each frame is taken through a few of the addon's frames: the
    // break and every step from the frame end land at the start of the next.
    moved.length = 0;
    stops = Array.from({ length: 6 }, () => [3, addon, 362, '_process']);
    const idle = await peer.ask({ op: 'pause' });
    assert.equal(top(idle), `${addon}:362`, JSON.stringify(idle));
    assert.equal(
      get(idle, 'note'),
      "The game is held in gdharness's runtime addon, whose _process runs first in every frame: 5 frames went by without a line of the game's own script, so it runs none from frame to frame. A breakpoint in the game's script stops it there.",
      JSON.stringify(idle),
    );
    assert.equal(get(idle, 'paused'), true, JSON.stringify(idle));
    assert.deepEqual(
      [moved.filter((one) => one === 'continue').length, moved.filter((one) => one === 'step').length],
      [5, 5],
      moved.join(', '),
    );
    await peer.ask({ op: 'resume', how: 'continue' });

    // Held where no script runs, by a pause the game took on its own time: a step over goes in.
    moved.length = 0;
    now = [0];
    game.write(framedCommand('debug_enter', [true, '', false]));
    for (
      let waited = 0;
      waited < 5000 && get(await peer.ask({ op: 'stack' }), 'held') === undefined;
      waited += 50
    ) {
      await delay(50);
    }
    stops = [[3, 'res://main.gd', 7, '_process']];
    const over = await peer.ask({ op: 'resume', how: 'next' });
    assert.deepEqual(moved, ['step'], 'a step over from nowhere is sent as a step in');
    assert.equal(top(over), 'res://main.gd:7', JSON.stringify(over));
    // From a line, a step over is a step over.
    stops = [[3, 'res://main.gd', 8, '_process']];
    const again = await peer.ask({ op: 'resume', how: 'next' });
    assert.deepEqual(moved, ['step', 'next'], 'held on a line, a step over is sent as asked');
    assert.equal(top(again), 'res://main.gd:8', JSON.stringify(again));

    // A step off a function's last line goes on into the addon's next frame, and through as many
    // frames as the game takes to run a line of its own, as a timer a second away does: five frames
    // in, a step was answered with the addon's stack.
    stops = [
      ...Array.from({ length: 8 }, () => [3, addon, 362, '_process']),
      [3, 'res://main.gd', 23, '_on_customer'],
    ];
    const onward = await peer.ask({ op: 'resume', how: 'next' });
    assert.equal(top(onward), 'res://main.gd:23', JSON.stringify(onward));
    assert.equal(get(onward, 'note'), undefined, JSON.stringify(onward));
    // A game that runs none of its own script is held in the addon once the step's wait is spent.
    stops = [[3, addon, 362, '_process']];
    const spent = await peer.ask({ op: 'resume', how: 'next' });
    assert.deepEqual([get(spent, 'stepped'), get(spent, 'heldAgain')], [true, true], JSON.stringify(spent));
    assert.equal(
      get(spent, 'note'),
      "The step went on through gdharness's runtime addon, whose _process runs first in every frame, for 10s without the game running a line of its own script, and is held in the addon. debug_control continue lets the game go, and a breakpoint in its script stops it there.",
      JSON.stringify(spent),
    );
    assert.match(
      top(spent),
      /^res:\/\/addons\/gdharness_runtime\/runtime_autoload\.gd:/,
      JSON.stringify(spent),
    );
  } finally {
    game.destroy();
    peer.close();
  }
}

/** One message the game's debugger peer sends, as the stand-in game reads it. */
type GameMessage = Extract<DebuggerMessage, { readonly message: string }>;

/** What the stand-in game of the pause case holds, and the stack changes it makes when it is told to move. */
interface PausedGameView {
  readonly moved: string[];
  readonly armed: Set<string>;
  readonly addon: string;
  readonly frameEnd: number;
  /** Takes the next stop, or keeps the stack it holds, and answers the stack it holds. */
  readonly stepToTheNextStop: () => readonly SentValue[];
  readonly currentStack: () => readonly SentValue[];
  /** Stops at the addon's frame end unless the frame stops short of it first. */
  readonly stopAtTheFrameEnd: () => readonly SentValue[];
}

/** Answers one message from the debugger peer as a game paused in its own script would. */
function answerAsAPausedGame(received: GameMessage, game: Socket, view: PausedGameView): void {
  const { moved, armed, addon, frameEnd } = view;
  if (['break', 'step', 'next', 'out'].includes(received.message)) {
    moved.push(received.message);
    const now = view.stepToTheNextStop();
    game.write(framedCommand('debug_enter', [true, '', now.length > 1]));
  } else if (received.message === 'get_stack_dump') {
    game.write(framedCommand('stack_dump', view.currentStack()));
  } else if (received.message === 'breakpoint') {
    const [script, line, set] = received.data;
    const where = `${typeof script === 'string' ? script : ''}:${String(Number(line))}`;
    moved.push(`${set === true ? 'set' : 'clear'} ${String(Number(line))}`);
    if (set === true) {
      armed.add(where);
    } else {
      armed.delete(where);
    }
  } else if (received.message === 'scene:inspect_object') {
    game.write(framedCommand('scene:inspect_object', []));
  } else if (received.message === 'continue') {
    game.write(framedCommand('debug_exit', []));
    if (armed.has(`${addon}:${String(frameEnd)}`)) {
      moved.push('continue');
      view.stopAtTheFrameEnd();
      game.write(framedCommand('debug_enter', [true, '', true]));
    }
  }
}

/**
 * A keeper hands a question to its game's debugger and answers with what it said. One without a
 * debugger says so, and an answer that is not one is quoted rather than taken as one.
 */
export async function testTheKeeperAnswersItsDebuggersQuestions(): Promise<void> {
  // A keeper with a debugger hands it the question and sends back what it answers, whole.
  const asked: unknown[] = [];
  const debugged = await listenForTheServer(
    () => 'gone',
    (request) => {
      asked.push(request);
      return Promise.resolve({
        paused: true,
        stack: [{ id: 0, name: '_ready', line: 9, script: 'res://main.gd' }],
      });
    },
  );
  assert.ok(debugged !== null, 'the keeper listens');
  try {
    assert.deepEqual(await askTheKeepersDebugger(debugged.address, { op: 'pause' }, 5_000), {
      paused: true,
      stack: [{ id: 0, name: '_ready', line: 9, script: 'res://main.gd' }],
    });
    assert.deepEqual(asked, [{ op: 'pause' }], 'the question reached the debugger as it was asked');
  } finally {
    debugged.close();
  }
  // One whose run has no debugger says so, rather than leaving the question unanswered.
  const without = await listenForTheServer(() => 'gone', null);
  assert.ok(without !== null, 'the keeper listens');
  try {
    assert.deepEqual(await askTheKeepersDebugger(without.address, { op: 'stack' }, 5_000), {
      refused: 'This run has no debugger.',
    });
  } finally {
    without.close();
  }
  const garbled = createServer((socket) => {
    socket.on('data', () => {
      socket.end('unknown\n');
    });
  });
  const address =
    process.platform === 'win32'
      ? `\\\\.\\pipe\\gdharness-garbled-keeper-${process.pid}`
      : join(mkdtempSync(join(tmpdir(), 'gdharness-garbled-keeper-')), 'k.sock');
  await new Promise<void>((settle) => garbled.listen(address, settle));
  try {
    assert.deepEqual(await askTheKeepersDebugger(address, { op: 'stack' }, 5_000), {
      unreached: 'it answered "unknown"',
    });
  } finally {
    garbled.close();
  }
}

/**
 * A request is checked field by field against the table both the type and the wire check read: every
 * op keeps its fields and only those, a field of another type or a missing one refuses it, and the
 * keeper's listener and sender use the same check.
 */
export async function testADebugRequestIsCheckedAgainstItsTable(): Promise<void> {
  // `how` takes the four values of the table, not any string, so the widened request is no request.
  const narrowed: { op: 'resume'; how: string } extends DebugRequest ? false : true = true;
  assert.equal(narrowed, true);
  const valid: Readonly<Record<string, unknown>> = {
    breakpoint: { op: 'breakpoint', script: 'res://main.gd', line: 3, set: true },
    pause: { op: 'pause' },
    resume: { op: 'resume', how: 'step' },
    stack: { op: 'stack' },
    variables: { op: 'variables', frame: 0 },
    evaluate: { op: 'evaluate', frame: 1, expression: 'a + 1' },
    output: { op: 'output' },
    snapshot: { op: 'snapshot' },
  };
  assert.deepEqual(
    Object.keys(valid).toSorted(),
    Object.keys(DEBUG_REQUESTS).toSorted(),
    'every op is covered',
  );
  const wrong: Readonly<Record<string, unknown>> = {
    script: 1,
    line: '3',
    set: 1,
    how: 'jump',
    frame: '0',
    expression: 7,
  };
  for (const [op, request] of Object.entries(valid)) {
    assert.ok(isRecord(request), `${op} is a record`);
    assert.deepEqual(debugRequestOf(request), request, `${op} with every field valid`);
    for (const field of Object.keys(request).filter((name) => name !== 'op')) {
      assert.equal(
        debugRequestOf({ ...request, [field]: wrong[field] }),
        null,
        `${op} with ${field} of another type`,
      );
      const { [field]: _left, ...without } = request;
      assert.equal(debugRequestOf(without), null, `${op} without ${field}`);
    }
  }
  assert.deepEqual(
    debugRequestOf({ op: 'pause', how: 'next', extra: 1 }),
    { op: 'pause' },
    'fields the table does not name are dropped',
  );
  for (const asked of [null, [], 'pause', {}, { op: 'state' }, { op: 'toString' }]) {
    assert.equal(debugRequestOf(asked), null, `${JSON.stringify(asked)} is no request`);
  }

  const calls: unknown[] = [];
  const listening = await listenForTheServer(
    () => 'gone',
    (request) => {
      calls.push(request);
      return Promise.resolve({ paused: true });
    },
  );
  assert.ok(listening !== null, 'the keeper listens');
  try {
    const said = await saidToPieces(listening.address, ['debug {"op":"variables","frame":"0"}\n']);
    assert.match(said, /^\{"refused":"The debugger takes no request like /u, 'a request of the wrong type');
    assert.equal(said.split('\n').length, 2, 'is one line');
    assert.equal(calls.length, 0, 'never reaches the debugger');
    assert.deepEqual(
      await askTheKeepersDebugger(listening.address, { op: 'resume', how: 'out' }, 30_000),
      { paused: true },
      'a request the sender and the listener agree on is answered',
    );
    assert.deepEqual(calls, [{ op: 'resume', how: 'out' }], 'and reaches the debugger as it was sent');
  } finally {
    listening.close();
  }
}

/** What the listener at [param address] says to [param pieces] written one after another, to the connection's end. */
async function saidToPieces(address: string, pieces: readonly string[]): Promise<string> {
  return await new Promise<string>((answer, reject) => {
    let said = '';
    const socket = createConnection(address);
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error(`the listener did not answer ${JSON.stringify(pieces)} within 5 s`));
    }, 5_000);
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      said += chunk;
    });
    socket.on('error', reject);
    socket.on('close', () => {
      clearTimeout(timer);
      answer(said);
    });
    socket.on('connect', () => {
      void (async () => {
        for (const piece of pieces) {
          socket.write(piece);
          await delay(50);
        }
      })();
    });
  });
}

/**
 * The keeper's listener answers the first line of a connection and nothing after it, whatever
 * arrives and however it is cut.
 *
 * A line in two pieces is waited for, two lines at once are answered once, and a line that is not a
 * stop, or is a debugger request that cannot be read, is refused with why rather than ending the
 * keeper. The listener is the real one, and a stop that throws what has no text is still answered.
 */
/**
 * Two servers that ask one keeper to end its game are told once that it was signalled: the second is
 * answered that it had gone, and the game is signalled once. A stop that threw is no answer, so the
 * stop after it still ends the game.
 */
export async function testTwoStopsOfOneKeeperSignalItsGameOnce(): Promise<void> {
  let signals = 0;
  let throws = true;
  const listening = await listenForTheServer(
    endedOnce(() => {
      if (throws) {
        throws = false;
        throw new Error('not yet');
      }
      signals += 1;
      return 'signalled';
    }),
    null,
  );
  assert.ok(listening !== null, 'the keeper listens');
  try {
    const failed = await askTheKeeperToStop(listening.address, 10_000);
    assert.equal(
      typeof failed,
      'object',
      `a stop that threw is not answered as an end: ${JSON.stringify(failed)}`,
    );
    const answers = await Promise.all([
      askTheKeeperToStop(listening.address, 10_000),
      askTheKeeperToStop(listening.address, 10_000),
    ]);
    assert.deepEqual(
      ['signalled', 'gone'].map((said) => answers.filter((answer) => answer === said).length),
      [1, 1],
      'one of two stops at once signals the game',
    );
    assert.equal(signals, 1, 'and the game is signalled once');
    assert.equal(await askTheKeeperToStop(listening.address, 10_000), 'gone', 'a later stop is told it went');
  } finally {
    listening.close();
  }
}

export async function testTheKeepersListenerAnswersTheFirstLineOnly(): Promise<void> {
  let stops = 0;
  const requests: unknown[] = [];
  const listening = await listenForTheServer(
    () => {
      stops += 1;
      return 'signalled';
    },
    (request) => {
      requests.push(request);
      return Promise.resolve({ paused: true });
    },
  );
  assert.ok(listening !== null, 'the keeper listens');
  try {
    assert.equal(
      await saidToPieces(listening.address, ['sto', 'p\n']),
      'signalled\n',
      'a stop in two pieces',
    );
    assert.equal(stops, 1, 'is one stop');
    assert.equal(
      await saidToPieces(listening.address, ['stop\nstop\n']),
      'signalled\n',
      'two lines at once get one answer',
    );
    assert.equal(stops, 2, 'and one stop');
    assert.equal(await saidToPieces(listening.address, ['go away\n']), 'unknown\n', 'a line nothing takes');
    assert.equal(
      await saidToPieces(listening.address, ['debug {"op":"pause"}\n']),
      '{"paused":true}\n',
      'a debugger request reaches the debugger',
    );
    assert.deepEqual(requests, [{ op: 'pause' }], 'as the request it is');
    assert.match(
      await saidToPieces(listening.address, ['debug {"op":"breakpoint","script":1}\n']),
      /^\{"refused":"The debugger takes no request like \{\\"op\\":\\"breakpoint\\",\\"script\\":1\}\.?/u,
      'a request of the wrong shape',
    );
    assert.match(
      await saidToPieces(listening.address, ['debug {"op":"state"}\n']),
      /^\{"refused":"The debugger takes no request like /u,
      'and one nothing sends',
    );
    assert.match(
      await saidToPieces(listening.address, ['debug {not json\n']),
      /^\{"refused":"The debugger could not answer: /u,
      'and JSON that does not parse',
    );
    assert.deepEqual(requests, [{ op: 'pause' }], 'none of the refused ones reached the debugger');
  } finally {
    listening.close();
  }

  const symbolic = await listenForTheServer(() => {
    // An object with no `toString`, which `String` cannot turn into text.
    throw Object.create(null);
  }, null);
  assert.ok(symbolic !== null, 'a second keeper listens');
  try {
    assert.match(
      await saidToPieces(symbolic.address, ['stop\n']),
      /^could not end it: Unknown error\n$/u,
      'a stop that throws what has no text is answered rather than ending the keeper',
    );
    assert.match(
      await saidToPieces(symbolic.address, ['debug {"op":"pause"}\n']),
      /^\{"refused":"This run has no debugger\."\}\n$/u,
      'and a run with no debugger says so',
    );
  } finally {
    symbolic.close();
  }
}

/**
 * A process the real launcher starts with no run to keep, which is the keeper's launcher exiting
 * once the pid is known, runs on after the launcher has gone and is still in its named job.
 */
export async function testAProcessTheLauncherStartsOutlivesItAndKeepsItsJob(): Promise<void> {
  if (process.platform !== 'win32') {
    return;
  }
  const { openJob } = await import('../support/job-objects.js');
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-launch-outlives-'));
  const release = join(scratch, 'release');
  let kept: number | undefined;
  try {
    const spec = {
      command: process.execPath,
      args: [
        '-e',
        "const t = setInterval(() => { if (require('node:fs').existsSync(process.argv[1])) { clearInterval(t); } }, 50);",
        release,
      ],
      envChanges: {},
    };
    const ran = spawnSyncHidden(process.execPath, [resolve('build', 'keeper.js'), 'launch'], {
      encoding: 'utf8',
      input: JSON.stringify(spec),
      timeout: 120_000,
    });
    const pid = Number(/^pid (\d+)/m.exec(ran.stdout)?.[1]);
    assert.ok(Number.isInteger(pid) && pid > 0, `the launcher names the process: ${ran.stdout}`);
    kept = pid;
    await delay(1000);
    assert.ok(alive(pid), 'the process runs on after the launcher has exited');
    const job = openJob(engineJobName(pid));
    assert.ok(job !== null, 'and is in the job named for its pid');
    assert.ok(job.holds(pid), 'which holds it');
    job.close();
    writeFileSync(release, '');
    assert.equal(await answeredWithin(() => (alive(pid) ? undefined : true), 30_000), true, 'until it ends');
  } finally {
    if (kept !== undefined && alive(kept)) {
      process.kill(kept);
    }
    sweep(scratch);
  }
}

/**
 * The launcher says why a run could not be started, in one line, whichever step failed.
 *
 * A command that does not exist fails the keeper's start, and a transcript in a folder that is not
 * there ends the keeper before it says anything. Each is read back from the real launcher and
 * keeper, run as the server runs them.
 */
export function testTheLauncherSaysWhyARunDidNotStart(): void {
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-launch-failures-'));
  try {
    const launched = (command: string, transcript: string): string => {
      const spec = {
        command,
        args: [],
        envChanges: {},
        run: { transcript, startedAt: Date.now(), projectPath: scratch },
      };
      const ran = spawnSyncHidden(process.execPath, [resolve('build', 'keeper.js'), 'launch'], {
        encoding: 'utf8',
        input: JSON.stringify(spec),
        timeout: 60_000,
      });
      return ran.stdout;
    };
    const missing = launched(join(scratch, 'no-such-program'), join(scratch, 'run.log'));
    assert.match(
      missing,
      /^error [^\r\n]*no-such-program[^\r\n]*\r?\n$/u,
      `a command that is not there: ${missing}`,
    );
    assert.match(
      missing,
      process.platform === 'win32' ? /cannot find the (file|path) specified/iu : /ENOENT/u,
      `and the system's reason: ${missing}`,
    );
    if (process.platform === 'win32') {
      const notAProgram = join(scratch, 'not a program.exe');
      writeFileSync(notAProgram, 'this is text');
      const notRun = launched(notAProgram, join(scratch, 'text.log'));
      assert.match(
        notRun,
        /^error [^\r\n]*: (This version of [^\r\n]*not a program\.exe is not compatible|[^\r\n]*not a program\.exe is not a valid Win32 application)[^\r\n]*\r?\n$/iu,
        `a file that is not a program names the reason, with the program's name filled in: ${notRun}`,
      );
      assert.doesNotMatch(notRun, /%1/u, 'and no placeholder is left');
    }
    const cut = launched(process.execPath, join(scratch, 'no-such-folder', 'run.log'));
    assert.match(
      cut,
      /^error the keeper ended before it said anything: .+\r?\n$/u,
      `a keeper that ends first says why on one line: ${cut}`,
    );
  } finally {
    sweep(scratch);
  }
}

/**
 * A keeper answers a stop with what it did, and a keeper that cannot be reached says why.
 *
 * The stop asks the keeper before it asks the operating system anything, so what comes back decides
 * whether the proof that failed on a loaded Windows runner is needed at all. Each answer is taken
 * from a listener that did that thing, and the two ways of not being reached are real: an address
 * nothing listens on, and a peer that takes the question and says nothing. Outside Windows the
 * socket sits in a directory only this user can enter, since the runs directory can be shared.
 */
export async function testTheKeeperAnswersAStop(): Promise<void> {
  for (const answer of ['signalled', 'gone'] as const) {
    let asked = 0;
    const listening = await listenForTheServer(() => {
      asked += 1;
      return answer;
    }, null);
    assert.ok(listening !== null, 'the keeper listens');
    try {
      assert.equal(await askTheKeeperToStop(listening.address, 5_000), answer);
      assert.equal(asked, 1, 'and the keeper was asked once');
      if (process.platform !== 'win32') {
        const mode = statSync(dirname(listening.address)).mode & 0o777;
        assert.equal(mode, 0o700, `the socket's directory is this user's alone: ${mode.toString(8)}`);
      }
    } finally {
      listening.close();
    }
    const closed = await askTheKeeperToStop(listening.address, 5_000);
    assert.ok(typeof closed !== 'string', `a keeper that has gone is not reached: ${JSON.stringify(closed)}`);
  }
  // A stop that throws is answered with why, which the server reads as a keeper it could not reach
  // and ends the run by its pid. Thrown from inside the listener, it ended the keeper instead.
  let tries = 0;
  const failing = await listenForTheServer(() => {
    tries += 1;
    throw new Error('the stop file\ncould not be written');
  }, null);
  assert.ok(failing !== null, 'the keeper listens');
  try {
    for (const attempt of [1, 2]) {
      assert.deepEqual(
        await askTheKeeperToStop(failing.address, 5_000),
        { unreached: 'it answered "could not end it: the stop file could not be written"' },
        `attempt ${String(attempt)}`,
      );
    }
    assert.equal(tries, 2, 'and the keeper is still there to be asked again');
  } finally {
    failing.close();
  }
  const silent = createServer((socket) => {
    socket.on('error', () => {});
  });
  const address =
    process.platform === 'win32'
      ? `\\\\.\\pipe\\gdharness-silent-${randomUUID()}`
      : join(mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-silent-')), 'silent.sock');
  await new Promise<void>((ready) => {
    silent.listen(address, ready);
  });
  try {
    const said = await askTheKeeperToStop(address, 300);
    assert.deepEqual(said, { unreached: 'it did not answer within 300 ms' });
  } finally {
    silent.close();
    if (process.platform !== 'win32') {
      rmSync(dirname(address), { recursive: true, force: true });
    }
  }
}

/**
 * The fixtures' record of the processes they met follows a number to the process now under it, and
 * calls one met without a start unsaid rather than gone. Windows hands a freed number out again
 * within seconds, and testAStopGoesThroughTheKeeper read a game it had started as not running while
 * it ran, which a number kept at an earlier game's start answers. This process stands in for every
 * holder, so the number is alive, and each case says what the platform answers when asked.
 */
export async function testAMetNumberIsTheProcessUnderItNow(): Promise<void> {
  const pid = process.pid;
  const answering = (answers: (number | undefined)[]): MetProcesses => {
    let asked = 0;
    return new MetProcesses(async (pids) => {
      const start = answers[Math.min(asked, answers.length - 1)];
      asked += 1;
      return await Promise.resolve(
        new Map(start === undefined ? [] : pids.map((one): [number, number] => [one, start])),
      );
    });
  };

  const reused = answering([100, 100, 200, 200, 200]);
  await reused.meet(pid);
  assert.equal(await reused.runs(pid), true, 'the process met runs');
  assert.equal(await reused.runs(pid), false, 'another process under the number is not the one met');
  await reused.meet(pid);
  assert.equal(await reused.runs(pid), true, 'met again, the number is the process under it now');

  const askedAgain = answering([undefined, 400]);
  await askedAgain.meet(pid);
  assert.equal(await askedAgain.runs(pid), true, 'a start the platform did not give is asked for again');

  const neverSaid = answering([undefined, undefined, 300]);
  await neverSaid.meet(pid);
  assert.equal(
    await neverSaid.runs(pid),
    'unsaid',
    'a process met with no start is neither running nor gone',
  );
  assert.equal(await neverSaid.gone(pid), false, 'and is not taken for gone while its number runs');
}

/**
 * A stop ends a run through the keeper holding it, whichever server asks, and does without it when
 * the keeper does not answer.
 *
 * A stop on the Windows engine leg refused its own game three times in a day: proving the pid was
 * still the run took a PowerShell query and `tasklist`, and the windowed game rendering in software
 * left the machine too loaded to start either in time. The keeper started the game and holds it, so
 * it ends it with no proof needed. The first run is stopped by a replacement server, which knows the
 * keeper only from the note. The second has its note pointed at a keeper that is not there, and the
 * stop still ends it the old way. On Windows a third runs windowed on the server's own desktop,
 * which is the start that goes through the helper and the one that failed.
 */
export async function testAStopGoesThroughTheKeeper(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('stop through the keeper regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-through-keeper-'));
  const runtime = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-through-keeper-rt-'));
  const env = { GODOT_PATH: godotPath, GDHARNESS_PROJECT: project, GDHARNESS_RUNTIME_DIR: runtime };
  const servers: ServerProcess[] = [];
  const games = new MetProcesses();
  const serve = async (extra: Record<string, string> = {}): Promise<ServerProcess> => {
    const server = new ServerProcess({ env: { ...env, ...extra } });
    servers.push(server);
    await server.initialize('regression-test');
    return server;
  };
  const start = async (server: ServerProcess, headless: boolean): Promise<number> => {
    const started = await server.request(
      'tools/call',
      {
        name: 'editor_run',
        arguments: { projectPath: project, op: 'start', headless, runtimeWaitMs: WINDOWED_BOOT_MS },
      },
      WINDOWED_BOOT_MS + ENGINE_CALL_TIMEOUT_MS,
    );
    const answer = parseTextContent(started);
    assert.equal(get(answer, 'runtime', 'listening'), true, `the game should announce: ${textOf(started)}`);
    const game = asNumber(get(answer, 'runtime', 'pid'));
    await games.meet(game);
    return game;
  };
  const note = (): Record<string, unknown> =>
    asObject(JSON.parse(readFileSync(runRecordPath(project, runtime), 'utf8')), 'the run record');
  const status = async (server: ServerProcess): Promise<unknown> =>
    parseTextContent(
      await server.request('tools/call', { name: 'editor_status', arguments: {} }, ENGINE_CALL_TIMEOUT_MS),
    );
  const stop = async (server: ServerProcess, game: number, logged: string): Promise<void> => {
    const asked = Date.now();
    // Not asked to close first: the game has the runtime addon, and a close would end it before the
    // keeper or the signal were reached.
    const answered = await server.request(
      'tools/call',
      { name: 'editor_run', arguments: { op: 'stop', graceful: false } },
      ENGINE_CALL_TIMEOUT_MS,
    );
    assert.equal(
      get(parseTextContent(answered), 'stopped'),
      true,
      `the stop ends pid ${game}: ${textOf(answered)}`,
    );
    // Said in the answer too, which is where a caller checking the stop looks.
    assert.equal(
      get(parseTextContent(answered), 'endedThrough'),
      logged.includes('through the keeper') ? 'keeper' : 'signal',
      `the answer says how: ${textOf(answered)}`,
    );
    const read = await server.request('tools/call', { name: 'editor_output', arguments: {} });
    const output = textOf(read) ?? '';
    assert.ok(output.includes(logged), `the run says how it was ended, ${logged}: ${output}`);
    // And when, from the keeper's note or the stop seen landing, whichever way it was ended.
    const ended = Date.parse(String(get(parseTextContent(read), 'endedAt')));
    assert.ok(ended >= asked && ended <= Date.now(), `the run says when the stop ended it: ${output}`);
    assert.equal(await games.gone(game, 10_000), true, `pid ${game} should be gone`);
  };
  const replace = async (server: ServerProcess): Promise<void> => {
    const pid = server.child.pid;
    assert.ok(pid !== undefined, 'the server should have a pid');
    await killTheTree(pid);
    // Until it has gone, so whatever it was writing is written before the note is rewritten here.
    for (let waited = 0; waited < 10_000 && isAlive(pid); waited += 50) {
      await delay(50);
    }
    assert.equal(isAlive(pid), false, `the replaced server, pid ${pid}, has gone`);
  };
  try {
    writeFileSync(
      join(project, 'project.godot'),
      '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Through the keeper"\n' +
        'run/main_scene="res://main.tscn"\n\n[autoload]\n\n' +
        'GdharnessRuntime="*res://addons/gdharness_runtime/runtime_autoload.gd"\n\n' +
        '[rendering]\n\nrenderer/rendering_method="gl_compatibility"\n',
    );
    writeFileSync(join(project, 'main.tscn'), '[gd_scene format=3]\n\n[node name="Main" type="Node"]\n');
    cpSync(
      join('src', 'godot', 'addons', 'gdharness_runtime'),
      join(project, 'addons', 'gdharness_runtime'),
      {
        recursive: true,
      },
    );

    const first = await serve();
    assert.equal(get(await status(first), 'game', 'run'), null, 'a status with no run names none');
    const kept = await start(first, true);
    // Written down as the run this project's servers started last, which is what a successor adopts.
    assert.deepEqual(
      [readLatestRun(project, runtime)?.pid, resolve(readLatestRun(project, runtime)?.projectPath ?? '')],
      [kept, resolve(project)],
      'a spawned run is written down as the latest started',
    );
    assert.equal(typeof note()['keeper'], 'string', `the note names the keeper: ${JSON.stringify(note())}`);
    await replace(first);
    assert.ok(isAlive(kept), `the run outlives its server: pid ${kept}`);
    const second = await serve();
    // The status names the run it calls active, and says this server did not start it.
    const adopted = get(await status(second), 'game', 'run');
    assert.equal(get(adopted, 'pid'), kept, `the status names the adopted run: ${JSON.stringify(adopted)}`);
    assert.equal(get(adopted, 'adopted'), true, `and says it was adopted: ${JSON.stringify(adopted)}`);
    assert.equal(
      resolve(String(get(adopted, 'project'))).toLowerCase(),
      resolve(project).toLowerCase(),
      `and whose project it is: ${JSON.stringify(adopted)}`,
    );
    await stop(second, kept, `gdharness ended pid ${kept} through the keeper holding it.`);

    const unanswered = await start(second, true);
    await replace(second);
    const nobody =
      process.platform === 'win32'
        ? `\\\\.\\pipe\\gdharness-keeper-${randomUUID()}`
        : join(runtime, 'nobody.sock');
    writeFileSync(runRecordPath(project, runtime), JSON.stringify({ ...note(), keeper: nobody }), 'utf8');
    const third = await serve();
    await stop(
      third,
      unanswered,
      `gdharness ended pid ${unanswered}, which the operating system described as`,
    );

    // A start that ends the run before it says how, as a stop does.
    const earlier = await start(third, true);
    // A run this server started is named without the mark an adopted one carries.
    const own = get(await status(third), 'game', 'run');
    assert.equal(get(own, 'pid'), earlier, `the status names the run it started: ${JSON.stringify(own)}`);
    assert.equal(get(own, 'adopted'), undefined, `and does not call it adopted: ${JSON.stringify(own)}`);
    const replacing = parseTextContent(
      await third.request(
        'tools/call',
        {
          name: 'editor_run',
          arguments: {
            projectPath: project,
            op: 'start',
            headless: true,
            runtimeWaitMs: WINDOWED_BOOT_MS,
            graceful: false,
          },
        },
        WINDOWED_BOOT_MS + ENGINE_CALL_TIMEOUT_MS,
      ),
    );
    assert.equal(get(replacing, 'endedPreviousRun'), earlier, JSON.stringify(replacing));
    assert.equal(
      get(replacing, 'endedPreviousRunThrough'),
      'keeper',
      `the start says how it ended the run before it: ${JSON.stringify(replacing)}`,
    );
    const replacement = asNumber(get(replacing, 'runtime', 'pid'));
    await games.meet(replacement);
    await stop(third, replacement, `gdharness ended pid ${replacement} through the keeper holding it.`);

    // A keeper answering that the game has gone while it runs: the stop waits on the process, so the
    // answer cannot make a running game read as ended.
    const misled = await start(third, true);
    await replace(third);
    const liar = await listenForTheServer(() => 'gone', null);
    assert.ok(liar !== null, 'the lying keeper listens');
    try {
      writeFileSync(
        runRecordPath(project, runtime),
        JSON.stringify({ ...note(), keeper: liar.address }),
        'utf8',
      );
      // A short stop wait: the game is meant to outlive it, so all of it is waited out.
      const fourth = await serve({ GDHARNESS_STOP_WAIT_MS: '2000' });
      const answered = parseTextContent(
        await fourth.request(
          'tools/call',
          { name: 'editor_run', arguments: { op: 'stop', graceful: false } },
          ENGINE_CALL_TIMEOUT_MS,
        ),
      );
      assert.equal(
        get(answered, 'stopped'),
        false,
        `a game still running is not stopped: ${JSON.stringify(answered)}`,
      );
      assert.equal(get(answered, 'stillGoing'), misled, JSON.stringify(answered));
      assert.equal(await games.runs(misled), true, `pid ${misled} is still running`);
      process.kill(misled);
    } finally {
      liar.close();
    }

    if (process.platform === 'win32') {
      const fifth = await serve();
      const windowed = await start(fifth, false);
      await stop(fifth, windowed, `gdharness ended pid ${windowed} through the keeper holding it.`);
    }
  } finally {
    await games.end();
    for (const server of servers) {
      await server.stop().catch(() => undefined);
    }
    await sweepAKeeperCase(project, runtime);
  }
}

/**
 * A stop asks the game to close the way a player's close does, and ends it otherwise only when the
 * close does not.
 *
 * Reported from game-a as #1121: a stop ended the process, so a game keeping a crash mark until its
 * close never took the mark down. Its next start then reported a crash that had not happened. The
 * game here notes the close request and leaving the tree as files, in
 * a directory of each run's own. One closes, which is the stop the issue asked for. One turns off
 * auto_accept_quit and stays, so the stop sits out the close wait, ends it and says why. One is
 * stopped with graceful: false and sees no close at all. And a start ending the run before it closes
 * that run too.
 *
 * One is stopped during a frame held for four seconds, as a game loading on a loaded machine holds
 * one. Reported from game-b: the runtime answered the close only after its three seconds, so the stop
 * ended the game mid-close and its crash mark stayed. It is given the close wait to answer.
 */
export async function testAStopAsksTheGameToCloseFirst(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('stop asks the game to close regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-close-first-'));
  const runtime = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-close-first-rt-'));
  const notes = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-close-first-notes-'));
  const server = new ServerProcess({
    env: {
      GODOT_PATH: godotPath,
      GDHARNESS_PROJECT: project,
      GDHARNESS_RUNTIME_DIR: runtime,
      GDHARNESS_CLOSE_WAIT_MS: '6000',
    },
  });
  const games = new MetProcesses();
  const call = async (args: Record<string, unknown>): Promise<unknown> => {
    const response = await server.request(
      'tools/call',
      { name: 'editor_run', arguments: args },
      WINDOWED_BOOT_MS + ENGINE_CALL_TIMEOUT_MS,
    );
    return parseTextContent(response) ?? textOf(response);
  };
  const start = async (name: string, extra: Record<string, unknown> = {}): Promise<unknown> => {
    mkdirSync(join(notes, name));
    const started = await call({
      projectPath: project,
      op: 'start',
      headless: true,
      runtimeWaitMs: WINDOWED_BOOT_MS,
      env: {
        CLOSE_NOTES: join(notes, name),
        ...(extra['env'] === undefined ? {} : asObject(extra['env'], 'the env asked for')),
      },
      ...Object.fromEntries(Object.entries(extra).filter(([key]) => key !== 'env')),
    });
    assert.equal(
      get(started, 'runtime', 'listening'),
      true,
      `the game should announce: ${JSON.stringify(started)}`,
    );
    await games.meet(asNumber(get(started, 'runtime', 'pid')));
    // The runtime is an autoload, in the tree before the main scene, so it can announce before the
    // scene's _ready has run. A stop that kills at once then met a game that had not reached it,
    // and its notes read [] on a loaded Windows runner. Each step is about a game that is running.
    const ready = join(notes, name, 'ready');
    for (const deadline = Date.now() + ENGINE_CALL_TIMEOUT_MS; !existsSync(ready); ) {
      assert.ok(
        Date.now() < deadline,
        `the ${name} game should reach its _ready: ${JSON.stringify(started)}`,
      );
      await delay(50);
    }
    return started;
  };
  const noted = (name: string): string[] => readdirSync(join(notes, name)).toSorted();
  const until = async (name: string, what: string): Promise<void> => {
    for (const deadline = Date.now() + ENGINE_CALL_TIMEOUT_MS; !existsSync(join(notes, name, what)); ) {
      assert.ok(Date.now() < deadline, `the ${name} game should note ${what}`);
      await delay(50);
    }
  };
  try {
    writeFileSync(
      join(project, 'project.godot'),
      '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Close first"\n' +
        'run/main_scene="res://main.tscn"\n\n[autoload]\n\n' +
        'GdharnessRuntime="*res://addons/gdharness_runtime/runtime_autoload.gd"\n',
    );
    writeFileSync(
      join(project, 'main.gd'),
      [
        'extends Node',
        '',
        'var _busy: bool = OS.get_environment("BUSY") == "1"',
        '',
        '',
        'func _process(_delta: float) -> void:',
        '\tif _busy:',
        '\t\t_busy = false',
        '\t\t_note("busy")',
        '\t\tOS.delay_msec(4000)',
        '',
        '',
        'func _ready() -> void:',
        '\tif OS.get_environment("KEEP_OPEN") == "1":',
        '\t\tget_tree().auto_accept_quit = false',
        '\t_note("ready")',
        '',
        '',
        'func _notification(what: int) -> void:',
        '\tif what == NOTIFICATION_WM_CLOSE_REQUEST:',
        '\t\t_note("close_request")',
        '\telif what == NOTIFICATION_EXIT_TREE:',
        '\t\t_note("exit_tree")',
        '',
        '',
        'func _note(what: String) -> void:',
        '\tvar _made: Error = DirAccess.make_dir_absolute(OS.get_environment("CLOSE_NOTES").path_join(what))',
        '',
      ].join('\n'),
    );
    writeFileSync(
      join(project, 'main.tscn'),
      '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n' +
        '[node name="Main" type="Node"]\nscript = ExtResource("1")\n',
    );
    cpSync(
      join('src', 'godot', 'addons', 'gdharness_runtime'),
      join(project, 'addons', 'gdharness_runtime'),
      {
        recursive: true,
      },
    );
    await server.initialize('regression-test');

    const closing = await start('closes');
    const closed = await call({ op: 'stop' });
    const closedShown = JSON.stringify(closed);
    assert.equal(get(closed, 'stopped'), true, closedShown);
    assert.equal(get(closed, 'endedThrough'), 'close', `the close ended it: ${closedShown}`);
    assert.equal(get(closed, 'exitCode'), 0, `with its own exit code: ${closedShown}`);
    assert.equal(get(closed, 'exitSignal'), undefined, closedShown);
    assert.equal(get(closed, 'notClosedBecause'), undefined, closedShown);
    assert.match(
      text(get(closed, 'note')),
      /^The game was asked to close, as a player's close asks it, and exited/,
      closedShown,
    );
    assert.deepEqual(noted('closes'), ['close_request', 'exit_tree', 'ready'], 'its own close ran');
    assert.equal(isAlive(asNumber(get(closing, 'runtime', 'pid'))), false, 'and it has gone');

    // A game that does not quit on a close is given the wait and then ended, as a stop always did.
    const staying = await start('stays', { env: { KEEP_OPEN: '1' } });
    const kept = await call({ op: 'stop' });
    const keptShown = JSON.stringify(kept);
    assert.equal(get(kept, 'stopped'), true, keptShown);
    assert.match(text(get(kept, 'endedThrough')), /^(keeper|signal)$/, keptShown);
    assert.match(
      text(get(kept, 'notClosedBecause')),
      /^it was asked to close and was still running 6 seconds later\. Its tree does not quit on a close by itself \(auto_accept_quit is off\)/,
      keptShown,
    );
    assert.match(
      text(get(kept, 'note')),
      /It was asked to close first and was not ended by that: it was asked/,
      keptShown,
    );
    assert.match(text(get(kept, 'note')), /Ended that way, the game ran none of its own close\./, keptShown);
    assert.deepEqual(noted('stays'), ['close_request', 'ready'], 'the close reached it and it stayed');
    assert.equal(isAlive(asNumber(get(staying, 'runtime', 'pid'))), false, 'and it has gone');

    // Stopped while a frame holds it: the close is answered once the frame ends, and runs.
    const busy = await start('busy', { env: { BUSY: '1' } });
    await until('busy', 'busy');
    const waited = await call({ op: 'stop' });
    const waitedShown = JSON.stringify(waited);
    assert.equal(get(waited, 'endedThrough'), 'close', `the close ended it: ${waitedShown}`);
    assert.equal(get(waited, 'notClosedBecause'), undefined, waitedShown);
    assert.deepEqual(noted('busy'), ['busy', 'close_request', 'exit_tree', 'ready'], 'its own close ran');
    assert.equal(isAlive(asNumber(get(busy, 'runtime', 'pid'))), false, 'and it has gone');

    // Asked not to: no close reaches the game.
    await start('killed');
    const killed = await call({ op: 'stop', graceful: false });
    const killedShown = JSON.stringify(killed);
    assert.equal(get(killed, 'stopped'), true, killedShown);
    assert.match(text(get(killed, 'endedThrough')), /^(keeper|signal)$/, killedShown);
    assert.equal(get(killed, 'notClosedBecause'), undefined, killedShown);
    assert.match(
      text(get(killed, 'note')),
      /It was not asked to close first, since graceful was false, so it ran none of its own close/,
      killedShown,
    );
    assert.deepEqual(noted('killed'), ['ready'], 'no close reached it');

    // A runtime announced under the game's number for another project is not asked: a close ends a
    // game as surely as a kill, and the number alone does not say whose game it is.
    const disowned = asNumber(get(await start('disowned'), 'runtime', 'pid'));
    const announcement = readdirSync(runtime, { recursive: true, encoding: 'utf8' })
      .map((name) => join(runtime, name))
      .find((file) => {
        try {
          return get(JSON.parse(readFileSync(file, 'utf8')) as unknown, 'pid') === disowned;
        } catch {
          return false;
        }
      });
    assert.ok(announcement !== undefined, `the game's announcement under ${runtime}`);
    const announced = asObject(JSON.parse(readFileSync(announcement, 'utf8')), "the game's announcement");
    const elsewhere = join(notes, 'elsewhere');
    writeFileSync(
      announcement,
      JSON.stringify({ ...announced, project: { name: 'Elsewhere', path: elsewhere } }),
    );
    const refused = await call({ op: 'stop' });
    const refusedShown = JSON.stringify(refused);
    assert.equal(get(refused, 'stopped'), true, refusedShown);
    assert.match(text(get(refused, 'endedThrough')), /^(keeper|signal)$/, refusedShown);
    assert.equal(
      get(refused, 'notClosedBecause'),
      `the runtime announced under pid ${disowned} is a game of ${elsewhere}, not of this run's project`,
      refusedShown,
    );
    assert.deepEqual(noted('disowned'), ['ready'], 'no close reached it');

    // A start that ends the run before it closes that run the same way.
    await start('replaced');
    const replacing = await start('replacing');
    assert.equal(
      get(replacing, 'endedPreviousRunThrough'),
      'close',
      `the start closed the run before it: ${JSON.stringify(replacing)}`,
    );
    assert.deepEqual(noted('replaced'), ['close_request', 'exit_tree', 'ready'], 'the replaced run closed');
    const last = await call({ op: 'stop' });
    assert.equal(get(last, 'endedThrough'), 'close', JSON.stringify(last));
  } finally {
    await games.end();
    await server.stop().catch(() => undefined);
    sweep(project);
    sweep(runtime);
    sweep(notes);
  }
}

/**
 * A headless run that quits on its own still has its output read back.
 *
 * That is the ordinary shape of a headless run, not an edge case: a bench, a report, a one-shot
 * tool scene all print an answer and call quit. editor_run dropped its reference to the process
 * the moment it exited, so the log went with it and editor_output answered "No game is running"
 * about a run that had just finished printing. Everything needed was already there: spawnGame
 * keeps the log and records exitCode, and editor_output reports `running: false` off it.
 */
export async function testAFinishedRunCanStillBeRead(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('finished-run output regression skipped (Godot not found)');
    return;
  }

  const projectDir = mkdtempSync(join(tmpdir(), 'gdharness-finished-run-'));
  try {
    writeFileSync(
      join(projectDir, 'project.godot'),
      '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="FinishedRun"\nrun/main_scene="res://main.tscn"\n',
    );
    writeFileSync(
      join(projectDir, 'main.gd'),
      'extends Node\n\n\nfunc _ready() -> void:\n\tprint("the answer is 42")\n\tfor _i in 5:\n\t\tprint("once per frame")\n\tget_tree().quit()\n',
    );
    writeFileSync(
      join(projectDir, 'main.tscn'),
      '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n[node name="Main" type="Node"]\nscript = ExtResource("1")\n',
    );

    await withStdioServer(
      async (call) => {
        const started: unknown = JSON.parse(
          await call(
            'editor_run',
            { projectPath: projectDir, op: 'start', headless: true },
            ENGINE_CALL_TIMEOUT_MS,
          ),
        );
        assert.equal(get(started, 'started'), true, JSON.stringify(started));

        // It quits itself, so there is nothing to stop and nothing to wait on but the exit.
        let output: unknown = null;
        for (let attempt = 0; attempt < 100; attempt += 1) {
          await delay(200);
          const answered = await call('editor_output', { limit: 200 }, ENGINE_CALL_TIMEOUT_MS);
          assert.doesNotMatch(
            answered,
            /No game is running/,
            'a finished run is still the run editor_output answers about',
          );
          output = JSON.parse(answered);
          if (get(output, 'running') === false) {
            break;
          }
        }

        assert.equal(
          get(output, 'running'),
          false,
          `it should report as finished: ${JSON.stringify(output)}`,
        );
        assert.equal(get(output, 'exitCode'), 0, JSON.stringify(output));
        const printed = asArray(get(output, 'entries')).map((entry) => text(get(entry, 'text')));
        assert.ok(
          printed.some((line) => line.includes('the answer is 42')),
          `what it printed before quitting survives:\n${JSON.stringify(output, null, 2)}`,
        );
        // A line printed again and again comes back once, counted, as a per-frame print would.
        assert.deepEqual(
          asArray(get(output, 'entries'))
            .filter((entry) => text(get(entry, 'text')) === 'once per frame')
            .map((entry) => get(entry, 'times')),
          [5],
          `repeated lines fold:\n${JSON.stringify(output, null, 2)}`,
        );

        // And a readable log is not a debug session. The refusal names which of the two states it
        // is in, because "nothing ran" and "it finished" are answered by different things.
        const refused = await call('debug_state', { op: 'stack' });
        assert.match(
          refused,
          /already finished \(exit code 0\)/,
          'a finished run is not something the debugger can answer for',
        );
        assert.match(refused, /editor_output still reads what it printed/, refused);

        // editor_status agrees it is not active, so "is something running" stays a real question.
        const status: unknown = JSON.parse(await call('editor_status', {}, ENGINE_CALL_TIMEOUT_MS));
        assert.equal(get(status, 'game', 'processActive'), false, JSON.stringify(status));

        // And who ended it, which is the question a bench that stopped mid-measurement asks. This
        // one quit on its own, and the answer says so rather than leaving the two silences to be
        // told apart by guesswork: a run gdharness ended looks exactly like one that died.
        assert.equal(get(output, 'endedBy'), null, `nothing ended it: ${JSON.stringify(output)}`);
        // A clean exit is not one of the two silences, so the note says that rather than leaving
        // the question open: this scene printed its answer and quit, which is what exit code 0
        // means and what reading it as an incident got wrong on every finish.
        assert.match(
          text(get(output, 'note')),
          /quit on its own, cleanly: exit code 0/,
          `and the note says so: ${JSON.stringify(output)}`,
        );

        // The start names the file it is writing, so a watch can be armed off the start. Learning
        // it from a second call is where a name gets reconstructed from the clock instead, and a
        // tail on a path that does not exist reports nothing, which reads exactly like a run that
        // has not printed yet. Both calls naming the same file is the part that matters: two
        // answers about where the output is would be the same guess wearing a different hat.
        const named = text(get(started, 'transcript'));
        assert.equal(named, text(get(output, 'transcript')), JSON.stringify(started));
        assert.ok(
          readFileSync(named, 'utf8').includes('the answer is 42'),
          `and the file it named holds what the run printed: ${named}`,
        );

        // A stop after it quit ends nothing, and the run is still answered as the one that quit on
        // its own. The stop keeps the run it was asked about, so marking it on the way through
        // would have this server claim an exit it had nothing to do with.
        const late: unknown = JSON.parse(await call('editor_run', { op: 'stop' }, ENGINE_CALL_TIMEOUT_MS));
        assert.equal(get(late, 'exitedBeforeStop'), true, JSON.stringify(late));
        const afterStop: unknown = JSON.parse(
          await call('editor_output', { limit: 200 }, ENGINE_CALL_TIMEOUT_MS),
        );
        assert.equal(get(afterStop, 'endedBy'), null, `still nothing ended it: ${JSON.stringify(afterStop)}`);
        assert.match(
          text(get(afterStop, 'note')),
          /quit on its own, cleanly: exit code 0/,
          JSON.stringify(afterStop),
        );
      },
      { GODOT_PATH: godotPath },
    );
  } finally {
    sweep(projectDir);
  }
}

/**
 * The sweep before a run keeps the logs of the most recent runs that ended without passing. It
 * removed all of them, so running the one suite that had crashed an engine, to reproduce it, took
 * the log that explained the crash.
 */
export async function testAFailedRunsLogsOutlastTheNextRun(): Promise<void> {
  const runs = mkdtempSync(join(tmpdir(), 'gdharness-kept-runs-'));
  try {
    const ended = spawnSyncHidden(process.execPath, ['-e', '0']).pid;
    assert.ok(ended > 0, `a process that has ended: ${String(ended)}`);
    const endedRuns = Array.from({ length: KEPT_RUN_DIRECTORIES + 2 }, (_, at) => `${1000 + at}-${ended}`);
    // The oldest by start time, which is not the order the directory lists them in.
    const live = `999-${String(process.pid)}`;
    for (const entry of [...endedRuns, live, 'stray']) {
      mkdirSync(join(runs, entry, 'engine-0'), { recursive: true });
      writeFileSync(join(runs, entry, 'engine-0', 'engine.log'), entry);
    }
    assert.deepEqual(sweepRunDirectories(runs), [], 'nothing holds a directory, so none is left');
    assert.deepEqual(
      readdirSync(runs).toSorted(),
      [...endedRuns.slice(2), live].toSorted(),
      'the five newest ended runs and the one still going stay, and the rest go',
    );
    assert.equal(
      readFileSync(join(runs, endedRuns.at(-1) ?? '', 'engine-0', 'engine.log'), 'utf8'),
      endedRuns.at(-1),
      'with their logs',
    );

    // An engine that outlived its run, in a directory the sweep removes. Windows refuses to remove a
    // directory a process runs in, which ended the next gdharness test on EBUSY.
    const outlived = `1-${String(ended)}`;
    mkdirSync(join(runs, outlived, 'engine-0'), { recursive: true });
    writeFileSync(join(runs, outlived, 'engine-0', 'engine.log'), outlived);
    const holder = spawnHidden(process.execPath, ['-e', 'setTimeout(() => {}, 120000)'], {
      cwd: join(runs, outlived, 'engine-0'),
      stdio: 'ignore',
    });
    try {
      await delay(500);
      const held = sweepRunDirectories(runs);
      const windows = process.platform === 'win32';
      assert.deepEqual(held, windows ? [join(runs, outlived)] : [], 'the held directory is left and named');
      assert.equal(existsSync(join(runs, outlived)), windows, 'where the platform holds it');
      assert.deepEqual(
        readdirSync(runs)
          .filter((entry) => entry !== outlived)
          .toSorted(),
        [...endedRuns.slice(2), live].toSorted(),
        'and the rest of the sweep goes ahead',
      );
      assert.match(heldRunSaid(join(runs, outlived)), /^left .+, which another process holds/);
    } finally {
      holder.kill();
      await exitOf(holder);
    }
  } finally {
    rmSync(runs, { recursive: true, force: true });
  }
}

/**
 * A run of a scene under a folder the project lists as quiet neither serves nor announces, and nor
 * do the engines it starts. A run started to be profiled from its start does.
 *
 * Reported from game-b as #1197: a bench is handed to the engine as a scene, the way a screen is,
 * so the runtime announced it as the game for the twenty minutes it ran, and each worker engine it
 * started as another, all under the project's own path. Each game refused it in its own loader. The
 * issue's four checks, on a real headless engine:
 * - the bench is quiet, given as a `res://` path or as an absolute one
 * - a profiled bench is served, and the worker it starts is not, since it inherits the bench's
 *   environment
 * - a screen is served
 * - with the setting absent the bench is served.
 *
 * Every quiet run is paired with its scene saying it ran.
 */
export async function testAQuietSceneIsNotServed(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('quiet scene regression skipped (Godot not found)');
    return;
  }
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-quiet-scenes-'));
  const project = join(scratch, 'project');
  const ended = new MetProcesses();
  try {
    mkdirSync(join(project, 'tests'), { recursive: true });
    mkdirSync(join(project, 'ui'), { recursive: true });
    cpSync(
      join('src', 'godot', 'addons', 'gdharness_runtime'),
      join(project, 'addons', 'gdharness_runtime'),
      {
        recursive: true,
      },
    );
    const settings =
      'config_version=5\n\n[application]\nconfig/name="Quiet"\n\n[autoload]\n\nGdharnessRuntime="*res://addons/gdharness_runtime/runtime_autoload.gd"\n';
    const quiet = `${settings}\n[gdharness]\n\nruntime/quiet_scenes_under=PackedStringArray("res://tests/")\n`;
    writeFileSync(
      join(project, 'scene.gd'),
      [
        'extends Node',
        '',
        '',
        'func _ready() -> void:',
        '\tprint("SCENE READY ", scene_file_path)',
        '\tif OS.get_environment("SPAWN_WORKER") == "1":',
        '\t\tvar worker_args: PackedStringArray = ["--headless", "--path", ProjectSettings.globalize_path("res://"), "res://tests/worker.tscn"]',
        '\t\tprint("WORKER ", OS.create_process(OS.get_executable_path(), worker_args))',
        '\tawait get_tree().create_timer(2.0).timeout',
        '\tget_tree().quit()',
        '',
      ].join('\n'),
    );
    writeFileSync(
      join(project, 'worker.gd'),
      [
        'extends Node',
        '',
        '',
        'func _ready() -> void:',
        '\tvar _made: Error = DirAccess.make_dir_absolute(OS.get_environment("WORKER_NOTES").path_join("ready"))',
        '\tawait get_tree().create_timer(2.0).timeout',
        '\tget_tree().quit()',
        '',
      ].join('\n'),
    );
    const scene = (script: string): string =>
      `[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://${script}" id="1"]\n\n[node name="Main" type="Node"]\nscript = ExtResource("1")\n`;
    writeFileSync(join(project, 'tests', 'bench_run.tscn'), scene('scene.gd'));
    writeFileSync(join(project, 'tests', 'worker.tscn'), scene('worker.gd'));
    writeFileSync(join(project, 'ui', 'match.tscn'), scene('scene.gd'));

    const { GDHARNESS_PROFILE_FROM_START: _inherited, ...base } = process.env;
    let runs = 0;
    const run = async (
      sceneArgument: string,
      projectSettings: string,
      extra: Record<string, string> = {},
    ): Promise<{ said: string; announced: boolean; runtime: string; notes: string }> => {
      runs += 1;
      const runtime = join(scratch, `runtime-${String(runs)}`);
      const notes = join(scratch, `notes-${String(runs)}`);
      mkdirSync(runtime);
      mkdirSync(notes);
      writeFileSync(join(project, 'project.godot'), projectSettings);
      const game = spawnHidden(engine, ['--headless', '--path', project, sceneArgument], {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...base, GDHARNESS_RUNTIME_DIR: runtime, WORKER_NOTES: notes, ...extra },
      });
      let said = '';
      game.stdout.on('data', (chunk: Buffer) => {
        said += String(chunk);
      });
      game.stderr.on('data', (chunk: Buffer) => {
        said += String(chunk);
      });
      const pid = game.pid ?? 0;
      await ended.meet(pid);
      let announced = false;
      for (let waited = 0; waited < 60_000 && game.exitCode === null; waited += 100) {
        announced ||= existsSync(join(runtime, `runtime-${String(pid)}.json`));
        await delay(100);
      }
      return { said, announced, runtime, notes };
    };
    const listening = '[gdharness] runtime listening on';
    const ranQuietly = (what: string, ran: { said: string; announced: boolean }, path: string): void => {
      assert.ok(ran.said.includes(`SCENE READY ${path}`), `${what}: the scene ran:\n${ran.said}`);
      assert.ok(!ran.said.includes(listening), `${what}: and nothing listened:\n${ran.said}`);
      assert.equal(ran.announced, false, `${what}: nor announced:\n${ran.said}`);
    };
    const served = (what: string, ran: { said: string; announced: boolean }, path: string): void => {
      assert.ok(ran.said.includes(`SCENE READY ${path}`), `${what}: the scene ran:\n${ran.said}`);
      assert.ok(ran.said.includes(listening), `${what}: and the runtime listened:\n${ran.said}`);
      assert.equal(ran.announced, true, `${what}: and announced:\n${ran.said}`);
    };

    const bench = 'res://tests/bench_run.tscn';
    ranQuietly('a bench', await run(bench, quiet), bench);
    ranQuietly(
      'a bench named by its absolute path',
      await run(join(project, 'tests', 'bench_run.tscn'), quiet),
      bench,
    );

    const profiled = await run(bench, quiet, { GDHARNESS_PROFILE_FROM_START: '1', SPAWN_WORKER: '1' });
    served('a bench profiled from its start', profiled, bench);
    const worker = Number(/WORKER (\d+)/.exec(profiled.said)?.[1] ?? '0');
    assert.ok(worker > 0, `the profiled bench started a worker:\n${profiled.said}`);
    await ended.meet(worker);
    let workerAnnounced = false;
    for (let waited = 0; waited < 60_000 && isAlive(worker); waited += 100) {
      workerAnnounced ||= existsSync(join(profiled.runtime, `runtime-${String(worker)}.json`));
      await delay(100);
    }
    assert.ok(existsSync(join(profiled.notes, 'ready')), 'the worker ran its scene');
    assert.equal(
      workerAnnounced,
      false,
      'and the worker, which inherits the bench environment, did not announce',
    );

    served('a screen', await run('res://ui/match.tscn', quiet), 'res://ui/match.tscn');
    served('a bench with no quiet folders', await run(bench, settings), bench);
  } finally {
    await ended.end();
    sweep(scratch);
  }
}

/**
 * An editor that clears its breakpoints when a session opens is said so, and one that keeps them
 * is not.
 *
 * Godot's adapter answers `initialize` by clearing every breakpoint in the script editor unless
 * `network/debug_adapter/sync_breakpoints` is on, and it is off by default, so a harness session
 * took the user's breakpoints away on its first debug call. The addon turns the setting on as it
 * loads and says in its greeting whether it holds. An editor saying it does not had it turned off
 * again since.
 *
 * Two greetings on one server, each from a fresh socket the way a restarted editor greets.
 */
export async function testAnEditorThatClearsBreakpointsIsSaidSo(): Promise<void> {
  const project = mkdtempSync(join(tmpdir(), 'gdharness-sync-'));
  const port = await reservePort();
  const server = new ServerProcess({ env: { GDHARNESS_BRIDGE_PORT: String(port) } });
  const editor: { socket: WebSocket | null } = { socket: null };
  try {
    writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
    await server.initialize('regression-test');
    const status = async (): Promise<unknown> =>
      parseTextContent(await server.request('tools/call', { name: 'editor_status', arguments: {} }));
    // Each greeting waits for the last editor to be gone from the server's point of view before
    // the next dials in, and then for a greeting that is its own: the bridge takes a moment to
    // notice a socket closing, and a status read in that moment answers about the editor before.
    let greetedAt = '';
    const greet = async (saying: Record<string, unknown>): Promise<unknown> => {
      if (editor.socket !== null) {
        editor.socket.close();
        let gone = false;
        for (let waited = 0; waited < 10_000 && !gone; waited += 100) {
          await delay(100);
          gone = get(await status(), 'editor', 'connected') === false;
        }
        assert.ok(gone, 'the previous fixture editor should have been seen leaving');
      }
      const socket = new WebSocket(`ws://127.0.0.1:${port}/godot`);
      editor.socket = socket;
      await new Promise<void>((settle, reject) => {
        socket.once('open', () => {
          settle();
        });
        socket.once('error', reject);
      });
      socket.on('message', (raw: Buffer) => {
        const message: unknown = JSON.parse(String(raw));
        if (isRecord(message) && message['type'] === 'tool_invoke') {
          socket.send(
            JSON.stringify({ type: 'tool_result', id: message['id'], success: true, result: { ok: true } }),
          );
        }
      });
      socket.send(JSON.stringify(greeting(project, saying)));
      let seen: unknown = null;
      for (let waited = 0; waited < 10_000; waited += 100) {
        await delay(100);
        seen = await status();
        if (
          get(seen, 'editor', 'connected') === true &&
          text(get(seen, 'editor', 'connectedAt')) !== greetedAt
        ) {
          break;
        }
      }
      assert.equal(get(seen, 'editor', 'connected'), true, 'the fixture editor should be greeted');
      greetedAt = text(get(seen, 'editor', 'connectedAt'));
      return seen;
    };

    const clearing = await greet({ syncs_breakpoints: false });
    assert.equal(get(clearing, 'editor', 'syncsBreakpoints'), false, JSON.stringify(clearing));
    assert.match(
      text(get(clearing, 'editor', 'breakpointsAtRisk')),
      /clears every breakpoint .*sync_breakpoints is off.*editor_launch restart/s,
      `an editor with syncing off is said to clear breakpoints, with the restart as the remedy: ${JSON.stringify(clearing)}`,
    );

    const keeping = await greet({ syncs_breakpoints: true });
    assert.equal(get(keeping, 'editor', 'syncsBreakpoints'), true, JSON.stringify(keeping));
    // Its window is the editor's word too, passed on either way.
    assert.equal(get(keeping, 'editor', 'hidden'), true, JSON.stringify(keeping));
    const windowed = await greet({ hidden: false });
    assert.equal(get(windowed, 'editor', 'hidden'), false, JSON.stringify(windowed));
    assert.equal(
      get(keeping, 'editor', 'breakpointsAtRisk'),
      undefined,
      `an editor that keeps its breakpoints has nothing said about them: ${JSON.stringify(keeping)}`,
    );
  } finally {
    editor.socket?.terminate();
    await server.stop();
    sweep(project);
  }
}

/**
 * A game the editor has stopped playing stops being reported as active.
 *
 * A run the editor plays has no handle and no pid here, so the only thing that can say whether it
 * is still up is the editor. `editor_output` asks it. `editor_status` asked it too, for
 * `playingInEditor`, and then answered `processActive` from the record alone, which for a played
 * run is true for as long as the record lasts. So one answer carried the editor saying it was
 * playing nothing beside a field saying a game was active, and a bench that had quit went on
 * reading as running for the caller polling for it to end.
 *
 * Reported downstream twice: a bench whose process was gone by a `Win32_Process` listing while the
 * server said running, and a game ended from outside that went on reading as active with an empty
 * `runtimes` beside it.
 *
 * The editor here is a socket rather than an engine, because what is under test is which source the
 * answer is taken from, and a real editor can only be asked to stop playing by stopping.
 */
export async function testAGameTheEditorHasStoppedPlayingIsNotStillActive(): Promise<void> {
  const project = mkdtempSync(join(tmpdir(), 'gdharness-played-gone-'));
  const runtimeDir = mkdtempSync(join(tmpdir(), 'gdharness-played-gone-rt-'));
  const port = await reservePort();
  let editor: WebSocket | null = null;
  let playing = true;
  const server = new ServerProcess({
    env: { GDHARNESS_BRIDGE_PORT: String(port), GDHARNESS_RUNTIME_DIR: runtimeDir },
  });
  try {
    writeFileSync(
      join(project, 'project.godot'),
      '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Played"\n',
    );
    await server.initialize('regression-test');

    const socket = new WebSocket(`ws://127.0.0.1:${port}/godot`);
    editor = socket;
    await new Promise<void>((settle, reject) => {
      socket.once('open', () => {
        settle();
      });
      socket.once('error', reject);
    });
    socket.on('message', (raw: Buffer) => {
      const message: unknown = JSON.parse(String(raw));
      if (!isRecord(message) || message['type'] !== 'tool_invoke') {
        return;
      }
      const result =
        String(message['tool']) === 'playing_status'
          ? { ok: true, playing, scenePath: playing ? 'res://played.tscn' : '', debugPort: 63_411 }
          : { ok: true };
      socket.send(JSON.stringify({ type: 'tool_result', id: message['id'], success: true, result }));
    });
    socket.send(JSON.stringify(greeting(project, { dap_port: 63_411 })));

    let greeted = false;
    for (let waited = 0; waited < 10_000 && !greeted; waited += 100) {
      await delay(100);
      const seen = await server.request('tools/call', { name: 'editor_status', arguments: {} });
      greeted = text(get(parseTextContent(seen), 'editor', 'projectPath')) === project;
    }
    assert.ok(greeted, 'the fake editor should have been greeted');

    // The positive: while the editor says it is playing, the run is picked up and reported active.
    // Without this the assertion below is satisfied by a server that never noticed a run at all.
    const whilePlaying = parseTextContent(
      await server.request('tools/call', { name: 'editor_status', arguments: {} }),
    );
    assert.equal(
      get(whilePlaying, 'game', 'playingInEditor', 'playing'),
      true,
      `the editor should be playing something: ${JSON.stringify(whilePlaying)}`,
    );
    assert.equal(
      get(whilePlaying, 'game', 'processActive'),
      true,
      `and that run should read as active: ${JSON.stringify(whilePlaying)}`,
    );
    // Whether it is held cannot be told: no session has been told of a stop and the game announced
    // no runtime to ask. That is the honest answer about a game that is up, and the positive for
    // the assertion below, which wants this note gone once the game is not.
    assert.equal(
      get(whilePlaying, 'game', 'heldUnknown'),
      true,
      `whether a played game with no runtime is held cannot be told while it is up: ${JSON.stringify(whilePlaying)}`,
    );
    const debugState = async (): Promise<string> =>
      textOf(await server.request('tools/call', { name: 'debug_state', arguments: { op: 'stack' } })) ?? '';
    const whileUp = await debugState();
    assert.match(
      whileUp,
      /debug adapter did not answer/,
      `while the game is up, a stack read goes to the adapter, which nothing here serves: ${whileUp}`,
    );

    // The game quits. Nothing else changes: the record is still there and still names the run.
    playing = false;
    const afterwards = parseTextContent(
      await server.request('tools/call', { name: 'editor_status', arguments: {} }),
    );
    assert.equal(
      get(afterwards, 'game', 'playingInEditor', 'playing'),
      false,
      `the editor should now say it is playing nothing: ${JSON.stringify(afterwards)}`,
    );
    assert.equal(
      get(afterwards, 'game', 'processActive'),
      false,
      `and the run should not still be reported as active: ${JSON.stringify(afterwards)}`,
    );
    // A run that is over is held nowhere, in the same answer: the hold used to be judged from the
    // record alone, so this call said the game might be sitting at a breakpoint beside the field
    // saying it was gone.
    assert.equal(
      get(afterwards, 'game', 'heldAt'),
      null,
      `and a run that is over is held nowhere: ${JSON.stringify(afterwards)}`,
    );
    assert.equal(
      get(afterwards, 'game', 'heldUnknown'),
      undefined,
      `with nothing left unknown about it: ${JSON.stringify(afterwards)}`,
    );
    // The debug tools say the same, rather than reporting the adapter of a game that has gone as
    // one that did not answer about a game the editor is playing.
    const afterGone = await debugState();
    assert.match(
      afterGone,
      /The last run has already ended, so there is no debug session/,
      `a stack read on a run the editor says is over is refused as a run that is over: ${afterGone}`,
    );

    // The same answer from the two calls that used to have their own: editor_output said running
    // about this game for the rest of the session, and editor_run wait sat out its whole budget,
    // because both read a record that no process number could ever contradict. A game the editor
    // plays and that announced no runtime is the editor's to report on, and it said it had stopped.
    const began = Date.now();
    const waited = parseTextContent(
      await server.request(
        'tools/call',
        { name: 'editor_run', arguments: { op: 'wait', timeoutMs: 20_000 } },
        30_000,
      ),
    );
    assert.equal(
      get(waited, 'running'),
      false,
      `a wait on a run the editor says is over ends at once: ${JSON.stringify(waited)}`,
    );
    assert.ok(Date.now() - began < 5000, `and does not sit out its budget: ${Date.now() - began}ms of 20000`);
    const output = parseTextContent(
      await server.request('tools/call', { name: 'editor_output', arguments: {} }),
    );
    assert.equal(get(output, 'running'), false, `and editor_output says the same: ${JSON.stringify(output)}`);
    assert.equal(
      get(output, 'endedUnwatched'),
      true,
      `as a run that ended with nobody collecting its code: ${JSON.stringify(output)}`,
    );
    // Said as the editor's run it is. This server started it moments ago, and the note once told
    // callers such a run had outlived the server that started it.
    assert.ok(
      text(get(output, 'note')).includes(
        "The editor stopped playing this run. A game the editor plays is the editor's own child, so its exit code stays with the editor and none was collected here. What it printed is below.",
      ),
      `and says whose the missing code is: ${text(get(output, 'note'))}`,
    );
    assert.doesNotMatch(text(get(output, 'note')), /outlived/, text(get(output, 'note')));
    const stop = async (): Promise<unknown> =>
      parseTextContent(await server.request('tools/call', { name: 'editor_run', arguments: { op: 'stop' } }));
    const afterReading = await stop();
    assert.equal(
      get(afterReading, 'exitedBeforeStop'),
      true,
      `and a stop finds it over: ${JSON.stringify(afterReading)}`,
    );

    // The editor plays again and the game goes again, and this time the stop is the first call
    // after it went: nothing has read the run, so the stop has only the editor's word to go on,
    // and it used to claim it had ended a game that had ended itself.
    playing = true;
    let pickedUp = false;
    for (let waitedMs = 0; waitedMs < 10_000 && !pickedUp; waitedMs += 100) {
      await delay(100);
      const seen = parseTextContent(
        await server.request('tools/call', { name: 'editor_status', arguments: {} }),
      );
      pickedUp = get(seen, 'game', 'processActive') === true;
    }
    assert.ok(pickedUp, 'the second play should be picked up, or the stop below is about nothing');
    playing = false;
    const first = await stop();
    assert.equal(
      get(first, 'exitedBeforeStop'),
      true,
      `a stop as the first call after the editor says the game went takes the editor's word: ${JSON.stringify(first)}`,
    );
    assert.match(
      text(get(first, 'note')),
      /over before the stop, so nothing was ended here/,
      JSON.stringify(first),
    );
  } finally {
    editor?.close();
    await server.stop();
    sweep(project);
    sweep(runtimeDir);
  }
}

/**
 * A stop is a stop only when the editor took it.
 *
 * The editor's answer to stop_playing was thrown away, and a game that had announced no process was
 * judged gone by waiting on an empty list, which is true at once. So a stop the editor never
 * received answered `stopped: true` about a game still playing, and the run read as ended here for
 * the rest of its life. And one the editor took and went on playing through answered the same.
 */
export async function testAStopTheEditorDidNotTakeIsNotAStop(): Promise<void> {
  const editor = { playing: false, refuses: false, keepsPlaying: false };
  await withAPlayingEditor(
    ({ adapter }) =>
      (tool) => {
        if (tool === 'play_scene') {
          editor.playing = true;
          return { ok: true, playing: true, scenePath: 'res://main.tscn', debugPort: adapter };
        }
        if (tool === 'stop_playing') {
          if (editor.refuses) {
            return { ok: false, error: 'the editor was busy' };
          }
          editor.playing = editor.keepsPlaying;
          return { ok: true, wasPlaying: true, playing: editor.playing };
        }
        if (tool === 'playing_status') {
          return { ok: true, playing: editor.playing, scenePath: 'res://main.tscn', debugPort: adapter };
        }
        return { ok: true };
      },
    async ({ server, start }) => {
      // Past the stop's own wait, which the lingering stop sits out.
      const call = async (name: string, args: Record<string, unknown>): Promise<unknown> => {
        const response = await server.request('tools/call', { name, arguments: args }, 30_000);
        return parseTextContent(response) ?? textOf(response);
      };
      await start(300);

      editor.refuses = true;
      const refused = await call('editor_run', { op: 'stop' });
      assert.equal(get(refused, 'stopped'), false, JSON.stringify(refused));
      assert.match(
        text(get(refused, 'note')),
        /the editor could not be asked to stop/,
        JSON.stringify(refused),
      );
      const still = await call('editor_output', {});
      assert.equal(get(still, 'running'), true, `the run is still going: ${JSON.stringify(still)}`);
      assert.equal(get(still, 'endedBy'), undefined, `and was not ended here: ${JSON.stringify(still)}`);

      // Taken, and the editor goes on playing: not stopped, since the game has not stopped.
      editor.refuses = false;
      editor.keepsPlaying = true;
      const lingering = await call('editor_run', { op: 'stop' });
      assert.equal(get(lingering, 'stopped'), false, JSON.stringify(lingering));
      assert.match(
        text(get(lingering, 'note')),
        /was still playing it 2 seconds later, so it has not stopped/,
        JSON.stringify(lingering),
      );
    },
    // A short stop wait, which the lingering stop sits out whole, and which its note states.
    { env: { GDHARNESS_STOP_WAIT_MS: '2000' } },
  );
}

/**
 * A run this server stopped is still the run it answers about.
 *
 * A stop that drops the run leaves editor_output afterwards to fall through to the notes on disk,
 * and those are shared by every project on the machine: a played run stopped before its game
 * announced was answered with another project's recorded run, refused as not this server's to
 * answer for, and what the stop had done was nowhere. Written with another project's note on disk,
 * which is the shape it was found in. Without one the answer was "No game is running", no better.
 *
 * Then the states keeping the run creates. A second stop finds the run over and leaves it as the
 * first recorded it, rather than ending it again. A scene the editor plays afterwards is the
 * current run: a run this server stopped gives way to it, as it did while it was dropped, and asked
 * before anything has read the stopped run, since a read is what otherwise settles it as over. And
 * a play the editor never reported as playing, which is what an editor still scanning answers, is
 * over once stopped rather than a play still on its way for the rest of the grace.
 */
export async function testAStoppedRunIsStillTheOneAnswered(): Promise<void> {
  let playing = false;
  let answersThePlay = true;
  await withAPlayingEditor(
    ({ adapter, runtimeDir }) => {
      // Another project's run, recorded and alive: this process, so the note is one a server would
      // take seriously rather than sweep as over.
      mkdirSync(join(runtimeDir, 'runs'), { recursive: true });
      const transcript = join(runtimeDir, 'runs', 'elsewhere.log');
      writeFileSync(transcript, 'another project printing its bench\n');
      writeFileSync(
        runRecordPath(join(runtimeDir, 'elsewhere'), runtimeDir),
        JSON.stringify({
          pid: process.pid,
          transcript,
          startedAt: Date.now() - 60_000,
          startedBy: Date.now() - 60_000,
          projectPath: join(runtimeDir, 'elsewhere'),
          arguments: ['--headless'],
          command: process.execPath,
        }),
      );
      return (tool) => {
        if (tool === 'play_scene') {
          playing = answersThePlay;
          return { ok: true, playing: answersThePlay, scenePath: 'res://main.tscn', debugPort: adapter };
        }
        if (tool === 'stop_playing') {
          playing = false;
          return { ok: true };
        }
        if (tool === 'playing_status') {
          return { ok: true, playing, scenePath: playing ? 'res://main.tscn' : '', debugPort: adapter };
        }
        return { ok: true };
      };
    },
    async ({ server, start }) => {
      // A refusal is plain text, kept as the answer so an assertion reading a field shows it.
      const call = async (name: string, args: Record<string, unknown>): Promise<unknown> => {
        const response = await server.request('tools/call', { name, arguments: args });
        return parseTextContent(response) ?? textOf(response);
      };
      const started = await start(300);
      assert.equal(get(started.answer, 'through'), 'editor', JSON.stringify(started.answer));
      assert.equal(get(started.answer, 'runtime', 'listening'), false, JSON.stringify(started.answer));

      const stopped = await call('editor_run', { op: 'stop' });
      assert.equal(get(stopped, 'stopped'), true, JSON.stringify(stopped));
      assert.equal(get(stopped, 'endedPid'), null, JSON.stringify(stopped));
      assert.equal(get(stopped, 'endedThrough'), 'editor', `the answer says how: ${JSON.stringify(stopped)}`);
      assert.match(
        text(get(stopped, 'note')),
        /Its game had not announced a runtime, so no process was named under endedPid/,
        `the stop says why it names no process: ${JSON.stringify(stopped)}`,
      );

      const output = await call('editor_output', {});
      assert.equal(
        get(output, 'through'),
        'editor',
        `this server's own run is answered: ${JSON.stringify(output)}`,
      );
      assert.equal(get(output, 'running'), false, JSON.stringify(output));
      assert.equal(get(output, 'endedBy'), 'editor_run stop', JSON.stringify(output));
      assert.ok(
        text(get(output, 'note')).startsWith(
          "This run was ended here, by editor_run stop. A game the editor plays is the editor's own child, so its exit code stays with the editor and none was collected here.",
        ),
        `saying who ended it and why there is no code: ${text(get(output, 'note'))}`,
      );

      const again = await call('editor_run', { op: 'stop' });
      assert.equal(get(again, 'exitedBeforeStop'), true, JSON.stringify(again));
      assert.equal(
        get(await call('editor_output', {}), 'endedBy'),
        'editor_run stop',
        'a second stop leaves the run as the first one recorded it',
      );

      // A scene played in the editor since, by anybody, straight after a stop: that is the run now.
      await start(300);
      await call('editor_run', { op: 'stop' });
      playing = true;
      const current = await call('editor_output', {});
      assert.equal(
        get(current, 'running'),
        true,
        `the editor's new play is picked up: ${JSON.stringify(current)}`,
      );
      assert.match(
        text(get(current, 'note')),
        /The editor was already playing this when this server reached it/,
        JSON.stringify(current),
      );

      // An editor that never reported the play as playing, stopped inside the grace a play is given
      // to start in.
      answersThePlay = false;
      await start(300);
      assert.equal(get(await call('editor_run', { op: 'stop' }), 'stopped'), true);
      const unstarted = await call('editor_output', {});
      assert.equal(
        get(unstarted, 'running'),
        false,
        `a play stopped here is not still on its way: ${JSON.stringify(unstarted)}`,
      );
      assert.equal(get(unstarted, 'endedBy'), 'editor_run stop', JSON.stringify(unstarted));
    },
  );
}

/**
 * A spawned run this server stopped gives way to a scene the editor plays afterwards.
 *
 * The other half of the rule above. A spawned run that finished on its own stays the answer,
 * because its output is what somebody is waiting to read. One this server was asked to stop is
 * finished with, and the editor's play is the current run, as it was while a stop dropped the run.
 * A real engine, because the run has to be going until the stop ends it.
 */
export async function testAStoppedSpawnedRunGivesWayToAPlay(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('stopped spawned run regression skipped (Godot not found)');
    return;
  }
  let playing = false;
  await withAPlayingEditor(
    ({ adapter }) =>
      (tool) => {
        if (tool === 'playing_status') {
          return { ok: true, playing, scenePath: playing ? 'res://main.tscn' : '', debugPort: adapter };
        }
        return { ok: true };
      },
    async ({ server, project }) => {
      const call = async (name: string, args: Record<string, unknown>): Promise<unknown> => {
        const response = await server.request(
          'tools/call',
          { name, arguments: args },
          ENGINE_CALL_TIMEOUT_MS,
        );
        return parseTextContent(response) ?? textOf(response);
      };
      // Arguments of its own, which is what has this server start it rather than the editor.
      const started = await call('editor_run', {
        projectPath: project,
        op: 'start',
        headless: true,
        args: ['--stay'],
        runtimeWaitMs: 20_000,
      });
      assert.equal(get(started, 'through'), 'gdharness', JSON.stringify(started));
      // Ended by its process, since the signal is what this case reads back. A close would end it
      // with a code of its own.
      const stopped = await call('editor_run', { op: 'stop', graceful: false });
      assert.equal(
        get(stopped, 'exitedBeforeStop'),
        false,
        `it was going until the stop: ${JSON.stringify(stopped)}`,
      );
      // And gone by the time the stop answers, with how it exited: the answer used to be given as
      // the signal left, so the process was still there, holding its project directory, and its
      // exit had not been collected yet.
      assert.equal(
        alive(asNumber(get(stopped, 'endedPid'))),
        false,
        `the game is gone: ${JSON.stringify(stopped)}`,
      );
      assert.equal(
        get(stopped, 'exitSignal'),
        'SIGTERM',
        `and its exit is collected: ${JSON.stringify(stopped)}`,
      );

      playing = true;
      const current = await call('editor_output', {});
      assert.equal(
        get(current, 'through'),
        'editor',
        `the editor's play is the run now: ${JSON.stringify(current)}`,
      );
      assert.equal(get(current, 'running'), true, JSON.stringify(current));
      playing = false;
    },
    { realAddon: true, engine },
  );
}

/**
 * A run ended by a signal has no exit code, and says which signal instead.
 *
 * Node hands the exit handler a null code and the signal's name for a process that went to a
 * signal, and the null was written down as -1. That is also a code a program can exit with: a
 * crash or `exit(-1)` leaves it on Windows, so a caller reading a dead run could not tell a stop
 * from the game ending itself. A run that exits with a code keeps it, which is the other half.
 *
 * Both endings are read from the run note as well as from the answers, since the note is what the
 * next server reads after a reconnect, and the server that saw a kept run exit wrote nothing there.
 */
export async function testAKilledRunHasNoExitCode(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('killed run exit code regression skipped (Godot not found)');
    return;
  }
  await withAPlayingEditor(
    ({ adapter }) =>
      (tool) =>
        tool === 'playing_status'
          ? { ok: true, playing: false, scenePath: '', debugPort: adapter }
          : { ok: true },
    async ({ server, project, runtimeDir }) => {
      writeFileSync(
        join(project, 'main.gd'),
        'extends Node\n\n\nfunc _ready() -> void:\n' +
          '\tif OS.get_cmdline_user_args().has("--exit-3"):\n' +
          '\t\tget_tree().quit.call_deferred(3)\n',
      );
      writeFileSync(
        join(project, 'main.tscn'),
        '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n' +
          '[node name="Main" type="Node"]\nscript = ExtResource("1")\n',
      );
      const call = async (name: string, args: Record<string, unknown>): Promise<unknown> =>
        parseTextContent(
          await server.request('tools/call', { name, arguments: args }, ENGINE_CALL_TIMEOUT_MS),
        );
      const note = (): Record<string, unknown> =>
        asObject(JSON.parse(readFileSync(runRecordPath(project, runtimeDir), 'utf8')), 'the run record');

      const kept = await call('editor_run', {
        projectPath: project,
        op: 'start',
        headless: true,
        args: ['--stay'],
        runtimeWaitMs: 20_000,
      });
      assert.equal(get(kept, 'through'), 'gdharness', JSON.stringify(kept));
      // Killed rather than closed, since the kill is what has no code.
      const stopped = await call('editor_run', { op: 'stop', graceful: false });
      assert.equal(
        get(stopped, 'exitCode'),
        null,
        `a killed run has no exit code: ${JSON.stringify(stopped)}`,
      );
      assert.equal(get(stopped, 'exitSignal'), 'SIGTERM', `and names the signal: ${JSON.stringify(stopped)}`);
      assert.match(
        text(get(stopped, 'note')),
        /ended by SIGTERM and so has no exit code/,
        JSON.stringify(stopped),
      );
      const read = await call('editor_output', {});
      assert.equal(get(read, 'running'), false, JSON.stringify(read));
      assert.equal(get(read, 'exitCode'), null, `editor_output agrees: ${JSON.stringify(read)}`);
      assert.equal(get(read, 'exitSignal'), 'SIGTERM', JSON.stringify(read));
      assert.equal(get(read, 'endedBy'), 'editor_run stop', JSON.stringify(read));

      const coded = await call('editor_run', {
        projectPath: project,
        op: 'start',
        headless: true,
        args: ['--exit-3'],
        runtimeWaitMs: 20_000,
      });
      assert.equal(get(coded, 'through'), 'gdharness', JSON.stringify(coded));
      const finished = await call('editor_run', { op: 'wait', timeoutMs: 30_000 });
      assert.equal(get(finished, 'running'), false, JSON.stringify(finished));
      assert.equal(
        get(finished, 'exitCode'),
        3,
        `a code the game exited with is kept: ${JSON.stringify(finished)}`,
      );
      assert.equal(get(finished, 'exitSignal'), undefined, JSON.stringify(finished));
      const codedNote = note();
      assert.equal(codedNote['pid'], get(coded, 'pid'), JSON.stringify(codedNote));
      assert.equal(
        codedNote['exitCode'],
        3,
        `and written where the next server reads: ${JSON.stringify(codedNote)}`,
      );
      assert.equal(codedNote['exitSignal'], undefined, JSON.stringify(codedNote));

      // Ended from outside, which a stop's clearing of the note does not reach. Windows has no
      // signal to send: killing a process there is TerminateProcess with exit code 1.
      const outside = await call('editor_run', {
        projectPath: project,
        op: 'start',
        headless: true,
        args: ['--stay'],
        runtimeWaitMs: 20_000,
      });
      const outsidePid = asNumber(get(outside, 'pid'));
      assert.equal(alive(outsidePid), true, JSON.stringify(outside));
      process.kill(outsidePid, 'SIGTERM');
      const killed = await call('editor_run', { op: 'wait', timeoutMs: 30_000 });
      const killedNote = note();
      assert.equal(killedNote['pid'], outsidePid, JSON.stringify(killedNote));
      if (process.platform === 'win32') {
        assert.equal(get(killed, 'exitCode'), 1, JSON.stringify(killed));
        assert.equal(get(killed, 'exitSignal'), undefined, JSON.stringify(killed));
        assert.equal(killedNote['exitCode'], 1, JSON.stringify(killedNote));
      } else {
        assert.equal(get(killed, 'exitCode'), null, JSON.stringify(killed));
        assert.equal(get(killed, 'exitSignal'), 'SIGTERM', JSON.stringify(killed));
        assert.match(
          text(get(killed, 'note')),
          /something outside this server sent it SIGTERM/,
          JSON.stringify(killed),
        );
        assert.equal(
          killedNote['exitSignal'],
          'SIGTERM',
          `the note keeps the signal: ${JSON.stringify(killedNote)}`,
        );
        assert.equal(killedNote['exitCode'], undefined, JSON.stringify(killedNote));
      }
    },
    { realAddon: true, engine },
  );
}

/**
 * A played game's console comes out in the order the game made it, and reaches the transcript
 * without anybody asking.
 *
 * The prints came over the debug adapter as they arrived and the errors from the runtime's report
 * when it was read, which was when somebody asked, so a warning raised in `_ready` was listed after
 * a print made a second later. Seen through a real editor. The runtime now writes its prints to the
 * report as well from the line announcing it, and the server takes the console from the report
 * from that line on.
 *
 * The scripted adapter relays the real game's stdout as output events, late, the way the editor's
 * debugger relays a game's prints: late is what put the two streams out of step. The game prints,
 * warns, prints a second later, and then raises an error with no print after it, which only a
 * reading of the report on its own schedule puts in the transcript before somebody asks.
 */
export async function testAPlayedGamesConsoleKeepsItsOrder(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('played game console order regression skipped (Godot not found)');
    return;
  }
  const held: { game: ChildProcess | null } = { game: null };
  const adapter: { socket: Socket | null; waiting: string[] } = { socket: null, waiting: [] };
  const relay = (line: string): void => {
    setTimeout(() => {
      if (adapter.socket === null) {
        adapter.waiting.push(line);
        return;
      }
      adapter.socket.write(
        frameJsonRpc({
          seq: 0,
          type: 'event',
          event: 'output',
          body: { category: 'stdout', output: `${line}\n` },
        }),
      );
    }, 300);
  };
  await withAPlayingEditor(
    ({ adapter: port, project, runtimeDir }) =>
      (tool) => {
        if (tool === 'play_scene') {
          const game = spawnHidden(engine, ['--headless', '--path', project], {
            stdio: ['ignore', 'pipe', 'ignore'],
            env: {
              ...process.env,
              GDHARNESS_RUNTIME_DIR: runtimeDir,
              GDHARNESS_EDITOR_PID: String(FAKE_EDITOR_PID),
            },
          });
          held.game = game;
          let partial = '';
          game.stdout.on('data', (chunk: Buffer) => {
            const lines = (partial + chunk.toString('utf8')).split(/\r?\n/);
            partial = lines.pop() ?? '';
            for (const line of lines.filter((one) => one.length > 0)) {
              relay(line);
            }
          });
          return { ok: true, playing: true, scenePath: 'res://main.tscn', debugPort: port };
        }
        if (tool === 'playing_status') {
          return {
            ok: true,
            playing: held.game?.exitCode === null,
            scenePath: 'res://main.tscn',
            debugPort: port,
          };
        }
        if (tool === 'stop_playing') {
          held.game?.kill();
          return { ok: true };
        }
        return { ok: true };
      },
    async ({ server, project, start }) => {
      writeFileSync(
        join(project, 'main.gd'),
        'extends Node\n\n\nfunc _ready() -> void:\n' +
          '\tprint("played game up")\n' +
          '\tpush_warning("a warning between two prints")\n' +
          '\tawait get_tree().create_timer(1.0).timeout\n' +
          '\tprint("played game still going")\n' +
          '\tawait get_tree().create_timer(1.0).timeout\n' +
          '\tpush_error("an error with no print after it")\n',
      );
      writeFileSync(
        join(project, 'main.tscn'),
        '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n' +
          '[node name="Main" type="Node"]\nscript = ExtResource("1")\n',
      );
      const started = await start(20_000);
      assert.equal(get(started.answer, 'runtime', 'listening'), true, JSON.stringify(started.answer));
      // Asked once for where the transcript is, a second before the error with no print after it.
      const where = parseTextContent(
        await server.request('tools/call', { name: 'editor_output', arguments: {} }, ENGINE_CALL_TIMEOUT_MS),
      );
      const transcript = text(get(where, 'transcript'));

      // Read straight from the file, with nothing asking the server, which is how a watcher reads it.
      const deadline = Date.now() + 15_000;
      const written = (): string => (existsSync(transcript) ? readFileSync(transcript, 'utf8') : '');
      while (!written().includes('ERROR: an error with no print after it') && Date.now() < deadline) {
        await delay(100);
      }
      const lines = written()
        .split(/\r?\n/)
        .filter((line) => line.length > 0);
      const at = (wanted: string): number => lines.findIndex((line) => line.startsWith(wanted));
      assert.ok(
        at('ERROR: an error with no print after it') !== -1,
        `an error with no print after it reaches the transcript unasked: ${JSON.stringify(lines)}`,
      );
      assert.ok(
        at('played game up') < at('WARNING: a warning between two prints') &&
          at('WARNING: a warning between two prints') < at('played game still going'),
        `the warning is between the prints it was raised between: ${JSON.stringify(lines)}`,
      );
      for (const opening of ['played game up', 'played game still going', CONSOLE_BOUNDARY]) {
        assert.equal(
          lines.filter((line) => line.startsWith(opening)).length,
          1,
          `"${opening}" is written once, from one stream: ${JSON.stringify(lines)}`,
        );
      }
      assert.ok(
        at('Godot Engine') !== -1 && at('Godot Engine') < at(CONSOLE_BOUNDARY),
        `and the engine's start-up, which only the adapter carries, comes first: ${JSON.stringify(lines)}`,
      );

      const output = parseTextContent(
        await server.request('tools/call', { name: 'editor_output', arguments: {} }, ENGINE_CALL_TIMEOUT_MS),
      );
      const entries = asArray(get(output, 'entries')).map((entry) => text(get(entry, 'text')));
      const listed = (wanted: string): number => entries.indexOf(wanted);
      assert.ok(
        listed('played game up') !== -1 &&
          listed('played game up') < listed('a warning between two prints') &&
          listed('a warning between two prints') < listed('played game still going') &&
          listed('played game still going') < listed('an error with no print after it'),
        `editor_output lists them in the order they were made: ${JSON.stringify(entries)}`,
      );
      assert.equal(get(output, 'warnings'), 1, JSON.stringify(entries));
      assert.equal(get(output, 'errors'), 1, JSON.stringify(entries));

      await server.request(
        'tools/call',
        { name: 'editor_run', arguments: { op: 'stop' } },
        ENGINE_CALL_TIMEOUT_MS,
      );
    },
    {
      realAddon: true,
      engine,
      held,
      onAdapter: (socket) => {
        adapter.socket = socket;
        for (const line of adapter.waiting.splice(0)) {
          relay(line);
        }
      },
    },
  );
}

/**
 * Where a picked-up run reads its report from: on from what the server before it already copied
 * into the transcript, so nothing is written twice and nothing after it is missed.
 *
 * The server before took the adapter's lines up to the runtime's boundary line and the report's
 * bytes from it on, so the transcript ends with the report from the boundary. Every shape the
 * transcript can be in when a new server picks the run up: past the boundary, short of it, from an
 * addon that writes errors alone, and one whose end does not match.
 */
export function testAPickedUpRunReadsItsReportOnFromTheTranscript(): void {
  const boundary = `${CONSOLE_BOUNDARY}127.0.0.1:5, announced at /tmp/runtime-7.json\n`;
  const early = 'ERROR: before the runtime\n   at: f (a.gd:1)\n';
  const after = 'played\nWARNING: warned\n   at: g (b.gd:2)\nplayed again\n';
  const report = Buffer.from(early + boundary + after);
  const adapterLines = 'Godot Engine v4.7\n';

  assert.equal(
    reportAlreadyInTranscript(Buffer.from(adapterLines + early + boundary + after.slice(0, 20)), report),
    early.length + boundary.length + 20,
    'past the boundary it reads on from the last byte the server before copied',
  );
  assert.equal(
    reportAlreadyInTranscript(Buffer.from(adapterLines + early + boundary + after), report),
    report.length,
    'and with everything copied, from the end',
  );
  assert.equal(
    reportAlreadyInTranscript(Buffer.from(adapterLines + early), report),
    early.length,
    'short of the boundary it reads from the boundary, the errors before it already taken',
  );
  assert.equal(
    reportAlreadyInTranscript(Buffer.from(adapterLines + early), Buffer.from(early)),
    0,
    'a report of errors alone is read from the start, since an error missed can make a failing run read clean',
  );
  assert.equal(
    reportAlreadyInTranscript(Buffer.from(`${adapterLines}${early}${boundary}something else\n`), report),
    report.length,
    'a transcript whose end does not match is not trusted, and only what comes next is read',
  );
  assert.equal(consoleBoundaryAt(report), early.length, 'the boundary is found where its line starts');
  assert.equal(
    consoleBoundaryAt(Buffer.from(`said ${boundary}`)),
    -1,
    'and not inside another line that quotes it',
  );
}

/**
 * A method taking an object is handed the instance an argument's path names, not a copy and not
 * null.
 *
 * JSON carries no objects, so a parameter typed as one could only ever be given null, and a drive
 * had to reach a state through the buttons that one call would have made. The argument is a path
 * to what the game holds, read from the node the method is on or from a node an absolute path
 * names, and the check is identity: the game compares what it was handed with its own element by
 * `is_same`.
 *
 * The parameter is a script class, `Part`, because that is the reported shape and the one
 * `is_class` does not answer for. A `Wheel` extending it stands at the end of the list, so a
 * subclass has to be recognised through the script's inheritance. Each refusal is paired with the
 * game still holding what the last good call gave it, so a refusal is known not to have called
 * the method with something else.
 */
export async function testACallTakesAnObjectByItsPath(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('object argument regression skipped (Godot not found)');
    return;
  }
  const held: { game: ChildProcess | null } = { game: null };
  await withAPlayingEditor(
    ({ adapter, project, runtimeDir }) =>
      (tool) => {
        if (tool === 'play_scene') {
          held.game = spawnHidden(engine, ['--headless', '--path', project], {
            stdio: 'ignore',
            env: {
              ...process.env,
              GDHARNESS_RUNTIME_DIR: runtimeDir,
              GDHARNESS_EDITOR_PID: String(FAKE_EDITOR_PID),
            },
          });
          return { ok: true, playing: true, scenePath: 'res://main.tscn', debugPort: adapter };
        }
        if (tool === 'playing_status') {
          return {
            ok: true,
            playing: held.game?.exitCode === null,
            scenePath: 'res://main.tscn',
            debugPort: adapter,
          };
        }
        if (tool === 'stop_playing') {
          held.game?.kill();
          return { ok: true };
        }
        return { ok: true };
      },
    async ({ server, project, runtimeDir, start }) => {
      writeFileSync(
        join(project, 'part.gd'),
        'class_name Part\nextends RefCounted\n\nconst KIND := "part"\n\nvar label: String = ""\n',
      );
      writeFileSync(join(project, 'wheel.gd'), 'class_name Wheel\nextends Part\n');
      // A class no node carries, whose static functions answer what the game's own rules would.
      writeFileSync(
        join(project, 'chooser.gd'),
        'class_name Chooser\nextends RefCounted\n\n\nstatic func best(values: Array) -> int:\n\treturn values.max()\n\n\n' +
          'static func named_of(node: Node) -> String:\n\treturn node.name\n\n\nfunc not_static() -> int:\n\treturn 1\n',
      );
      writeFileSync(join(project, 'main_rules.gd'), 'class_name Main\nextends RefCounted\n');
      writeFileSync(
        join(project, 'main.gd'),
        'extends Node\n\nconst STOCK_NOTE := "held"\n\nvar items: Array[Part] = []\nvar mounted: Part = null\n' +
          'var by_name: Dictionary[String, Part] = {"head": null}\n' +
          'var spare: RefCounted = RefCounted.new()\nvar count: int = 3\nvar later_took: int = 0\n' +
          'var done_at: Array[int] = []\nvar tally: Dictionary[String, int] = {}\nvar board: Array[int] = []\n' +
          'var ledger: Dictionary = {"zeta": 1, "alpha": 2, "mid": 3}\n' +
          'var names: PackedStringArray = PackedStringArray(["Ada", "Bram"])\n' +
          'var sign: String = "in\\u00a02"\n' +
          'var art: Texture2D = null\nvar kept: Texture2D = preload("res://shine.tres")\n' +
          'var aim: Vector2 = Vector2.ZERO\nvar sky: Sky = Sky.new()\n' +
          'var locked: int = 5:\n\tset(value):\n\t\tpass\n\n\n' +
          'func _ready() -> void:\n' +
          '\tfor index: int in 4:\n\t\tvar piece: Part = Part.new()\n' +
          '\t\tpiece.label = "piece %d" % index\n\t\titems.append(piece)\n' +
          '\tvar wheel: Wheel = Wheel.new()\n\twheel.label = "wheel"\n\titems.append(wheel)\n\n\n' +
          'func mount(piece: Part) -> String:\n\tmounted = piece\n\treturn piece.label\n\n\n' +
          'func unmount(piece: Part) -> bool:\n\tmounted = piece\n\treturn mounted == null\n\n\n' +
          'func mounted_is(index: int) -> bool:\n\treturn is_same(mounted, items[index])\n\n\n' +
          'func same(one: int, other: int) -> bool:\n\treturn is_same(items[one], items[other])\n\n\n' +
          'func head_is(index: int) -> bool:\n\treturn is_same(by_name["head"], items[index])\n\n\n' +
          'func named(node: Node) -> String:\n\treturn node.name\n\n\n' +
          'func total(numbers: Array[int]) -> int:\n\tvar sum: int = 0\n\tfor n: int in numbers:\n\t\tsum += n\n' +
          '\treturn sum\n\n\n' +
          'func armour(pieces: Array[Part]) -> String:\n\tvar labels: Array[String] = []\n' +
          '\tfor piece: Part in pieces:\n\t\tlabels.append(piece.label)\n\treturn ", ".join(labels)\n\n\n' +
          'func art_is_kept() -> bool:\n\treturn is_same(art, kept)\n\n\n' +
          'func width_of(texture: Texture2D) -> int:\n\treturn texture.get_width()\n\n\n' +
          'func aim_at(at: Vector2) -> float:\n\treturn at.x\n\n\n' +
          'func slow(ms: int) -> String:\n\tOS.delay_msec(ms)\n\tcount += 1\n\treturn "done after %d" % ms\n\n\n' +
          'func later(ms: int) -> String:\n\tvar began: int = Time.get_ticks_usec()\n' +
          '\tawait get_tree().create_timer(ms / 1000.0).timeout\n' +
          '\tlater_took = Time.get_ticks_usec() - began\n\tcount += 1\n\treturn "awaited %d" % ms\n\n\n' +
          'enum Mood { CALM, ANGRY }\n\n\nfunc mood() -> Mood:\n\treturn Mood.ANGRY\n',
      );
      writeFileSync(
        join(project, 'main.tscn'),
        '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n' +
          '[node name="Main" type="Node"]\nscript = ExtResource("1")\n\n[node name="Rack" type="Node" parent="."]\n',
      );
      writeFileSync(
        join(project, 'shine.tres'),
        '[gd_resource type="GradientTexture1D" format=3]\n\n[resource]\nwidth = 16\n',
      );
      // Sky.sky_material's hint lists four material classes, and any of them is a sky's material.
      writeFileSync(
        join(project, 'panorama.tres'),
        '[gd_resource type="PanoramaSkyMaterial" format=3]\n\n[resource]\n',
      );
      writeFileSync(
        join(project, 'shaded.tres'),
        '[gd_resource type="ShaderMaterial" format=3]\n\n[resource]\n',
      );
      writeFileSync(
        join(project, 'plain.tres'),
        '[gd_resource type="StandardMaterial3D" format=3]\n\n[resource]\n',
      );
      // A game run straight off the files knows a script class only once the project has been
      // imported, which is what writes the list of global classes an editor would have. Run without
      // blocking: the fake editor is on this process's event loop, and a synchronous import held it
      // for as long as the import took. The time it took goes in the message, since a failure on a
      // Linux runner took the two minutes the import is given and said nothing else.
      const importing = Date.now();
      const imported = await new Promise<{ status: number | null; output: string }>((resolveRun) => {
        const run = spawnHidden(engine, ['--headless', '--path', project, '--import']);
        let output = '';
        run.stdout.on('data', (chunk: Buffer) => {
          output += String(chunk);
        });
        run.stderr.on('data', (chunk: Buffer) => {
          output += String(chunk);
        });
        const limit = setTimeout(() => run.kill(), 120_000);
        run.on('close', (status) => {
          clearTimeout(limit);
          resolveRun({ status, output });
        });
      });
      assert.equal(
        imported.status,
        0,
        `the project imports, which took ${Date.now() - importing}ms: ${imported.output}`,
      );
      // An image written after the import, which the game has no resource for.
      writeFileSync(
        join(project, 'late.svg'),
        '<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"><rect width="4" height="4"/></svg>\n',
      );
      const started = await start(20_000);
      assert.equal(get(started.answer, 'runtime', 'listening'), true, JSON.stringify(started.answer));

      const invoke = (method: string, args: unknown[]): Promise<{ result: unknown; said: string }> =>
        invokeOnTheGameMain(server, method, args);
      const run: ObjectCallRun = {
        server,
        project,
        runtimeDir,
        held,
        invoke,
        wearing: async (index: number): Promise<unknown> => (await invoke('mounted_is', [index])).result,
        onClass: (nodePath: string, method: string, args: unknown[]): Promise<string> =>
          callOnTheGameAt(server, nodePath, method, args),
        set: (property: string, value: unknown) => setOnTheGameMain(server, property, value),
      };
      await assertAnObjectArgumentIsHandedOverByItsPath(run);
      await assertStaticFunctionsOfAClassAreCalledByName(run);
      await assertAnObjectParameterRefusesWhatIsNotAPath(run);
      await assertAPathFromTheCurrentSceneIsGivenTheRootsPath(run);
      await assertTheSameNamingOnAWrite(run);
      await assertTypedContainersAreWrittenWithThePlainOne(run);
      await assertACallThatOutlastsTheWaitIsCollected(run);
      await assertListsAndMapsAreReadAndCalledThroughTheirNames(run);
      await assertEightQueuedConnectionsAreAllWelcomed(run);
      await assertAFreedNodeIsNamedAndGone(run);
      await server.request(
        'tools/call',
        { name: 'editor_run', arguments: { op: 'stop' } },
        ENGINE_CALL_TIMEOUT_MS,
      );
    },
    { realAddon: true, engine, held },
  );
}

/** What the phases of the object-argument case share: the played game's server and the calls made on its Main node. */
interface ObjectCallRun {
  readonly server: ServerProcess;
  readonly project: string;
  readonly runtimeDir: string;
  readonly held: { game: ChildProcess | null };
  readonly invoke: (method: string, args: unknown[]) => Promise<{ result: unknown; said: string }>;
  readonly wearing: (index: number) => Promise<unknown>;
  readonly onClass: (nodePath: string, method: string, args: unknown[]) => Promise<string>;
  readonly set: (property: string, value: unknown) => Promise<{ written: boolean; said: string }>;
}

/** A node's `name` property read through `runtime_inspect`, as the text it came as. */
async function inspectedNameAt(server: ServerProcess, nodePath: string): Promise<string> {
  return (
    textOf(
      await server.request(
        'tools/call',
        { name: 'runtime_inspect', arguments: { op: 'property', nodePath, property: 'name' } },
        ENGINE_CALL_TIMEOUT_MS,
      ),
    ) ?? ''
  );
}

/** A refusal is prose, so it is matched before being read as an answer and is shown whole. */
function anAnswerNotARefusal(said: string): unknown {
  assert.match(said, /^\{/, `an answer rather than a refusal: ${said}`);
  return JSON.parse(said);
}

/** A `runtime_invoke set` of a property of Main, answered with whether it was written and the text it came as. */
async function setOnTheGameMain(
  server: ServerProcess,
  property: string,
  value: unknown,
): Promise<{ written: boolean; said: string }> {
  const response = await server.request(
    'tools/call',
    { name: 'runtime_invoke', arguments: { op: 'set', nodePath: '/root/Main', property, value } },
    ENGINE_CALL_TIMEOUT_MS,
  );
  return { written: parseTextContent(response) !== null, said: textOf(response) ?? '' };
}

/** A result a method declares as an enum is named, and an object argument is handed over as the instance its path names. */
async function assertAnObjectArgumentIsHandedOverByItsPath({
  server,
  invoke,
  wearing,
}: ObjectCallRun): Promise<void> {
  // A result a method declares as an enum is named as well: emit_signal answered 37 with nothing
  // saying it is Error's "Method not found".
  const namedResults = await resultsOfCallsThatReturnAnEnum(server);
  assert.deepEqual(
    namedResults,
    [
      [2, 'Unavailable'],
      [0, 'PROCESS_MODE_INHERIT'],
      [1, 'ANGRY'],
      [3, undefined],
    ],
    JSON.stringify(namedResults),
  );

  const mounted = await invoke('mount', ['items:2']);
  assert.equal(mounted.result, 'piece 2', `a path from the node hands over that element: ${mounted.said}`);
  assert.equal(await wearing(2), true, 'and the game holds that very instance, not a copy');

  const absolute = await invoke('mount', ['/root/Main:items:-1']);
  assert.equal(absolute.result, 'wheel', `a path from a named node, counting from the end: ${absolute.said}`);
  assert.equal(await wearing(4), true, 'a subclass of the declared script class is accepted as it');

  const node = await invoke('named', ['/root/Main']);
  assert.equal(node.result, 'Main', `a node is named by its path alone: ${node.said}`);
}

/** A static function of a class no node carries is called by the class's name or by its script's path. */
async function assertStaticFunctionsOfAClassAreCalledByName({
  project,
  onClass,
}: ObjectCallRun): Promise<void> {
  const answered = anAnswerNotARefusal;
  for (const named of ['Chooser', 'res://chooser.gd']) {
    const best = await onClass(named, 'best', [[3, 9, 4]]);
    assert.deepEqual(
      [get(answered(best), 'type'), get(answered(best), 'result')],
      ['method_result', 9],
      `${named} answers its static function: ${best}`,
    );
  }
  const passed = await onClass('Chooser', 'named_of', ['/root/Main']);
  assert.equal(get(answered(passed), 'result'), 'Main', `an object argument is a node path: ${passed}`);
  // A node is called before a class of the same name: Main is both, and only the node is at /root.
  const nodeFirst = await onClass('Main', 'get_path', []);
  assert.match(JSON.stringify(get(answered(nodeFirst), 'result')), /\/root\/Main/, nodeFirst);
  assert.doesNotMatch(nodeFirst, /main_rules/, nodeFirst);
  assert.match(
    await onClass('Chooser', 'not_static', []),
    /Chooser\.not_static is not static, so it runs on an instance of the class: call it on a node carrying res:\/\/chooser\.gd, or on an object a path from one reaches/,
  );
  assert.match(
    await onClass('Chooser', 'bets', [[1]]),
    /Chooser has no method bets\. Its static functions are best, named_of$/,
  );
  assert.match(
    await onClass('Choser', 'best', [[1]]),
    /No global class is called Choser either, and the nearest is Chooser\. A static function is called with its class's name or its script's res:\/\/ path as the path\./,
  );
  assert.match(
    await onClass('res://nowhere.gd', 'best', [[1]]),
    /No script is at res:\/\/nowhere\.gd to call a static function of\./,
  );
  // Written while the game runs, so nothing loads it before the call does. ok compiles on its
  // own, so only the failed compile explains a refusal of it.
  writeFileSync(
    join(project, 'broken.gd'),
    'extends RefCounted\n\n\nstatic func ok() -> int:\n\treturn 1\n\n\n' +
      'static func bad() -> void:\n\tvar count: int = "many"\n\tprint(count)\n',
  );
  assert.match(
    await onClass('res://broken.gd', 'ok', []),
    /^res:\/\/broken\.gd did not compile, so none of its functions can be called\. script_diagnostics on it gives the error and its line\.$/,
  );
}

/** An object parameter refuses what is not the path of a Part, and the game keeps the part it held. */
async function assertAnObjectParameterRefusesWhatIsNotAPath({
  invoke,
  wearing,
}: ObjectCallRun): Promise<void> {
  const cleared = await invoke('unmount', [null]);
  assert.equal(cleared.result, true, `null still reaches an object parameter as null: ${cleared.said}`);
  await invoke('mount', ['items:4']);

  const refusals: [unknown, RegExp][] = [
    [
      'items:9',
      /^\/root\/Main\.mount argument 1: \/root\/Main:items is a list of 5, so there is no 9 in it$/,
    ],
    ['count', /^\/root\/Main\.mount argument 1: \/root\/Main:count holds int, not an object$/],
    ['spare', /^\/root\/Main\.mount argument 1: spare is RefCounted, not a Part$/],
    [
      '/root/Nope:items:0',
      /^\/root\/Main\.mount argument 1: Node not found: \/root\/Nope\. \/root has no Nope\. Its children are GdharnessRuntime, Main\.$/,
    ],
    [
      '/root/Main/Shelf:items:0',
      /^\/root\/Main\.mount argument 1: Node not found: \/root\/Main\/Shelf\. \/root\/Main has no Shelf\. Its children are Rack\.$/,
    ],
    [{ _type: 'Object', class: 'RefCounted', id: 1 }, /argument 1: an object is named by its path/],
  ];
  for (const [given, expected] of refusals) {
    const refused = await invoke('mount', [given]);
    assert.equal(refused.result, undefined, `${JSON.stringify(given)} is refused: ${refused.said}`);
    assert.match(refused.said, expected, `and says why: ${refused.said}`);
    assert.equal(await wearing(4), true, `mount was not called with anything for ${JSON.stringify(given)}`);
  }
}

/** A node path written from the current scene is given the path from the root, and a constant is read through a path. */
async function assertAPathFromTheCurrentSceneIsGivenTheRootsPath({ server }: ObjectCallRun): Promise<void> {
  // A node path written from the current scene, as the scene tools take one, is given the path
  // from the root that reaches it.
  const inspected = (nodePath: string): Promise<string> => inspectedNameAt(server, nodePath);
  assert.match(await inspected('/root/Main/Rack'), /"Rack"/, 'the path from the root reads the node');
  assert.match(
    await inspected('Rack'),
    /Node not found: Rack\. Paths here go from the root, \/root, not from the current scene, so this one is \/root\/Main\/Rack\./,
  );
  assert.match(
    await inspected('Shelf'),
    /Node not found: Shelf\. \/root has no Shelf\. Its children are GdharnessRuntime, Main\./,
    'a path the scene has not either is told what the root has',
  );
  // A constant is read as its script declares it, through a path and from a script the object's
  // extends too: the wheel is a Wheel, and Part declares the constant.
  const readOff = async (property: string): Promise<unknown> =>
    get(
      parseTextContent(
        await server.request(
          'tools/call',
          { name: 'runtime_inspect', arguments: { op: 'property', nodePath: '/root/Main', property } },
          ENGINE_CALL_TIMEOUT_MS,
        ),
      ),
      'value',
    );
  assert.deepEqual([await readOff('STOCK_NOTE'), await readOff('items:4:KIND')], ['held', 'part']);
}

/** A path is taken on a write too: into a typed property, a list slot and a map slot, and a resource by its file. */
async function assertTheSameNamingOnAWrite({ server, invoke, wearing, set }: ObjectCallRun): Promise<void> {
  // The same naming on a write. Each slot starts empty or holding another piece, so the write
  // is what puts the instance there: an empty `Part` property reads as no type at all, and is
  // told apart from an untyped one only by what it declares.
  await invoke('unmount', [null]);
  const intoProperty = await set('mounted', 'items:1');
  assert.ok(intoProperty.written, `an empty typed property takes a path: ${intoProperty.said}`);
  assert.equal(await wearing(1), true, 'and holds that very instance');
  const intoList = await set('items:0', 'items:3');
  assert.ok(intoList.written, `a typed list slot takes one: ${intoList.said}`);
  assert.equal((await invoke('same', [0, 3])).result, true, 'and holds the instance the path named');
  const intoMap = await set('by_name:head', '/root/Main:items:2');
  assert.ok(intoMap.written, `an empty typed map slot takes one: ${intoMap.said}`);
  assert.equal((await invoke('head_is', [2])).result, true, 'and the map holds the instance the path named');

  const refusedWrites: [string, unknown, RegExp][] = [
    ['mounted', 'spare', /^\/root\/Main\.mounted holds an object: spare is RefCounted, not a Part$/],
    ['items:0', 'spare', /^\/root\/Main:items\.0 holds an object: spare is RefCounted, not a Part$/],
    [
      'mounted',
      'count',
      /^\/root\/Main\.mounted holds an object: \/root\/Main:count holds int, not an object$/,
    ],
    [
      'STOCK_NOTE',
      'sold',
      /^\/root\/Main:STOCK_NOTE is a constant its script declares, and a constant cannot be set$/,
    ],
  ];
  for (const [property, value, expected] of refusedWrites) {
    const refused = await set(property, value);
    assert.equal(
      refused.written,
      false,
      `${property} = ${JSON.stringify(value)} is refused: ${refused.said}`,
    );
    assert.match(refused.said, expected, `and says why: ${refused.said}`);
  }
  assert.equal(await wearing(1), true, 'the refused writes left the property as it was');
  assert.equal((await invoke('same', [0, 3])).result, true, 'and the list slot');

  // A resource is named by its file and loaded as the game loads one, so the slot holds the
  // texture the script preloaded rather than a copy of it.
  const filed = await set('art', 'res://shine.tres');
  assert.ok(filed.written, `a texture slot takes a res:// path: ${filed.said}`);
  assert.equal((await invoke('art_is_kept', [])).result, true, 'and holds the instance the game loaded');
  await set('art', 'null');
  const byRecord = await set('art', {
    _type: 'Resource',
    path: 'res://shine.tres',
    class: 'GradientTexture1D',
  });
  assert.ok(byRecord.written, `the record a read answers a filed resource with names it: ${byRecord.said}`);
  assert.equal((await invoke('art_is_kept', [])).result, true, 'the same instance through the record');
  assert.equal(
    (await invoke('width_of', ['res://shine.tres'])).result,
    16,
    'an argument takes one by its path',
  );
  assert.equal(
    (await invoke('named', [{ _type: 'Node', path: '/root/Main/Rack', class: 'Node' }])).result,
    'Rack',
    'and a node by the record a read answers it with',
  );
  const unfiled: [unknown, RegExp][] = [
    ['res://part.gd', /^\/root\/Main\.art holds an object: res:\/\/part\.gd is GDScript, not a Texture2D$/],
    ['res://nowhere.tres', /^\/root\/Main\.art holds an object: No resource at res:\/\/nowhere\.tres$/],
    [
      'res://late.svg',
      /^\/root\/Main\.art holds an object: res:\/\/late\.svg is there, but it has never been imported, so the game has no resource to load from it\. project_import reimport with resourcePath res:\/\/late\.svg imports it$/,
    ],
    [
      { _type: 'GradientTexture1D', width: 8 },
      /^\/root\/Main\.art holds an object: a resource is named by the res:\/\/ path of its file, and the GradientTexture1D given has none\. A resource built into a scene has no path\. The call builds a resource from its properties only inside an object it builds, such as a PhysicsShapeQueryParameters2D's shape\. resource_edit create writes a GradientTexture1D to a \.tres file\. Pass that file's res:\/\/ path here$/,
    ],
  ];
  for (const [value, expected] of unfiled) {
    const refused = await set('art', value);
    assert.equal(refused.written, false, `${JSON.stringify(value)} is refused: ${refused.said}`);
    assert.match(refused.said, expected, `and says why: ${refused.said}`);
  }
  assert.equal(
    (await invoke('art_is_kept', [])).result,
    true,
    'the refused resources left the texture as it was',
  );

  for (const material of ['res://panorama.tres', 'res://shaded.tres']) {
    const listed = await set('sky:sky_material', material);
    assert.ok(listed.written, `a hint listing several classes takes each of them: ${listed.said}`);
  }
  const plain = await set('sky:sky_material', 'res://plain.tres');
  assert.equal(plain.written, false, `a class the hint does not list is refused: ${plain.said}`);
  assert.match(
    plain.said,
    /holds an object: res:\/\/plain\.tres is StandardMaterial3D, not one of PanoramaSkyMaterial, ProceduralSkyMaterial, PhysicalSkyMaterial, ShaderMaterial$/,
  );

  // A JSON number arrives as a float whether or not it has a fraction, so a refusal calling it
  // one names a type the caller never sent.
  const numberFor = await invoke('aim_at', [5]);
  assert.match(
    numberFor.said,
    /^\/root\/Main\.aim_at takes Vector2 as argument 1 and was given a number, which cannot be converted\./,
    numberFor.said,
  );
  const numberInto = await set('aim', 5);
  assert.match(
    numberInto.said,
    /^\/root\/Main\.aim holds Vector2 and the value given is a number, which cannot become one\./,
    numberInto.said,
  );
  const numberWait =
    textOf(
      await server.request(
        'tools/call',
        {
          name: 'runtime_wait',
          arguments: { op: 'until', nodePath: '/root/Main', property: 'aim', value: 5, timeoutMs: 500 },
        },
        ENGINE_CALL_TIMEOUT_MS,
      ),
    ) ?? '';
  assert.match(
    numberWait,
    /\/root\/Main\.aim holds Vector2 and the value to wait for is a number, which cannot become one/,
    numberWait,
  );
}

/** A typed container is written with the plain one JSON carries, and a typed list is passed as an argument. */
async function assertTypedContainersAreWrittenWithThePlainOne({ invoke, set }: ObjectCallRun): Promise<void> {
  // A typed container written with the plain one JSON carries. The engine keeps what it held and
  // says nothing, so this answered as a set whose old and new values were both [].
  const listed = await set('done_at', [30, '12']);
  assert.ok(listed.written, `a list is fitted to Array[int]: ${listed.said}`);
  assert.deepEqual(
    get(JSON.parse(listed.said), 'new_value'),
    [30, 12],
    `with each element fitted: ${listed.said}`,
  );
  const worded = await set('done_at', ['thirty']);
  assert.equal(worded.written, false, `an element that is no number is refused: ${worded.said}`);
  assert.match(
    worded.said,
    /^\/root\/Main\.done_at is a typed list: element 0 is "thirty", which cannot become int\.$/,
    worded.said,
  );
  const mapped = await set('tally', { wins: '3' });
  assert.ok(mapped.written, `a map is fitted to Dictionary[String, int]: ${mapped.said}`);
  assert.match(mapped.said, /"new_value":\s*\{\s*"wins":\s*3\s*\}/, mapped.said);

  // A write that leaves the property as it was is refused rather than answered as done, and said
  // as what was seen: a setter keeping the value and the engine refusing it look the same.
  const kept = await set('locked', 9);
  assert.equal(kept.written, false, `a property that ignores the write is refused: ${kept.said}`);
  assert.match(
    kept.said,
    /^\/root\/Main\.locked was given 9 and reads 5 afterwards, as it did before: the write left it as it was/,
    kept.said,
  );

  // And a typed list as an argument, which raised inside the game when handed a plain one.
  const summed = await invoke('total', [[1, 2, '3']]);
  assert.equal(summed.result, 6, `an Array[int] argument is built from the list: ${summed.said}`);
  const pieces = await invoke('armour', [['items:0', '/root/Main:items:-1']]);
  // items:0 holds piece 3 by now, written there by the list-slot set above.
  assert.equal(pieces.result, 'piece 3, wheel', `and an Array[Part] from paths: ${pieces.said}`);
  const stray = await invoke('armour', [[7]]);
  assert.match(
    stray.said,
    /^\/root\/Main\.armour takes a typed list as argument 1: element 0 is 7(\.0)?, which cannot become Part\.$/,
    stray.said,
  );
}

/** A call that outlasts the wait answers pending with an id, and its reply is collected by that id. */
async function assertACallThatOutlastsTheWaitIsCollected({ server, invoke }: ObjectCallRun): Promise<void> {
  // A call that outlasts the wait is not a failure. It runs on and does what it was asked, so the
  // answer is pending with an id, and the reply is collected by that id once it comes. The
  // counter is read too, because a call answered as failed was repeated and ran twice.
  const before = asNumber(get(JSON.parse((await invoke('get', ['count'])).said), 'result'));
  const invokeWaiting = async (args: Record<string, unknown>): Promise<unknown> =>
    parseTextContent(
      await server.request('tools/call', { name: 'runtime_invoke', arguments: args }, ENGINE_CALL_TIMEOUT_MS),
    );
  const pending = await invokeWaiting({
    op: 'call',
    nodePath: '/root/Main',
    method: 'slow',
    args: [3000],
    timeoutMs: 500,
  });
  assert.equal(
    get(pending, 'pending'),
    true,
    `a long call is pending, not failed: ${JSON.stringify(pending)}`,
  );
  const requestId = asNumber(get(pending, 'requestId'), 'with an id to collect it by');
  assert.match(text(get(pending, 'note')), /Nothing was cancelled/, JSON.stringify(pending));
  assert.match(
    text(get(pending, 'note')),
    /timeoutMs waits longer next time\.$/,
    `runtime_invoke call takes timeoutMs, so its note offers it: ${JSON.stringify(pending)}`,
  );
  const early = await invokeWaiting({ op: 'result', requestId });
  assert.equal(get(early, 'pending'), true, `asked early, it is still running: ${JSON.stringify(early)}`);
  let collected: unknown = early;
  for (let waited = 0; get(collected, 'pending') === true && waited < 20_000; waited += 250) {
    await delay(250);
    collected = await invokeWaiting({ op: 'result', requestId });
  }
  assert.equal(
    get(collected, 'result'),
    'done after 3000',
    `and collected once it comes: ${JSON.stringify(collected)}`,
  );
  assert.equal(
    asNumber(get(JSON.parse((await invoke('get', ['count'])).said), 'result')),
    before + 1,
    'the call ran once',
  );

  // A method that awaits hands its caller a function state at the first await, which was
  // answered as the result. The answer is the value it returns once it ends, whether that comes
  // inside the wait or is collected after it, and the frames go on drawing while it waits.
  const awaited = await invokeWaiting({
    op: 'call',
    nodePath: '/root/Main',
    method: 'later',
    args: [300],
  });
  assert.equal(
    get(awaited, 'result'),
    'awaited 300',
    `an awaiting method answers its value: ${JSON.stringify(awaited)}`,
  );
  assert.equal(get(awaited, 'awaited'), true, JSON.stringify(awaited));
  // Held against the method's own reading rather than the timer's length: a timer counts whole
  // frame steps, including the part of its first frame before it was made, so on a loaded macOS
  // runner a 300 ms timer ended after 245 ms.
  const took = asNumber(get(JSON.parse((await invoke('get', ['later_took'])).said), 'result'));
  assert.ok(
    took > 0 && asNumber(get(awaited, 'elapsed_usec'), JSON.stringify(awaited)) >= took,
    `and its time runs to its end, past the method's own ${String(took)} us: ${JSON.stringify(awaited)}`,
  );
  const awaitedLater = await invokeWaiting({
    op: 'call',
    nodePath: '/root/Main',
    method: 'later',
    args: [2000],
    timeoutMs: 500,
  });
  assert.equal(
    get(awaitedLater, 'pending'),
    true,
    `one that outlasts the wait is pending: ${JSON.stringify(awaitedLater)}`,
  );
  const laterId = asNumber(get(awaitedLater, 'requestId'), JSON.stringify(awaitedLater));
  let laterCollected: unknown = awaitedLater;
  for (let waited = 0; get(laterCollected, 'pending') === true && waited < 20_000; waited += 250) {
    await delay(250);
    laterCollected = await invokeWaiting({ op: 'result', requestId: laterId });
  }
  assert.equal(
    get(laterCollected, 'result'),
    'awaited 2000',
    `and collected by its id: ${JSON.stringify(laterCollected)}`,
  );
  assert.equal(
    asNumber(get(JSON.parse((await invoke('get', ['count'])).said), 'result')),
    before + 3,
    'each awaiting call ran once',
  );
  assert.match(
    textOf(
      await server.request('tools/call', {
        name: 'runtime_invoke',
        arguments: { op: 'result', requestId: 999_999 },
      }),
    ) ?? '',
    /No request 999999 is waiting to be collected here/,
    'an id this server never gave is refused',
  );

  // What waits longer, for calls that take no timeoutMs: the note offered it to every call and
  // runtime_wait frames refused it. The game is held past the standing wait so that a frames wait
  // and an input both run out. Each is told what sets its own wait instead.
  const holding = await invokeWaiting({
    op: 'call',
    nodePath: '/root/Main',
    method: 'slow',
    args: [12_000],
    timeoutMs: 500,
  });
  const holdingId = asNumber(get(holding, 'requestId'), JSON.stringify(holding));
  const asking = async (name: string, args: Record<string, unknown>): Promise<unknown> =>
    parseTextContent(await server.request('tools/call', { name, arguments: args }, ENGINE_CALL_TIMEOUT_MS));
  const [framesWait, moved] = await Promise.all([
    asking('runtime_wait', { op: 'frames', frames: 1 }),
    asking('runtime_input', { op: 'mouse_motion', x: 1, y: 1 }),
  ]);
  assert.equal(get(framesWait, 'pending'), true, JSON.stringify(framesWait));
  assert.match(
    text(get(framesWait, 'note')),
    /runtime_wait frames takes no timeoutMs: it was given \d+ms, and the wait is counted from the number of frames, at 20 a second on top of GDHARNESS_RUNTIME_TIMEOUT_MS: a game drawing frames more slowly than that is waited on in fewer frames at a time, and a game inside one long frame, such as a long _ready, answers no call however few frames are asked for\.$/,
    `a frames wait is told what sizes its wait: ${JSON.stringify(framesWait)}`,
  );
  assert.equal(get(moved, 'pending'), true, JSON.stringify(moved));
  assert.match(
    text(get(moved, 'note')),
    /runtime_input mouse_motion takes no timeoutMs: it was given \d+ms, and the wait is GDHARNESS_RUNTIME_TIMEOUT_MS/,
    `and an input is told its wait is the server's: ${JSON.stringify(moved)}`,
  );
  for (const one of [framesWait, moved]) {
    assert.doesNotMatch(text(get(one, 'note')), /timeoutMs waits longer/, JSON.stringify(one));
  }
  let released: unknown = holding;
  for (let waited = 0; get(released, 'pending') === true && waited < 30_000; waited += 500) {
    await delay(500);
    released = await invokeWaiting({ op: 'result', requestId: holdingId });
  }
  assert.equal(get(released, 'result'), 'done after 12000', JSON.stringify(released));
}

/** Lists and maps are read and called through their names, and a wait on a list's size is met. */
async function assertListsAndMapsAreReadAndCalledThroughTheirNames({ server }: ObjectCallRun): Promise<void> {
  // A list's size is a call on the list, and a wait for a board to fill is written against it.
  // The step was read as an index, so the answer was "a list of 5, so there is no size() in it".
  const tool = async (
    name: string,
    args: Record<string, unknown>,
  ): Promise<{ parsed: unknown; said: string }> => {
    const response = await server.request('tools/call', { name, arguments: args }, ENGINE_CALL_TIMEOUT_MS);
    return { parsed: parseTextContent(response), said: textOf(response) ?? '' };
  };
  const read = async (property: string): Promise<{ parsed: unknown; said: string }> =>
    await tool('runtime_inspect', { op: 'property', nodePath: '/root/Main', property });
  assert.equal(get((await read('items:size()')).parsed, 'value'), 5, (await read('items:size()')).said);
  assert.equal(get((await read('board:size()')).parsed, 'value'), 0, 'an empty list has a size too');
  assert.deepEqual(get((await read('by_name:keys()')).parsed, 'value'), ['head'], 'a map answers its keys');
  // A map comes back in the order the game keeps it, which is the order its keys() and a loop
  // over it give. Sorted on the way out of the game, a stock keyed base:water, base:sand and
  // base:clay was read with clay first while its keys() put it third.
  const ledgerOrder = ['zeta', 'alpha', 'mid'];
  assert.deepEqual(Object.keys(asObject(get((await read('ledger')).parsed, 'value'))), ledgerOrder);
  assert.deepEqual(get((await read('ledger:keys()')).parsed, 'value'), ledgerOrder, 'as keys() lists it');
  assert.match((await read('board:back()')).said, /is an empty list, so it has no back\(\)/);
  assert.match((await read('items:clear()')).said, /not one of the calls a path makes on one/);
  assert.equal(get((await read('items:size()')).parsed, 'value'), 5, 'and the refused call changed nothing');

  // A packed list, which a game keeps names in as often as an Array, and which a path could not
  // step into at all: "names:1" answered that names held no object to read 1 off.
  assert.equal(get((await read('names:1')).parsed, 'value'), 'Bram', (await read('names:1')).said);
  assert.equal(get((await read('names:size()')).parsed, 'value'), 2, 'a packed list answers its size');
  assert.match((await read('names:9')).said, /names is a packed list of 2, so there is no 9 in it/);
  assert.match((await read('names:sort()')).said, /not one of the calls a path makes on one.*size\(\)/);
  // A string answers calls that read it, its code points among them, which tell a non-breaking
  // space from the space the answer's JSON shows in its place.
  assert.deepEqual(
    get((await read('sign:to_utf32_buffer():to_int32_array()')).parsed, 'value'),
    [105, 110, 160, 50],
    (await read('sign:to_utf32_buffer():to_int32_array()')).said,
  );
  assert.equal(get((await read('sign:length()')).parsed, 'value'), 4, (await read('sign:length()')).said);
  assert.match(
    (await read('sign:0')).said,
    /sign is a string, so a path makes only calls on it, which read it and take no arguments: length\(\), /,
  );
  assert.match((await read('sign:sort()')).said, /sign is a string, and sort\(\) is not one of the calls/);
  // A packed list of bytes is offered the calls it has: it has no to_byte_array().
  const bytes = (await read('sign:to_utf8_buffer():to_byte_array()')).said;
  assert.match(
    bytes,
    /is a packed list, and to_byte_array\(\) is not one of the calls .*to_int32_array\(\)/,
    bytes,
  );
  assert.doesNotMatch(bytes, /: [^;]*to_byte_array\(\)/, bytes);
  const upper = await tool('runtime_invoke', {
    op: 'call',
    nodePath: '/root/Main',
    method: 'sign:to_upper()',
  });
  assert.equal(get(upper.parsed, 'result'), 'IN 2', upper.said);
  const renamed = await tool('runtime_invoke', {
    op: 'set',
    nodePath: '/root/Main',
    property: 'names:0',
    value: 'Cass',
  });
  assert.equal(get(renamed.parsed, 'new_value'), 'Cass', renamed.said);
  assert.deepEqual(
    get((await read('names')).parsed, 'value'),
    ['Cass', 'Bram'],
    'an element written through a path is written into the list the game holds',
  );
  // A call that changes a list is pointed at the write that does, and was told to call the
  // method on an element instead: "board:0:append", for a list being added to.
  const call = (method: string, args: unknown[]): Promise<{ parsed: unknown; said: string }> =>
    tool('runtime_invoke', { op: 'call', nodePath: '/root/Main', method, args });
  const appended = (await call('board:append', [7])).said;
  assert.match(
    appended,
    /append\(\) changes the list: to change it, give \/root\/Main:board its new value whole with runtime_invoke set, property board, or call a method of the game that changes it/,
    appended,
  );
  assert.doesNotMatch(appended, /on the element/, appended);
  const given = await tool('runtime_invoke', {
    op: 'set',
    nodePath: '/root/Main',
    property: 'board',
    value: [7],
  });
  assert.deepEqual(get(given.parsed, 'new_value'), [7], given.said);
  assert.deepEqual(get((await read('board')).parsed, 'value'), [7], 'and the write it names takes');
  // The waits below need the board empty again.
  await tool('runtime_invoke', { op: 'set', nodePath: '/root/Main', property: 'board', value: [] });
  assert.deepEqual(get((await read('board')).parsed, 'value'), [], 'the board is emptied again');
  const lookedIn = (await call('ledger:has', ['zeta'])).said;
  assert.match(
    lookedIn,
    /To look in the map with has\(\), read \/root\/Main:ledger whole with runtime_inspect property, property ledger, and look in what comes back/,
    lookedIn,
  );
  const copied = (await call('ledger:duplicate():erase', ['zeta'])).said;
  assert.match(
    copied,
    /erase\(\) changes the map: to change it, call a method of the game that changes it, since \/root\/Main:ledger:duplicate\(\) is returned by a call/,
    copied,
  );
  const elementWise = (await call('names:to_upper', [])).said;
  assert.match(elementWise, /is called on the element, as in \/root\/Main:names:0:to_upper/, elementWise);
  assert.equal(get((await call('names:0:to_upper()', [])).parsed, 'result'), 'CASS', 'as that names it');

  // Depth 0 is the node alone, the one depth that reads exactly one node's properties. It read
  // as "not given" and walked the default three levels, which over a router was 4 MB.
  const tree = async (depth: unknown): Promise<{ parsed: unknown; said: string }> =>
    await tool('runtime_inspect', { op: 'tree', nodePath: '/root', depth, properties: ['name'] });
  const alone = await tree(0);
  assert.equal(get(alone.parsed, 'root', 'path'), '/root', alone.said);
  assert.equal(get(alone.parsed, 'root', 'children'), undefined, `depth 0 has no children: ${alone.said}`);
  const oneLevel = await tree(1);
  const children = asArray(get(oneLevel.parsed, 'root', 'children'));
  assert.ok(children.length > 0, `depth 1 lists the children: ${oneLevel.said}`);
  assert.ok(
    children.every((child) => get(child, 'children') === undefined),
    `and nothing under them: ${oneLevel.said}`,
  );
  assert.match((await tree(-1)).said, /runtime_inspect takes depth of 0 or more, not -1\./);

  const waitFor = async (timeoutMs: number): Promise<unknown> =>
    (
      await tool('runtime_wait', {
        op: 'until',
        nodePath: '/root/Main',
        property: 'board:size()',
        value: 1,
        timeoutMs,
      })
    ).parsed;
  const unmet = await waitFor(500);
  assert.equal(get(unmet, 'met'), false, `a list still empty is not waited out: ${JSON.stringify(unmet)}`);
  await tool('runtime_invoke', { op: 'set', nodePath: '/root/Main', property: 'board', value: [7] });
  const met = await waitFor(5_000);
  assert.equal(
    get(met, 'met'),
    true,
    `a wait on a list's size is met when it gets there: ${JSON.stringify(met)}`,
  );
}

/** Eight connections queued during a long frame are all welcomed before a call sent on the first welcome answers. */
async function assertEightQueuedConnectionsAreAllWelcomed({
  runtimeDir,
  held,
  invoke,
}: ObjectCallRun): Promise<void> {
  // The game takes every connection waiting each frame, not one, so a queue several servers
  // filled empties at once. Eight are queued during a long frame, and on the first welcome a
  // second long call goes down that connection: taking one a frame, the game gets through only
  // the few frames before the call arrives, and the rest wait out the call.
  const recordPort = asNumber(
    get(JSON.parse(readFileSync(join(runtimeDir, `runtime-${held.game?.pid ?? 0}.json`), 'utf8')), 'port'),
    "the held game's runtime port",
  );
  const longFrame = invoke('slow', [1500]);
  await delay(500);
  const { told, welcomedAt, answeredAt } = await dialTheHeldGameEightTimes(recordPort);
  await longFrame;
  assert.deepEqual(
    told,
    Array(8).fill('welcome'),
    `each of eight queued connections was welcomed: ${told.join(', ')}`,
  );
  const beforeTheCall = welcomedAt.filter((at) => at <= answeredAt).length;
  assert.equal(
    beforeTheCall,
    8,
    `all eight were welcomed before a one-second call sent on the first welcome answered, not ${beforeTheCall}`,
  );
}

/** A call that frees a node is answered with its result, and the node is gone afterwards. */
async function assertAFreedNodeIsNamedAndGone({ server }: ObjectCallRun): Promise<void> {
  const answered = anAnswerNotARefusal;
  const inspected = (nodePath: string): Promise<string> => inspectedNameAt(server, nodePath);
  // Naming the result read the freed node's methods, which failed the answer into {}.
  const freed =
    textOf(
      await server.request(
        'tools/call',
        {
          name: 'runtime_invoke',
          arguments: { op: 'call', nodePath: '/root/Main/Rack', method: 'free' },
        },
        ENGINE_CALL_TIMEOUT_MS,
      ),
    ) ?? '';
  assert.deepEqual(
    [get(answered(freed), 'type'), get(answered(freed), 'result'), get(answered(freed), 'errors')],
    ['method_result', null, undefined],
    freed,
  );
  assert.match(
    await inspected('/root/Main/Rack'),
    /Node not found: \/root\/Main\/Rack/,
    'and the node is gone',
  );
}

/**
 * Dials the held game's port eight times at once. The first connection sends a one-second call on
 * its welcome. Answers what each was told, when each was welcomed and when the call was answered.
 */
async function dialTheHeldGameEightTimes(
  recordPort: number,
): Promise<{ told: string[]; welcomedAt: number[]; answeredAt: number }> {
  const shared = { welcomedAt: [] as number[], answeredAt: 0 };
  const dialled = Array.from(
    { length: 8 },
    async (_, index) =>
      await new Promise<string>((answer) => {
        const socket = createConnection({ host: '127.0.0.1', port: recordPort });
        socket.setEncoding('utf8');
        let buffered = '';
        const dial: { first: string | null } = { first: null };
        const end = (): void => {
          socket.destroy();
          answer(dial.first?.includes('"welcome"') === true ? 'welcome' : (dial.first ?? 'nothing'));
        };
        socket.setTimeout(20_000, () => {
          socket.destroy();
          answer('no welcome within 20s');
        });
        socket.on('data', (chunk: string) => {
          buffered += chunk;
          for (let at = buffered.indexOf('\n'); at !== -1; at = buffered.indexOf('\n')) {
            const line = buffered.slice(0, at);
            buffered = buffered.slice(at + 1);
            if (readALineOfTheHeldGame(line, index, dial, shared, socket) === 'finished') {
              end();
              return;
            }
          }
        });
        socket.on('error', (error: NodeJS.ErrnoException) => {
          answer(error.code ?? error.message);
        });
      }),
  );
  const told = await Promise.all(dialled);
  return { told, welcomedAt: shared.welcomedAt, answeredAt: shared.answeredAt };
}

/** Takes one line the held game sent a dial: the first is the welcome, and the first dial answers it with the call. */
function readALineOfTheHeldGame(
  line: string,
  index: number,
  dial: { first: string | null },
  shared: { readonly welcomedAt: number[]; answeredAt: number },
  socket: Socket,
): 'finished' | 'going' {
  if (dial.first === null) {
    dial.first = line;
    shared.welcomedAt.push(Date.now());
    if (index !== 0) {
      return 'finished';
    }
    socket.write(
      `${JSON.stringify({ id: 1, command: 'call_method', params: { path: '/root/Main', method: 'slow', args: [1000] } })}\n`,
    );
    return 'going';
  }
  if (line.includes('"id":1')) {
    shared.answeredAt = Date.now();
    return 'finished';
  }
  return 'going';
}

/** A `runtime_invoke call` on the game's Main node, answered with its result and the text it came as. */
async function invokeOnTheGameMain(
  server: ServerProcess,
  method: string,
  args: unknown[],
): Promise<{ result: unknown; said: string }> {
  const response = await server.request(
    'tools/call',
    { name: 'runtime_invoke', arguments: { op: 'call', nodePath: '/root/Main', method, args } },
    ENGINE_CALL_TIMEOUT_MS,
  );
  const parsed = parseTextContent(response);
  return {
    result: parsed === null ? undefined : get(parsed, 'result'),
    said: textOf(response) ?? '',
  };
}

/** A `runtime_invoke call` at [nodePath], answered as the text it came as. */
async function callOnTheGameAt(
  server: ServerProcess,
  nodePath: string,
  method: string,
  args: unknown[],
): Promise<string> {
  return (
    textOf(
      await server.request(
        'tools/call',
        { name: 'runtime_invoke', arguments: { op: 'call', nodePath, method, args } },
        ENGINE_CALL_TIMEOUT_MS,
      ),
    ) ?? ''
  );
}

/** What each call that returns an enum answers: its number and the name the server gives it. */
async function resultsOfCallsThatReturnAnEnum(server: ServerProcess): Promise<unknown[]> {
  const namedResults: unknown[] = [];
  for (const [method, args] of [
    // The engine answers ERR_UNAVAILABLE for a signal nothing is connected to.
    ['emit_signal', ['ready']],
    ['get_process_mode', []],
    ['mood', []],
    ['total', [[1, 2]]],
  ] as const) {
    const response = await server.request(
      'tools/call',
      { name: 'runtime_invoke', arguments: { op: 'call', nodePath: '/root/Main', method, args } },
      ENGINE_CALL_TIMEOUT_MS,
    );
    const parsed = parseTextContent(response);
    namedResults.push([get(parsed, 'result'), get(parsed, 'result_named')]);
  }
  return namedResults;
}

/**
 * A stop with andChildren ends a worker a real game opened with OS.create_process.
 *
 * The regression beside this one measures the mechanism with Node processes standing in for the
 * games. This is the shape downstream actually has, under the engine: a bench scene that opens a
 * worker with `OS.create_process`, which opens a helper of its own, all three announcing through
 * the runtime addon as games of the project, the bench started headless by this server. The stop
 * has to list the worker and the helper under the bench by asking the operating system, end them,
 * and name them, and their announcements have to be gone afterwards because the processes are.
 *
 * Run under every shape of engine the machine has. The Windows console build is a wrapper that
 * starts the engine as its child, so the process this server holds is not the game, the game
 * announces a number the handle does not have, and the worker is the handle's grandchild: a
 * listing one level deep found the game and took it for a worker, and found no worker at all. The
 * archive the installer unpacks carries both builds, so the sibling is run when it is there.
 *
 * And twice under each: with the bench announcing inside the start's wait, which ties the run to
 * its game there, and with the wait too short for that, so that by the time anything asks, the
 * bench and its worker have both announced and neither is fresher than the other. Under the
 * wrapper that is the case only the process tree can decide, and the case a bench that boots
 * slowly puts every stop in.
 */
export async function testARealBenchTakesItsWorkerWithIt(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('real bench and worker regression skipped (Godot not found)');
    return;
  }
  for (const each of engineShapes(engine)) {
    for (const tiedAtStart of [true, false]) {
      await aRealBenchTakesItsWorkerWithIt(each, tiedAtStart);
    }
  }
}

/**
 * [param engine] and, on Windows, the console build beside it when there is one: a wrapper that
 * starts the engine as its child, which the installer's archive carries next to the other build.
 */
function engineShapes(engine: string): string[] {
  const consoleSibling = engine.replace(/(_console)?\.exe$/i, '_console.exe');
  return process.platform === 'win32' && consoleSibling !== engine && existsSync(consoleSibling)
    ? [engine, consoleSibling]
    : [engine];
}

async function aRealBenchTakesItsWorkerWithIt(engine: string, tiedAtStart: boolean): Promise<void> {
  const shape = `${basename(engine)}, ${tiedAtStart ? 'tied at the start' : 'announced after the start'}`;
  await withAPlayingEditor(
    ({ adapter }) =>
      (tool) =>
        tool === 'playing_status'
          ? { ok: true, playing: false, scenePath: '', debugPort: adapter }
          : { ok: true },
    async ({ server, project, runtimeDir }) => {
      // The bench works, every frame, so that its processor time is a number that separates it
      // from a wrapper standing in front of it.
      writeFileSync(
        join(project, 'bench.gd'),
        'extends Node\n\n\nfunc _ready() -> void:\n' +
          '\tvar worker := OS.create_process(\n' +
          '\t\tOS.get_executable_path(),\n' +
          '\t\t["--headless", "--path", ProjectSettings.globalize_path("res://"), "res://worker.tscn"]\n' +
          '\t)\n' +
          '\tprint("worker %d" % worker)\n\n\n' +
          'func _process(_delta: float) -> void:\n' +
          '\tvar until := Time.get_ticks_msec() + 12\n' +
          '\twhile Time.get_ticks_msec() < until:\n' +
          '\t\tpass\n',
      );
      writeFileSync(
        join(project, 'main.tscn'),
        '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://bench.gd" id="1"]\n\n' +
          '[node name="Bench" type="Node"]\nscript = ExtResource("1")\n',
      );
      // The worker opens a helper of its own, so the stop has a process two levels down to find:
      // one level would end the worker and leave the helper, and under the wrapper the helper is
      // three levels below the handle. Its pid goes into a file, since what a process opened with
      // OS.create_process prints reaches no transcript.
      writeFileSync(
        join(project, 'worker.gd'),
        'extends Node\n\n\nfunc _ready() -> void:\n' +
          '\tif "--leaf" in OS.get_cmdline_user_args():\n' +
          '\t\treturn\n' +
          '\tvar helper := OS.create_process(\n' +
          '\t\tOS.get_executable_path(),\n' +
          '\t\t["--headless", "--path", ProjectSettings.globalize_path("res://"), "res://worker.tscn", "--", "--leaf"]\n' +
          '\t)\n' +
          // Renamed into place, since the wait below is for the file and it exists before its pid.
          '\tvar noted := ProjectSettings.globalize_path("res://helper.pid")\n' +
          '\tvar note := FileAccess.open(noted + ".part", FileAccess.WRITE)\n' +
          '\tnote.store_string(str(helper))\n' +
          '\tnote.close()\n' +
          '\tvar _moved := DirAccess.rename_absolute(noted + ".part", noted)\n',
      );
      writeFileSync(
        join(project, 'worker.tscn'),
        '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://worker.gd" id="1"]\n\n' +
          '[node name="Worker" type="Node"]\nscript = ExtResource("1")\n',
      );
      // The second shape needs the runtime to announce after the start has answered. How soon a
      // warm engine boots against how long the launch takes decides that on its own, and a game
      // that announced first is a runtime the call rightly reports. An autoload ahead of the
      // runtime holds the engine's boot until the file the test writes once the call has answered,
      // so no announcement can come earlier.
      const release = join(project, 'release.flag');
      if (!tiedAtStart) {
        writeFileSync(
          join(project, 'gate.gd'),
          'extends Node\n\n\nfunc _init() -> void:\n' +
            '\tvar flag := ProjectSettings.globalize_path("res://release.flag")\n' +
            '\twhile not FileAccess.file_exists(flag):\n' +
            '\t\tOS.delay_msec(10)\n',
        );
        const settings = join(project, 'project.godot');
        const runtimeLine = 'GdharnessRuntime=';
        const config = readFileSync(settings, 'utf8');
        assert.ok(config.includes(runtimeLine), `${shape}: the project registers the runtime`);
        writeFileSync(settings, config.replaceAll(runtimeLine, `Gate="*res://gate.gd"\n${runtimeLine}`));
      }

      const status = async (): Promise<unknown> =>
        parseTextContent(
          await server.request(
            'tools/call',
            { name: 'editor_status', arguments: {} },
            ENGINE_CALL_TIMEOUT_MS,
          ),
        );
      const startAskedAt = Date.now();
      const startResponse = await server.request(
        'tools/call',
        {
          name: 'editor_run',
          arguments: {
            projectPath: project,
            op: 'start',
            headless: true,
            runtimeWaitMs: tiedAtStart ? 20_000 : 1,
          },
        },
        ENGINE_CALL_TIMEOUT_MS,
      );
      const startAnsweredAt = Date.now();
      writeFileSync(release, '');
      const started = parseTextContent(startResponse) ?? { refused: textOf(startResponse) };
      let workerPid = 0;
      let helperPid = 0;
      try {
        const seen = readdirSync(runtimeDir)
          .filter((entry) => /^runtime-\d+\.json$/.test(entry))
          .map(
            (entry) => `${entry} +${Math.round(statSync(join(runtimeDir, entry)).mtimeMs - startAskedAt)}ms`,
          );
        assert.equal(
          get(started, 'runtime', 'listening'),
          tiedAtStart,
          `${shape}: ${JSON.stringify(started)} asked->answered ${startAnsweredAt - startAskedAt}ms, announcements ${seen.join(', ')}; server: ${server.stderr
            .split('\n')
            .filter((line) => line.includes('announce wait'))
            .join(' | ')}`,
        );
        const benchPid = asNumber(get(started, 'pid'), 'the spawned bench has a pid');
        // The worker announces on its own boot, a moment after the bench's, and the helper after
        // that. Waited for on disk rather than through the server, because a status call in the
        // moment between the announcements would tie the run to the one game announced, and the
        // second shape is about the stop that finds several.
        const announcedFiles = (): string[] =>
          readdirSync(runtimeDir).filter((entry) => /^runtime-\d+\.json$/.test(entry));
        assert.ok(
          await cameTrue(() => announcedFiles().length === 3, BENCH_ANNOUNCE_MS),
          `${shape}: the bench, its worker and the helper should all announce: ${JSON.stringify(announcedFiles())}`,
        );
        const helperNote = join(project, 'helper.pid');
        assert.ok(
          await cameTrue(() => existsSync(helperNote), 5_000),
          `${shape}: the worker wrote the helper's pid`,
        );
        helperPid = Number(readFileSync(helperNote, 'utf8').trim());
        assert.ok(
          helperPid > 0,
          `${shape}: the helper's pid is a number: ${readFileSync(helperNote, 'utf8')}`,
        );
        const running = asArray(get(await status(), 'game', 'runtimes'));
        assert.equal(running.length, 3, `${shape}: ${JSON.stringify(running)}`);
        // Which of the two is the worker is what the bench printed, not the one that is not the
        // handle: under the Windows console build the handle is a wrapper and neither is it.
        const printed = parseTextContent(
          await server.request(
            'tools/call',
            { name: 'editor_output', arguments: {} },
            ENGINE_CALL_TIMEOUT_MS,
          ),
        );
        const printedAt = Date.now();
        const workerLine = asArray(get(printed, 'entries'))
          .map((entry) => /^worker (\d+)$/.exec(text(get(entry, 'text')).trim()))
          .find((match) => match !== null);
        assert.ok(workerLine, `${shape}: the bench printed the worker's pid: ${JSON.stringify(printed)}`);
        workerPid = Number(workerLine[1]);
        assert.ok(
          running.some((one) => asNumber(get(one, 'pid')) === workerPid),
          `${shape}: the worker the bench printed is one of the announced games: ${JSON.stringify(running)}`,
        );
        assert.ok(
          running.some((one) => asNumber(get(one, 'pid')) === helperPid),
          `${shape}: and so is the helper the worker opened: ${JSON.stringify(running)}`,
        );
        const benchGame = running
          .map((one) => asNumber(get(one, 'pid')))
          .find((pid) => pid !== workerPid && pid !== helperPid);
        assert.ok(benchGame !== undefined, `${shape}: the remaining announced game is the bench`);

        // A call naming no game reaches the bench, not its worker, and says so: with three games
        // of the project announced and the run tied to none yet, this is the tree's answer.
        const inspected = parseTextContent(
          await server.request(
            'tools/call',
            { name: 'runtime_inspect', arguments: { op: 'tree', nodePath: '/root' } },
            ENGINE_CALL_TIMEOUT_MS,
          ),
        );
        assert.equal(
          get(inspected, 'answeredBy'),
          benchGame,
          `${shape}: a call naming no pid reaches the bench: ${JSON.stringify(inspected)}`,
        );
        assert.match(JSON.stringify(inspected), /"Bench"/, `${shape}: and it is the bench's tree`);
        // The boot is noted for the next start whichever way the run was tied: inside the wait
        // for the first shape, and through the process tree at the call above for the second,
        // where three games announced and nothing else could say which was the run's. The
        // headless starts downstream are tied after their wait, and a note written only inside
        // the wait would leave them waiting the usual budget on every start.
        assert.ok(
          existsSync(bootNotePath(project)),
          `${shape}: the boot is noted once the run is tied; the server said:\n${server.stderr
            .split('\n')
            .filter((line) => line.includes('boot of pid'))
            .join('\n')}`,
        );
        const bootMs = asNumber(
          readBootNote(project, MAIN_SCENE),
          `${shape}: the boot is noted for the main scene`,
        );
        // The run starts between the start being asked and answered, and the second shape is tied
        // seconds after the bench announced, so a note taken at the tie lands past this window.
        const announcedAt = statSync(join(runtimeDir, `runtime-${benchGame}.json`)).mtimeMs;
        assert.ok(
          bootMs >= announcedAt - startAnsweredAt - 50 && bootMs <= announcedAt - startAskedAt + 50,
          `${shape}: the note is the announcement's time against the start: ${bootMs}ms, for a bench announcing ${Math.round(announcedAt - startAnsweredAt)}ms to ${Math.round(announcedAt - startAskedAt)}ms after it`,
        );
        assert.doesNotMatch(JSON.stringify(inspected), /"Worker"/, `${shape}: not the worker's`);

        // Processor time is the bench's, which has been working every frame since it started,
        // and not a wrapper's, which does nothing and would read as a bench standing still. The
        // number when the platform gives one, or its note when it would not, since a loaded
        // Windows runner holds the ask past its budget. Two seconds in, so that a bench sharing
        // a runner with its own worker and helper has had a quarter of a core's worth to show.
        await delay(Math.max(0, 2_000 - asNumber(get(printed, 'elapsedMs')) - (Date.now() - printedAt)));
        const measured = parseTextContent(
          await server.request(
            'tools/call',
            { name: 'editor_output', arguments: { cpu: true } },
            ENGINE_CALL_TIMEOUT_MS,
          ),
        );
        const cpuSeconds = get(measured, 'cpuSeconds');
        if (cpuSeconds === undefined) {
          assert.match(
            text(get(measured, 'note')),
            /cpu was asked for and this platform would not say/,
            `${shape}: no number and no note: ${JSON.stringify(measured)}`,
          );
        } else {
          assert.ok(
            asNumber(cpuSeconds) >= 0.5,
            `${shape}: the bench has been working since it started, and the reading says so: ${JSON.stringify(measured)}`,
          );
        }

        const stopped = parseTextContent(
          await server.request(
            'tools/call',
            { name: 'editor_run', arguments: { op: 'stop', andChildren: true } },
            ENGINE_CALL_TIMEOUT_MS,
          ),
        );
        assert.equal(get(stopped, 'endedPid'), benchPid, `${shape}: ${JSON.stringify(stopped)}`);
        assert.deepEqual(
          get(stopped, 'endedChildren'),
          [workerPid, helperPid].toSorted((a, b) => a - b),
          `${shape}: the worker the bench opened and the helper the worker opened are ended with it: ${JSON.stringify(stopped)}`,
        );
        assert.equal(get(stopped, 'childrenLeft'), undefined, `${shape}: ${JSON.stringify(stopped)}`);
        assert.ok(
          await cameTrue(() => !alive(workerPid) && !alive(helperPid), 10_000),
          `${shape}: and both processes are gone`,
        );
        // Given a moment, since the stop signals and answers without waiting for the exit, and a
        // process that has been signalled is read as alive until the operating system is done
        // with it.
        const deadline = Date.now() + 10_000;
        let afterwards = asArray(get(await status(), 'game', 'runtimes'));
        while (afterwards.length > 0 && Date.now() < deadline) {
          await delay(250);
          afterwards = asArray(get(await status(), 'game', 'runtimes'));
        }
        assert.deepEqual(
          afterwards,
          [],
          `${shape}: nothing of the project is announced afterwards: ${JSON.stringify(afterwards)}`,
        );
      } finally {
        await server.request(
          'tools/call',
          { name: 'editor_run', arguments: { op: 'stop' } },
          ENGINE_CALL_TIMEOUT_MS,
        );
        // Everything that announced in this fixture's own directory is this fixture's: four
        // workers were found running on this machine from runs that failed before the worker's
        // number had been read.
        await endWhatAnnouncedIn(runtimeDir);
      }
    },
    { realAddon: true, engine, playsWindowed: true },
  );
}

/**
 * A stop with andChildren ends the workers of a bench that announce nothing.
 *
 * A project that keeps the runtime out of its benches on purpose, so that thirty-one workers do
 * not each bind a port, has workers that are never "announced as a game of this project", and
 * `andChildren` ended none of them: thirty engines named under childrenLeft as things that could
 * not be told apart, twice in a row, with the note saying so. They can be: each is the project's
 * own engine run with `--path` on the project, which its command line says. Here the project has
 * no runtime addon at all, the bench opens two workers and one process that is not an engine,
 * and the stop ends the two, names what identified each, and leaves the third named.
 *
 * Under every shape of engine the machine has, since under the console wrapper the workers'
 * executable is the engine's and not the handle's.
 */
export async function testAStopEndsTheProjectsUnannouncedWorkers(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('unannounced workers regression skipped (Godot not found)');
    return;
  }
  for (const each of engineShapes(engine)) {
    await aStopEndsTheProjectsUnannouncedWorkers(each);
  }
}

async function aStopEndsTheProjectsUnannouncedWorkers(engine: string): Promise<void> {
  const shape = basename(engine);
  await withAPlayingEditor(
    ({ adapter }) =>
      (tool) =>
        tool === 'playing_status'
          ? { ok: true, playing: false, scenePath: '', debugPort: adapter }
          : { ok: true },
    async ({ server, project }) => {
      // No runtime addon anywhere in the project, so nothing here can announce and the start
      // does not wait for it.
      rmSync(join(project, 'addons'), { recursive: true, force: true });
      // A third child that is not an engine, so that the answer has something to leave: this
      // process's own executable running a script that sleeps, given the project's `--path` as an
      // argument of its own, so that the path alone does not make it the project's engine. A
      // script file rather than `-e`, since `-e` is also how an editor is asked for.
      const bystander = process.execPath.replaceAll('\\', '/');
      writeFileSync(join(project, 'bystander.js'), 'setInterval(() => {}, 1000);\n');
      writeFileSync(
        join(project, 'bench.gd'),
        'extends Node\n\n\nfunc _ready() -> void:\n' +
          '\tfor i: int in 2:\n' +
          '\t\tvar worker := OS.create_process(\n' +
          '\t\t\tOS.get_executable_path(),\n' +
          '\t\t\t["--headless", "--path", ProjectSettings.globalize_path("res://"), "res://worker.tscn"]\n' +
          '\t\t)\n' +
          '\t\tprint("worker %d" % worker)\n' +
          `\tvar other := OS.create_process("${bystander}", [ProjectSettings.globalize_path("res://bystander.js"), "--path", ProjectSettings.globalize_path("res://")])\n` +
          '\tprint("other %d" % other)\n',
      );
      writeFileSync(
        join(project, 'main.tscn'),
        '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://bench.gd" id="1"]\n\n' +
          '[node name="Bench" type="Node"]\nscript = ExtResource("1")\n',
      );
      writeFileSync(
        join(project, 'worker.tscn'),
        '[gd_scene format=3]\n\n[node name="Worker" type="Node"]\n',
      );

      const startResponse = await server.request(
        'tools/call',
        { name: 'editor_run', arguments: { projectPath: project, op: 'start', headless: true } },
        ENGINE_CALL_TIMEOUT_MS,
      );
      const started = parseTextContent(startResponse) ?? { refused: textOf(startResponse) };
      const run: UnannouncedWorkersRun = {
        shape,
        engine,
        server,
        started,
        met: new MetProcesses(),
        benchPid: 0,
        workers: [],
        other: 0,
      };
      try {
        await readTheWorkersAndTheBystanderTheBenchOpened(run);
        await assertAStopWithChildrenEndsTheWorkersAndNamesTheBystander(run);
      } finally {
        // Listed before the stop, since POSIX hands a bench's orphans to init the moment it goes:
        // everything under the bench is this fixture's, learned or not, so a run that failed
        // before the workers' numbers were read still leaves no engine behind.
        const benchPid = get(started, 'pid');
        const tree = typeof benchPid === 'number' ? await processTree() : undefined;
        const under = tree === undefined || typeof benchPid !== 'number' ? [] : descendantsIn(tree, benchPid);
        await run.met.meet(...under);
        await run.met.end();
        await server.request(
          'tools/call',
          { name: 'editor_run', arguments: { op: 'stop' } },
          ENGINE_CALL_TIMEOUT_MS,
        );
      }
    },
    { engine, playsWindowed: true },
  );
}

/** What the phases of the unannounced-workers case share. */
interface UnannouncedWorkersRun {
  readonly shape: string;
  readonly engine: string;
  readonly server: ServerProcess;
  readonly started: unknown;
  readonly met: MetProcesses;
  benchPid: number;
  workers: number[];
  other: number;
}

/** Waits for the bench to print the pids of its two workers and the bystander, which are met and found alive. */
async function readTheWorkersAndTheBystanderTheBenchOpened(run: UnannouncedWorkersRun): Promise<void> {
  const { shape, server, started, met } = run;
  assert.equal(get(started, 'runtime', 'mayYetAnnounce'), false, `${shape}: ${JSON.stringify(started)}`);
  run.benchPid = asNumber(get(started, 'pid'), 'the spawned bench has a pid');
  const lines = await waitForTheBenchToPrintWhatItOpened(server);
  assert.ok(
    lines.some((line) => /^other \d+$/.test(line)),
    `${shape}: the bench prints what it opened: ${JSON.stringify(lines)}`,
  );
  const { workers, other } = workersAndBystanderPrintedBy(lines);
  run.workers = workers;
  run.other = other;
  assert.equal(workers.length, 2, `${shape}: two workers: ${JSON.stringify(lines)}`);
  assert.ok(other > 0 && workers.every((pid) => pid > 0), `${shape}: every pid is a number`);
  await met.meet(...workers, other);
  assert.ok(
    await cameTrue(() => workers.every(alive) && alive(other), 5_000),
    `${shape}: all three are up before the stop`,
  );
}

/** The bench's printed lines, read until it has said what it opened or thirty seconds have gone. */
async function waitForTheBenchToPrintWhatItOpened(server: ServerProcess): Promise<string[]> {
  const printed = async (): Promise<string[]> =>
    asArray(
      get(
        parseTextContent(
          await server.request(
            'tools/call',
            { name: 'editor_output', arguments: {} },
            ENGINE_CALL_TIMEOUT_MS,
          ),
        ),
        'entries',
      ),
    ).map((entry) => text(get(entry, 'text')).trim());
  const deadline = Date.now() + 30_000;
  let lines = await printed();
  while (!lines.some((line) => /^other \d+$/.test(line)) && Date.now() < deadline) {
    await delay(250);
    lines = await printed();
  }
  return lines;
}

/** The worker pids, sorted, and the bystander pid the bench printed. */
function workersAndBystanderPrintedBy(lines: readonly string[]): { workers: number[]; other: number } {
  const workers: number[] = [];
  let other = 0;
  for (const line of lines) {
    const worker = /^worker (\d+)$/.exec(line);
    if (worker) workers.push(Number(worker[1]));
    const bystanding = /^other (\d+)$/.exec(line);
    if (bystanding) other = Number(bystanding[1]);
  }
  return { workers: workers.toSorted((a, b) => a - b), other };
}

/** A stop with andChildren ends both workers, names the bystander that is not an engine, and leaves no engine behind. */
async function assertAStopWithChildrenEndsTheWorkersAndNamesTheBystander(
  run: UnannouncedWorkersRun,
): Promise<void> {
  const { shape, engine, server, met, benchPid, workers, other } = run;
  // Read while everything lives, to say afterwards what each process named was.
  const table = await processTree();
  assert.ok(table !== undefined, `${shape}: the platform lists its processes`);
  const executableOf = (pid: number): string => readCommandLine(table.get(pid)?.command ?? '').executable;

  const stopped = parseTextContent(
    await server.request(
      'tools/call',
      { name: 'editor_run', arguments: { op: 'stop', andChildren: true } },
      ENGINE_CALL_TIMEOUT_MS,
    ),
  );
  assert.equal(get(stopped, 'endedPid'), benchPid, `${shape}: ${JSON.stringify(stopped)}`);
  assert.deepEqual(
    get(stopped, 'endedChildren'),
    workers,
    `${shape}: both workers are ended, announced or not: ${JSON.stringify(stopped)}`,
  );
  for (const worker of workers) {
    assert.match(
      text(get(stopped, 'identifiedBy', String(worker))),
      /run with --path .*, this project's engine on this project/,
      `${shape}: and what identified ${worker} is said: ${JSON.stringify(stopped)}`,
    );
  }
  // Named among what is left, rather than the whole of it: on Windows a console process
  // opened from a game brings a conhost of its own, which is a child of the run too.
  const left = asArray(get(stopped, 'childrenLeft')).map((pid) => asNumber(pid));
  assert.ok(
    left.includes(other),
    `${shape}: the process that is not an engine is left and named: ${JSON.stringify(stopped)}`,
  );
  assert.ok(
    workers.every((pid) => !left.includes(pid)),
    `${shape}: and no worker is: ${JSON.stringify(stopped)}`,
  );
  // Nor the run's own engine: under the console wrapper it sits under the handle, and it is
  // not something the game started. Read off the table taken before the stop, since by now
  // it is gone.
  const enginesLeft = left.filter((pid) => /godot/i.test(executableOf(pid)));
  assert.deepEqual(
    enginesLeft,
    [],
    `${shape}: no engine is left unaccounted for: ${JSON.stringify(left.map((pid) => [pid, executableOf(pid)]))}`,
  );
  assert.match(
    text(get(stopped, 'note')),
    /2 processes the game had started for itself were ended with it.*2 this project's engine run with --path on it, by their command line/,
  );
  assert.match(text(get(stopped, 'note')), /it had started (was|were) left, named under childrenLeft/);
  assert.ok(
    (await Promise.all(workers.map((pid) => met.gone(pid, 10_000)))).every(Boolean),
    `${shape}: and both worker processes are gone`,
  );
  // Under the console wrapper everything under it goes when it does, the bystander with the
  // rest, so whether it is still there is the platform's doing and not this stop's: what
  // the stop owes is that it was named and not signalled, which is held above.
  if (!/_console\.exe$/i.test(engine)) {
    assert.ok(alive(other), `${shape}: while the other child is still there`);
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
      socket.on('error', () => {});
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
