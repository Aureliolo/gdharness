import assert from 'node:assert/strict';
import {
  closeSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { WebSocket } from 'ws';
import { alive } from '../../src/alive.js';
import { startTimesOf } from '../../src/process-children.js';
import type { RunRecord } from '../../src/run-record.js';
import {
  amendRunRecord,
  clearRunRecord,
  openTranscript,
  profileMarkPath,
  profilePath,
  readRunRecord,
  recordRunEnded,
  runRecordPath,
  sweepTranscripts,
  writeEditorRunNote,
  writeRunRecord,
} from '../../src/run-record.js';
import { RUNTIME_PROTOCOL } from '../../src/runtime-client.js';
import { SERVER_VERSION } from '../../src/server-version.js';
import { shippedRuntimeDigest } from '../../src/setup.js';
import type { ChildProcess, SpawnSyncReturns } from '../../src/spawn.js';
import { spawnHidden, spawnSyncHidden } from '../../src/spawn.js';
import { greeting } from '../support/greeting.js';
import { HIDDEN_SPAWN_PRELUDE } from '../support/hidden-spawn.js';
import { asArray, asNumber, get, text } from '../support/json.js';
import { isRecord, parseTextContent, textOf } from '../support/json-rpc.js';
import { MetProcesses } from '../support/met.js';
import {
  type FramedPeerHandler,
  frameJsonRpc,
  portOf,
  withFramedPeer,
} from '../support/regression/fake-language-server.js';
import { jsonOf } from '../support/regression/other-project-editor.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { FAKE_EDITOR_PID, withAPlayingEditor } from '../support/regression/playing-editor.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { cameTrue } from '../support/regression/stand-in-engines.js';
import { withStdioServer } from '../support/regression/stdio-server.js';
import { delay, isAlive } from '../support/regression/waiting.js';
import { listenOnAReservedPort, reservePort, ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

/**
 * A stop asked to end what the game started ends the children that are games of the project, and
 * only those.
 *
 * A bench fans out to workers with OS.create_process, and a stop ended the bench and left the
 * workers grinding, as its note said. The session that hit it ended them by pid from a process
 * listing on the scene name, by hand, every time. Being under the run's process is the property a
 * stranger's bench cannot have, and being a game of the project, announced as one or the
 * project's engine run on it, is what says a child is a game at all: both are required before a
 * number is signalled, so a child that is neither is left and named. The listing is taken before
 * the run is ended, since ending it reparents the children on POSIX and the question has no
 * answer afterwards.
 *
 * The bench is a process of this fixture's that starts two children of its own, one announced as a
 * game and one not, and the editor stage ties the run to it. The positive is the other child still
 * there after the stop: a stop that ended every child would pass the first assertion as well. The
 * announced one goes as the run is ended, before the stop's own signal, and is named as ended all
 * the same.
 */
export async function testAStopCanEndWhatTheGameStarted(): Promise<void> {
  const held: { bench: ChildProcess | null } = { bench: null };
  let worker = 0;
  let other = 0;
  const met = new MetProcesses();
  let announceWorker = (): void => {
    throw new Error('the play should have set up the worker before the body announces it');
  };
  try {
    await withAPlayingEditor(
      ({ adapter, project, runtimeDir }) =>
        async (tool) => {
          if (tool === 'play_scene') {
            const benchPid = await startABenchWithTwoChildren(met, held, (pids) => {
              worker = pids.worker;
              other = pids.other;
            });
            const announce = (pid: number): void => {
              announcePlayedRun(runtimeDir, project, pid);
            };
            // The bench first, inside the wait, so the run is tied to it. The worker from the body
            // once the start has answered, so it cannot be announced before the wait begins.
            setTimeout(() => {
              announce(benchPid);
            }, 100);
            announceWorker = () => {
              announce(worker);
            };
            return { ok: true, playing: true, scenePath: 'res://main.tscn', debugPort: adapter };
          }
          if (tool === 'playing_status') {
            return { ok: true, playing: true, scenePath: 'res://main.tscn', debugPort: adapter };
          }
          if (tool === 'stop_playing') {
            // The worker goes as the run is ended, before the stop's own signal reaches it, as a
            // worker sharing its parent's job on Windows does, or one that exits as its slice
            // ends. Listed while the bench lived and gone when signalled, it is still one the
            // caller asked to be ended and is, so it is named as ended rather than dropped. The
            // bench itself is left to the fixture's end: on Windows a Node child dies with its
            // parent, and the other child has to be there afterwards to be reported as left.
            // Only once there is a worker: the start ends what this editor claims to be playing
            // before it plays, and a signal to pid 0 is a signal to this process's own group.
            if (worker > 0) {
              await endTheWorkerWithTheStop(met, worker);
            }
            return { ok: true };
          }
          return { ok: true };
        },
      async ({ server, runtimeDir, start }) => {
        const started = await start(3_000);
        const benchPid = held.bench?.pid;
        assert.ok(typeof benchPid === 'number', 'the play should have started the bench');
        assert.equal(get(started.answer, 'runtime', 'pid'), benchPid, JSON.stringify(started.answer));
        announceWorker();
        assert.ok(existsSync(join(runtimeDir, `runtime-${worker}.json`)), 'the worker has announced');
        const stopped = parseTextContent(
          await server.request(
            'tools/call',
            { name: 'editor_run', arguments: { op: 'stop', andChildren: true } },
            60_000,
          ),
        );
        // The bench outlives the stop, which is this fixture's doing, so the stop says the game is
        // still going and names it there rather than as ended.
        assert.equal(get(stopped, 'stopped'), false, JSON.stringify(stopped));
        assert.equal(get(stopped, 'stillGoing'), benchPid, JSON.stringify(stopped));
        assert.equal(get(stopped, 'endedPid'), undefined, JSON.stringify(stopped));
        assert.deepEqual(
          get(stopped, 'endedChildren'),
          [worker],
          `the child announced as a game of the project is ended: ${JSON.stringify(stopped)}`,
        );
        assert.deepEqual(
          get(stopped, 'childrenLeft'),
          [other],
          `and the child that is not is left and named: ${JSON.stringify(stopped)}`,
        );
        assert.match(
          text(get(stopped, 'note')),
          /1 process the game had started for itself.*was ended with it/,
        );
        assert.match(
          text(get(stopped, 'note')),
          /1 process it had started was left, named under childrenLeft/,
        );
        assert.ok(await met.gone(worker, 5_000), 'the worker is gone');
        assert.equal(await met.runs(other), true, 'and the other child is still there');
        // The bench itself outlived the stop, so its announcement is not the stop's to take: a
        // file taken while its process runs hides a game, and the sweep judges this one by when
        // it started.
        assert.ok(alive(benchPid), 'the bench is still there');
        assert.ok(
          existsSync(join(runtimeDir, `runtime-${benchPid}.json`)),
          'and a stop that did not end the process leaves its announcement',
        );
      },
      // A short stop wait: the bench is meant to outlive the stop, so all of it is waited out.
      { env: { GDHARNESS_STOP_WAIT_MS: '2000' } },
    );
  } finally {
    await met.end();
    if (held.bench?.exitCode === null) {
      held.bench.kill();
    }
  }
}

/**
 * Starts a process that starts two children of its own and prints their pids, records it in
 * [param held], hands the children's pids to [param settle] and answers the bench's pid.
 */
async function startABenchWithTwoChildren(
  met: MetProcesses,
  held: { bench: ChildProcess | null },
  settle: (pids: { worker: number; other: number }) => void,
): Promise<number> {
  const started = spawnHidden(
    process.execPath,
    [
      '-e',
      HIDDEN_SPAWN_PRELUDE +
        "const child = () => spawnHidden(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });" +
        'const worker = child(); const other = child();' +
        "process.stdout.write(JSON.stringify({ worker: worker.pid, other: other.pid }) + '\\n');" +
        'setInterval(() => {}, 1000);',
    ],
    { stdio: ['ignore', 'pipe', 'ignore'] },
  );
  held.bench = started;
  const benchPid = started.pid;
  assert.ok(typeof benchPid === 'number', 'the fixture needs a live bench');
  const printed = await new Promise<string>((done) => {
    let said = '';
    started.stdout.setEncoding('utf8');
    started.stdout.on('data', (chunk: string) => {
      said += chunk;
      if (said.includes('\n')) done(said);
    });
  });
  const pids: unknown = JSON.parse(printed.trim());
  const worker = asNumber(get(pids, 'worker'), 'the worker pid printed');
  const other = asNumber(get(pids, 'other'), 'the other pid printed');
  settle({ worker, other });
  await met.meet(worker, other);
  return benchPid;
}

/** Writes the announcement of [param pid] as a game of [param project] played by the fake editor. */
function announcePlayedRun(runtimeDir: string, project: string, pid: number): void {
  writeFileSync(
    join(runtimeDir, `runtime-${pid}.json`),
    JSON.stringify({
      protocol: RUNTIME_PROTOCOL,
      pid,
      port: 51_997,
      address: '127.0.0.1',
      project: { name: 'Played', path: project },
      editor_pid: FAKE_EDITOR_PID,
      addon_version: SERVER_VERSION,
      addon_digest: shippedRuntimeDigest(),
    }),
    'utf8',
  );
}

/** Ends [param worker] as the stop does, then waits until it is gone. */
async function endTheWorkerWithTheStop(met: MetProcesses, worker: number): Promise<void> {
  if ((await met.runs(worker)) === true) {
    process.kill(worker);
  }
  assert.ok(await met.gone(worker, 5_000), 'the worker went with the stop');
}

/**
 * A stop takes the announcement of the game it ended down with it.
 *
 * The sweep would take it the next time anything looked, and the gap before that look is where
 * the number came round downstream: the stop was the last call of a session, a shell started
 * afterwards took the number, and every later look found a process behind the file and reported
 * a game still starting. The server that ended the game knows the number and that ending it was
 * meant, so the file goes as the process does, and a status read straight after the stop has
 * nothing to misread.
 *
 * The fake editor's game is a process of this fixture's, announced inside the start's wait and
 * killed when the editor is asked to stop. The file is read the moment the stop answers, before
 * anything else could sweep it. The positive is the announcement being there for the stop to
 * take, and the stop naming the process it ended.
 */
export async function testAStopTakesTheEndedGamesAnnouncementDown(): Promise<void> {
  const held: { game: ChildProcess | null } = { game: null };
  await withAPlayingEditor(
    ({ adapter, project, runtimeDir }) =>
      (tool) => {
        if (tool === 'play_scene') {
          const game = spawnHidden(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
            stdio: 'ignore',
          });
          held.game = game;
          const pid = game.pid;
          assert.ok(typeof pid === 'number', 'the fixture needs a live game');
          setTimeout(() => {
            writeFileSync(
              join(runtimeDir, `runtime-${pid}.json`),
              JSON.stringify({
                protocol: RUNTIME_PROTOCOL,
                pid,
                port: 51_998,
                address: '127.0.0.1',
                project: { name: 'Played', path: project },
                addon_version: SERVER_VERSION,
                addon_digest: shippedRuntimeDigest(),
                editor_pid: FAKE_EDITOR_PID,
              }),
              'utf8',
            );
          }, 100);
          return { ok: true, playing: true, scenePath: 'res://main.tscn', debugPort: adapter };
        }
        if (tool === 'playing_status') {
          const playing = held.game?.exitCode === null;
          return { ok: true, playing, scenePath: playing ? 'res://main.tscn' : '', debugPort: adapter };
        }
        if (tool === 'stop_playing') {
          held.game?.kill();
          return { ok: true };
        }
        return { ok: true };
      },
    async ({ server, runtimeDir, start }) => {
      const started = await start(3_000);
      const pid = held.game?.pid;
      assert.ok(typeof pid === 'number', 'the play should have started the game');
      assert.equal(get(started.answer, 'runtime', 'pid'), pid, JSON.stringify(started.answer));
      const announcement = join(runtimeDir, `runtime-${pid}.json`);
      assert.ok(existsSync(announcement), 'the announcement is there for the stop to take');

      const stopped = parseTextContent(
        await server.request('tools/call', { name: 'editor_run', arguments: { op: 'stop' } }, 60_000),
      );
      assert.equal(get(stopped, 'endedPid'), pid, JSON.stringify(stopped));
      assert.equal(get(stopped, 'exitedBeforeStop'), false, JSON.stringify(stopped));
      assert.equal(alive(pid), false, 'the game is gone by the time the stop answers');
      assert.equal(
        existsSync(announcement),
        false,
        'and its announcement went with it, before anything else looked',
      );
    },
    { held },
  );
}

/**
 * A GODOT_PATH naming the Windows console build starts the engine beside it, so the run holds the
 * engine's own process and a stop ends the game it plays.
 *
 * The console build is a wrapper whose child is the engine. Held as the run, it would put the
 * game's announcement under a number the run does not hold, and a stop by the run's number would
 * leave that file to the sweep.
 *
 * Only where that build is, beside the engine the tier was given.
 */
export async function testAConsoleWrapperRunsAsTheEngineBesideIt(): Promise<void> {
  const godotPath = resolveGodotPath();
  const wrapper = godotPath === null ? null : godotPath.replace(/\.exe$/i, '_console.exe');
  if (
    process.platform !== 'win32' ||
    godotPath === null ||
    wrapper === godotPath ||
    !existsSync(wrapper ?? '')
  ) {
    console.log('wrapped engine stop regression skipped (no console build beside GODOT_PATH)');
    return;
  }
  const runtimeDir = mkdtempSync(join(tmpdir(), 'gdharness-wrapped-runtime-'));
  const project = mkdtempSync(join(tmpdir(), 'gdharness-wrapped-'));
  try {
    writeFileSync(
      join(project, 'project.godot'),
      '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Wrapped"\n' +
        'run/main_scene="res://main.tscn"\n\n[autoload]\n\n' +
        'GdharnessRuntime="*res://addons/gdharness_runtime/runtime_autoload.gd"\n',
    );
    writeFileSync(join(project, 'main.tscn'), '[gd_scene format=3]\n\n[node name="Main" type="Node"]\n');
    cpSync(
      join('src', 'godot', 'addons', 'gdharness_runtime'),
      join(project, 'addons', 'gdharness_runtime'),
      {
        recursive: true,
      },
    );
    await withStdioServer(
      async (call) => {
        const started: unknown = JSON.parse(
          await call(
            'editor_run',
            { projectPath: project, op: 'start', headless: true, runtimeWaitMs: 60_000 },
            ENGINE_CALL_TIMEOUT_MS,
          ),
        );
        assert.equal(get(started, 'runtime', 'listening'), true, JSON.stringify(started));
        const runPid = asNumber(get(started, 'pid'), 'the run holds a process');
        const gamePid = asNumber(get(started, 'runtime', 'pid'), 'the game announced under a number');
        assert.equal(
          runPid,
          gamePid,
          'the run holds the engine beside the console build, which announces under its own number',
        );
        const announcement = join(runtimeDir, `runtime-${gamePid}.json`);
        assert.ok(existsSync(announcement), 'the announcement is there for the stop to take');

        const stopped: unknown = JSON.parse(await call('editor_run', { op: 'stop' }, 60_000));
        assert.equal(get(stopped, 'endedPid'), runPid, JSON.stringify(stopped));
        // Waited for rather than read once, so the assertion after it is about the file and not
        // about how quickly the engine follows its wrapper.
        assert.ok(await cameTrue(() => !alive(gamePid), 5_000), 'the engine goes with its wrapper');
        assert.equal(
          existsSync(announcement),
          false,
          'and its announcement went with it, taken by the number it announced under',
        );
      },
      { GODOT_PATH: wrapper ?? '', GDHARNESS_RUNTIME_DIR: runtimeDir, GDHARNESS_PROJECT: project },
    );
  } finally {
    sweep(project);
    sweep(runtimeDir);
  }
}

/**
 * The run the editor is playing is the run that gets answered for, not the last one on disk.
 *
 * A reconnect leaves a server with no memory of anything. The note on disk is written by runs this
 * server spawns, so an editor-played run leaves none, and what was picked up instead was the last
 * spawned run of the same project. Downstream, a session started one bench through the editor, the
 * server was replaced, and `editor_output` handed back forty rows of a different bench: its scene,
 * its pid, its transcript, `through` flipped from `editor` to `gdharness`, and every number in it
 * well-formed. Their run was alive throughout, thirty workers at a core each. A bench's output is a
 * table somebody attributes to the change they just made, so another run's rows read as your own
 * are a confident wrong measurement with nothing in the payload to argue with.
 *
 * So the editor is asked before the note is read: it is on the bridge and it is holding the run.
 * What is asserted is the whole of the fault, that no field of the other run appears, and beside it
 * that the answer is about the right one and says its log does not start at the beginning.
 */
export async function testTheEditorsRunIsTheOneAnsweredFor(): Promise<void> {
  await pickUpAPlayedRun({ play: 3, editorPid: 4242 }, { play: 3, editorPid: 4242 });
}

/**
 * A note from an earlier play is not read as this one's.
 *
 * The note naming a played run's transcript stays on disk after the play, and it was opened on the
 * editor saying it was playing, which does not say which play: a later play picked up after a
 * reconnect was given the earlier play's console and start time, with the new lines appended to
 * the same file. The editor numbers its plays, and a note about another play, or from another
 * editor, is left alone.
 */
export async function testANoteFromAnEarlierPlayIsNotThisOnes(): Promise<void> {
  await pickUpAPlayedRun({ play: 3, editorPid: 4242 }, { play: 4, editorPid: 4242 });
  await pickUpAPlayedRun({ play: 3, editorPid: 4242 }, { play: 3, editorPid: 5151 });
}

/**
 * A server picking up a run the editor is playing, with a note on disk about play [noted] and an
 * editor saying it is in play [playing]. The note's transcript is read back only when the two are
 * the same play of the same editor.
 */
async function pickUpAPlayedRun(
  noted: { play: number; editorPid: number },
  playing: { play: number; editorPid: number },
): Promise<void> {
  const same = noted.play === playing.play && noted.editorPid === playing.editorPid;
  const port = await reservePort();
  // Reserved and then left alone, so nothing is listening on it: the adapter this run's console
  // would arrive over is the thing the second half of this case is about not being there.
  const adapter = await reservePort();
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-played-runs-'));
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-played-'));
  const server = new ServerProcess({
    env: { GDHARNESS_BRIDGE_PORT: String(port), GDHARNESS_RUNTIME_DIR: runtimeDir },
  });
  let editor: WebSocket | null = null;
  try {
    writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
    // The note the other run left: same project, so it passes every test of whose it is, which is
    // what made it the one adopted. Its own pid and its own transcript, with output in it.
    const transcript = join(runtimeDir, 'other-run.log');
    writeFileSync(transcript, 'game-b long bench\nrow 1 of the wrong table\n');
    // What the editor-played run had printed before the server was replaced, in the file the
    // server that started it was writing. Recovering this is the difference between explaining
    // the loss and not losing it.
    const played = join(runtimeDir, 'runs', 'run-1.log');
    mkdirSync(join(runtimeDir, 'runs'), { recursive: true });
    writeFileSync(played, 'game-b second bench\n31 of 31 workers started\n');

    // Written where the server under test will look for it, which is the whole point of the case:
    // a note somewhere else is a note nothing adopts, and the disarm then shows "no game running"
    // rather than the other run's table.
    const had = process.env['GDHARNESS_RUNTIME_DIR'];
    process.env['GDHARNESS_RUNTIME_DIR'] = runtimeDir;
    try {
      writeRunRecord({
        pid: process.pid,
        transcript,
        startedAt: Date.now() - 60_000,
        startedBy: Date.now() - 60_000,
        projectPath: project,
        arguments: ['--headless'],
        command: process.execPath,
      });
      writeEditorRunNote({
        projectPath: project,
        transcript: played,
        startedAt: Date.now() - 60_000,
        play: noted,
      });
    } finally {
      if (had === undefined) {
        delete process.env['GDHARNESS_RUNTIME_DIR'];
      } else {
        process.env['GDHARNESS_RUNTIME_DIR'] = had;
      }
    }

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
      const tool = String(message['tool']);
      const result =
        tool === 'playing_status'
          ? {
              ok: true,
              playing: true,
              scenePath: 'res://tests/bench_second.tscn',
              debugPort: adapter,
              ...playing,
            }
          : { ok: true };
      socket.send(JSON.stringify({ type: 'tool_result', id: message['id'], success: true, result }));
    });
    // A port of its own rather than the default. Godot's default debug adapter port is one every
    // editor on the machine would take, so a case that leaves it unnamed connects to whichever
    // editor happens to be open and reads its console as this run's: this fixture passed on a
    // machine with a leftover editor and failed on one without, which is the wrong way round for
    // a case about a console that is not arriving.
    socket.send(JSON.stringify(greeting(project, { dap_port: adapter })));

    let knows = false;
    for (let waited = 0; waited < 10_000 && !knows; waited += 100) {
      await delay(100);
      const status = await server.request('tools/call', { name: 'editor_status', arguments: {} });
      knows = text(get(parseTextContent(status), 'editor', 'projectPath')) === project;
    }
    assert.ok(knows, 'the fixture editor should have reached the server, or this proves nothing');

    const output = await server.request('tools/call', { name: 'editor_output', arguments: {} });
    const said = textOf(output) ?? JSON.stringify(output);
    const answer = parseTextContent(output);
    assert.equal(get(answer, 'through'), 'editor', `the run answered for is the editor's: ${said}`);
    assert.equal(get(answer, 'pid'), null, `with no pid from the other run: ${said}`);
    assert.doesNotMatch(said, /wrong table/, `nor a line of its output: ${said}`);
    if (!same) {
      assert.notEqual(
        get(answer, 'transcript'),
        played,
        `a note about another play is not this one's: ${said}`,
      );
      assert.doesNotMatch(said, /31 of 31 workers started/, `nor is that play's output: ${said}`);
      assert.doesNotMatch(text(get(answer, 'note')), /read back from its transcript/, said);
      return;
    }
    assert.equal(get(answer, 'transcript'), played, `the transcript is its own, not the other's: ${said}`);
    // And the run it is about is the one whose output comes back: an editor-played run writes a
    // transcript of its own, so a reconnect reads back what it printed rather than starting the
    // log again from where the new server arrived.
    assert.match(text(get(answer, 'note')), /already playing this when this server reached it/, said);
    assert.match(said, /31 of 31 workers started/, `its own earlier output is read back: ${said}`);
    assert.match(text(get(answer, 'note')), /read back from its transcript/, said);

    // The console of an editor-played run arrives over the debug adapter and nothing else, and
    // there is no adapter on the port this fixture editor names. That is the other half of the
    // same report: a run printing steadily was answered `clean: true`, `omitted: 0`, no entries,
    // for minutes at a time, which is what a quiet run looks like too. An unreachable console is
    // said rather than counted as silence.
    assert.equal(get(answer, 'consoleLost'), true, `the console is named as not arriving: ${said}`);
    assert.equal(get(answer, 'clean'), undefined, `so there is no verdict to read off it: ${said}`);
    assert.match(text(get(answer, 'note')), /hole in it/, `and the log is said to have a gap: ${said}`);
  } finally {
    editor?.terminate();
    await server.stop();
    sweep(project);
    sweep(runtimeDir);
  }
}

