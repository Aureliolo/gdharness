import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { alive } from '../../src/alive.js';
import { runRecordPath } from '../../src/run-record.js';
import { spawnHidden } from '../../src/spawn.js';
import { asArray, asNumber, asObject, get, text } from '../support/json.js';
import { parseTextContent } from '../support/json-rpc.js';
import { MetProcesses } from '../support/met.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { standInEngine } from '../support/regression/playing-editor.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { withStdioServer } from '../support/regression/stdio-server.js';
import { delay } from '../support/regression/waiting.js';
import { ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

export async function testAForeignRunSurvivesAStart(): Promise<void> {
  const theirs = await benchThroughAStart('theirs');
  assert.doesNotMatch(
    theirs.answer,
    /endedPreviousRun/,
    `a start of this server's own project ends no run of anybody else's: ${theirs.answer}`,
  );
  assert.ok(
    theirs.keptPrinting,
    `a bench recorded against another project should still be printing (exit code ${String(theirs.exitCode)}, stderr: ${theirs.said || 'nothing'})`,
  );
  assert.equal(theirs.exitCode, null, 'and should not have been signalled');

  const ours = await benchThroughAStart('mine');
  assert.match(ours.answer, /endedPreviousRun/, `a start does end this server's own run: ${ours.answer}`);
  assert.equal(ours.keptPrinting, false, 'and the bench standing in for it stops printing');
}

async function benchThroughAStart(
  owner: 'mine' | 'theirs',
): Promise<{ answer: string; keptPrinting: boolean; exitCode: number | null; said: string }> {
  const runtimeDir = mkdtempSync(join(tmpdir(), 'gdharness-foreign-runtime-'));
  const mine = join(runtimeDir, 'mine');
  const ticks = join(runtimeDir, 'bench.log');
  mkdirSync(join(runtimeDir, 'runs'), { recursive: true });
  mkdirSync(mine, { recursive: true });
  mkdirSync(join(runtimeDir, 'theirs'), { recursive: true });
  writeFileSync(
    join(mine, 'project.godot'),
    '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Mine"\n' +
      'run/main_scene="res://main.tscn"\n',
  );
  writeFileSync(join(mine, 'main.gd'), 'extends Node\n');
  writeFileSync(
    join(mine, 'main.tscn'),
    '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n' +
      '[node name="Main" type="Node"]\nscript = ExtResource("1")\n',
  );

  const recorded = join(runtimeDir, owner);
  const benchErrors = join(runtimeDir, 'bench.err');
  const bench = spawnHidden(
    process.execPath,
    [
      '--eval',
      "const {appendFileSync}=require('node:fs');" +
        `setInterval(() => { try { appendFileSync(${JSON.stringify(ticks)}, 'tick\\n'); } catch {} }, 25);`,
      recorded,
    ],
    { stdio: ['ignore', 'ignore', openSync(benchErrors, 'w')] },
  );
  const benchPid = bench.pid;
  assert.ok(benchPid !== undefined, 'the fixture needs a live process to stand in for the bench');
  const startedAt = Date.now();

  try {
    writeFileSync(
      runRecordPath(recorded, runtimeDir),
      JSON.stringify({
        pid: benchPid,
        command: process.execPath,
        transcript: join(runtimeDir, 'recorded-run.log'),
        startedAt,
        startedBy: startedAt,
        projectPath: recorded,
        arguments: ['--headless', '--path', recorded],
      }),
      'utf8',
    );

    let lastSize = 0;
    const printed = (): number => {
      try {
        lastSize = statSync(ticks).size;
      } catch {
        // Not written yet.
      }
      return lastSize;
    };
    for (let waited = 0; printed() === 0 && waited < 2000; waited += 25) await delay(25);
    assert.ok(printed() > 0, 'the bench should be printing before anything is asked of the server');

    let answer = '';
    await withStdioServer(
      async (call) => {
        answer = await call('editor_run', { op: 'start', projectPath: mine, headless: true });
      },
      { GDHARNESS_RUNTIME_DIR: runtimeDir, GDHARNESS_PROJECT: mine, GODOT_PATH: standInEngine() },
    );

    const afterwards = printed();
    for (let waited = 0; printed() <= afterwards && waited < 3000; waited += 25) await delay(25);
    const keptPrinting = printed() > afterwards;
    return {
      answer,
      keptPrinting,
      exitCode: bench.exitCode,
      said: existsSync(benchErrors) ? readFileSync(benchErrors, 'utf8') : '',
    };
  } finally {
    bench.kill('SIGKILL');
    sweep(runtimeDir);
  }
}

export async function testARunOutlivesItsServer(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('run-outlives-server regression skipped (Godot not found)');
    return;
  }

  const runtimeDir = mkdtempSync(join(tmpdir(), 'gdharness-outlives-runtime-'));
  const projectDir = mkdtempSync(join(tmpdir(), 'gdharness-outlives-'));
  const env = {
    GODOT_PATH: godotPath,
    GDHARNESS_RUNTIME_DIR: runtimeDir,
    GDHARNESS_PROJECT: projectDir,
  };
  let gamePid: number | null = null;
  const met = new MetProcesses();
  try {
    writeFileSync(
      join(projectDir, 'project.godot'),
      '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Outlives"\nrun/main_scene="res://main.tscn"\n',
    );
    writeFileSync(
      join(projectDir, 'main.gd'),
      'extends Node\n\nvar rows := 0\n\n\nfunc _process(_delta: float) -> void:\n\trows += 1\n\tif rows % 30 == 0:\n\t\tprint("row %d" % [rows / 30])\n',
    );
    writeFileSync(
      join(projectDir, 'main.tscn'),
      '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n[node name="Main" type="Node"]\nscript = ExtResource("1")\n',
    );

    const first = new ServerProcess({ env });
    try {
      await first.initialize('regression-test');
      const started: unknown = parseTextContent(
        await first.request(
          'tools/call',
          {
            name: 'editor_run',
            arguments: { projectPath: projectDir, op: 'start', headless: true },
          },
          ENGINE_CALL_TIMEOUT_MS,
        ),
      );
      assert.equal(get(started, 'started'), true, JSON.stringify(started));
      gamePid = asNumber(get(started, 'pid'), 'the run needs a process of its own');
      await met.meet(gamePid);
      assert.ok(gamePid > 0, `the run needs a process: ${JSON.stringify(started)}`);
    } finally {
      // Ending stdin is the only portable graceful stop: a Windows SIGTERM runs no handlers.
      first.child.stdin?.end();
    }
    await new Promise<void>((gone) => {
      if (first.exited) {
        gone();
        return;
      }
      first.child.once('exit', () => {
        gone();
      });
      setTimeout(() => {
        first.child.kill();
        gone();
      }, 15_000);
    });
    await delay(1500);

    assert.ok(
      alive(gamePid),
      'the game is the operating system’s, not the server’s: killing the server must not take it',
    );

    await withStdioServer(async (call) => {
      let output: unknown = null;
      for (let attempt = 0; attempt < 50; attempt += 1) {
        await delay(200);
        const answered = await call('editor_output', { limit: 200 }, ENGINE_CALL_TIMEOUT_MS);
        assert.doesNotMatch(
          answered,
          /No game is running/,
          'the run the previous server started is the run this one answers about',
        );
        output = JSON.parse(answered);
        if (asArray(get(output, 'entries')).length > 0) {
          break;
        }
      }

      assert.equal(get(output, 'running'), true, JSON.stringify(output));
      assert.ok(
        !Object.hasOwn(asObject(output, 'the output read'), 'cpuSeconds'),
        `a read that did not ask for processor time does not go and get it: ${JSON.stringify(output)}`,
      );
      const printed = asArray(get(output, 'entries')).map((entry) => text(get(entry, 'text')));
      assert.ok(
        printed.some((line) => /row \d+/.test(line)),
        `what it printed while no server was reading is there too:\n${JSON.stringify(output, null, 2)}`,
      );

      const stopped: unknown = JSON.parse(await call('editor_run', { op: 'stop' }, ENGINE_CALL_TIMEOUT_MS));
      assert.equal(get(stopped, 'stopped'), true, JSON.stringify(stopped));
      assert.equal(
        get(stopped, 'exitedBeforeStop'),
        false,
        `a run that was going when the stop came is said to have been ended by it: ${JSON.stringify(stopped)}`,
      );
    }, env);

    await delay(1000);
    assert.equal(await met.runs(gamePid), false, 'and a run with no handle is still one that stop can end');
    gamePid = null;
  } finally {
    await met.end();
    sweep(projectDir, runtimeDir);
  }
}

