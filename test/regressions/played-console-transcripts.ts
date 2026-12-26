import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import type { Socket } from 'node:net';
import { join } from 'node:path';
import { CONSOLE_BOUNDARY, consoleBoundaryAt, reportAlreadyInTranscript } from '../../src/runtime-console.js';
import type { ChildProcess } from '../../src/spawn.js';
import { spawnHidden } from '../../src/spawn.js';
import { asArray, get, text } from '../support/json.js';
import { parseTextContent } from '../support/json-rpc.js';
import { frameJsonRpc } from '../support/regression/fake-language-server.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { FAKE_EDITOR_PID, withAPlayingEditor } from '../support/regression/playing-editor.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { delay } from '../support/regression/waiting.js';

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
      const where = parseTextContent(
        await server.request('tools/call', { name: 'editor_output', arguments: {} }, ENGINE_CALL_TIMEOUT_MS),
      );
      const transcript = text(get(where, 'transcript'));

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