/**
 * A status call meeting a held game says held and does not wait the runtime timeout to say it,
 * and a picked-up run whose game has quit is over rather than held or running.
 *
 * `editor_status` pings every announced game, and a game held at a breakpoint accepts the
 * connection and never answers, so the first call an agent makes waited the whole runtime timeout,
 * ten seconds by default, on each held game before listing it as unreachable with "may be paused
 * at a breakpoint", while the session reporting on that run could have said so. Now the ping waits
 * as long as the hold check does, and the run's `heldAt` is answered here as it is by editor_output.
 *
 * The second half is the run after its game has gone. A run picked up after a reconnect had no
 * process number of any kind, so `running` stayed true for as long as the record lasted, and a
 * session that had never learned the hold went to the announcement for it, found the announcement
 * swept with the process, and answered that the run could not be told from held, about a run whose
 * exit the same answer reported. The pick-up ties the run to the one game announced for its project,
 * and a run that is over is held nowhere before anybody is asked.
 *
 * The game is a socket that accepts and says nothing, the process behind its announcement is a
 * child this fixture can end, and the adapter answers a late session a thread and no frames, which
 * is what a real one answers a replacement. The runtime timeout is set long so that the wait this
 * is about is unmistakable from the wait it replaced.
 */
export async function testAStatusCallIsNotHeldByAHeldGame(): Promise<void> {
  await withAHeldGame({ toldOnConnect: null }, async ({ server, game, gamePid, project }) => {
    const status = async (): Promise<unknown> =>
      parseTextContent(await server.request('tools/call', { name: 'editor_status', arguments: {} }, 60_000));
    const began = Date.now();
    const found = await status();
    const took = Date.now() - began;
    const said = JSON.stringify(found);
    assert.equal(get(found, 'game', 'playingInEditor', 'playing'), true, `the run is playing: ${said}`);
    assert.equal(get(found, 'game', 'processActive'), true, `and its process is there: ${said}`);
    const listed = asArray(get(found, 'game', 'runtimes'), 'runtimes');
    assert.equal(get(listed[0], 'pid'), gamePid, `the game is listed under runtimes: ${said}`);
    assert.equal(get(listed[0], 'reachable'), false, `as unreachable, since it answers nothing: ${said}`);
    assert.match(text(get(listed[0], 'problem')), /did not answer/, `for the reason it is: ${said}`);
    assert.equal(
      get(found, 'game', 'heldAt', 'reason'),
      'unanswered',
      `and the run is said to be held, from the game not answering: ${said}`,
    );
    assert.ok(
      took < 15_000,
      `a held game does not cost the status call the runtime timeout: ${took}ms with the timeout at 30000`,
    );

    // A pid nobody is running is refused with what is, before anything is sent: the number reaches
    // the chooser through the tool, which is the half a unit fixture on the chooser cannot hold.
    const nobody = await server.request(
      'tools/call',
      {
        name: 'runtime_inspect',
        arguments: { projectPath: project, pid: 999_999_999, op: 'tree', nodePath: '/root' },
      },
      60_000,
    );
    assert.match(
      textOf(nobody) ?? JSON.stringify(nobody),
      new RegExp(`No running game has pid 999999999\\. Running: pid ${gamePid}(?!\\d)`),
      `a pid that is nobody's is refused naming who is running: ${textOf(nobody)}`,
    );

    // Before the game goes: running, by the process the pick-up tied it to.
    const output = async (): Promise<unknown> =>
      parseTextContent(await server.request('tools/call', { name: 'editor_output', arguments: {} }, 60_000));
    const going = await output();
    assert.equal(
      get(going, 'running'),
      true,
      `the picked-up run is running while its process is: ${JSON.stringify(going)}`,
    );
    assert.equal(get(going, 'heldAt', 'reason'), 'unanswered', `and held: ${JSON.stringify(going)}`);

    game.kill();
    await new Promise<void>((gone) => {
      game.once('exit', () => {
        gone();
      });
    });
    const over = await output();
    const ended = JSON.stringify(over);
    assert.equal(get(over, 'running'), false, `a run whose process has gone is over: ${ended}`);
    assert.equal(get(over, 'heldAt'), null, `and held nowhere: ${ended}`);
    assert.equal(get(over, 'heldUnknown'), undefined, `with nothing left open about it: ${ended}`);

    // A stop of a run that is over says nothing was ended: a picked-up run has no exit code for
    // anybody to have collected, and the answer used to read as a game ended by this call.
    const stop = parseTextContent(
      await server.request('tools/call', { name: 'editor_run', arguments: { op: 'stop' } }, 60_000),
    );
    assert.equal(
      get(stop, 'exitedBeforeStop'),
      true,
      `a run that had gone was over before the stop: ${JSON.stringify(stop)}`,
    );
    assert.match(
      text(get(stop, 'note')),
      /over before the stop, so nothing was ended here/,
      JSON.stringify(stop),
    );
  });
}

