import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { alive } from '../../src/alive.js';
import { runRecordPath } from '../../src/run-record.js';
import { portKeyHeaders } from '../support/bridge-key.js';
import { greeting } from '../support/greeting.js';
import { asNumber, get, text } from '../support/json.js';
import { isRecord, parseTextContent, textOf } from '../support/json-rpc.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { withAPlayingEditor } from '../support/regression/playing-editor.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { delay } from '../support/regression/waiting.js';
import { reservePort, ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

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

    const socket = new WebSocket(`ws://127.0.0.1:${port}/godot`, portKeyHeaders(port));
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
    const afterGone = await debugState();
    assert.match(
      afterGone,
      /The last run has already ended, so there is no debug session/,
      `a stack read on a run the editor says is over is refused as a run that is over: ${afterGone}`,
    );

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
    { env: { GDHARNESS_STOP_WAIT_MS: '2000' } },
  );
}

export async function testAStoppedRunIsStillTheOneAnswered(): Promise<void> {
  let playing = false;
  let answersThePlay = true;
  await withAPlayingEditor(
    ({ adapter, runtimeDir }) => {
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
      const started = await call('editor_run', {
        projectPath: project,
        op: 'start',
        headless: true,
        args: ['--stay'],
        runtimeWaitMs: 20_000,
      });
      assert.equal(get(started, 'through'), 'gdharness', JSON.stringify(started));
      const stopped = await call('editor_run', { op: 'stop', graceful: false });
      assert.equal(
        get(stopped, 'exitedBeforeStop'),
        false,
        `it was going until the stop: ${JSON.stringify(stopped)}`,
      );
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
