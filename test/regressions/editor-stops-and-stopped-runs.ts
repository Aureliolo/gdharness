import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import type { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { alive } from '../../src/alive.js';
import { runRecordPath } from '../../src/run-record.js';
import { CONSOLE_BOUNDARY, consoleBoundaryAt, reportAlreadyInTranscript } from '../../src/runtime-client.js';
import type { ChildProcess } from '../../src/spawn.js';
import { spawnHidden } from '../../src/spawn.js';
import { greeting } from '../support/greeting.js';
import { asArray, asNumber, asObject, get, text } from '../support/json.js';
import { isRecord, parseTextContent, textOf } from '../support/json-rpc.js';
import { frameJsonRpc } from '../support/regression/fake-language-server.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { FAKE_EDITOR_PID, withAPlayingEditor } from '../support/regression/playing-editor.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { delay } from '../support/regression/waiting.js';
import { reservePort, ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

/**
 * An editor that clears its breakpoints when a session opens is said so, and one that keeps them is
 * not. Godot's adapter clears them on `initialize` unless `sync_breakpoints` is on, which the addon
 * sets and its greeting reports. Two greetings on one server, each from a fresh socket.
 */
export async function testAnEditorThatClearsBreakpointsIsSaidSo(): Promise<void> {
  const project = mkdtempSync(join(tmpdir(), 'gdharness-sync-'));
  const port = await reservePort();
  const server = new ServerProcess({ env: { GDHARNESS_BRIDGE_PORT: String(port) } });
  const editor: { socket: WebSocket | null } = { socket: null };
  try {
    writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
    await server.initialize('regression-test');
    const status = async (): Promise<unknown> =>
      parseTextContent(await server.request('tools/call', { name: 'editor_status', arguments: {} }));
    // Each greeting waits for the last editor to be gone from the server's point of view before
    // the next dials in, and then for a greeting that is its own: the bridge takes a moment to
    // notice a socket closing, and a status read in that moment answers about the editor before.
    let greetedAt = '';
    const greet = async (saying: Record<string, unknown>): Promise<unknown> => {
      if (editor.socket !== null) {
        editor.socket.close();
        let gone = false;
        for (let waited = 0; waited < 10_000 && !gone; waited += 100) {
          await delay(100);
          gone = get(await status(), 'editor', 'connected') === false;
        }
        assert.ok(gone, 'the previous fixture editor should have been seen leaving');
      }
      const socket = new WebSocket(`ws://127.0.0.1:${port}/godot`);
      editor.socket = socket;
      await new Promise<void>((settle, reject) => {
        socket.once('open', () => {
          settle();
        });
        socket.once('error', reject);
      });
      socket.on('message', (raw: Buffer) => {
        const message: unknown = JSON.parse(String(raw));
        if (isRecord(message) && message['type'] === 'tool_invoke') {
          socket.send(
            JSON.stringify({ type: 'tool_result', id: message['id'], success: true, result: { ok: true } }),
          );
        }
      });
      socket.send(JSON.stringify(greeting(project, saying)));
      let seen: unknown = null;
      for (let waited = 0; waited < 10_000; waited += 100) {
        await delay(100);
        seen = await status();
        if (
          get(seen, 'editor', 'connected') === true &&
          text(get(seen, 'editor', 'connectedAt')) !== greetedAt
        ) {
          break;
        }
      }
      assert.equal(get(seen, 'editor', 'connected'), true, 'the fixture editor should be greeted');
      greetedAt = text(get(seen, 'editor', 'connectedAt'));
      return seen;
    };

    const clearing = await greet({ syncs_breakpoints: false });
    assert.equal(get(clearing, 'editor', 'syncsBreakpoints'), false, JSON.stringify(clearing));
    assert.match(
      text(get(clearing, 'editor', 'breakpointsAtRisk')),
      /clears every breakpoint .*sync_breakpoints is off.*editor_launch restart/s,
      `an editor with syncing off is said to clear breakpoints, with the restart as the remedy: ${JSON.stringify(clearing)}`,
    );

    const keeping = await greet({ syncs_breakpoints: true });
    assert.equal(get(keeping, 'editor', 'syncsBreakpoints'), true, JSON.stringify(keeping));
    // Its window is the editor's word too, passed on either way.
    assert.equal(get(keeping, 'editor', 'hidden'), true, JSON.stringify(keeping));
    const windowed = await greet({ hidden: false });
    assert.equal(get(windowed, 'editor', 'hidden'), false, JSON.stringify(windowed));
    assert.equal(
      get(keeping, 'editor', 'breakpointsAtRisk'),
      undefined,
      `an editor that keeps its breakpoints has nothing said about them: ${JSON.stringify(keeping)}`,
    );
  } finally {
    editor.socket?.terminate();
    await server.stop();
    sweep(project);
  }
}

/**
 * A game the editor has stopped playing stops being reported as active. A played run has no handle
 * or pid here, so only the editor can say it is up. The editor here is a socket, since a real one
 * can only be asked to stop playing by stopping.
 */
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

    const socket = new WebSocket(`ws://127.0.0.1:${port}/godot`);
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

    // The positive: while the editor says it is playing, the run is picked up and reported active.
    // Without this the assertion below is satisfied by a server that never noticed a run at all.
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
    // Whether it is held cannot be told: no session has been told of a stop and the game announced
    // no runtime to ask. That is the honest answer about a game that is up, and the positive for
    // the assertion below, which wants this note gone once the game is not.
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

    // The game quits. Nothing else changes: the record is still there and still names the run.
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
    // A run that is over is held nowhere, in the same answer.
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
    // The debug tools say the same, rather than reporting the adapter of a game that has gone as
    // one that did not answer about a game the editor is playing.
    const afterGone = await debugState();
    assert.match(
      afterGone,
      /The last run has already ended, so there is no debug session/,
      `a stack read on a run the editor says is over is refused as a run that is over: ${afterGone}`,
    );

    // editor_output and editor_run wait read a record no process number could contradict. A game the
    // editor plays with no announced runtime is the editor's to report on.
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
    // Said as the editor's run it is. This server started it moments ago, and the note once told
    // callers such a run had outlived the server that started it.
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

    // The editor plays again and the game goes again, and this time the stop is the first call
    // after it went: nothing has read the run, so the stop has only the editor's word to go on,
    // so it must not claim it ended a game that ended itself.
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

/**
 * A stop is a stop only when the editor took it.
 *
 * A game with no announced process was judged gone by waiting on an empty list, which is true at
 * once. So an untaken stop, or one the editor took and played through, answered `stopped: true`.
 */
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
      // Past the stop's own wait, which the lingering stop sits out.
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

      // Taken, and the editor goes on playing: not stopped, since the game has not stopped.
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
    // A short stop wait, which the lingering stop sits out whole, and which its note states.
    { env: { GDHARNESS_STOP_WAIT_MS: '2000' } },
  );
}