/**
 * A runtime call to a game the session knows is held is refused at once, with why and what lets
 * it go, rather than waited out and guessed about.
 *
 * A held game accepts the connection and answers nothing, so every runtime tool waited the whole
 * runtime timeout on it and then said it may be paused at a breakpoint, when the session had been
 * told the moment the game stopped and had the engine's own words for why. Held here with the
 * adapter telling the server's connection of the stop as it opens, the way a real one tells the
 * server that played the scene. The editor tier holds the same refusal against a real engine.
 *
 * Knowledge and not a default: the status fixture above is the same stage without the event, and
 * there a runtime call goes to the game, since a session that has not been told has no business
 * refusing on its behalf.
 */
export async function testARuntimeCallToAHeldGameIsRefusedAtOnce(): Promise<void> {
  const stopped = frameJsonRpc({
    seq: 1,
    type: 'event',
    event: 'stopped',
    body: {
      reason: 'exception',
      description: 'Exception',
      text: 'Division by zero in operator /.',
      threadId: 1,
    },
  });
  await withAHeldGame(
    { toldOnConnect: stopped },
    async ({ server, gamePid, project, connectionsToTheGame }) => {
      // Picked up during the greeting, which tied the run to its announcement and handed the session
      // to it, so this status call is one the session already knows the answer to: the game is
      // listed as held with the reason, and its socket is not connected to for a ping it cannot
      // answer.
      const beforeStatus = connectionsToTheGame();
      const status = parseTextContent(
        await server.request('tools/call', { name: 'editor_status', arguments: {} }, 60_000),
      );
      assert.equal(
        get(status, 'game', 'heldAt', 'reason'),
        'exception',
        `the session was told, with the reason: ${JSON.stringify(status)}`,
      );
      const listed = asArray(get(status, 'game', 'runtimes'), 'runtimes');
      assert.equal(
        get(listed[0], 'reachable'),
        false,
        `the game is listed as unreachable: ${JSON.stringify(listed)}`,
      );
      assert.match(
        text(get(listed[0], 'problem')),
        /held by the editor's debugger, on an error: Division by zero/,
        `and the reason is the one the session was told: ${JSON.stringify(listed)}`,
      );
      assert.equal(
        connectionsToTheGame(),
        beforeStatus,
        'without the status call having connected to the game to find out',
      );

      const beforeAsking = connectionsToTheGame();
      const began = Date.now();
      const refused = await server.request(
        'tools/call',
        { name: 'runtime_inspect', arguments: { projectPath: project, op: 'tree', nodePath: '/root' } },
        60_000,
      );
      const took = Date.now() - began;
      const said = textOf(refused) ?? JSON.stringify(refused);
      assert.equal(
        get(refused, 'result', 'isError'),
        true,
        `a runtime call to a held game is refused: ${said}`,
      );
      assert.match(said, new RegExp(`pid ${gamePid}\\) is held by the editor's debugger`), said);
      assert.match(
        said,
        /on an error: Division by zero in operator \/\./,
        `with the engine's own words: ${said}`,
      );
      assert.match(said, /debug_control continue lets it go/, `and what lets it go: ${said}`);
      assert.ok(
        took < 5000,
        `refused at once rather than after the runtime timeout: ${took}ms with the timeout at 30000`,
      );
      assert.equal(
        connectionsToTheGame(),
        beforeAsking,
        'and the game was not asked, since what it would have answered was already known',
      );
    },
  );
}

