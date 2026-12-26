import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { alive } from '../../src/alive.js';
import { runRecordPath } from '../../src/run-record.js';
import { asNumber, asObject, get, text } from '../support/json.js';
import { parseTextContent } from '../support/json-rpc.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { withAPlayingEditor } from '../support/regression/playing-editor.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { delay } from '../support/regression/waiting.js';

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

      // Windows has no signal to send: killing a process there is TerminateProcess with exit code 1.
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

export async function testAForgottenGameIsStoppedAfterTheIdleMinutes(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('forgotten game regression skipped (Godot not found)');
    return;
  }
  await withAPlayingEditor(
    ({ adapter }) =>
      (tool) =>
        tool === 'playing_status'
          ? { ok: true, playing: false, scenePath: '', debugPort: adapter }
          : { ok: true },
    async ({ server, project }) => {
      const file = join(project, 'project.godot');
      writeFileSync(file, `${readFileSync(file, 'utf8')}\n[gdharness]\n\ngame/idle_stop_minutes=0.05\n`);
      const call = async (name: string, args: Record<string, unknown>): Promise<unknown> =>
        parseTextContent(
          await server.request('tools/call', { name, arguments: args }, ENGINE_CALL_TIMEOUT_MS),
        );
      const started = await call('editor_run', {
        projectPath: project,
        op: 'start',
        headless: true,
        args: ['--stay'],
        runtimeWaitMs: 20_000,
      });
      assert.equal(get(started, 'through'), 'gdharness', JSON.stringify(started));
      const pid = asNumber(get(started, 'pid'));

      for (let called = 0; called < 8; called += 1) {
        await delay(1000);
        const read = await call('editor_output', {});
        assert.equal(get(read, 'running'), true, `a game in use is not stopped: ${JSON.stringify(read)}`);
      }
      assert.equal(alive(pid), true, 'the game was going while it was called');

      for (let waited = 0; waited < 30_000 && alive(pid); waited += 500) {
        await delay(500);
      }
      assert.equal(alive(pid), false, 'a game nobody called is stopped');
      const notice =
        'This game was stopped after 0.05 minutes with no editor_*, runtime_* or debug_* call, as gdharness/game/idle_stop_minutes says. editor_run start plays it again.';
      const status = await call('editor_status', {});
      assert.equal(get(status, 'game', 'run', 'stoppedUnused'), notice, JSON.stringify(status));
      const read = await call('editor_output', {});
      assert.equal(get(read, 'running'), false, JSON.stringify(read));
      assert.ok(text(get(read, 'note')).includes(notice), JSON.stringify(read));
    },
    { realAddon: true, engine },
  );
}
