import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ChildProcess } from '../../src/spawn.js';
import { spawnHidden } from '../../src/spawn.js';
import { asArray, asNumber, get, text } from '../support/json.js';
import { parseTextContent } from '../support/json-rpc.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { FAKE_EDITOR_PID, withAPlayingEditor } from '../support/regression/playing-editor.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { delay } from '../support/regression/waiting.js';

export async function testAPlayedGamesReportsReachTheOutput(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('played game reports regression skipped (Godot not found)');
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
    async ({ server, project, start }) => {
      writeFileSync(
        join(project, 'main.gd'),
        'extends Node\n\n\nfunc _ready() -> void:\n' +
          '\tpush_error("dial: 7.5 is past the last mark")\n' +
          '\tpush_warning("the ladder has five rungs")\n\n\n' +
          'func refuse(value: float) -> void:\n' +
          '\tpush_error("refused %s at runtime" % value)\n',
      );
      writeFileSync(
        join(project, 'main.tscn'),
        '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n' +
          '[node name="Main" type="Node"]\nscript = ExtResource("1")\n',
      );
      const started = await start(20_000);
      assert.equal(get(started.answer, 'through'), 'editor', JSON.stringify(started.answer));
      assert.equal(get(started.answer, 'runtime', 'listening'), true, JSON.stringify(started.answer));

      const output = async (args: Record<string, unknown>): Promise<unknown> =>
        parseTextContent(
          await server.request(
            'tools/call',
            { name: 'editor_output', arguments: args },
            ENGINE_CALL_TIMEOUT_MS,
          ),
        );
      const lines = (answer: unknown): string[] =>
        asArray(get(answer, 'entries')).map(
          (entry) => `${text(get(entry, 'severity'))}: ${text(get(entry, 'text'))}`,
        );
      const deadline = Date.now() + 10_000;
      let first = await output({});
      while (
        (asNumber(get(first, 'errors')) === 0 || asNumber(get(first, 'warnings')) === 0) &&
        Date.now() < deadline
      ) {
        await delay(200);
        first = await output({});
      }
      assert.equal(
        get(first, 'clean'),
        false,
        `a run that reported an error is not clean: ${JSON.stringify(first)}`,
      );
      assert.equal(get(first, 'errors'), 1, JSON.stringify(lines(first)));
      assert.equal(get(first, 'warnings'), 1, JSON.stringify(lines(first)));
      assert.ok(
        lines(first).includes('error: dial: 7.5 is past the last mark'),
        `the push_error is an error entry: ${JSON.stringify(lines(first))}`,
      );
      assert.ok(
        lines(first).includes('warning: the ladder has five rungs'),
        `and the push_warning a warning entry: ${JSON.stringify(lines(first))}`,
      );
      const errorEntry = asArray(get(first, 'entries')).find(
        (entry) => text(get(entry, 'text')) === 'dial: 7.5 is past the last mark',
      );
      assert.match(
        asArray(get(errorEntry, 'detail')).map(text).join('\n'),
        /at: push_error/,
        `with where it was raised under it: ${JSON.stringify(errorEntry)}`,
      );
      const transcript = text(get(first, 'transcript'));
      assert.match(
        readFileSync(transcript, 'utf8'),
        /^ERROR: dial: 7\.5 is past the last mark$/m,
        "and the transcript carries the report in the engine's own line",
      );

      const refused = parseTextContent(
        await server.request(
          'tools/call',
          {
            name: 'runtime_invoke',
            arguments: { op: 'call', nodePath: '/root/Main', method: 'refuse', args: [7.5] },
          },
          ENGINE_CALL_TIMEOUT_MS,
        ),
      );
      assert.ok(refused !== null, 'the call reaches the game');
      const since = await output({ severity: 'error', sinceLastCall: true });
      assert.deepEqual(
        lines(since),
        ['error: refused 7.5 at runtime'],
        `only the new error, at error severity: ${JSON.stringify(lines(since))}`,
      );
      assert.equal(get(since, 'errors'), 2, JSON.stringify(since));
      assert.equal(get(since, 'clean'), false, JSON.stringify(since));
      const again = await output({ severity: 'error', sinceLastCall: true });
      assert.deepEqual(lines(again), [], `and nothing is reported twice: ${JSON.stringify(lines(again))}`);

      await server.request(
        'tools/call',
        { name: 'editor_run', arguments: { op: 'stop' } },
        ENGINE_CALL_TIMEOUT_MS,
      );
    },
    { realAddon: true, engine, held },
  );
}