/** What the held-game stage hands a fixture. */
interface HeldGameStage {
  readonly server: ServerProcess;
  readonly game: ChildProcess;
  readonly gamePid: number;
  readonly project: string;
  /** How many times anything has connected to the game's socket, for saying whether it was asked. */
  readonly connectionsToTheGame: () => number;
}

/**
 * A server with a fake editor playing a game that is held: the game is a socket that accepts and
 * says nothing, the process behind its announcement is a child the fixture can end, and the
 * adapter answers a late session a thread and no frames, which is what a real one answers a
 * replacement. `toldOnConnect` is what the adapter writes to each connection as it opens, for a
 * fixture whose server has to have been told of a stop the way the server that played the scene
 * is. The runtime timeout is set long so that a wait this stage is about is unmistakable from the
 * wait it replaced. The body runs once the editor has been greeted.
 */
async function withAHeldGame(
  options: { toldOnConnect: Buffer | null },
  body: (stage: HeldGameStage) => Promise<void>,
): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-held-'));
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-held-rt-'));
  const port = await reservePort();
  const answerNothing: FramedPeerHandler = (message, socket) => {
    const command = String(message['command']);
    const answer =
      command === 'threads'
        ? { threads: [{ id: 1, name: 'main' }] }
        : command === 'stackTrace'
          ? { stackFrames: [], totalFrames: 0 }
          : {};
    socket.write(
      frameJsonRpc({
        seq: Number(message['seq']) + 1000,
        type: 'response',
        request_seq: message['seq'],
        command,
        success: true,
        body: answer,
      }),
    );
  };
  let connections = 0;
  const held = createServer(() => {
    // Accepted and never answered, which is what a game sitting at a breakpoint does.
    connections += 1;
  });
  await listenOnAReservedPort(held);
  const game = spawnHidden(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  const gamePid = game.pid;
  assert.ok(typeof gamePid === 'number' && alive(gamePid), 'the fixture needs a live process to announce');
  const server = new ServerProcess({
    env: {
      GDHARNESS_BRIDGE_PORT: String(port),
      GDHARNESS_RUNTIME_DIR: runtimeDir,
      GDHARNESS_RUNTIME_TIMEOUT_MS: '30000',
    },
  });
  const editor: { socket: WebSocket | null } = { socket: null };
  try {
    await withFramedPeer(
      answerNothing,
      async (adapter) => {
        writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
        writeFileSync(
          join(runtimeDir, `runtime-${gamePid}.json`),
          JSON.stringify({
            protocol: RUNTIME_PROTOCOL,
            pid: gamePid,
            port: portOf(held),
            address: '127.0.0.1',
            project: { name: 'Held', path: project },
            editor_pid: FAKE_EDITOR_PID,
            addon_version: SERVER_VERSION,
            addon_digest: shippedRuntimeDigest(),
          }),
          'utf8',
        );
        await server.initialize('regression-test');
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
          if (!isRecord(message) || message['type'] !== 'tool_invoke') {
            return;
          }
          const result =
            String(message['tool']) === 'playing_status'
              ? { ok: true, playing: true, scenePath: 'res://held.tscn', debugPort: adapter }
              : { ok: true };
          socket.send(JSON.stringify({ type: 'tool_result', id: message['id'], success: true, result }));
        });
        socket.send(JSON.stringify(greeting(project, { dap_port: adapter })));
        let greeted = false;
        for (let waited = 0; waited < 10_000 && !greeted; waited += 100) {
          await delay(100);
          const seen = parseTextContent(
            await server.request('tools/call', { name: 'editor_status', arguments: {} }, 60_000),
          );
          greeted = text(get(seen, 'editor', 'projectPath')) === project;
        }
        assert.ok(greeted, 'the fake editor should have been greeted, or nothing below is reached');
        await body({ server, game, gamePid, project, connectionsToTheGame: () => connections });
      },
      (socket) => {
        if (options.toldOnConnect !== null) {
          socket.write(options.toldOnConnect);
        }
      },
    );
  } finally {
    editor.socket?.terminate();
    await server.stop();
    if (game.exitCode === null) {
      game.kill();
    }
    held.close();
    sweep(project);
    sweep(runtimeDir);
  }
}

