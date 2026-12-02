import assert from 'node:assert/strict';
import {
  closeSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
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
import { SLOT_COUNT_VARIABLE } from '../../src/engine-slots.js';
import { startTimesOf } from '../../src/process-children.js';
import type { RunRecord } from '../../src/run-record.js';
import {
  amendRunRecord,
  clearRunRecord,
  couldStillBeTheRecordedRun,
  judgeRun,
  openTranscript,
  profileMarkPath,
  profilePath,
  readRunRecord,
  readWindowsCommandLine,
  recordRunEnded,
  runningAs,
  runRecordPath,
  sweepTranscripts,
  whyNotStillTheRecordedRun,
  whyNotTheRun,
  writeEditorRunNote,
  writeLatestRun,
  writeRunRecord,
} from '../../src/run-record.js';
import { RUNTIME_PROTOCOL } from '../../src/runtime-client.js';
import { writeProfileFile } from '../../src/script-profile.js';
import { transcriptNote } from '../../src/server/run-output.js';
import { SERVER_VERSION } from '../../src/server-version.js';
import { shippedRuntimeDigest } from '../../src/setup.js';
import type { ChildProcess, SpawnSyncReturns } from '../../src/spawn.js';
import { spawnHidden, spawnSyncHidden } from '../../src/spawn.js';
import { greeting } from '../support/greeting.js';
import { HIDDEN_SPAWN_PRELUDE } from '../support/hidden-spawn.js';
import { asArray, asNumber, asObject, get, text } from '../support/json.js';
import { isRecord, parseTextContent, textOf } from '../support/json-rpc.js';
import { MetProcesses } from '../support/met.js';
import {
  type FramedPeerHandler,
  frameJsonRpc,
  portOf,
  withFramedPeer,
} from '../support/regression/fake-language-server.js';
import { jsonOf, killTheTree } from '../support/regression/other-project-editor.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { FAKE_EDITOR_PID, standInEngine, withAPlayingEditor } from '../support/regression/playing-editor.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { cameTrue } from '../support/regression/stand-in-engines.js';
import { withStdioServer } from '../support/regression/stdio-server.js';
import { delay, isAlive } from '../support/regression/waiting.js';
import { listenOnAReservedPort, reservePort, ServerProcess } from '../support/server.js';
import { slotCountForEngines } from '../support/slots.js';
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
        await new Promise((settle) => live.once('close', settle));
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

/**
 * A pid is not an identity, and the one thing here that kills asks for an identity.
 *
 * A run picked back up after a reconnect has a number and no handle, and the number was signalled
 * on its own. The operating system hands a pid out again as soon as it is free, so a record that
 * outlived its run names whatever came next, and `editor_run stop` on it kills a stranger's
 * process: irreversible, silent, and on Windows indistinguishable from a crash, since terminating
 * a process there is an exit code of 1 with nothing printed.
 *
 * Driven against a real process rather than a fabricated pid, because what is being asserted is
 * that the operating system was actually asked: three platforms, three ways of asking, and a
 * fixture that mocked the asking would pass on all three without any of them working.
 */
export async function testAPidIsNotAnIdentity(): Promise<void> {
  const stillTheRecordedRun = async (
    record: Parameters<typeof whyNotStillTheRecordedRun>[0],
  ): Promise<boolean> => (await whyNotStillTheRecordedRun(record)) === null;
  const marker = join(tmpdir(), `gdharness-identity-${process.pid}`);
  // Something that stays up and carries a word of ours on its command line, which is what a real
  // run has: the engine's path and the project it was pointed at.
  //
  // The long spelling of the eval flag, because `-e` is how the engine this stands in for is told
  // to come up as an editor, and a stand-in wearing it is judged one.
  const held = spawnHidden(process.execPath, ['--eval', 'setTimeout(() => {}, 120_000)', marker], {
    stdio: 'ignore',
  });
  const pid = held.pid ?? 0;
  assert.ok(pid > 0, 'the fixture needs a process to ask about');
  const record = {
    pid,
    transcript: join(tmpdir(), 'none.log'),
    startedAt: Date.now(),
    startedBy: Date.now(),
    projectPath: marker,
    arguments: [marker],
    command: process.execPath,
  };
  try {
    // A pid exists the moment spawn returns it, and the operating system is not necessarily ready
    // to be asked about it yet: on a loaded Windows runner the answer arrives a little later, and
    // asked too early it is no answer at all, which reads exactly like a record naming a process
    // that is not there. Waited for rather than assumed, and the wait is named in its own failure
    // so the next reader is told the platform never answered rather than that the record was wrong.
    const until = Date.now() + 10_000;
    while ((await runningAs(pid)) === null && Date.now() < until) {
      await delay(100);
    }
    assert.ok(
      (await runningAs(pid)) !== null,
      `this platform never answered about pid ${pid}, so nothing below is askable`,
    );

    // And answered when it started, which is the part of the identity a recycled number cannot
    // carry. Asserted here rather than left to the judging cases, because those hand the start time
    // in and would pass unchanged on a platform that never produces one: the guard would be quietly
    // Windows-only and every other machine would go on signalling a worker engine. A platform that
    // genuinely cannot say is a thing to find out about rather than to degrade into silently.
    const began = (await runningAs(pid))?.startedAt;
    assert.ok(
      began !== undefined && Date.now() - began >= 0 && Date.now() - began < 120_000,
      `this platform should say when pid ${pid} started; it said ${String(began)}`,
    );

    // macOS's ps prints lstart in the words of the caller's locale, which Date.parse cannot read.
    // Russian, because no month of it is spelt as in English: German fails only in four months.
    const locale = { all: process.env['LC_ALL'], lang: process.env['LANG'] };
    process.env['LC_ALL'] = 'ru_RU.UTF-8';
    process.env['LANG'] = 'ru_RU.UTF-8';
    try {
      assert.equal(
        (await runningAs(pid))?.startedAt,
        began,
        'and says it the same way under a locale whose dates are not in English',
      );
    } finally {
      for (const [name, value] of [
        ['LC_ALL', locale.all],
        ['LANG', locale.lang],
      ] as const) {
        if (value === undefined) {
          delete process.env[name];
        } else {
          process.env[name] = value;
        }
      }
    }

    assert.equal(
      await stillTheRecordedRun(record),
      true,
      'the process the record describes is the one running',
    );
    assert.equal(
      await couldStillBeTheRecordedRun(record),
      true,
      'and it is one to go on calling running, which is the weaker question',
    );
    assert.equal(
      await stillTheRecordedRun({ ...record, command: join('nowhere', 'godot.exe') }),
      false,
      'a pid running something else is not this run, however alive it is',
    );
    // Only where the whole command line can be read. A Windows process this server cannot open
    // is named by tasklist and no further, and CI has runners where the interpreter that reads a
    // command line does not answer at all: asserting the project is discriminated there is
    // asserting something the platform cannot do, which is how this failed on a docs-only change.
    if ((await runningAs(pid))?.kind === 'commandLine') {
      assert.equal(
        await stillTheRecordedRun({ ...record, projectPath: join(tmpdir(), 'another-project') }),
        false,
        'nor is the same engine on another project, which shares this record directory',
      );
    }
    assert.equal(
      await stillTheRecordedRun({ ...record, pid: 999_999_999 }),
      false,
      'and a pid nobody holds is nothing to signal',
    );

    // Every answer the operating system can give, judged apart from asking it, because which of
    // them a machine gives is the machine's business and all three have to be right. The image
    // case is the one that was wrong: it confirmed a record naming a project against an answer
    // carrying none, so a stop on a Windows box whose command lines this server cannot read would
    // have signalled another project's engine of the same build.
    const answers = { image: { kind: 'image', text: basename(process.execPath) } } as const;
    const elsewhere = { ...record, projectPath: join(tmpdir(), 'another-project') };
    assert.equal(
      judgeRun(elsewhere, answers.image, 'confirmed'),
      false,
      'an executable name is not a confirmation of which project it was started for',
    );
    assert.equal(
      judgeRun(elsewhere, answers.image, 'possible'),
      true,
      'and picking a run back up asks the weaker question, so a bench stays running',
    );
    assert.equal(
      judgeRun(elsewhere, null, 'possible'),
      false,
      'and an operating system that will not answer is never a yes',
    );
  } finally {
    held.kill();
    await new Promise((done) => held.once('exit', done));
  }

  // The dead pid, asked after the process is gone rather than about a number that was never
  // anything: this is the state a stale record is actually in.
  assert.equal(await stillTheRecordedRun(record), false, 'a run that has ended is not still the run');
}

/**
 * A command line PowerShell did not give in time is asked for again, with longer.
 *
 * The stop before a kill reads the process's command line through one PowerShell helper, which is
 * started by the first question and ended by a timeout. On a loaded Windows runner the question
 * spent its budget on the interpreter starting, the stop had the executable's name alone, and it
 * refused to end its own game, twice on the engine leg. The asker is handed in, so the timeout is a
 * case rather than a machine to be on.
 */
export async function testACommandLineNotGivenInTimeIsAskedAgain(): Promise<void> {
  const answer = '1790690400000\nGodot.exe --path C:/game res://main.tscn';
  const budgets: number[] = [];
  const slowThenAnswering = (_script: string, withinMs: number): Promise<string> => {
    budgets.push(withinMs);
    return budgets.length === 1
      ? Promise.reject(new Error(`PowerShell did not answer within ${withinMs}ms`))
      : Promise.resolve(answer);
  };
  assert.deepEqual(
    await readWindowsCommandLine(4242, slowThenAnswering),
    { answer },
    'a question that ran out of time is asked again and its answer taken',
  );
  assert.ok(
    budgets.length === 2 && (budgets[1] ?? 0) > (budgets[0] ?? 0),
    `the second with longer, since the first showed the machine is slow: ${budgets.join(', ')}`,
  );

  const never = (_script: string, withinMs: number): Promise<string> =>
    Promise.reject(new Error(`PowerShell did not answer within ${withinMs}ms`));
  assert.deepEqual(
    await readWindowsCommandLine(4242, never),
    { unread: 'PowerShell did not answer within 45000ms' },
    'and when neither answers, why is kept for the refusal to say',
  );

  let asked = 0;
  const empty = (): Promise<string> => {
    asked += 1;
    return Promise.resolve('');
  };
  assert.deepEqual(await readWindowsCommandLine(4242, empty), {
    unread: 'Windows gave no command line for it',
  });
  assert.equal(asked, 1, 'an empty answer is Windows answering, so it is not asked again');
}

/**
 * The editor holding a project is not a run of that project, however exactly the record fits it.
 *
 * The identity check compares the engine and the project, and an editor of that project carries
 * both: same binary, same `--path`. So a record whose pid has come round to an editor is confirmed
 * against it, and the caller that acts on a confirmation is the one that kills. The number gets
 * there by the ordinary route rather than a rare one, because a restart ends the game and opens an
 * editor seconds later, which is when a just-freed pid is handed out again. What it looks like
 * downstream is an editor going with no crash log and nothing in its own output, which is the
 * shape one was reported in.
 *
 * Judged against written-down command lines rather than a spawned editor: the discrimination is
 * between two strings the operating system can give, and a fixture that needed a real editor to be
 * running could only ever be skipped on the machines that lack one.
 */
export function testTheEditorHoldingAProjectIsNotARunOfIt(): void {
  const project = join(tmpdir(), 'gdharness-editor-vs-run');
  const engine = join(tmpdir(), 'engines', 'Godot_v4.5-stable_win64.exe');
  // One moment for both: read twice, a millisecond could fall between them, and the slow launch's
  // 13.5 seconds below, measured from the second, would round to 13.
  const now = Date.now();
  const record = {
    pid: 4242,
    transcript: join(tmpdir(), 'none.log'),
    startedAt: now,
    startedBy: now,
    projectPath: project,
    arguments: ['--path', project],
    command: engine,
  };
  const asked = (line: string): { kind: 'commandLine'; text: string } => ({
    kind: 'commandLine',
    text: line,
  });

  // The positive first, and from the same record: an instrument that had stopped judging anything
  // would report every refusal below just as well.
  assert.equal(
    judgeRun(record, asked(`${engine} --path ${project} res://main.tscn`), 'confirmed'),
    true,
    'a game of this project under this record is the run, which is what makes the refusals below mean anything',
  );

  for (const flag of ['-e', '--editor']) {
    assert.equal(
      judgeRun(
        record,
        asked(`${engine} ${flag} --path ${project} --lsp-port 6005 --dap-port 6006`),
        'confirmed',
      ),
      false,
      `an editor of the same project (${flag}) is not the run, so nothing may be signalled at its pid`,
    );
    assert.equal(
      judgeRun(record, asked(`${engine} ${flag} --path ${project}`), 'possible'),
      false,
      `nor is it a run to be picked back up and reported as the game (${flag})`,
    );
  }

  // A worker engine of the same project, which is what a recycled number lands on here more often
  // than an editor. A fan-out opens dozens of them with `OS.create_process`: same executable, same
  // `--path`, no `-e`, so every check above confirms one. What none of them has is a start at the
  // moment this run started, and a number cannot be handed out again until the process holding it
  // has gone, so the gap is at least the length of the run.
  const worker = `${engine} --headless --log-file user://slices/slice-7.log --path ${project} res://bench.tscn`;
  assert.equal(
    judgeRun(record, { ...asked(worker), startedAt: record.startedAt + 600_000 }, 'confirmed'),
    false,
    'a worker engine that started ten minutes into this run is not this run, so nothing may be signalled at it',
  );
  // The same process, asked about as the run it is. Without this the assertion above is satisfied by
  // a check that refuses everything once a start time is offered, which would stop every stop
  // working rather than stop the wrong one.
  assert.equal(
    judgeRun(record, { ...asked(worker), startedAt: record.startedAt + 200 }, 'confirmed'),
    true,
    'and a process that started when this run did is still the run, whatever else it carries',
  );
  // And the weaker question too, which is the one exception to that question being weaker. It is
  // weaker because an image name cannot tell two engines apart, not because picking a run back up
  // deserves less care, and this is not a guess that leans one way: a process that began after the
  // record cannot be the run it describes. Left out, a worker holding a recycled number is adopted
  // and reported as the run still going.
  assert.equal(
    judgeRun(record, { ...asked(worker), startedAt: record.startedAt + 600_000 }, 'possible'),
    false,
    'nor is it a run to be picked back up and reported as still going',
  );
  assert.equal(
    judgeRun(record, { ...asked(worker), startedAt: record.startedAt + 200 }, 'possible'),
    true,
    'while the run itself is still one to pick back up',
  );
  // The short run, which is the case a generous window is blind to and the one a busy machine
  // produces. A number cannot be handed out again until the first process has gone, so the gap a
  // recycle leaves is the run's whole length: a five-second run whose number is taken ten seconds
  // later clears any window measured in minutes. A gate elsewhere runs sixteen engines at once.
  assert.equal(
    judgeRun(record, { ...asked(worker), startedAt: record.startedAt + 30_000 }, 'confirmed'),
    false,
    'a worker that took the number half a minute in is not a five-second run, so nothing may be signalled at it',
  );
  // A platform that will not say when a process started is left with the checks it had.
  assert.equal(
    judgeRun(record, asked(worker), 'confirmed'),
    true,
    'and a platform that gives no start time is no worse off than before it was asked',
  );

  // A slow launch. startedAt is when the start was asked for, and a windowed run on Windows goes
  // through a helper compiled on first use, so on a loaded runner the engine began more than the
  // window after it, and its own stop refused it and left it running. The pid comes back only once
  // the engine has started, so the moment it did is what a process's own start is held against.
  const slow = { ...record, startedBy: record.startedAt + 14_000 };
  const launchedLate = { ...asked(worker), startedAt: record.startedAt + 13_500 };
  assert.equal(
    judgeRun(record, launchedLate, 'confirmed'),
    false,
    'measured from the ask alone, an engine a slow launch started late reads as another process',
  );
  assert.equal(
    judgeRun(slow, launchedLate, 'confirmed'),
    true,
    'and measured from when its pid came back it is the run, so its own stop ends it',
  );
  assert.equal(
    judgeRun(slow, { ...asked(worker), startedAt: slow.startedBy + 30_000 }, 'confirmed'),
    false,
    'while a process that took the number after the run is still not the run',
  );
  assert.match(
    whyNotTheRun(record, launchedLate, 'confirmed') ?? '',
    /^that process started 14 seconds after the run had$/,
    'and a refusal on the start says that is the property that disagreed',
  );

  // A refusal on an executable-only answer says why the command line was missing, which is what
  // told a PowerShell out of time from a process Windows would not describe.
  assert.match(
    whyNotTheRun(
      record,
      { kind: 'image', text: engine, unread: 'PowerShell did not answer within 15000ms' },
      'confirmed',
    ) ?? '',
    /named only its executable and not its command line \(PowerShell did not answer within 15000ms\)/,
    'the refusal carries why the command line was not read',
  );

  // The flag as a whole word. A project whose own directory spells one is still a project, and
  // reading it as the editor would refuse to end a run that is genuinely there.
  const named = join(tmpdir(), 'gdharness--editor-demo');
  assert.equal(
    judgeRun(
      { ...record, projectPath: named, arguments: ['--path', named] },
      asked(`${engine} --path ${named} res://main.tscn`),
      'confirmed',
    ),
    true,
    'a project named for the flag is not an editor, and its game is still endable',
  );
}

/**
 * A successor adopts the run its project's servers started last, not the newest note it can find.
 *
 * Reported from game-b on 1.2.3. A server of the project had started a run of its git worktree in
 * the morning, which left a note under the worktree naming the project as its server. In the
 * afternoon it started a run of its own and stopped it, and a stop takes the note away. The next
 * server found the worktree's note the newest left and named that run, hours over, as the run.
 */
export async function testTheRunAdoptedIsTheLatestStarted(): Promise<void> {
  const ended = (): number => {
    const gone: SpawnSyncReturns<string> = spawnSyncHidden(process.execPath, ['-e', ''], {
      encoding: 'utf8',
    });
    assert.ok(gone.pid > 0, 'the fixture needs processes that have been and gone');
    return gone.pid;
  };
  const runtimeDir = mkdtempSync(join(tmpdir(), 'gdharness-latest-run-'));
  const project = join(runtimeDir, 'game-b');
  const worktree = join(runtimeDir, 'game-b-next');
  const had = process.env['GDHARNESS_RUNTIME_DIR'];
  process.env['GDHARNESS_RUNTIME_DIR'] = runtimeDir;
  try {
    mkdirSync(join(runtimeDir, 'runs'), { recursive: true });
    const morning = Date.now() - 10 * 60 * 60 * 1000;
    const afternoon = Date.now() - 60 * 60 * 1000;
    const transcript = join(runtimeDir, 'runs', 'run-1.log');
    writeFileSync(transcript, 'the worktree run\n');
    const worktreeRun = ended();
    const command = join(runtimeDir, 'godot.exe');
    writeRunRecord({
      pid: worktreeRun,
      transcript,
      startedAt: morning,
      startedBy: morning,
      projectPath: worktree,
      servedBy: project,
      arguments: ['--path', worktree],
      command,
    });
    const stopped = ended();
    writeLatestRun(project, { projectPath: project, pid: stopped, startedAt: afternoon });
    const env = { GDHARNESS_RUNTIME_DIR: runtimeDir, GDHARNESS_PROJECT: project };
    const runOf = async (call: (name: string, args: Record<string, unknown>) => Promise<string>) =>
      get(jsonOf(await call('editor_status', {}), 'editor_status'), 'game', 'run');

    await withStdioServer(async (call) => {
      assert.equal(
        await runOf(call),
        null,
        'the run started last was stopped and its note taken away, so there is no run to name',
      );
    }, env);

    // The same with the stopped run's note still there: that run is the one named.
    const ownTranscript = join(runtimeDir, 'runs', 'run-2.log');
    writeFileSync(ownTranscript, 'the run of its own\n');
    writeRunRecord({
      pid: stopped,
      transcript: ownTranscript,
      startedAt: afternoon,
      startedBy: afternoon,
      projectPath: project,
      arguments: ['--path', project],
      command,
    });
    await withStdioServer(async (call) => {
      const run = await runOf(call);
      assert.deepEqual(
        [get(run, 'pid'), get(run, 'startedAt')],
        [stopped, new Date(afternoon).toISOString()],
        `the run started last is the one named: ${JSON.stringify(run)}`,
      );
    }, env);

    // A server that could not write down a latest run still adopts the newest note: the
    // worktree's run, once the project's own note is gone.
    clearRunRecord(project);
    rmSync(join(runtimeDir, 'runs'), { recursive: true, force: true });
    mkdirSync(join(runtimeDir, 'runs'), { recursive: true });
    writeFileSync(transcript, 'the worktree run\n');
    writeRunRecord({
      pid: worktreeRun,
      transcript,
      startedAt: morning,
      startedBy: morning,
      projectPath: worktree,
      servedBy: project,
      arguments: ['--path', worktree],
      command,
    });
    await withStdioServer(async (call) => {
      assert.equal(
        get(await runOf(call), 'pid'),
        worktreeRun,
        'with nothing written down, the newest note is the run',
      );
    }, env);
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
 * A server answers for the games it started and for those of a server that has gone, never for a
 * game another live server started. The game is a stand-in that announces itself and is noted as
 * started by a server that is running, and no call the server takes reaches it or ends it: each is
 * refused with the folder of the server that holds it.
 */
export async function testAServerLeavesAnotherLiveServersGameAlone(): Promise<void> {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-live-server-'));
  const project = join(root, 'project');
  const runtimeDir = join(root, 'runtime');
  mkdirSync(project);
  mkdirSync(join(runtimeDir, 'runs'), { recursive: true });
  writeFileSync(
    join(project, 'project.godot'),
    '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Live server"\n',
  );
  const standIn = (): ChildProcess =>
    spawnHidden(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  const game = standIn();
  const otherServer = standIn();
  const pid = game.pid ?? 0;
  assert.ok(pid > 0 && (otherServer.pid ?? 0) > 0, 'the fixture needs two stand-in processes');
  const had = process.env['GDHARNESS_RUNTIME_DIR'];
  process.env['GDHARNESS_RUNTIME_DIR'] = runtimeDir;
  try {
    writeFileSync(
      join(runtimeDir, `runtime-${pid}.json`),
      JSON.stringify({
        protocol: RUNTIME_PROTOCOL,
        pid,
        port: 51_997,
        address: '127.0.0.1',
        project: { name: 'Stand-in', path: project },
        addon_version: SERVER_VERSION,
        addon_digest: shippedRuntimeDigest(),
      }),
      'utf8',
    );
    const transcript = join(runtimeDir, 'runs', 'run-1.log');
    writeFileSync(transcript, "the other server's game\n");
    const startedAt = Date.now() - 5_000;
    writeRunRecord({
      pid,
      transcript,
      startedAt,
      startedBy: startedAt,
      projectPath: project,
      servedBy: project,
      serverPid: otherServer.pid ?? 0,
      arguments: ['--path', project],
      command: process.execPath,
    });
    await withStdioServer(
      async (call) => {
        const calls: [string, Record<string, unknown>][] = [
          ['editor_run', { op: 'stop', pid }],
          ['editor_run', { op: 'stop' }],
          ['editor_run', { op: 'wait', timeoutMs: 500 }],
          ['editor_run', { op: 'profile' }],
          ['editor_output', { op: 'run' }],
          ['runtime_inspect', { op: 'tree' }],
          ['runtime_inspect', { op: 'tree', pid }],
        ];
        for (const [name, args] of calls) {
          const said = await call(name, args);
          assert.ok(
            said.includes(
              `The game with pid ${pid} was started by the server of ${project}, which is running`,
            ) && said.includes(`Make this call in the session serving ${project}`),
            `${name} ${JSON.stringify(args)} is refused with the folder of the server holding the game: ${said}`,
          );
        }
        const status = jsonOf(await call('editor_status', {}), 'editor_status');
        assert.equal(get(status, 'game', 'run'), null, 'the game is not held here');
        assert.ok(isAlive(pid), 'no call ended it');
        assert.equal(readRunRecord(project)?.pid, pid, 'and none took its note away');
      },
      { GDHARNESS_RUNTIME_DIR: runtimeDir, GDHARNESS_PROJECT: project },
    );
  } finally {
    if (had === undefined) {
      delete process.env['GDHARNESS_RUNTIME_DIR'];
    } else {
      process.env['GDHARNESS_RUNTIME_DIR'] = had;
    }
    game.kill();
    otherServer.kill();
    sweep(root);
  }
}

/**
 * A game another live server started and that has ended names nothing, though its server runs on.
 * Windows hands its pid to a later game, and that game was refused as the other server's.
 */
export async function testAnEndedGameOfAnotherLiveServerHoldsNothing(): Promise<void> {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-ended-other-'));
  const project = join(root, 'project');
  const runtimeDir = join(root, 'runtime');
  mkdirSync(project);
  mkdirSync(join(runtimeDir, 'runs'), { recursive: true });
  writeFileSync(
    join(project, 'project.godot'),
    '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Ended game"\n',
  );
  const standIn = (): ChildProcess =>
    spawnHidden(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  const reused = standIn();
  const otherServer = standIn();
  const pid = reused.pid ?? 0;
  assert.ok(pid > 0 && (otherServer.pid ?? 0) > 0, 'the fixture needs two stand-in processes');
  const had = process.env['GDHARNESS_RUNTIME_DIR'];
  process.env['GDHARNESS_RUNTIME_DIR'] = runtimeDir;
  try {
    const transcript = join(runtimeDir, 'runs', 'run-1.log');
    writeFileSync(transcript, "the other server's game, long over\n");
    const startedAt = Date.now() - 60_000;
    writeRunRecord({
      pid,
      transcript,
      startedAt,
      startedBy: startedAt,
      projectPath: join(root, 'elsewhere'),
      servedBy: join(root, 'elsewhere'),
      serverPid: otherServer.pid ?? 0,
      arguments: ['--path', join(root, 'elsewhere')],
      command: process.execPath,
      exitCode: 0,
      endedAt: startedAt + 30_000,
    });
    await withStdioServer(
      async (call) => {
        for (const [name, args] of [
          ['editor_run', { op: 'stop', pid }],
          ['runtime_inspect', { op: 'tree', pid }],
        ] as const) {
          const said = await call(name, args);
          assert.ok(
            !said.includes('was started by the server of'),
            `${name} ${JSON.stringify(args)} is not refused as the other server's game: ${said}`,
          );
        }
        assert.ok(isAlive(pid), 'no call ended the process');
      },
      { GDHARNESS_RUNTIME_DIR: runtimeDir, GDHARNESS_PROJECT: project },
    );
  } finally {
    if (had === undefined) {
      delete process.env['GDHARNESS_RUNTIME_DIR'];
    } else {
      process.env['GDHARNESS_RUNTIME_DIR'] = had;
    }
    reused.kill();
    otherServer.kill();
    sweep(root);
  }
}

/**
 * A run noted as started by a server that has gone is taken over by the next server of its folder,
 * and one noted as started by a server that is running is not read at all.
 */
export async function testAGoneServersRunIsTakenOverAndALiveOnesIsNot(): Promise<void> {
  const gone = (): number => {
    const done: SpawnSyncReturns<string> = spawnSyncHidden(process.execPath, ['-e', ''], {
      encoding: 'utf8',
    });
    assert.ok(done.pid > 0, 'the fixture needs processes that have been and gone');
    return done.pid;
  };
  const live = spawnHidden(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-gone-server-'));
  const project = join(root, 'project');
  const had = process.env['GDHARNESS_RUNTIME_DIR'];
  try {
    mkdirSync(project);
    const answers: [string, number | undefined][] = [
      ['gone', gone()],
      ['live', live.pid],
      ['unnamed', undefined],
    ];
    const run = gone();
    const seen: Record<string, unknown> = {};
    for (const [label, serverPid] of answers) {
      const runtimeDir = join(root, `runtime-${label}`);
      mkdirSync(join(runtimeDir, 'runs'), { recursive: true });
      const transcript = join(runtimeDir, 'runs', 'run-1.log');
      writeFileSync(transcript, 'a run\n');
      const startedAt = Date.now() - 60_000;
      process.env['GDHARNESS_RUNTIME_DIR'] = runtimeDir;
      writeRunRecord({
        pid: run,
        transcript,
        startedAt,
        startedBy: startedAt,
        projectPath: project,
        servedBy: project,
        ...(serverPid === undefined ? {} : { serverPid }),
        arguments: ['--path', project],
        command: join(root, 'godot.exe'),
        exitCode: 0,
        endedAt: startedAt + 2_000,
      });
      await withStdioServer(
        async (call) => {
          seen[label] = get(jsonOf(await call('editor_status', {}), 'editor_status'), 'game', 'run');
        },
        { GDHARNESS_RUNTIME_DIR: runtimeDir, GDHARNESS_PROJECT: project },
      );
    }
    assert.equal(
      get(seen['gone'], 'pid'),
      run,
      `the run of a server that has gone is taken over: ${JSON.stringify(seen['gone'])}`,
    );
    assert.equal(get(seen['gone'], 'adopted'), true, 'and said to be taken over');
    assert.equal(
      get(seen['unnamed'], 'pid'),
      run,
      'a note naming no server is read as one whose server has gone',
    );
    assert.equal(seen['live'], null, 'the run of a server that is running is not held here');
  } finally {
    if (had === undefined) {
      delete process.env['GDHARNESS_RUNTIME_DIR'];
    } else {
      process.env['GDHARNESS_RUNTIME_DIR'] = had;
    }
    live.kill();
    sweep(root);
  }
}

/**
 * The pid argument picks among the games this server holds. With two servers of one project, a
 * start from the second is refused while the first runs a game in the same place, naming the
 * folder, and the second takes the game over once the first has gone. Needs the engine.
 */
export async function testASecondServerOfAFolderLeavesTheFirstsGameAndTakesItOnceItIsGone(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('second server of a folder regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-second-server-'));
  const runtime = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-second-server-runtime-'));
  const env = {
    GODOT_PATH: godotPath,
    GDHARNESS_RUNTIME_DIR: runtime,
    GDHARNESS_PROJECT: project,
    [SLOT_COUNT_VARIABLE]: slotCountForEngines(2),
  };
  const first = new ServerProcess({ env });
  const second = new ServerProcess({ env });
  const met = new MetProcesses();
  const run = async (
    server: ServerProcess,
    args: Record<string, unknown>,
  ): ReturnType<ServerProcess['request']> =>
    await server.request('tools/call', { name: 'editor_run', arguments: args }, ENGINE_CALL_TIMEOUT_MS);
  try {
    writeFileSync(
      join(project, 'project.godot'),
      '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Second server"\n' +
        'run/main_scene="res://main.tscn"\n\n[autoload]\n\n' +
        'GdharnessRuntime="*res://addons/gdharness_runtime/runtime_autoload.gd"\n',
    );
    writeFileSync(join(project, 'main.tscn'), '[gd_scene format=3]\n\n[node name="Main" type="Node"]\n');
    cpSync(
      join('src', 'godot', 'addons', 'gdharness_runtime'),
      join(project, 'addons', 'gdharness_runtime'),
      { recursive: true },
    );
    await first.initialize('regression-test');
    await second.initialize('regression-test');
    const started = await run(first, {
      projectPath: project,
      op: 'start',
      headless: true,
      runtimeWaitMs: 30_000,
    });
    const game = asNumber(get(parseTextContent(started), 'runtime', 'pid'));
    await met.meet(game);

    const refusedStart = textOf(await run(second, { projectPath: project, op: 'start', headless: true }));
    assert.match(
      refusedStart ?? '',
      new RegExp(`The game with pid ${game} was started by the server of .*, which is running`),
      `a start over a live server's game is refused: ${refusedStart}`,
    );
    for (const args of [{ op: 'stop', pid: game }, { op: 'stop' }]) {
      const refused = textOf(await run(second, args));
      assert.match(refused ?? '', /was started by the server of/, `${JSON.stringify(args)}: ${refused}`);
    }
    assert.ok(isAlive(game), 'the first server keeps its game');

    const firstPid = first.child.pid;
    assert.ok(firstPid !== undefined, 'the server should have a pid');
    await killTheTree(firstPid);
    await delay(1_000);
    assert.ok(isAlive(game), 'a game outlives its server');
    const taken = parseTextContent(await run(second, { op: 'stop' }));
    assert.deepEqual(
      [get(taken, 'stopped'), get(taken, 'endedPid')],
      [true, game],
      `the next server of the folder takes the game over: ${JSON.stringify(taken)}`,
    );
    assert.equal(await met.gone(game, 10_000), true, `pid ${game} should be gone`);
  } finally {
    await met.end();
    await first.stop().catch(() => undefined);
    await second.stop();
    sweep(project);
    sweep(runtime);
  }
}

/**
 * A profiled run picked up from its note keeps its profile: the run holds where the keeper writes
 * it, since a stop takes the note away, so a run picked up has to take it from the note as it is.
 */
export async function testAPickedUpRunKeepsItsProfile(): Promise<void> {
  const gone: SpawnSyncReturns<string> = spawnSyncHidden(process.execPath, ['-e', ''], { encoding: 'utf8' });
  assert.ok(gone.pid > 0, 'the fixture needs a process that has been and gone');
  const runtimeDir = mkdtempSync(join(tmpdir(), 'gdharness-picked-up-profile-'));
  const project = join(runtimeDir, 'project');
  try {
    mkdirSync(join(runtimeDir, 'runs'), { recursive: true });
    mkdirSync(project);
    const startedAt = Date.now() - 60_000;
    const transcript = join(runtimeDir, 'runs', `run-${startedAt}.log`);
    writeFileSync(transcript, 'a profiled run\n');
    const profile = join(runtimeDir, 'runs', `run-${startedAt}.profile.json`);
    writeProfileFile(profile, {
      connected: true,
      startedAt,
      lastFrameAt: startedAt + 2000,
      frames: 40,
      complete: false,
      unreadable: 0,
      functions: {
        'res://main.gd::12::Main.each_frame': { calls: 40, selfSeconds: 0.004, totalSeconds: 0.004 },
      },
    });
    const had = process.env['GDHARNESS_RUNTIME_DIR'];
    process.env['GDHARNESS_RUNTIME_DIR'] = runtimeDir;
    try {
      writeRunRecord({
        pid: gone.pid,
        transcript,
        startedAt,
        startedBy: startedAt,
        projectPath: project,
        profile,
        arguments: ['--path', project],
        command: join(runtimeDir, 'godot.exe'),
        exitCode: 0,
        endedAt: startedAt + 2500,
      });
    } finally {
      if (had === undefined) {
        delete process.env['GDHARNESS_RUNTIME_DIR'];
      } else {
        process.env['GDHARNESS_RUNTIME_DIR'] = had;
      }
    }
    await withStdioServer(
      async (call) => {
        const answered = jsonOf(await call('editor_run', { op: 'profile' }), 'editor_run profile');
        const shown = JSON.stringify(answered);
        assert.deepEqual(
          [
            get(answered, 'running'),
            get(answered, 'frames'),
            asArray(get(answered, 'functions')).map((one) => [get(one, 'function'), get(one, 'calls')]),
          ],
          [false, 40, [['Main.each_frame', 40]]],
          `the profile the note named: ${shown}`,
        );
        // The project directory has no project.godot, as a git worktree removed after its run has
        // none: the profile is still answered, and what only the project could say is said as unknown.
        assert.match(
          String(get(answered, 'note')),
          /These are the 40 frames that arrived, summed, without the engine's own totals, which it sends only when the profiler is switched off\. The run's project is no longer at its path, so whether it had the gdharness runtime addon, .* cannot be read\./,
          shown,
        );
        assert.match(
          await call('editor_run', { op: 'profile', callersOf: 'each_frame' }),
          /^callersOf reads the project's scripts, and the run's project at .* has no project\.godot any more\./,
        );
      },
      { GDHARNESS_RUNTIME_DIR: runtimeDir, GDHARNESS_PROJECT: project },
    );
  } finally {
    sweep(runtimeDir);
  }
}

/**
 * The ending another server wrote into the note is the one this server answers with, whether it
 * was a code or a signal. A signal read back as nothing would say nobody was waiting on the run.
 */
export async function testARecordedEndingIsReadBack(): Promise<void> {
  const ended: SpawnSyncReturns<string> = spawnSyncHidden(process.execPath, ['-e', ''], { encoding: 'utf8' });
  assert.ok(ended.pid > 0, 'the fixture needs a process that has been and gone');
  const endings = [
    { recorded: { exitSignal: 'SIGKILL' }, exitCode: null, exitSignal: 'SIGKILL', said: /sent it SIGKILL/ },
    { recorded: { exitCode: 3 }, exitCode: 3, exitSignal: undefined, said: /stopped on its own/ },
  ];
  // Hours before this server starts, which is the state game-b read: the run stays named after it
  // is over, and a pid with adopted true reads the same for a run a moment old and one from the
  // morning unless the answer says when. Counted to now, its elapsedMs grew all day.
  const startedAt = Date.now() - 3 * 60 * 60 * 1000;
  const endedAt = startedAt + 20_000;
  for (const ending of endings) {
    const runtimeDir = mkdtempSync(join(tmpdir(), 'gdharness-recorded-ending-'));
    try {
      const runs = join(runtimeDir, 'runs');
      mkdirSync(runs, { recursive: true });
      const transcript = join(runs, 'run-1.log');
      writeFileSync(transcript, 'row 1: 42 wins\n');
      writeFileSync(
        runRecordPath(join(runtimeDir, 'project'), runtimeDir),
        JSON.stringify({
          pid: ended.pid,
          transcript,
          startedAt,
          startedBy: startedAt,
          projectPath: join(runtimeDir, 'project'),
          arguments: ['--headless', '--path', join(runtimeDir, 'project')],
          command: process.execPath,
          ...ending.recorded,
          endedAt,
        }),
        'utf8',
      );
      await withStdioServer(
        async (call) => {
          const output: unknown = jsonOf(await call('editor_output', { limit: 200 }), 'editor_output');
          assert.deepEqual(
            [get(output, 'startedAt'), get(output, 'endedAt'), get(output, 'elapsedMs')],
            [new Date(startedAt).toISOString(), new Date(endedAt).toISOString(), 20_000],
            `how long it ran, not how long ago it began: ${JSON.stringify(output)}`,
          );
          const run = get(jsonOf(await call('editor_status', {}), 'editor_status'), 'game', 'run');
          assert.deepEqual(
            [get(run, 'pid'), get(run, 'adopted'), get(run, 'startedAt'), get(run, 'endedAt')],
            [ended.pid, true, new Date(startedAt).toISOString(), new Date(endedAt).toISOString()],
            `the status says when the run it names began and ended: ${JSON.stringify(run)}`,
          );
          assert.equal(get(output, 'running'), false, JSON.stringify(output));
          assert.equal(get(output, 'exitCode'), ending.exitCode, JSON.stringify(output));
          assert.equal(get(output, 'exitSignal'), ending.exitSignal, JSON.stringify(output));
          assert.equal(
            get(output, 'endedUnwatched'),
            undefined,
            `its ending was recorded: ${JSON.stringify(output)}`,
          );
          assert.match(text(get(output, 'note')), ending.said, JSON.stringify(output));
        },
        { GDHARNESS_RUNTIME_DIR: runtimeDir, GDHARNESS_PROJECT: join(runtimeDir, 'project') },
      );
    } finally {
      sweep(runtimeDir);
    }
  }
}

/**
 * A run whose keeper is still looking for the process its game restarted itself into is waited for.
 *
 * The keeper writes `endingAt` as the game exits and then lists processes, which a loaded Windows
 * machine is allowed fifteen seconds for. A server asking meanwhile met a process gone with nothing
 * recorded, waited the two seconds an exit takes to be written, and settled the run as ended with no
 * code while the successor carried it on. Here the keeper's answer comes three seconds after the
 * exit, which is past those two.
 */
export async function testARestartBeingLookedForIsWaitedFor(): Promise<void> {
  const ended: SpawnSyncReturns<string> = spawnSyncHidden(process.execPath, ['-e', ''], { encoding: 'utf8' });
  assert.ok(ended.pid > 0, 'the fixture needs a process that has been and gone');
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-restart-sought-'));
  const project = join(runtimeDir, 'project');
  const successor = spawnHidden(
    process.execPath,
    ['-e', 'setInterval(() => {}, 1000)', '--', '--path', project],
    {
      stdio: 'ignore',
    },
  );
  try {
    const pid = successor.pid ?? 0;
    assert.ok(pid > 0, 'the stand-in successor should have started');
    const began = (await startTimesOf([pid])).get(pid);
    assert.ok(began !== undefined, 'the platform should date the stand-in successor');
    const runs = join(runtimeDir, 'runs');
    mkdirSync(runs, { recursive: true });
    const transcript = join(runs, 'run-1.log');
    writeFileSync(transcript, 'the first process restarts\n');
    const startedAt = Date.now() - 10_000;
    const note = {
      pid: ended.pid,
      transcript,
      startedAt,
      startedBy: startedAt,
      projectPath: project,
      arguments: ['--headless', '--path', project],
      command: process.execPath,
    };
    const where = runRecordPath(project, runtimeDir);
    const exitedAt = Date.now();
    writeFileSync(where, JSON.stringify({ ...note, endingAt: exitedAt }), 'utf8');
    await withStdioServer(
      async (call) => {
        const answered = delay(3_000).then(() => {
          writeFileSync(
            where,
            JSON.stringify({
              ...note,
              pid,
              startedBy: began,
              restartedFrom: [{ pid: ended.pid, exitCode: 0, endedAt: exitedAt }],
            }),
            'utf8',
          );
        });
        const output: unknown = jsonOf(await call('editor_output', {}), 'editor_output');
        await answered;
        assert.equal(
          get(output, 'running'),
          true,
          `waited for the keeper's answer: ${JSON.stringify(output)}`,
        );
        assert.equal(get(output, 'pid'), pid, JSON.stringify(output));
        assert.equal(get(output, 'endedUnwatched'), undefined, JSON.stringify(output));
      },
      { GDHARNESS_RUNTIME_DIR: runtimeDir, GDHARNESS_PROJECT: project },
    );
  } finally {
    successor.kill();
    sweep(runtimeDir);
  }
}

/**
 * A run whose keeper is alive and has not yet written the exit is waited for. One whose keeper has
 * gone is settled after the two seconds an exit takes to be written.
 *
 * On Windows a keeper starting its game through the desktop helper hears of the exit only once the
 * helper's PowerShell has gone as well, which a loaded machine took more than two seconds for, and
 * a game that had quit cleanly was answered as ended with no code and a keeper ended before it. The
 * stand-in keeper here writes the code four seconds after the game is gone.
 */
export async function testAnExitTheKeeperIsStillWritingIsWaitedFor(): Promise<void> {
  const ended: SpawnSyncReturns<string> = spawnSyncHidden(process.execPath, ['-e', ''], { encoding: 'utf8' });
  assert.ok(ended.pid > 0, 'the fixture needs a process that has been and gone');
  const goneKeeper: SpawnSyncReturns<string> = spawnSyncHidden(process.execPath, ['-e', ''], {
    encoding: 'utf8',
  });
  const keeper = spawnHidden(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-exit-written-'));
  try {
    for (const [keeperPid, writtenAfter] of [
      [keeper.pid ?? 0, 4_000],
      [goneKeeper.pid, null],
    ] as const) {
      const project = join(runtimeDir, `project-${String(keeperPid)}`);
      const runs = join(runtimeDir, 'runs');
      mkdirSync(runs, { recursive: true });
      const transcript = join(runs, `run-${String(keeperPid)}.log`);
      writeFileSync(transcript, 'the game quits\n');
      const startedAt = Date.now() - 10_000;
      const note = {
        pid: ended.pid,
        transcript,
        startedAt,
        startedBy: startedAt,
        projectPath: project,
        keeperPid,
        arguments: ['--headless', '--path', project],
        command: process.execPath,
      };
      const where = runRecordPath(project, runtimeDir);
      writeFileSync(where, JSON.stringify(note), 'utf8');
      await withStdioServer(
        async (call) => {
          const written =
            writtenAfter === null
              ? Promise.resolve()
              : delay(writtenAfter).then(() => {
                  writeFileSync(where, JSON.stringify({ ...note, exitCode: 3, endedAt: Date.now() }), 'utf8');
                });
          const asked = Date.now();
          const output: unknown = jsonOf(await call('editor_output', {}), 'editor_output');
          const took = Date.now() - asked;
          await written;
          if (writtenAfter === null) {
            assert.deepEqual(
              [get(output, 'running'), get(output, 'exitCode'), get(output, 'endedUnwatched')],
              [false, null, true],
              `a keeper that has gone writes nothing, and the run is settled: ${JSON.stringify(output)}`,
            );
            assert.ok(took < 10_000, `without waiting the twenty seconds out: ${String(took)}ms`);
          } else {
            assert.deepEqual(
              [get(output, 'running'), get(output, 'exitCode'), get(output, 'endedUnwatched')],
              [false, 3, undefined],
              `the exit the live keeper wrote late: ${JSON.stringify(output)}`,
            );
          }
        },
        { GDHARNESS_RUNTIME_DIR: runtimeDir, GDHARNESS_PROJECT: project },
      );
    }
  } finally {
    keeper.kill();
    sweep(runtimeDir);
  }
}

/**
 * A run whose server went away is answered with what it printed, not with "No game is running".
 *
 * The MCP server reconnects on its own schedule. A run that lives in that process goes with it: a
 * reconnect killed the game and took the log with it, and `editor_output`
 * afterwards said no game was running: true about the process, and silent about the forty
 * minutes of bench output that had just been dropped. A project lost two sweeps this way in one
 * session, a six-setting one after a single row and a nine-cell one after five cells.
 *
 * Asserted from the disk side, with no engine in it, because the half worth pinning here is what
 * a fresh server does with a run it did not start: read the note, read the transcript, and say
 * which of the two kinds of not-running this is. A run that ended with nobody waiting on it has
 * no exit code anywhere, and saying so beats reporting a zero nobody collected.
 */
export async function testARunEndedUnwatchedIsStillReadable(): Promise<void> {
  const runtimeDir = mkdtempSync(join(tmpdir(), 'gdharness-unwatched-'));
  try {
    const runs = join(runtimeDir, 'runs');
    mkdirSync(runs, { recursive: true });
    const transcript = join(runs, 'run-1.log');
    writeFileSync(
      transcript,
      'row 1: 42 wins\nERROR: the bench fell over\n   at: res://bench.gd:12\nrow 2: 17 wins\n',
    );

    // A process that has certainly ended: spawned to exit at once and waited for right here, so
    // the number names nothing by the time the server reads it.
    const ended: SpawnSyncReturns<string> = spawnSyncHidden(process.execPath, ['-e', ''], {
      encoding: 'utf8',
    });
    assert.ok(ended.pid > 0, 'the fixture needs a process that has been and gone');

    writeFileSync(
      runRecordPath(join(runtimeDir, 'project'), runtimeDir),
      JSON.stringify({
        pid: ended.pid,
        transcript,
        startedAt: Date.now() - 60_000,
        startedBy: Date.now() - 60_000,
        projectPath: join(runtimeDir, 'project'),
        arguments: ['--headless', '--path', join(runtimeDir, 'project')],
        command: process.execPath,
      }),
      'utf8',
    );

    await withStdioServer(
      async (call) => {
        const answered = await call('editor_output', { limit: 200 });
        assert.doesNotMatch(
          answered,
          /No game/,
          `a run the server did not start is still a run it can answer about: ${answered}`,
        );
        const output: unknown = jsonOf(answered, 'editor_output');
        assert.equal(get(output, 'running'), false, JSON.stringify(output));
        assert.equal(get(output, 'endedUnwatched'), true, JSON.stringify(output));
        // Nobody saw it end, so how long it ran is not known: left out rather than counted to now.
        assert.deepEqual(
          [typeof get(output, 'startedAt'), get(output, 'endedAt'), get(output, 'elapsedMs')],
          ['string', undefined, undefined],
          `a run whose end nobody saw has no length: ${JSON.stringify(output)}`,
        );
        assert.equal(
          get(output, 'exitCode'),
          null,
          `nobody was waiting on it, so there is no code to report: ${JSON.stringify(output)}`,
        );
        assert.match(
          text(get(output, 'note')),
          /^This run was started by another server, the one this server replaced, and it ended with nothing here waiting on it/,
          `saying whose run it was: ${text(get(output, 'note'))}`,
        );
        assert.equal(get(output, 'errors'), 1, JSON.stringify(output));
        assert.equal(
          get(output, 'transcript'),
          transcript,
          `the file holding the whole run is named, since the entries are capped and it is not: ${JSON.stringify(output)}`,
        );

        // And when the cap actually drops something, the answer says where the rest is rather than
        // leaving a count of what it left out. A project watching a long bench went looking for a
        // second channel and found the engine's own log, which every engine start rotates away.
        const capped: unknown = JSON.parse(await call('editor_output', { limit: 1 }));
        assert.ok(asNumber(get(capped, 'omitted')) > 0, JSON.stringify(capped));
        // Over, so the file is whole: reported from game-b as a note on a run stopped a moment
        // before that still said the transcript was being written, and told a caller to watch it.
        assert.match(
          text(get(capped, 'note')),
          /Everything this run printed is in .*run-1\.log, uncapped and complete, since the run is over\./,
          `a capped answer points at the uncapped file, whole now the run is over: ${JSON.stringify(capped)}`,
        );
        assert.match(
          transcriptNote('run-2.log', true),
          /^Everything this run has printed is in run-2\.log, uncapped and still being written\. Read it for output, not for whether the run is alive/,
          'while the run goes on, the file is still being written and is no reading of whether it is alive',
        );

        const printed = asArray(get(output, 'entries')).map((entry) => text(get(entry, 'text')));
        assert.ok(
          printed.some((line) => line.includes('row 1: 42 wins')),
          `every row it printed is still readable:\n${JSON.stringify(output, null, 2)}`,
        );
        assert.ok(
          printed.some((line) => line.includes('row 2: 17 wins')),
          `including the ones after the error:\n${JSON.stringify(output, null, 2)}`,
        );
      },
      { GDHARNESS_RUNTIME_DIR: runtimeDir, GDHARNESS_PROJECT: join(runtimeDir, 'project') },
    );

    // A server that cannot name a project at all does not get to claim this one either, which is
    // the half that was missing. Read as "any record is mine", "I have no project" let a regression
    // suite, whose servers are started exactly like this, adopt a bench belonging to another
    // project on this machine and end it to start its own: six times in fifty minutes, silently,
    // while its owner bisected their own code. The note says whose the run is. A server that
    // cannot answer that question answers the one it can.
    await withStdioServer(
      async (call) => {
        const said = await call('editor_output', { limit: 200 });
        assert.match(
          said,
          /No game of this server's is running/,
          'a server with no project of its own owns no run it merely found',
        );
        // And says which of the two it is. "No game is running" would be true about this server
        // and false about the machine, which is how somebody who has just started a game reads an
        // answer about somebody else's run as an answer about theirs.
        assert.match(said, /is recorded on this machine/, `the run that is there is named: ${said}`);
        assert.match(said, /without GDHARNESS_PROJECT/, `and why it is not this server's: ${said}`);
      },
      { GDHARNESS_RUNTIME_DIR: runtimeDir },
    );

    // The note is per machine, not per project, so a server serving something else must not
    // answer about this run. The right shape about the wrong game is the worst answer available.
    await withStdioServer(
      async (call) => {
        const said = await call('editor_output', { limit: 200 });
        assert.match(
          said,
          /No game of this server's is running/,
          'a run recorded against another project is not this server’s to report',
        );
        assert.match(said, /this server serves .*elsewhere/, `naming what it does serve: ${said}`);
        // Ending it is the half that matters: this is the call that used to kill it.
        // Without a projectPath, because stop is about the run this server is holding and the
        // refusal comes from whose the recorded run is, not from what the caller said it was.
        const refused = await call('editor_run', { op: 'stop' });
        assert.match(refused, /not this server's to answer for or to end/, refused);
        // The third situation, which this answered as either of the other two. A game the editor
        // is playing is reached by asking the editor, so with none connected a run that is alive
        // on screen is invisible here. Ordinary rather than exotic now that a played game outlives
        // a reconnect: the addon takes up to half a minute to dial back in, and during that window
        // a caller is told nothing is running about a game they are watching. Reported downstream
        // by a session that killed its own game by pid rather than tell the two apart.
        assert.match(refused, /No editor is connected/, `the reason it cannot see one: ${refused}`);
        assert.match(
          refused,
          /editor_status says whether one is on its way/,
          `and what to read to know when it can: ${refused}`,
        );
      },
      { GDHARNESS_RUNTIME_DIR: runtimeDir, GDHARNESS_PROJECT: join(runtimeDir, 'elsewhere') },
    );
  } finally {
    sweep(runtimeDir);
  }
}

/**
 * A live run belonging to somewhere else is still printing after a start that is not its own.
 *
 * The ownership guard is asserted elsewhere against a record naming a process that has been and
 * gone, which proves the refusal is reachable and nothing more: a dead pid is refused by every
 * guard there is, including ones that are not about ownership at all, so that fixture would pass
 * against a build that signals every live foreign run it finds. The incident was a live one.
 *
 * `editor_run start` is the call that did it. It ends this server's going run of the same place before
 * it decides how to start anything, which is above the engine and above the editor, so this needs
 * neither: what is being measured is whether the foreign process is alive afterwards.
 *
 * Alive is asserted by what the bench writes, not by asking whether the pid is still there. The
 * fix's own `alive()` would be answering a question about itself, and a process can be a corpse
 * the operating system has not finished burying. A bench that has printed since the call is a
 * bench that was still running when the call went through it.
 */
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

  // The same instrument against a run this server does own, which is what makes the assertions
  // above mean anything. Without it they are satisfied by a start that ends nothing at all: a
  // broken `endActiveGame`, an `editor_run` that refuses everything, a server that never read the
  // record. The guard is that this run is somebody else's, so the witness is the same call
  // killing the same bench when it is not.
  const ours = await benchThroughAStart('mine');
  assert.match(ours.answer, /endedPreviousRun/, `a start does end this server's own run: ${ours.answer}`);
  assert.equal(ours.keptPrinting, false, 'and the bench standing in for it stops printing');
}

/**
 * A live bench recorded as belonging to `owner`, put through one `editor_run start` of `mine`.
 *
 * Alive is reported by what the bench writes, not by asking whether the pid is still there. The
 * fix's own `alive()` would be answering a question about itself, and a process can be a corpse
 * the operating system has not finished burying.
 */
async function benchThroughAStart(
  owner: 'mine' | 'theirs',
): Promise<{ answer: string; keptPrinting: boolean; exitCode: number | null; said: string }> {
  const runtimeDir = mkdtempSync(join(tmpdir(), 'gdharness-foreign-runtime-'));
  const mine = join(runtimeDir, 'mine');
  const ticks = join(runtimeDir, 'bench.log');
  mkdirSync(join(runtimeDir, 'runs'), { recursive: true });
  mkdirSync(mine, { recursive: true });
  mkdirSync(join(runtimeDir, 'theirs'), { recursive: true });
  // A runnable project, not just a directory with a project.godot in it. A start that refuses for
  // want of a main scene never reaches the block that ends the recorded run, so the foreign half
  // of this fixture would pass against a server that kills everything it finds.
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

  // It prints as it goes and does not stop, which is the shape of the run that was being lost and
  // the only thing here that can testify to being alive. It carries the recorded project on its
  // command line because that is what makes it the recorded run rather than a pid that matches:
  // a bench the identity check disowns would be spared for a reason this fixture is not about.
  const recorded = join(runtimeDir, owner);
  const benchErrors = join(runtimeDir, 'bench.err');
  const bench = spawnHidden(
    process.execPath,
    [
      // The long spelling of the eval flag: `-e` is how the engine this stands in for is told to
      // come up as an editor, and an editor is disowned by the identity check for a reason this
      // fixture is not about.
      '--eval',
      // A write refused while the test reads the file, or while an antivirus scanner holds it, is
      // skipped rather than thrown: thrown from a timer it ends the bench, which then reads exactly
      // like a bench somebody killed.
      "const {appendFileSync}=require('node:fs');" +
        `setInterval(() => { try { appendFileSync(${JSON.stringify(ticks)}, 'tick\\n'); } catch {} }, 25);`,
      recorded,
    ],
    { stdio: ['ignore', 'ignore', openSync(benchErrors, 'w')] },
  );
  const benchPid = bench.pid;
  assert.ok(benchPid !== undefined, 'the fixture needs a live process to stand in for the bench');
  // When the bench actually started, rather than a round number in the past. A record is written by
  // the call that spawned the engine, so the two are the same moment, and a note claiming a run
  // began a minute before its own process describes a state that cannot occur. The identity check
  // reads exactly that gap to tell a run from a number that came round to something else, so a
  // fixture backdating it is asking to be disowned for a reason it is not about.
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

    // By size, and the last size when the file is held at the moment of asking.
    let lastSize = 0;
    const printed = (): number => {
      try {
        lastSize = statSync(ticks).size;
      } catch {
        // Not written yet, or held by the bench's own write.
      }
      return lastSize;
    };
    // Waited for rather than assumed: a bench that had not yet written its first line would make
    // the comparison below read as dead whatever happened to it.
    for (let waited = 0; printed() === 0 && waited < 2000; waited += 25) await delay(25);
    assert.ok(printed() > 0, 'the bench should be printing before anything is asked of the server');

    let answer = '';
    await withStdioServer(
      async (call) => {
        answer = await call('editor_run', { op: 'start', projectPath: mine, headless: true });
      },
      { GDHARNESS_RUNTIME_DIR: runtimeDir, GDHARNESS_PROJECT: mine, GODOT_PATH: standInEngine() },
    );

    // Waited on up to three seconds for one more line rather than read once after a quarter of one:
    // a bench descheduled on a loaded runner prints again within that, and a killed one never does.
    // A live bench answers on its next tick, so the wait costs a passing run nothing.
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

/**
 * The run keeps going when the server that started it is killed, and the next one picks it up.
 *
 * The reproduction as it was reported: start a headless run, have the server go away under it,
 * and find the game dead and its output gone. A run started through `editor_run start` outliving
 * a reconnect is the whole ask, so this kills the server outright, which is the worst version of
 * what a reconnect does, and then asks a fresh server what is running.
 */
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
  // The project is named, as every configured server names it: picking a run back up is a claim
  // about whose run it is, and a server that cannot make that claim does not get to.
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
    // Prints as it goes and keeps going, which is the shape of the bench that was being lost:
    // rows land one at a time and the run is expected to still be there between them.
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
      // A reconnect as the harness actually performs one: stdin ends, and the server shuts itself
      // down through the same path a SIGINT takes. Not a kill, which is the weaker test and the
      // wrong one. A killed server runs no shutdown at all, so it cannot exercise the thing that
      // used to end these runs: the server killed the game itself on the way out, deliberately,
      // in its own cleanup. Reintroducing that line would leave a SIGKILL test green and every
      // real reconnect fatal, which is how this was shipped in the first place. Ending stdin is
      // also the only portable way to ask for a graceful stop: on Windows a SIGTERM through Node
      // is a TerminateProcess and runs no handlers either.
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
      // Not left to hang if the shutdown path is what broke: the assertions below say more about
      // why than a test that times out with nothing printed.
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
      // A live run is the only time processor time could be answered, so it is the only time an
      // unasked read could go and get it. Answering it on every read costs a subprocess, and on
      // Windows that is a PowerShell start: in this path it slowed each call enough to time others
      // out, and what failed were the fixtures that ask Windows about a process, queueing behind
      // the same mechanism. Asserted here rather than beside a run that has finished, where the
      // field is absent whatever the default is and the check could never fail.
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

/**
 * A run of another project, started by naming its projectPath, is still the run of the server that
 * replaces the one that started it.
 *
 * Reported by game-b on 1.1.21: its server, serving one project, started a run of a worktree
 * beside it by naming the worktree's path. The harness replaced the server a few seconds later, and
 * the successor refused editor_output and editor_run stop as "not this server's to answer for or to
 * end" while runtime_invoke reached the same game. The note was kept under the run's project, and
 * the successor looked under its own. A server serving a third project is still refused, which is
 * the refusal that keeps one project's server from ending another's bench.
 */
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
