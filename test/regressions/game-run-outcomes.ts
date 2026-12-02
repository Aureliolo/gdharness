import assert from 'node:assert/strict';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { GameLog } from '../../src/game-log.js';
import type { GodotProcess } from '../../src/godot-process.js';
import { isSameDirectory } from '../../src/paths.js';
import { processTree, whyTheProcessTreeFailed } from '../../src/process-children.js';
import { currentRunner, runLine } from '../../src/runner.js';
import type { RuntimeEndpoint } from '../../src/runtime-client.js';
import {
  chooseRuntime,
  errorReportOf,
  RUNTIME_PROTOCOL,
  runtimesAnnounced,
} from '../../src/runtime-client.js';
import { runtimeVerdict } from '../../src/server/game-announce.js';
import { leftRunningNote } from '../../src/server/game-start.js';
import { enterASilentCrash } from '../../src/server/run-facts.js';
import { endedWithoutACode, noCodeWillCome } from '../../src/server/run-output.js';
import { PLAY_STARTS_WITHIN_MS, runIsUp } from '../../src/server/run-polling.js';
import { ourRunEnded } from '../../src/server/runtime-calls.js';
import { runtimeMismatch, SERVER_VERSION } from '../../src/server-version.js';
import {
  installAddons,
  installedEditorDigest,
  installedRuntimeDigest,
  shippedEditorDigest,
  shippedRuntimeDigest,
} from '../../src/setup.js';
import { theGamePicked } from '../../src/tool-definitions.js';
import { asArray, asNumber, get, text } from '../support/json.js';
import { parseTextContent, textOf } from '../support/json-rpc.js';
import { runnerPrefix } from '../support/regression/played-games.js';
import { standInEngine } from '../support/regression/playing-editor.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { withStdioServer } from '../support/regression/stdio-server.js';
import { delay } from '../support/regression/waiting.js';
import { ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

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