/**
 * Each project keeps its own run note, so one project's runs cannot take another project's away.
 *
 * The runs directory is every project's on the machine, and there was one note in it: after
 * game-a started a game, game-b started a dozen benches, each writing the note,
 * so when game-a's server was replaced its successor found no run of its own and
 * refused to end its game as somebody else's. Two projects' notes are written here in turn, and
 * each is read, ended and cleared without touching the other, and a transcript either note names
 * outlives the sweep of old ones.
 */
export function testTwoRunsStartedInOneMillisecondKeepTheirOwnFiles(): void {
  const runtimeDir = mkdtempSync(join(tmpdir(), 'gdharness-same-start-'));
  const had = process.env['GDHARNESS_RUNTIME_DIR'];
  process.env['GDHARNESS_RUNTIME_DIR'] = runtimeDir;
  try {
    const startedAt = 1_762_070_000_000;
    const first = openTranscript(startedAt);
    const second = openTranscript(startedAt);
    writeSync(first.fd, 'the first game\n');
    writeSync(second.fd, 'the second game\n');
    closeSync(first.fd);
    closeSync(second.fd);
    assert.notEqual(first.path, second.path, 'each run has a transcript of its own');
    assert.equal(readFileSync(first.path, 'utf8'), 'the first game\n');
    assert.equal(readFileSync(second.path, 'utf8'), 'the second game\n');
    assert.notEqual(profilePath(first.path), profilePath(second.path), 'and a profile of its own');
    assert.notEqual(
      profileMarkPath({ transcript: first.path, startedAt }),
      profileMarkPath({ transcript: second.path, startedAt }),
      'and a profile mark of its own',
    );
    assert.equal(
      basename(profilePath(second.path)),
      basename(second.path).replace(/\.log$/, '.profile.json'),
    );
  } finally {
    if (had === undefined) {
      delete process.env['GDHARNESS_RUNTIME_DIR'];
    } else {
      process.env['GDHARNESS_RUNTIME_DIR'] = had;
    }
    rmSync(runtimeDir, { recursive: true, force: true });
  }
}

export function testRunNotesAreKeptPerProject(): void {
  const runtimeDir = mkdtempSync(join(tmpdir(), 'gdharness-notes-'));
  const shop = join(tmpdir(), 'the-shop');
  const bench = join(tmpdir(), 'the-bench');
  const had = process.env['GDHARNESS_RUNTIME_DIR'];
  process.env['GDHARNESS_RUNTIME_DIR'] = runtimeDir;
  try {
    const runs = join(runtimeDir, 'runs');
    mkdirSync(runs, { recursive: true });
    const shopLog = join(runs, 'run-1.log');
    const benchLog = join(runs, 'run-2.log');
    writeFileSync(shopLog, 'shop\n');
    writeFileSync(benchLog, 'bench\n');
    const note = (projectPath: string, pid: number, transcript: string) => ({
      pid,
      transcript,
      startedAt: Date.now(),
      startedBy: Date.now(),
      projectPath,
      arguments: ['--path', projectPath],
      command: 'godot',
    });
    writeRunRecord(note(shop, 22520, shopLog));
    const benchNote = note(bench, 31337, benchLog);
    writeRunRecord(benchNote);
    assert.equal(readRunRecord(shop)?.pid, 22520, 'the shop run is still its note after the bench started');
    assert.equal(readRunRecord(bench)?.pid, 31337, 'and the bench has its own');
    // The same project spelled the way an editor reports it, with forward slashes.
    assert.equal(readRunRecord(shop.replaceAll('\\', '/'))?.pid, 22520, 'whichever way the path is spelled');

    recordRunEnded(benchNote, { exitCode: 0, exitSignal: null });
    assert.equal(readRunRecord(bench)?.exitCode, 0, "the bench's ending goes into the bench's note");
    assert.equal(readRunRecord(shop)?.exitCode, undefined, 'and not into the shop run');

    // Old transcripts are swept, and one a note names is not, whichever project it is.
    const aDayAgo = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
    utimesSync(shopLog, aDayAgo, aDayAgo);
    utimesSync(benchLog, aDayAgo, aDayAgo);
    // A run's profile mark goes with the run: kept while a note names it, swept once old otherwise.
    const shopRecord = readRunRecord(shop);
    assert.ok(shopRecord !== null, 'the shop run has a note');
    const shopMark = profileMarkPath(shopRecord);
    const strayMark = join(runs, 'run-3.profile-mark.json');
    for (const mark of [shopMark, strayMark]) {
      writeFileSync(mark, '{}');
      utimesSync(mark, aDayAgo, aDayAgo);
    }
    sweepTranscripts();
    assert.ok(existsSync(shopLog), "the shop run's transcript is kept while its note names it");
    assert.ok(existsSync(benchLog), "and so is the bench's");
    assert.deepEqual(
      [existsSync(shopMark), existsSync(strayMark)],
      [true, false],
      "the shop run's mark is kept, and a day-old mark of no run is swept",
    );

    clearRunRecord(bench);
    assert.equal(readRunRecord(bench), null, 'clearing the bench takes its note away');
    assert.equal(readRunRecord(shop)?.pid, 22520, 'and leaves the shop run');
  } finally {
    if (had === undefined) {
      delete process.env['GDHARNESS_RUNTIME_DIR'];
    } else {
      process.env['GDHARNESS_RUNTIME_DIR'] = had;
    }
    sweep(runtimeDir);
  }
}