export async function testARunOfAnotherProjectOutlivesItsServer(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('run-of-another-project regression skipped (Godot not found)');
    return;
  }
  const runtimeDir = mkdtempSync(join(tmpdir(), 'gdharness-beside-runtime-'));
  const serves = mkdtempSync(join(tmpdir(), 'gdharness-beside-serves-'));
  const beside = mkdtempSync(join(tmpdir(), 'gdharness-beside-run-'));
  const elsewhere = mkdtempSync(join(tmpdir(), 'gdharness-beside-elsewhere-'));
  const godot =
    '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Beside"\nrun/main_scene="res://main.tscn"\n';
  for (const directory of [serves, beside, elsewhere]) {
    writeFileSync(join(directory, 'project.godot'), godot);
  }
  writeFileSync(
    join(beside, 'main.gd'),
    'extends Node\n\nvar rows := 0\n\n\nfunc _process(_delta: float) -> void:\n\trows += 1\n\tif rows % 30 == 0:\n\t\tprint("row %d" % [rows / 30])\n',
  );
  writeFileSync(
    join(beside, 'main.tscn'),
    '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n[node name="Main" type="Node"]\nscript = ExtResource("1")\n',
  );
  const env = { GODOT_PATH: godotPath, GDHARNESS_RUNTIME_DIR: runtimeDir, GDHARNESS_PROJECT: serves };
  let gamePid: number | null = null;
  const met = new MetProcesses();
  try {
    const first = new ServerProcess({ env });
    try {
      await first.initialize('regression-test');
      const started: unknown = parseTextContent(
        await first.request(
          'tools/call',
          { name: 'editor_run', arguments: { projectPath: beside, op: 'start', headless: true } },
          ENGINE_CALL_TIMEOUT_MS,
        ),
      );
      assert.equal(get(started, 'started'), true, JSON.stringify(started));
      gamePid = asNumber(get(started, 'pid'), 'the run needs a process of its own');
      await met.meet(gamePid);
    } finally {
      first.child.stdin?.end();
    }
    await new Promise<void>((gone) => {
      if (first.exited) {
        gone();
        return;
      }
      first.child.once('exit', () => {
        gone();
      });
      setTimeout(() => {
        first.child.kill();
        gone();
      }, 15_000);
    });
    assert.ok(alive(gamePid), 'the run outlives the server that started it');

    await withStdioServer(
      async (call) => {
        const answered = await call('editor_output', { limit: 50 }, ENGINE_CALL_TIMEOUT_MS);
        assert.match(
          answered,
          /not this server's to answer for or to end/,
          `a third project's server: ${answered}`,
        );
      },
      { ...env, GDHARNESS_PROJECT: elsewhere },
    );

    await withStdioServer(async (call) => {
      const answered = await call('editor_output', { limit: 50 }, ENGINE_CALL_TIMEOUT_MS);
      assert.doesNotMatch(answered, /not this server's/, `the successor answers for its run: ${answered}`);
      const output: unknown = JSON.parse(answered);
      assert.equal(get(output, 'running'), true, answered);
      assert.equal(get(output, 'pid'), gamePid, answered);

      const stopped: unknown = JSON.parse(await call('editor_run', { op: 'stop' }, ENGINE_CALL_TIMEOUT_MS));
      assert.equal(get(stopped, 'stopped'), true, `and ends it: ${JSON.stringify(stopped)}`);
    }, env);

    await delay(1000);
    assert.equal(await met.runs(gamePid), false, 'the stop ended the game');
    gamePid = null;
  } finally {
    await met.end();
    sweep(serves, beside, elsewhere, runtimeDir);
  }
}
