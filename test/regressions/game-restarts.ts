import assert from 'node:assert/strict';
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';

import { retireHelper } from '../../src/desktop-process.js';
import { spawnHidden, spawnSyncHidden } from '../../src/spawn.js';
import { asArray, asNumber, get, text } from '../support/json.js';
import { parseTextContent, textOf } from '../support/json-rpc.js';
import { MetProcesses } from '../support/met.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { cameTrue, lockIsHeld } from '../support/regression/stand-in-engines.js';
import { delay } from '../support/regression/waiting.js';
import { ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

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

interface RestartRun {
  readonly godotPath: string;
  readonly project: string;
  readonly runtime: string;
  readonly env: Record<string, string>;
  readonly first: ServerProcess;
  second: ServerProcess | null;
  readonly met: MetProcesses;
  readonly mark: string;
  readonly decoyProject: string;
}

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

async function outputOfTheRestartingGame(server: ServerProcess): Promise<{ answer: unknown; said: string }> {
  const read = await server.request('tools/call', { name: 'editor_output', arguments: {} });
  return { answer: parseTextContent(read), said: textOf(read) ?? '' };
}

async function runADecoyBesideTheRestartingGame({
  godotPath,
  decoyProject,
  first,
  met,
}: RestartRun): Promise<void> {
  const meet = (pid: number): Promise<void> => met.meet(pid);
  await first.initialize('regression-test');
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

async function assertARunFollowsTheGamesRestartIntoItsSuccessor(
  run: RestartRun,
): Promise<{ first: number; successor: number }> {
  const { godotPath, project, first } = run;
  const output = outputOfTheRestartingGame;
  const one = await startTheGameThatRestartsItself(run, first);
  const going = await output(first);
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

async function assertAnEndOfTheSuccessorsOwnIsTheRunsEnd(
  run: RestartRun,
  second: ServerProcess,
): Promise<void> {
  const { project, met } = run;
  const output = outputOfTheRestartingGame;
  const runs = (pid: number): Promise<boolean | 'unsaid'> => met.runs(pid);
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

async function assertAStopFollowsAGameThatRestartsAsItCloses(
  run: RestartRun,
  second: ServerProcess,
): Promise<void> {
  const { project, mark, met } = run;
  const meet = (pid: number): Promise<void> => met.meet(pid);
  const runs = (pid: number): Promise<boolean | 'unsaid'> => met.runs(pid);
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

async function assertAStopLeavesNothingOfARunWhoseSignalRestartsIt(
  run: RestartRun,
  second: ServerProcess,
): Promise<void> {
  const { project, mark, met } = run;
  const meet = (pid: number): Promise<void> => met.meet(pid);
  const runs = (pid: number): Promise<boolean | 'unsaid'> => met.runs(pid);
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

async function assertAWorkerStartedAtTheEndIsNotFollowed(
  run: RestartRun,
  second: ServerProcess,
): Promise<void> {
  const { project, met } = run;
  const output = outputOfTheRestartingGame;
  const meet = (pid: number): Promise<void> => met.meet(pid);
  const runs = (pid: number): Promise<boolean | 'unsaid'> => met.runs(pid);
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
