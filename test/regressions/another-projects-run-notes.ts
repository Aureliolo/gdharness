import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { runRecordPath } from '../../src/run-record.js';
import { asNumber, get } from '../support/json.js';
import { parseTextContent, textOf } from '../support/json-rpc.js';
import { MetProcesses } from '../support/met.js';
import { killTheTree } from '../support/regression/other-project-editor.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { delay, isAlive } from '../support/regression/waiting.js';
import { ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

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