/**
 * A run this server stopped is still the run it answers about. Dropping it would fall through to
 * the notes on disk, shared by every project, so another project's note is written to reproduce it.
 * A scene played afterwards becomes the current run. A play never reported as playing is over once stopped.
 */
export async function testAStoppedRunIsStillTheOneAnswered(): Promise<void> {
  let playing = false;
  let answersThePlay = true;
  await withAPlayingEditor(
    ({ adapter, runtimeDir }) => {
      // Another project's run, recorded and alive: this process, so the note is one a server would
      // take seriously rather than sweep as over.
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
      // A refusal is plain text, kept as the answer so an assertion reading a field shows it.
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

      // A scene played in the editor since, by anybody, straight after a stop: that is the run now.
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

      // An editor that never reported the play as playing, stopped inside the grace a play is given
      // to start in.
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

/**
 * A spawned run this server stopped gives way to a scene the editor plays afterwards.
 *
 * A spawned run that finished on its own stays the answer, since its output is awaited. A real
 * engine, because the run has to be going until the stop ends it.
 */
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
      // Arguments of its own, which is what has this server start it rather than the editor.
      const started = await call('editor_run', {
        projectPath: project,
        op: 'start',
        headless: true,
        args: ['--stay'],
        runtimeWaitMs: 20_000,
      });
      assert.equal(get(started, 'through'), 'gdharness', JSON.stringify(started));
      // Ended by its process, since the signal is what this case reads back. A close would end it
      // with a code of its own.
      const stopped = await call('editor_run', { op: 'stop', graceful: false });
      assert.equal(
        get(stopped, 'exitedBeforeStop'),
        false,
        `it was going until the stop: ${JSON.stringify(stopped)}`,
      );
      // Gone by the time the stop answers: a process still there holds its project directory.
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

/**
 * A run ended by a signal has no exit code, and says which signal instead.
 *
 * A null code was written as -1, which a crash or `exit(-1)` also leaves on Windows. Both endings
 * are read from the run note too, which the next server reads after a reconnect.
 */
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
      // Killed rather than closed, since the kill is what has no code.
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

      // Ended from outside, which a stop's clearing of the note does not reach. Windows has no
      // signal to send: killing a process there is TerminateProcess with exit code 1.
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

/**
 * A game out of sight that nobody calls is stopped once the project's idle minutes pass, and one that
 * is called in between is not. A real engine, headless, with the setting at three seconds.
 */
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

      // Called every second for more than twice the idle minutes, and the server has looked since.
      for (let called = 0; called < 8; called += 1) {
        await delay(1000);
        const read = await call('editor_output', {});
        assert.equal(get(read, 'running'), true, `a game in use is not stopped: ${JSON.stringify(read)}`);
      }
      assert.equal(alive(pid), true, 'the game was going while it was called');

      // Left alone, the next look finds it forgotten.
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

/**
 * A played game's console comes out in the order the game made it, and reaches the transcript
 * without anybody asking. The scripted adapter relays stdout late, as the editor's debugger does, and
 * the last error has no print after it.
 */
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
      // Asked once for where the transcript is, a second before the error with no print after it.
      const where = parseTextContent(
        await server.request('tools/call', { name: 'editor_output', arguments: {} }, ENGINE_CALL_TIMEOUT_MS),
      );
      const transcript = text(get(where, 'transcript'));

      // Read straight from the file, with nothing asking the server, which is how a watcher reads it.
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

/**
 * Where a picked-up run reads its report from: on from what the previous server already copied into
 * the transcript, so nothing is written twice or missed. Every transcript shape: past the boundary,
 * short of it, an addon writing errors alone, and an end that does not match.
 */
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