/**
 * A keeper writes into its own run's note and into no later run's.
 *
 * The keeper rewrote its note as it listened, as the game exited and as it restarted, whatever the
 * project's note held by then, so a run started after it was ended on paper by the run before. A
 * keeper holds a sleeping process while a later run's note is written, and the process is ended: the
 * later note must read whole afterwards. The same is asked of the guarded write directly, where a
 * restart changes the pid and a missing note is written. A keeper whose game restarts itself after the
 * later note is written covers the listening, restart and ending writes of one that follows a
 * successor, and needs the engine.
 */
export async function testAKeeperLeavesALaterRunsNoteAlone(): Promise<void> {
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-later-note-'));
  const runtime = join(scratch, 'runtime');
  const project = join(scratch, 'project');
  const met = new MetProcesses();
  const had = process.env['GDHARNESS_RUNTIME_DIR'];
  process.env['GDHARNESS_RUNTIME_DIR'] = runtime;
  const launch = (
    command: string,
    args: readonly string[],
    transcript: string,
    projectPath: string,
  ): number => {
    const answer = join(scratch, `launched-${basename(transcript)}.json`);
    const launcher = join(scratch, `launch-${basename(transcript)}.mjs`);
    const spec = {
      command,
      args,
      run: { transcript, startedAt: Date.now(), projectPath, debugged: false },
    };
    writeFileSync(
      launcher,
      [
        `import { writeFileSync } from 'node:fs';`,
        `import { launchOutsideTheTree } from ${JSON.stringify(pathToFileURL(resolve('build', 'outside.js')).href)};`,
        `const launched = await launchOutsideTheTree(${JSON.stringify(spec)}, process.execPath, ${JSON.stringify(resolve('build', 'keeper.js'))});`,
        `writeFileSync(${JSON.stringify(answer)}, JSON.stringify(launched));`,
      ].join('\n'),
    );
    const ran = spawnSyncHidden(process.execPath, [launcher], {
      encoding: 'utf8',
      timeout: 60_000,
      env: { ...process.env, GDHARNESS_RUNTIME_DIR: runtime },
    });
    const said: unknown = existsSync(answer) ? JSON.parse(readFileSync(answer, 'utf8')) : null;
    const pid = get(said, 'pid');
    assert.ok(
      typeof pid === 'number',
      `the launch answers with the pid: ${JSON.stringify(said)} ${ran.stderr}`,
    );
    return pid;
  };
  const keeperGone = async (keeperPid: number): Promise<void> => {
    for (let waited = 0; waited < 60_000 && isAlive(keeperPid); waited += 250) {
      await delay(250);
    }
    assert.ok(!isAlive(keeperPid), 'the keeper ended with its run');
  };
  try {
    mkdirSync(project, { recursive: true });
    const runs = join(runtime, 'runs');
    mkdirSync(runs, { recursive: true });
    const startedAt = Date.now();
    const pid = launch(
      process.execPath,
      ['-e', 'setTimeout(() => {}, 60000)'],
      join(runs, 'run-1.log'),
      project,
    );
    await met.meet(pid);
    const first = readRunRecord(project, [runtime]);
    assert.ok(first !== null, 'the keeper wrote its run');
    assert.equal(first.pid, pid, 'the note names the run before the next one');
    assert.ok(first.keeper !== undefined && first.keeperPid !== undefined, 'and the keeper that listens');
    const { keeper: _listens, keeperPid: _holds, ...bare } = first;
    const later = { ...bare, pid: 2222, transcript: join(runs, 'run-2.log'), startedAt: startedAt + 1 };
    writeFileSync(runRecordPath(project, runtime), JSON.stringify(later), 'utf8');
    const second = readRunRecord(project, [runtime]);
    assert.ok(second?.pid === 2222, 'the later run is the note');
    process.kill(pid);
    await keeperGone(first.keeperPid);
    assert.deepEqual(readRunRecord(project, [runtime]), second, "the later run's note is whole");

    // The guarded write: a restart moves the pid and keeps the transcript, so the run is told by
    // the transcript.
    const restarted = { ...first, pid: 3333, restartedFrom: [{ pid, endedAt: 4000 }] };
    assert.equal(
      amendRunRecord(restarted),
      false,
      "a restart of the earlier run leaves the later run's note",
    );
    assert.deepEqual(readRunRecord(project, [runtime]), second, 'and the note reads whole');
    writeFileSync(runRecordPath(project, runtime), JSON.stringify(first), 'utf8');
    assert.equal(amendRunRecord(restarted), true, 'a restart of the run the note is of is written');
    assert.equal(readRunRecord(project, [runtime])?.pid, 3333, 'and the note reads with the new pid');
    clearRunRecord(project, [runtime]);
    assert.equal(amendRunRecord({ ...first, endingAt: 5000 }), true, 'a cleared note is written again');
    assert.equal(readRunRecord(project, [runtime])?.endingAt, 5000, 'with what the keeper said');
    clearRunRecord(project, [runtime]);

    // A game that restarts itself after the later run's note is written.
    const godotPath = resolveGodotPath();
    if (!godotPath) {
      if (process.env['GDHARNESS_REQUIRE_GODOT']) {
        throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
      }
      console.log('restarting keeper regression skipped (Godot not found)');
      return;
    }
    const game = join(scratch, 'game');
    mkdirSync(game);
    writeFileSync(
      join(game, 'project.godot'),
      '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Later"\n' +
        'run/main_scene="res://main.tscn"\n',
    );
    writeFileSync(
      join(game, 'main.tscn'),
      '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n' +
        '[node name="Main" type="Node"]\nscript = ExtResource("1")\n',
    );
    writeFileSync(
      join(game, 'main.gd'),
      [
        'extends Node',
        '',
        '',
        'func _process(_delta: float) -> void:',
        '\tif "--restarted" in OS.get_cmdline_user_args():',
        '\t\tif not FileAccess.file_exists("res://successor_up"):',
        '\t\t\tvar mark := FileAccess.open("res://successor_up.part", FileAccess.WRITE)',
        '\t\t\tmark.store_string(str(OS.get_process_id()))',
        '\t\t\tmark.close()',
        '\t\t\tDirAccess.rename_absolute(',
        '\t\t\t\tProjectSettings.globalize_path("res://successor_up.part"),',
        '\t\t\t\tProjectSettings.globalize_path("res://successor_up")',
        '\t\t\t)',
        '\t\tif FileAccess.file_exists("res://quit_now"):',
        '\t\t\tget_tree().quit()',
        '\t\treturn',
        '\tif FileAccess.file_exists("res://go"):',
        '\t\tvar again: PackedStringArray = [',
        '\t\t\t"--headless", "--path", ProjectSettings.globalize_path("res://"), "--", "--restarted"',
        '\t\t]',
        '\t\tOS.set_restart_on_exit(true, again)',
        '\t\tget_tree().quit()',
        '',
      ].join('\n'),
    );
    const gamePid = launch(godotPath, ['--headless', '--path', game], join(runs, 'run-3.log'), game);
    await met.meet(gamePid);
    const running = readRunRecord(game, [runtime]);
    assert.ok(running?.keeper !== undefined, 'the keeper of the restarting game listens');
    const { keeper: _address, ...unlistened } = running;
    const newer = {
      ...unlistened,
      pid: 4444,
      transcript: join(runs, 'run-4.log'),
      startedAt: Date.now() + 1,
    };
    writeFileSync(runRecordPath(game, runtime), JSON.stringify(newer), 'utf8');
    const newest = readRunRecord(game, [runtime]);
    writeFileSync(join(game, 'go'), '');
    const mark = join(game, 'successor_up');
    for (let waited = 0; waited < 60_000 && !existsSync(mark); waited += 250) {
      await delay(250);
    }
    assert.ok(existsSync(mark), 'the game restarted itself');
    await met.meet(Number(readFileSync(mark, 'utf8')));
    // Long enough for the keeper to have found the successor and written what it found.
    await delay(4_000);
    writeFileSync(join(game, 'quit_now'), '');
    await keeperGone(running.keeperPid ?? 0);
    assert.deepEqual(
      readRunRecord(game, [runtime]),
      newest,
      "the later run's note is whole after the restart",
    );
  } finally {
    await met.end();
    if (had === undefined) {
      delete process.env['GDHARNESS_RUNTIME_DIR'];
    } else {
      process.env['GDHARNESS_RUNTIME_DIR'] = had;
    }
    sweep(scratch);
  }
}

