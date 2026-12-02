import assert from 'node:assert/strict';
import {
  closeSync,
  cpSync,
  existsSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { retireHelper } from '../../src/desktop.js';
import { startTimesOf } from '../../src/process-children.js';
import type { ChildProcess } from '../../src/spawn.js';
import { spawnHidden, spawnSyncHidden } from '../../src/spawn.js';
import {
  exitDateOf,
  followSuccessor,
  RESTARTED_WITHIN_MS,
  successorAmong,
  watchExit,
} from '../../src/successor.js';
import { asArray, asNumber, get, text } from '../support/json.js';
import { parseTextContent, textOf } from '../support/json-rpc.js';
import { MetProcesses } from '../support/met.js';
import { killTheTree } from '../support/regression/other-project-editor.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { cameTrue, lockIsHeld } from '../support/regression/stand-in-engines.js';
import { delay, isAlive } from '../support/regression/waiting.js';
import { ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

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
  let game: number;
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
    let writing: string;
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
