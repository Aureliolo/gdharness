import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { exitOf } from '../../src/alive.js';
import { heldRunSaid, KEPT_RUN_DIRECTORIES, sweepRunDirectories } from '../../src/run-directories.js';
import { spawnHidden, spawnSyncHidden } from '../../src/spawn.js';
import { asArray, get, text } from '../support/json.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { withStdioServer } from '../support/regression/stdio-server.js';
import { delay } from '../support/regression/waiting.js';
import { sweep } from '../support/sweep.js';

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
        assert.deepEqual(
          asArray(get(output, 'entries'))
            .filter((entry) => text(get(entry, 'text')) === 'once per frame')
            .map((entry) => get(entry, 'times')),
          [5],
          `repeated lines fold:\n${JSON.stringify(output, null, 2)}`,
        );

        const refused = await call('debug_state', { op: 'stack' });
        assert.match(
          refused,
          /already finished \(exit code 0\)/,
          'a finished run is not something the debugger can answer for',
        );
        assert.match(refused, /editor_output still reads what it printed/, refused);

        const status: unknown = JSON.parse(await call('editor_status', {}, ENGINE_CALL_TIMEOUT_MS));
        assert.equal(get(status, 'game', 'processActive'), false, JSON.stringify(status));

        assert.equal(get(output, 'endedBy'), null, `nothing ended it: ${JSON.stringify(output)}`);
        assert.match(
          text(get(output, 'note')),
          /quit on its own, cleanly: exit code 0/,
          `and the note says so: ${JSON.stringify(output)}`,
        );

        const named = text(get(started, 'transcript'));
        assert.equal(named, text(get(output, 'transcript')), JSON.stringify(started));
        assert.ok(
          readFileSync(named, 'utf8').includes('the answer is 42'),
          `and the file it named holds what the run printed: ${named}`,
        );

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

export async function testAFailedRunsLogsOutlastTheNextRun(): Promise<void> {
  const runs = mkdtempSync(join(tmpdir(), 'gdharness-kept-runs-'));
  try {
    const ended = spawnSyncHidden(process.execPath, ['-e', '0']).pid;
    assert.ok(ended > 0, `a process that has ended: ${String(ended)}`);
    const endedRuns = Array.from({ length: KEPT_RUN_DIRECTORIES + 2 }, (_, at) => `${1000 + at}-${ended}`);
    const live = `999-${String(process.pid)}`;
    for (const entry of [...endedRuns, live, 'stray']) {
      mkdirSync(join(runs, entry, 'engine-0'), { recursive: true });
      writeFileSync(join(runs, entry, 'engine-0', 'engine.log'), entry);
      writeFileSync(join(runs, entry, 'engine-0', 'spec'), entry);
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
    assert.deepEqual(
      readdirSync(runs).filter((entry) => existsSync(join(runs, entry, 'engine-0', 'spec'))),
      [live],
      'and without the request that started each engine',
    );

    // Windows refuses to remove a directory a process runs in.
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