/**
 * An ending goes into the note of the run that ended, which is told by its transcript.
 *
 * A pid comes round again, and two servers can start runs of one project in one millisecond, so
 * neither the pid nor the start tells two runs apart. Only the transcript, opened for one run alone,
 * does.
 */
export function testAnEndingGoesToItsOwnRunAlone(): void {
  const runtime = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-own-ending-'));
  const project = join(runtime, 'project');
  const had = process.env['GDHARNESS_RUNTIME_DIR'];
  process.env['GDHARNESS_RUNTIME_DIR'] = runtime;
  try {
    const noted = (startedAt: number, name: string): RunRecord => ({
      pid: 4242,
      transcript: join(runtime, 'runs', name),
      startedAt,
      startedBy: startedAt,
      projectPath: project,
      arguments: ['--headless'],
      command: 'godot',
    });
    const first = noted(1000, 'run-1000.log');
    const second = noted(2000, 'run-2000.log');
    writeRunRecord(first);
    writeRunRecord(second);
    assert.equal(recordRunEnded(first, { exitCode: 3, exitSignal: null }), false, 'the pid is not the run');
    const read = readRunRecord(project);
    assert.equal(read?.startedAt, 2000, 'the later run is still the note');
    assert.deepEqual(
      [read.exitCode, read.endedAt],
      [undefined, undefined],
      "and the earlier run's ending is not in it",
    );

    const tied = noted(1000, 'run-1000-1.log');
    writeRunRecord(first);
    writeRunRecord(tied);
    const before = readRunRecord(project);
    assert.equal(recordRunEnded(first, { exitCode: 3, exitSignal: null }), false, 'nor are pid and start');
    assert.deepEqual(readRunRecord(project), before, 'the later note is whole');
    assert.equal(before?.transcript, tied.transcript, 'and it is the second run');

    const looking = { ...tied, endingAt: 5000 };
    assert.equal(
      recordRunEnded(looking, { exitCode: 0, exitSignal: null }),
      true,
      'its own ending is written',
    );
    const ended = readRunRecord(project);
    assert.equal(ended?.exitCode, 0, 'with its code');
    assert.ok(typeof ended.endedAt === 'number', 'and the moment');
    assert.equal(ended.endingAt, undefined, 'and no longer looking for a successor');

    clearRunRecord(project);
    assert.equal(
      recordRunEnded(tied, { exitCode: 0, exitSignal: null }),
      true,
      'an ending after a clear lands',
    );
    const after = readRunRecord(project);
    assert.equal(after?.exitCode, 0, 'as the code of the note written');
    assert.ok(typeof after.endedAt === 'number', 'with its moment');
  } finally {
    if (had === undefined) {
      delete process.env['GDHARNESS_RUNTIME_DIR'];
    } else {
      process.env['GDHARNESS_RUNTIME_DIR'] = had;
    }
    sweep(runtime);
  }
}

/**
 * The exit a server reads is its own run's, and the restart it follows is too.
 *
 * Run A's note names a live process. Run B then takes the note over with the same pid and an exit
 * code, which is B's. A server asked about A must not answer B's code. And a run whose keeper wrote
 * a restart is followed only where the note names A's transcript: a note of another run with the same
 * start that names A's pid among its restarts is not a restart of A.
 */
export async function testAnotherRunsExitIsNotThisRuns(): Promise<void> {
  const ended: SpawnSyncReturns<string> = spawnSyncHidden(process.execPath, ['-e', ''], { encoding: 'utf8' });
  assert.ok(ended.pid > 0, 'the fixture needs a process that has been and gone');
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-another-exit-'));
  const project = join(runtimeDir, 'project');
  const runs = join(runtimeDir, 'runs');
  mkdirSync(runs, { recursive: true });
  const where = runRecordPath(project, runtimeDir);
  const standIns: ReturnType<typeof spawnHidden>[] = [];
  const standIn = (): ReturnType<typeof spawnHidden> => {
    // The long spelling of the eval flag, since `-e` is how the engine is told to come up as an editor.
    const one = spawnHidden(
      process.execPath,
      ['--eval', 'setInterval(() => {}, 1000)', '--', '--path', project],
      {
        stdio: 'ignore',
      },
    );
    standIns.push(one);
    return one;
  };
  try {
    const live = standIn();
    const pid = live.pid ?? 0;
    assert.ok(pid > 0, 'the stand-in should have started');
    const began = (await startTimesOf([pid])).get(pid);
    assert.ok(began !== undefined, 'the platform should date the stand-in');
    const startedAt = Date.now() - 10_000;
    const noteA = {
      pid,
      transcript: join(runs, 'run-1.log'),
      startedAt,
      startedBy: began,
      projectPath: project,
      arguments: ['--headless', '--path', project],
      command: process.execPath,
    };
    writeFileSync(noteA.transcript, 'run A\n');
    writeFileSync(join(runs, 'run-2.log'), 'run B\n');
    writeFileSync(where, JSON.stringify(noteA), 'utf8');
    await withStdioServer(
      async (call) => {
        const going: unknown = jsonOf(await call('editor_output', {}), 'editor_output');
        assert.deepEqual(
          [get(going, 'running'), get(going, 'pid')],
          [true, pid],
          `run A is adopted while it runs: ${JSON.stringify(going)}`,
        );
        writeFileSync(
          where,
          JSON.stringify({ ...noteA, transcript: join(runs, 'run-2.log'), exitCode: 3, endedAt: Date.now() }),
          'utf8',
        );
        live.kill();
        await new Promise((settle) => {
          live.once('close', settle);
        });
        const gone: unknown = jsonOf(await call('editor_output', {}), 'editor_output');
        assert.deepEqual(
          [get(gone, 'running'), get(gone, 'exitCode'), get(gone, 'endedUnwatched')],
          [false, null, true],
          `run B's code is not run A's: ${JSON.stringify(gone)}`,
        );
      },
      { GDHARNESS_RUNTIME_DIR: runtimeDir, GDHARNESS_PROJECT: project },
    );

    // Another run with the same start names A's pid among its restarts.
    const successor = standIn();
    const successorPid = successor.pid ?? 0;
    const successorBegan = (await startTimesOf([successorPid])).get(successorPid);
    assert.ok(successorBegan !== undefined, 'the platform should date the second stand-in');
    const noteGone = { ...noteA, pid: ended.pid, startedBy: startedAt };
    writeFileSync(where, JSON.stringify(noteGone), 'utf8');
    await withStdioServer(
      async (call) => {
        const answered = delay(1_000).then(() => {
          writeFileSync(
            where,
            JSON.stringify({
              ...noteGone,
              pid: successorPid,
              startedBy: successorBegan,
              transcript: join(runs, `run-${String(startedAt)}-1.log`),
              restartedFrom: [{ pid: ended.pid, exitCode: 0, endedAt: Date.now() }],
            }),
            'utf8',
          );
        });
        const output: unknown = jsonOf(await call('editor_output', {}), 'editor_output');
        await answered;
        assert.deepEqual(
          [get(output, 'running'), get(output, 'pid')],
          [false, ended.pid],
          `another run's restart is not this run's: ${JSON.stringify(output)}`,
        );
      },
      { GDHARNESS_RUNTIME_DIR: runtimeDir, GDHARNESS_PROJECT: project },
    );
  } finally {
    for (const one of standIns) {
      one.kill();
    }
    sweep(runtimeDir);
  }
}

/**
 * A server waiting for its run's exit does not wait on a later run's keeper or search.
 *
 * Run B takes the note over with the pid of run A, and says it is still looking for a successor or
 * names a keeper that is alive. Both extend the wait for an exit to as long as a search takes, and
 * run A's wait would take them for its own.
 */
export async function testALaterRunsKeeperIsNotWaitedFor(): Promise<void> {
  const ended: SpawnSyncReturns<string> = spawnSyncHidden(process.execPath, ['-e', ''], { encoding: 'utf8' });
  assert.ok(ended.pid > 0, 'the fixture needs a process that has been and gone');
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-later-keeper-'));
  const project = join(runtimeDir, 'project');
  const runs = join(runtimeDir, 'runs');
  mkdirSync(runs, { recursive: true });
  const where = runRecordPath(project, runtimeDir);
  try {
    const startedAt = Date.now() - 10_000;
    const noteA = {
      pid: ended.pid,
      transcript: join(runs, 'run-1.log'),
      startedAt,
      startedBy: startedAt,
      projectPath: project,
      arguments: ['--headless', '--path', project],
      command: process.execPath,
    };
    writeFileSync(noteA.transcript, 'run A\n');
    writeFileSync(join(runs, 'run-2.log'), 'run B\n');
    // This process is the live keeper of run B.
    const later = [
      { name: 'still looking for a successor', extra: () => ({ endingAt: Date.now() }) },
      { name: 'a keeper that is alive', extra: () => ({ keeperPid: process.pid }) },
    ];
    for (const one of later) {
      writeFileSync(where, JSON.stringify(noteA), 'utf8');
      await withStdioServer(
        async (call) => {
          const answered = delay(1_000).then(() => {
            writeFileSync(
              where,
              JSON.stringify({ ...noteA, transcript: join(runs, 'run-2.log'), ...one.extra() }),
              'utf8',
            );
          });
          const asked = Date.now();
          const output: unknown = jsonOf(await call('editor_output', {}), 'editor_output');
          const took = Date.now() - asked;
          await answered;
          assert.deepEqual(
            [get(output, 'running'), get(output, 'endedUnwatched')],
            [false, true],
            `run A is settled as ended with nothing recorded, ${one.name} in run B: ${JSON.stringify(output)}`,
          );
          assert.ok(took < 10_000, `without waiting on run B, ${one.name}: ${String(took)}ms`);
        },
        { GDHARNESS_RUNTIME_DIR: runtimeDir, GDHARNESS_PROJECT: project },
      );
    }
  } finally {
    sweep(runtimeDir);
  }
}

/**
 * A sweep keeps the files a note names however the note and the listing spell the folder.
 *
 * The note's paths and the folder's entries were compared as text, so a runtime folder spelt in
 * another case (Windows) or reached through a link kept nothing a note named.
 */
export function testASweepKeepsWhatANoteNamesUnderAnySpelling(): void {
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-sweep-spelling-'));
  const had = process.env['GDHARNESS_RUNTIME_DIR'];
  try {
    const project = join(scratch, 'project');
    const threeDays = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000);
    // The runtime folder is read as [spelling], and the note names its files as [named] spells them.
    const sweepFrom = (spelling: string, real: string, named = real): void => {
      const runs = join(real, 'runs');
      mkdirSync(runs, { recursive: true });
      const transcript = join(runs, 'run-1.log');
      const profile = profilePath(transcript);
      const stray = join(runs, 'run-9.log');
      for (const file of [transcript, profile, stray]) {
        writeFileSync(file, '');
        utimesSync(file, threeDays, threeDays);
      }
      process.env['GDHARNESS_RUNTIME_DIR'] = spelling;
      const noted = join(named, 'runs', 'run-1.log');
      writeRunRecord({
        pid: 4242,
        transcript: noted,
        startedAt: Date.now(),
        startedBy: Date.now(),
        projectPath: project,
        profile: profilePath(noted),
        arguments: [],
        command: 'godot',
      });
      sweepTranscripts(24 * 60 * 60 * 1000, Date.now() + 2 * 24 * 60 * 60 * 1000);
      assert.deepEqual(
        [existsSync(transcript), existsSync(profile), existsSync(stray)],
        [true, true, false],
        `the files a note names are kept and a stray one is swept, through ${spelling} named as ${named}`,
      );
    };
    const flipped = (path: string): string => {
      const letter = path.charAt(0);
      return (letter === letter.toLowerCase() ? letter.toUpperCase() : letter.toLowerCase()) + path.slice(1);
    };
    const respelt = join(scratch, 'respelt');
    mkdirSync(respelt);
    if (process.platform === 'win32') {
      sweepFrom(flipped(respelt), respelt);
      const named = join(scratch, 'named');
      mkdirSync(named);
      sweepFrom(named, named, flipped(named));
    } else {
      console.log('respelt drive letter case skipped (Windows only)');
    }
    const real = join(scratch, 'real');
    mkdirSync(real);
    const link = join(scratch, 'link');
    symlinkSync(real, link, 'junction');
    sweepFrom(link, real);
    const read = join(scratch, 'read');
    mkdirSync(read);
    const through = join(scratch, 'through');
    symlinkSync(read, through, 'junction');
    sweepFrom(read, read, through);
  } finally {
    if (had === undefined) {
      delete process.env['GDHARNESS_RUNTIME_DIR'];
    } else {
      process.env['GDHARNESS_RUNTIME_DIR'] = had;
    }
    sweep(scratch);
  }
}

/**
 * What a run ended with outlives the server that watched it end.
 *
 * A run is spawned detached so a reconnect cannot take it, and the next server reads the note on
 * disk rather than the process. The exit was seen, though: the server that started it is the
 * child's parent until it goes, and it learned the code and kept it in memory alone. So a bench
 * that had finished cleanly under a server the harness then replaced came back reported as one
 * whose exit code "was never collected", which is true of the reading and false of the run.
 *
 * A later run of the same project replaces the note, so the half that matters as much is the one
 * where the transcript is not the note's: writing an ending into it would end the later run on
 * paper. That is the half where the note is a later run's.
 */
export function testAnExitCodeOutlivesTheServerThatSawIt(): void {
  const runtimeDir = mkdtempSync(join(tmpdir(), 'gdharness-ending-'));
  const project = join(tmpdir(), 'a-game');
  const had = process.env['GDHARNESS_RUNTIME_DIR'];
  process.env['GDHARNESS_RUNTIME_DIR'] = runtimeDir;
  try {
    const run = {
      pid: 4242,
      transcript: join(runtimeDir, 'run.log'),
      startedAt: Date.now(),
      startedBy: Date.now(),
      projectPath: project,
      arguments: ['--headless'],
      command: 'godot',
    };
    writeRunRecord(run);
    assert.equal(readRunRecord(project)?.exitCode, undefined, 'a run still going has no ending to report');

    const another = { ...run, pid: 9999, transcript: join(runtimeDir, 'run-another.log') };
    assert.equal(recordRunEnded(another, { exitCode: 3, exitSignal: null }), false, 'it wrote nothing');
    assert.equal(
      readRunRecord(project)?.exitCode,
      undefined,
      "another run's ending is not written into this note",
    );

    const before = Date.now();
    recordRunEnded(run, { exitCode: 3, exitSignal: null });
    const after = readRunRecord(project);
    assert.ok(after !== null, 'the note should still be there to read');
    assert.equal(after.exitCode, 3, 'the code its own server saw is kept for whoever reads next');
    assert.ok(
      after.endedAt !== undefined && after.endedAt >= before && after.endedAt <= Date.now(),
      `and the moment it ended, beside the code: ${JSON.stringify(after)}`,
    );
    assert.equal(after.pid, 4242, 'and the rest of the note is still there');
    assert.equal(after.command, 'godot');
  } finally {
    if (had === undefined) {
      delete process.env['GDHARNESS_RUNTIME_DIR'];
    } else {
      process.env['GDHARNESS_RUNTIME_DIR'] = had;
    }
    sweep(runtimeDir);
  }
}
