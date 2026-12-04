import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  bootNotePath,
  halfAsLongAgain,
  LONGEST_SIZED_WAIT_MS,
  MAIN_SCENE,
  readBootNote,
  waitSizedTo,
  writeBootNote,
} from '../../src/boot-note.js';
import { EngineSlots, SLOT_COUNT_VARIABLE } from '../../src/engine-slots.js';
import { tryOsLock } from '../../src/os-lock.js';
import { ANNOUNCE_BUDGET_MS, RUNTIME_PROTOCOL } from '../../src/runtime-client.js';
import { runtimeVerdict } from '../../src/server/game-announce.js';
import { CRASH_EXIT_GRACE_MS } from '../../src/server/run-wait.js';
import { SERVER_VERSION } from '../../src/server-version.js';
import { installAddons, shippedRuntimeDigest } from '../../src/setup.js';
import type { ChildProcess } from '../../src/spawn.js';
import { spawnHidden } from '../../src/spawn.js';
import { HIDDEN_SPAWN_PRELUDE } from '../support/hidden-spawn.js';
import { asArray, asNumber, get, text } from '../support/json.js';
import { parseTextContent, textOf } from '../support/json-rpc.js';
import { MetProcesses } from '../support/met.js';
import { announceAPlayedGame, killTheTree } from '../support/regression/other-project-editor.js';
import {
  ENGINE_CALL_TIMEOUT_MS,
  stopItsRun,
  WINDOWED_BOOT_MS,
  windowedRunRefused,
} from '../support/regression/played-games.js';
import { endGame, FAKE_EDITOR_PID, withAPlayingEditor } from '../support/regression/playing-editor.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { writeTree } from '../support/regression/scene-trees.js';
import { cameTrue, isHeld } from '../support/regression/stand-in-engines.js';
import { withStdioServer } from '../support/regression/stdio-server.js';
import { delay } from '../support/regression/waiting.js';
import { reservePort, ServerProcess } from '../support/server.js';
import { leftInSlots, slotCountForEngines } from '../support/slots.js';
import { sweep } from '../support/sweep.js';

/**
 * A wait answers once the game has printed a crash report, though its process lives on. Windows
 * holds a crashed engine while it reports it, so the game here prints a report and keeps running.
 */
export async function testAWaitAnswersOnceTheGameHasCrashed(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('crashed wait regression skipped (Godot not found)');
    return;
  }
  const projectDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-crashed-wait-'));
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-crashed-wait-rt-'));
  try {
    writeTree(projectDir, {
      'project.godot':
        'config_version=5\n\n[application]\nconfig/name="CrashedWait"\nrun/main_scene="res://main.tscn"\n',
      'main.gd':
        'extends Node\n\n\nfunc _ready() -> void:\n\tprinterr("CrashHandlerException: Program crashed with signal 4")\n' +
        '\tprinterr("Dumping the backtrace.")\n\tprint("held")\n',
      'main.tscn':
        '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n' +
        '[node name="Main" type="Node"]\nscript = ExtResource("1")\n',
    });
    await withStdioServer(
      async (call) => {
        const started: unknown = JSON.parse(
          await call(
            'editor_run',
            { projectPath: projectDir, op: 'start', headless: true, runtimeWaitMs: 0 },
            ENGINE_CALL_TIMEOUT_MS,
          ),
        );
        assert.equal(get(started, 'started'), true, JSON.stringify(started));
        const began = Date.now();
        const waited: unknown = JSON.parse(
          await call('editor_run', { op: 'wait', timeoutMs: 60_000 }, ENGINE_CALL_TIMEOUT_MS),
        );
        const tookMs = Date.now() - began;
        const read = JSON.stringify(waited);
        assert.equal(get(waited, 'running'), true, read);
        assert.match(
          text(get(waited, 'note')),
          /^The wait answered after \d+ms because the game crashed and printed its crash report, under entries\. Its process has not ended yet/,
          read,
        );
        assert.ok(
          tookMs >= CRASH_EXIT_GRACE_MS && tookMs < CRASH_EXIT_GRACE_MS + 15_000,
          `the wait answered after ${String(tookMs)}ms, its grace and not its budget: ${read}`,
        );
        assert.ok(
          asArray(get(waited, 'entries')).some(
            (entry) =>
              get(entry, 'severity') === 'error' && text(get(entry, 'text')).includes('Program crashed'),
          ),
          read,
        );
        const stopped: unknown = JSON.parse(await call('editor_run', { op: 'stop' }, ENGINE_CALL_TIMEOUT_MS));
        assert.equal(get(stopped, 'stopped'), true, JSON.stringify(stopped));
      },
      { GODOT_PATH: godotPath, GDHARNESS_RUNTIME_DIR: runtimeDir },
    );
  } finally {
    sweep(projectDir);
    sweep(runtimeDir);
  }
}

/**
 * The flags reach the engine. A leaked object tells them apart, since the engine names the leaked
 * instance only when verbose.
 */
export async function testEngineFlagsReachTheEngine(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('engine flags regression skipped (Godot not found)');
    return;
  }
  const projectDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-engine-flags-'));
  try {
    writeFileSync(
      join(projectDir, 'project.godot'),
      'config_version=5\n\n[application]\nconfig/name="Flags"\nrun/main_scene="res://main.tscn"\n',
    );
    writeFileSync(
      join(projectDir, 'main.gd'),
      'extends Node\n\nvar kept: Object\n\n\nfunc _ready() -> void:\n\tkept = Object.new()\n' +
        '\tprint("booted")\n\tget_tree().quit.call_deferred()\n',
    );
    writeFileSync(
      join(projectDir, 'main.tscn'),
      '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n' +
        '[node name="Main" type="Node"]\nscript = ExtResource("1")\n',
    );
    const saidIn = (answer: unknown): string =>
      asArray(get(answer, 'entries'))
        .flatMap((entry) => [text(get(entry, 'text')), ...asArray(get(entry, 'detail') ?? []).map(text)])
        .join('\n');
    await withStdioServer(
      async (call) => {
        // A started run is read back whole, prints included, so verbosity shows in the same answer.
        const run = async (asked: Record<string, unknown>): Promise<{ started: unknown; said: string }> => {
          const started: unknown = JSON.parse(
            await call(
              'editor_run',
              { projectPath: projectDir, op: 'start', headless: true, runtimeWaitMs: 1000, ...asked },
              ENGINE_CALL_TIMEOUT_MS,
            ),
          );
          const ended: unknown = JSON.parse(
            await call('editor_run', { op: 'wait', timeoutMs: 30_000 }, ENGINE_CALL_TIMEOUT_MS),
          );
          assert.equal(get(ended, 'running'), false, `the run quits on its own: ${JSON.stringify(ended)}`);
          const said = saidIn(ended);
          assert.match(said, /booted/, `the run reached the script: ${said}`);
          assert.match(said, /ObjectDB instance was leaked/, `and the leak is reported: ${said}`);
          return { started, said };
        };
        const misplaced = await run({ args: ['--verbose'] });
        assert.doesNotMatch(
          misplaced.said,
          /Leaked instance:/,
          'the engine does not read it behind the separator',
        );
        assert.match(
          text(get(misplaced.started, 'argsNote')),
          /--verbose is a flag the engine reads, and args goes to the game after --/,
          `and the answer says so: ${JSON.stringify(misplaced.started)}`,
        );
        const verbose = await run({ engineArgs: ['--verbose'] });
        assert.match(verbose.said, /Leaked instance: Object/, 'given as an engine flag, it is read');
        assert.equal(get(verbose.started, 'argsNote'), undefined, JSON.stringify(verbose.started));

        // A check's answer keeps only the problems, except for a verbose run, whose additions are
        // ordinary lines.
        const check = async (asked: Record<string, unknown>): Promise<unknown> =>
          JSON.parse(
            await call(
              'editor_run',
              { projectPath: projectDir, op: 'check', ...asked },
              ENGINE_CALL_TIMEOUT_MS,
            ),
          );
        const plain = await check({});
        assert.match(saidIn(plain), /ObjectDB instance was leaked/, JSON.stringify(plain));
        assert.deepEqual(
          asArray(get(plain, 'entries')).filter((entry) => get(entry, 'severity') === 'info'),
          [],
          `a plain check answers with problems alone: ${JSON.stringify(plain)}`,
        );
        const verboseCheck = await check({ engineArgs: ['--verbose'] });
        assert.match(
          saidIn(verboseCheck),
          /Leaked instance: Object/,
          `a verbose check answers with what verbose added: ${JSON.stringify(verboseCheck)}`,
        );
        assert.equal(get(verboseCheck, 'booted'), true, JSON.stringify(verboseCheck));
        assert.equal(get(verboseCheck, 'argsNote'), undefined, JSON.stringify(verboseCheck));
        // The command line the check ran, so a caller sees where each flag went.
        const ran = asArray(get(verboseCheck, 'arguments')).map(text);
        assert.deepEqual(
          ran.slice(ran.indexOf('--quit-after')),
          ['--quit-after', '3', '--verbose'],
          `a check names what it ran: ${JSON.stringify(verboseCheck)}`,
        );
        const misplacedCheck = await check({ args: ['--verbose'] });
        assert.match(
          text(get(misplacedCheck, 'argsNote')),
          /--verbose is a flag the engine reads, and args goes to the game after --/,
          `a check says so as a start does: ${JSON.stringify(misplacedCheck)}`,
        );
        assert.deepEqual(
          asArray(get(misplacedCheck, 'arguments')).map(text).slice(-2),
          ['--', '--verbose'],
          `and its command line shows the flag behind the separator: ${JSON.stringify(misplacedCheck)}`,
        );
      },
      { GODOT_PATH: godotPath },
    );
  } finally {
    sweep(projectDir);
  }
}

/**
 * A played run whose errors reach nothing here gives no verdict on them: the editor's debugger relays
 * what a game prints, not what it reports, so with no runtime report `clean` stays out of the answer.
 */
export async function testAPlayedRunWithNoReportGivesNoVerdict(): Promise<void> {
  let playing = false;
  await withAPlayingEditor(
    ({ adapter }) =>
      (tool) => {
        if (tool === 'play_scene') {
          playing = true;
          return { ok: true, playing: true, scenePath: 'res://main.tscn', debugPort: adapter };
        }
        if (tool === 'stop_playing') {
          const was = playing;
          playing = false;
          return { ok: true, wasPlaying: was, playing: false };
        }
        if (tool === 'playing_status') {
          return { ok: true, playing, scenePath: '', debugPort: adapter };
        }
        return { ok: true };
      },
    async ({ server, project }) => {
      const started = parseTextContent(
        await server.request(
          'tools/call',
          {
            name: 'editor_run',
            arguments: { projectPath: project, op: 'start', headless: false, runtimeWaitMs: 500 },
          },
          ENGINE_CALL_TIMEOUT_MS,
        ),
      );
      assert.equal(
        get(started, 'through'),
        'editor',
        `played through the editor: ${JSON.stringify(started)}`,
      );

      const output = parseTextContent(
        await server.request('tools/call', { name: 'editor_output', arguments: {} }),
      );
      const said = JSON.stringify(output);
      assert.equal(get(output, 'errors'), 0, `what was heard is still counted: ${said}`);
      assert.equal(get(output, 'clean'), undefined, `and no verdict is given on what was not: ${said}`);
      assert.equal(get(output, 'errorsUnread'), true, `said as a field of its own: ${said}`);
      assert.match(said, /no report from its game's runtime addon has been found/, said);

      const stopped = parseTextContent(
        await server.request(
          'tools/call',
          { name: 'editor_run', arguments: { op: 'stop' } },
          ENGINE_CALL_TIMEOUT_MS,
        ),
      );
      assert.equal(get(stopped, 'stopped'), true, `the stop ends it: ${JSON.stringify(stopped)}`);
      assert.equal(
        get(stopped, 'clean'),
        undefined,
        `and gives no verdict either: ${JSON.stringify(stopped)}`,
      );
      assert.equal(get(stopped, 'errorsUnread'), true, JSON.stringify(stopped));
    },
  );
}

/** A play waits a minute at most for a slot, and asks the editor to play nothing when none comes free. */
export async function testAPlayOnAFullMachineAnswersInsideItsWait(): Promise<void> {
  const slots = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-played-busy-'));
  const taken = tryOsLock(join(slots, '0.held'));
  assert.ok(taken, 'the case takes the one slot');
  const asked: string[] = [];
  try {
    await withAPlayingEditor(
      () => (tool) => {
        asked.push(tool);
        return { ok: true };
      },
      async ({ start }) => {
        // Shorter than the minute a start waits for a slot, which is the wait it gets.
        const { answer, waitedMs } = await start(45_000);
        const refused = text(get(answer, 'refused'));
        assert.ok(
          refused.includes(
            `The game could not be played: the one engine slot on this machine (${slots}) stayed in use for 60 s, as long as a start waits for one.`,
          ),
          JSON.stringify(answer),
        );
        assert.ok(waitedMs >= 60_000 && waitedMs < 75_000, `it answered after ${String(waitedMs)} ms`);
        assert.ok(!asked.includes('play_scene'), `the editor was asked to play nothing: ${asked.join(', ')}`);
      },
      { env: { GODOT_ENGINE_SLOTS: slots, [SLOT_COUNT_VARIABLE]: '1' } },
    );
  } finally {
    taken.release();
    sweep(slots);
  }
}

export async function testAPlayedGameHoldsAnEngineSlot(): Promise<void> {
  for (const announces of [true, false]) {
    const round = announces ? 'a game that announces' : 'a game that never announces';
    const slots = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-played-slot-'));
    const lock = join(slots, '0.held');
    const held: { game: ChildProcess | null } = { game: null };
    const atThePlay: { held: boolean | null } = { held: null };
    try {
      await withAPlayingEditor(
        ({ adapter, project, runtimeDir }) =>
          (tool) =>
            answerAsAnEditorPlayingAGameInASlot(tool, {
              lock,
              held,
              announces,
              adapter,
              project,
              runtimeDir,
              atThePlay,
            }),
        async ({ start }) => {
          await start(announces ? 5_000 : 300);
          assert.equal(atThePlay.held, true, `${round}: the server holds the slot as it asks for the play`);
          if (!announces) {
            assert.deepEqual(leftInSlots(slots), [], `${round}: the slot is given back once the wait ends`);
            return;
          }
          assert.ok(
            isHeld(lock),
            `${round}: the slot stays held for the game once the wait has ended, as the game runs`,
          );
          await endGame(held.game);
          assert.ok(
            await cameTrue(() => !isHeld(lock), 15_000),
            `${round}: and it is free once the game has gone`,
          );
          const taker = new EngineSlots(slots, 1);
          const taken = taker.takeFree();
          assert.equal(taken, lock, `${round}: and a take gets it`);
          taker.release(lock);
        },
        { held, env: { GODOT_ENGINE_SLOTS: slots, GODOT_ENGINE_SLOT_COUNT: '1' } },
      );
    } finally {
      await endGame(held.game);
      sweep(slots);
    }
  }
}

interface PlayedGameInASlot {
  readonly lock: string;
  readonly held: { game: ChildProcess | null };
  readonly announces: boolean;
  readonly adapter: number;
  readonly project: string;
  readonly runtimeDir: string;
  readonly atThePlay: { held: boolean | null };
}

function answerAsAnEditorPlayingAGameInASlot(tool: string, play: PlayedGameInASlot): Record<string, unknown> {
  if (tool === 'play_scene') {
    play.atThePlay.held = isHeld(play.lock);
    const game = spawnHidden(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      stdio: 'ignore',
    });
    play.held.game = game;
    if (play.announces) {
      announceAPlayedGame(game, play.runtimeDir, play.project);
    }
    return { ok: true, playing: true, scenePath: 'res://main.tscn', debugPort: play.adapter };
  }
  if (tool === 'playing_status') {
    return { ok: true, playing: true, scenePath: '', debugPort: play.adapter };
  }
  return { ok: true };
}

export async function testAPlayedGameIsToldFromItsWorkers(): Promise<void> {
  const rounds = [
    { round: 'inside the wait', inside: true, read: 'editor_output' },
    { round: 'after the start', inside: false, read: 'editor_output' },
    { round: 'after the start, read by the stop', inside: false, read: 'stop' },
  ] as const;
  for (const { round, inside, read } of rounds) {
    const spawned: number[] = [];
    const met = new MetProcesses();
    const held: { game: ChildProcess | null } = { game: null };
    let playing = false;
    let announce: (() => void) | null = null;
    try {
      await withAPlayingEditor(
        ({ adapter, project, runtimeDir }) =>
          (tool) => {
            if (tool === 'play_scene') {
              playing = true;
              const game = spawnHidden(
                process.execPath,
                [
                  '-e',
                  `${HIDDEN_SPAWN_PRELUDE} const w = spawnHidden(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' }); console.log(w.pid); setInterval(() => {}, 1000);`,
                ],
                { stdio: ['ignore', 'pipe', 'ignore'] },
              );
              held.game = game;
              game.stdout.once('data', (chunk: Buffer) => {
                const worker = Number(String(chunk).trim());
                void met.meet(game.pid ?? 0, worker);
                announce = announcementOfAGameAndItsWorker(
                  game.pid ?? 0,
                  worker,
                  spawned,
                  runtimeDir,
                  project,
                );
                if (inside) {
                  announce();
                }
              });
              return { ok: true, playing: true, scenePath: 'res://main.tscn', debugPort: adapter };
            }
            if (tool === 'stop_playing') {
              // Ended by the stop, as a real editor's game is, so the stop does not wait it out.
              const was = playing;
              playing = false;
              held.game?.kill();
              return { ok: true, wasPlaying: was, playing: false };
            }
            if (tool === 'playing_status') {
              return { ok: true, playing, scenePath: '', debugPort: adapter };
            }
            return { ok: true };
          },
        async ({ server, project }) => {
          await server.request(
            'tools/call',
            {
              name: 'editor_run',
              arguments: {
                projectPath: project,
                op: 'start',
                headless: false,
                runtimeWaitMs: inside ? 5_000 : 200,
              },
            },
            ENGINE_CALL_TIMEOUT_MS,
          );
          if (!inside) {
            assert.ok(
              await cameTrue(() => announce !== null, 10_000),
              `${round}: the game should start its worker`,
            );
            announce?.();
          }
          assert.ok(
            await cameTrue(() => spawned.length === 2, 10_000),
            `${round}: the game and its worker should announce`,
          );

          const output = parseTextContent(
            await server.request(
              'tools/call',
              read === 'stop'
                ? { name: 'editor_run', arguments: { op: 'stop' } }
                : { name: 'editor_output', arguments: {} },
              ENGINE_CALL_TIMEOUT_MS,
            ),
          );
          const said = JSON.stringify(output);
          assert.equal(
            get(output, read === 'stop' ? 'endedPid' : 'pid'),
            spawned[0],
            `${round}: the run is tied to the game ${spawned[0]}, not its worker ${spawned[1]}: ${said}`,
          );
          assert.equal(
            get(output, 'errors'),
            1,
            `${round}: and the error in the game's report is read: ${said}`,
          );
          assert.equal(get(output, 'clean'), false, `${round}: so the verdict is given: ${said}`);
          assert.equal(get(output, 'errorsUnread'), undefined, said);
        },
        { held },
      );
    } finally {
      await met.end();
    }
  }
}

function announcementOfAGameAndItsWorker(
  game: number,
  worker: number,
  spawned: number[],
  runtimeDir: string,
  project: string,
): () => void {
  return () => {
    for (const pid of [game, worker]) {
      spawned.push(pid);
      writeFileSync(
        join(runtimeDir, `runtime-${pid}.json`),
        JSON.stringify({
          protocol: RUNTIME_PROTOCOL,
          pid,
          port: 51_997,
          address: '127.0.0.1',
          project: { name: 'Played', path: project },
          addon_version: SERVER_VERSION,
          addon_digest: shippedRuntimeDigest(),
          editor_pid: FAKE_EDITOR_PID,
        }),
        'utf8',
      );
    }
    writeFileSync(join(runtimeDir, `runtime-${game}.log`), 'ERROR: the game raised this\n');
  };
}

/**
 * A start through the editor does not sit out its announce budget on a game that died on boot.
 * The first start is the positive: while the editor says it is playing, the wait runs its budget out.
 * A scripted adapter stands in, since the test is which source the wait reads.
 */
export async function testAPlayedStartStopsWaitingForAGameThatIsOver(): Promise<void> {
  let playing = false;
  let diesOnBoot = false;
  let stops = 0;
  await withAPlayingEditor(
    ({ adapter }) =>
      (tool) => {
        if (tool === 'play_scene') {
          // Answered as the editor answers, with the game just spawned.
          playing = !diesOnBoot;
          return { ok: true, playing: true, scenePath: 'res://main.tscn', debugPort: adapter };
        }
        if (tool === 'stop_playing') {
          playing = false;
          stops += 1;
          return { ok: true };
        }
        if (tool === 'playing_status') {
          return { ok: true, playing, scenePath: playing ? 'res://main.tscn' : '', debugPort: adapter };
        }
        return { ok: true };
      },
    async ({ server, start }) => {
      // The editor plays a game this server has never heard of, as after a reconnect. A start ends it
      // and says so, since a played run that announced no runtime has no number of any kind.
      playing = true;
      const going = await start(1_500);
      assert.equal(get(going.answer, 'through'), 'editor', JSON.stringify(going.answer));
      assert.equal(stops, 1, 'the start should have had the editor stop the game it was playing');
      assert.equal(
        get(going.answer, 'endedPreviousRun'),
        true,
        `and should say a run with no number was ended: ${JSON.stringify(going.answer)}`,
      );
      assert.match(
        text(get(going.answer, 'message')),
        /The game the editor was playing was ended to start this one/,
        JSON.stringify(going.answer),
      );
      assert.equal(
        get(going.answer, 'runtime', 'mayYetAnnounce'),
        true,
        `a played game the editor still reports may yet announce: ${JSON.stringify(going.answer)}`,
      );
      assert.ok(
        going.waitedMs >= 1_500,
        `and is waited for the whole budget while the editor says it is playing: ${going.waitedMs}ms of 1500`,
      );

      diesOnBoot = true;
      const over = await start(10_000);
      assert.equal(get(over.answer, 'through'), 'editor', JSON.stringify(over.answer));
      assert.equal(stops, 2, 'the start should have had the editor stop the game this server played');
      assert.equal(
        get(over.answer, 'endedPreviousRun'),
        true,
        `and should say so: ${JSON.stringify(over.answer)}`,
      );
      assert.equal(
        get(over.answer, 'runtime', 'mayYetAnnounce'),
        false,
        `a played game the editor says is over is not going to announce: ${JSON.stringify(over.answer)}`,
      );
      assert.match(
        text(get(over.answer, 'runtime', 'note')),
        /no longer running/,
        JSON.stringify(over.answer),
      );
      // Printed on every run, so a slow one can be read against the passing ones.
      console.log(`played start over: the start answered after ${over.waitedMs}ms`);
      for (const line of server.stderr.split('\n')) {
        if (
          /announce wait ended|playing_status did not|playing_status answered after|Tool (stop_playing|play_scene)|running game was|debug adapter was connected|holds debug adapter port|Breakpoints were sent/.test(
            line,
          )
        ) {
          console.log(`played start over: ${line.trim()}`);
        }
      }
      assert.ok(
        over.waitedMs < 5_000,
        `and the answer does not wait out the budget: ${over.waitedMs}ms of 10000\nthe server said:\n${server.stderr.slice(-4000)}`,
      );
      // Two plays through one adapter connection, asking who holds its port once: the answer cannot
      // change while the connection lasts, and asking starts a process.
      assert.equal(
        server.stderr.split('\n').filter((line) => line.includes('Asked who holds debug adapter port'))
          .length,
        1,
        `the port's holder is asked once per connection:\n${server.stderr.slice(-4000)}`,
      );
      // With an adapter that answers everything, so the refusal can only come from the editor's word.
      const stack =
        textOf(await server.request('tools/call', { name: 'debug_state', arguments: { op: 'stack' } })) ?? '';
      assert.match(
        stack,
        /The last run has already ended, so there is no debug session/,
        `a stack read on the run that died is refused as a run that is over: ${stack}`,
      );
      // Its output says it ended before it announced, with its code left with the editor.
      const output = parseTextContent(
        await server.request('tools/call', { name: 'editor_output', arguments: {} }),
      );
      assert.equal(get(output, 'running'), false, JSON.stringify(output));
      assert.match(
        text(get(output, 'note')),
        /The editor stopped playing this run before its game announced a runtime, so the game ended while it was starting or was closed in the editor\./,
        `the output says the game went while it was starting: ${JSON.stringify(output)}`,
      );
      // A start after a game that died ends nothing and says nothing about ending one.
      const afterOver = await start(1_500);
      assert.equal(get(afterOver.answer, 'through'), 'editor', JSON.stringify(afterOver.answer));
      assert.equal(stops, 2, 'a start after a game that died has nothing to have the editor stop');
      assert.equal(
        get(afterOver.answer, 'endedPreviousRun'),
        undefined,
        `and reports no run ended: ${JSON.stringify(afterOver.answer)}`,
      );
    },
  );
}

/**
 * The announce wait is not held up by an editor slow to say whether it is playing. The editor here
 * holds `playing_status` after the play, and the game announces while that question is still open.
 * Both lengths are read from the server's clock and the file's timestamp, so a stall here moves neither.
 */
export async function testTheAnnounceWaitIsNotHeldByASlowEditor(): Promise<void> {
  const answersBeforeThePlayAfterMs = 700;
  const announcesAfterTheAskMs = 100;
  const holdsAfterThePlayForMs = 3_000;
  // Fifty-millisecond looks find an announcement within a look or two. Slower ones do not.
  const findsWithinMs = 400;
  const asksWithinMs = 400;
  let playedAt = 0;
  let askedAfterThePlayAt = 0;
  let writtenAt = 0;
  let announcedAt = 0;
  let endSaidAt = 0;
  let startReturned = false;
  let answeredAfterThePlay = false;
  let release: () => void = () => undefined;
  const released = new Promise<void>((settle) => {
    release = settle;
  });
  let cap: ReturnType<typeof setTimeout> | undefined;
  let announcing: ReturnType<typeof setTimeout> | undefined;
  const game = aPlayedStandIn();
  await withAPlayingEditor(
    ({ adapter, project, runtimeDir }) =>
      async (tool) => {
        if (tool === 'play_scene') {
          playedAt = Date.now();
          cap = setTimeout(release, holdsAfterThePlayForMs);
          return { ok: true, playing: true, scenePath: 'res://main.tscn', debugPort: adapter };
        }
        if (tool === 'playing_status') {
          if (playedAt === 0) {
            await delay(answersBeforeThePlayAfterMs);
            return { ok: true, playing: true, scenePath: 'res://main.tscn', debugPort: adapter };
          }
          if (askedAfterThePlayAt === 0 && endSaidAt === 0) {
            askedAfterThePlayAt = Date.now();
            // From a live process: a dead one is swept by the reader.
            announcing = setTimeout(() => {
              writeFileSync(
                join(runtimeDir, `runtime-${game.pid}.json`),
                JSON.stringify({
                  protocol: RUNTIME_PROTOCOL,
                  pid: game.pid,
                  port: 51_994,
                  address: '127.0.0.1',
                  project: { name: 'Played', path: project },
                  editor_pid: FAKE_EDITOR_PID,
                  addon_version: SERVER_VERSION,
                  addon_digest: shippedRuntimeDigest(),
                }),
                'utf8',
              );
              writtenAt = Date.now();
              announcedAt = statSync(join(runtimeDir, `runtime-${String(game.pid)}.json`)).mtimeMs;
            }, announcesAfterTheAskMs);
          }
          await released;
          answeredAfterThePlay = !startReturned;
          return { ok: true, playing: true, scenePath: 'res://main.tscn', debugPort: adapter };
        }
        return { ok: true };
      },
    async ({ start, server }) => {
      let said = '';
      const hearTheEnd = (chunk: Buffer): void => {
        said += chunk.toString();
        if (endSaidAt === 0 && said.includes('announce wait ended')) {
          endSaidAt = Date.now();
        }
      };
      server.child.stderr?.on('data', hearTheEnd);
      const found = await start(10_000).finally(() => {
        server.child.stderr?.off('data', hearTheEnd);
      });
      startReturned = true;
      release();
      // The lines from the play on, since a question before it is answered against the same patience.
      const lines = server.stderr.split('\n').map((line) => line.trim());
      const played = lines.findIndex((line) => line.includes('Tool play_scene'));
      // Printed on every run, so a slow one can be read against the passing ones.
      const account = lines
        .slice(Math.max(played, 0))
        .filter((line) =>
          /announce wait ended|After the play|playing_status did not|playing_status answered after|Tool (playing_status|play_scene)/.test(
            line,
          ),
        );
      const told = account.join(' | ');
      const after = (moment: number): string => (moment === 0 ? 'never' : `${String(moment - playedAt)}ms`);
      const moments = `asked ${after(askedAfterThePlayAt)}, written ${after(writtenAt)}, end said ${after(endSaidAt)} after the play`;
      console.log(`slow editor: ${moments}; ${told}`);
      assert.equal(get(found.answer, 'through'), 'editor', JSON.stringify(found.answer));
      assert.ok(playedAt > 0, 'the editor should have been asked to play');
      assert.ok(played >= 0, `the server should log the play: ${told}`);
      assert.ok(
        askedAfterThePlayAt > 0,
        `the wait should ask the editor whether it still plays the run: ${JSON.stringify(found.answer)} | ${told}`,
      );
      assert.equal(
        get(found.answer, 'runtime', 'listening'),
        true,
        `the announcement should have been found: ${JSON.stringify(found.answer)}`,
      );
      assert.equal(get(found.answer, 'runtime', 'pid'), game.pid, JSON.stringify(found.answer));
      const waited = account
        .map((line) =>
          /announce wait ended after (\d+)ms: pid (\d+) announced, editor asked .*, first asked (\d+)ms in, ended at (\d+)$/.exec(
            line,
          ),
        )
        .find((line) => line !== null);
      assert.ok(
        waited !== undefined,
        `the server should say its wait asked the editor and found the game: ${told}`,
      );
      assert.equal(Number(waited[2]), game.pid, told);
      assert.ok(
        !account.some((line) => line.includes('playing_status did not answer')),
        `the wait ended before the start stopped waiting for the editor's answer: ${told}`,
      );
      assert.equal(
        answeredAfterThePlay,
        false,
        `and found before the editor answered the question it was asked after the play: ${moments}; ${told}`,
      );
      assert.ok(writtenAt > 0 && announcedAt > 0, `the announcement should have been written: ${moments}`);
      const foundMs = Math.round(Number(waited[4]) - announcedAt);
      // A file's modification time can run about a millisecond ahead of Date.now on the same machine.
      assert.ok(
        foundMs >= -5,
        `the wait should end after the write: ${String(foundMs)}ms; ${moments}; ${told}`,
      );
      assert.ok(
        foundMs <= findsWithinMs,
        `the wait ended ${String(foundMs)}ms after the announcement was written, against ${String(findsWithinMs)}ms: ${moments}; ${told}`,
      );
      const askedMs = Number(waited[3]);
      assert.ok(
        askedMs <= asksWithinMs,
        `the wait asked the editor ${String(askedMs)}ms after it began, against ${String(asksWithinMs)}ms: ${moments}; ${told}`,
      );
    },
  ).finally(() => {
    clearTimeout(cap);
    clearTimeout(announcing);
    release();
    game.end();
  });
}

/**
 * A live process for a game the fake editor plays, which [method end] ends. A played game's slot
 * is handed to the pid that announces, so announcing under this process would hold it.
 */
function aPlayedStandIn(): { readonly pid: number; readonly end: () => void } {
  const game = spawnHidden(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  assert.ok(typeof game.pid === 'number', 'the fixture needs a live game to announce');
  return {
    pid: game.pid,
    end: () => {
      game.kill();
    },
  };
}

/**
 * The arithmetic of a sized wait: half as long again as the last boot, within the usual budget and a
 * minute. The note names the boot it was sized to, and a missing or rubbish note reads as none.
 */
export function testTheWaitSizedToABootIsSaid(): void {
  assert.equal(waitSizedTo(null), ANNOUNCE_BUDGET_MS, 'no boot known is the usual budget');
  assert.equal(waitSizedTo(1_000), ANNOUNCE_BUDGET_MS, 'a quick boot is still given the usual');
  assert.equal(halfAsLongAgain(8_200), 12_300, 'half as long again is the boot and half of it');
  assert.equal(waitSizedTo(8_200), 12_300, 'a slow one is given half as long again');
  assert.equal(waitSizedTo(100_000), LONGEST_SIZED_WAIT_MS, 'and never more than the ceiling');
  const said = runtimeVerdict(null, {
    addon: true,
    budgetMs: 12_300,
    sizedToMs: 8_200,
    heldAt: null,
    running: true,
    withArgs: false,
    servesAProject: true,
  });
  assert.match(
    text(get(said, 'note')),
    /within 12300ms, half as long again as the 8200ms the slowest of its last boots took, and the game is still running/,
    `the note names the boot the wait was sized to: ${JSON.stringify(said)}`,
  );
  // A boot the ceiling cut short is named as the ceiling and given whole, so a caller can size their
  // own runtimeWaitMs to it.
  const capped = runtimeVerdict(null, {
    addon: true,
    budgetMs: LONGEST_SIZED_WAIT_MS,
    sizedToMs: 100_000,
    heldAt: null,
    running: true,
    withArgs: false,
    servesAProject: true,
  });
  assert.match(
    text(get(capped, 'note')),
    new RegExp(
      `within ${LONGEST_SIZED_WAIT_MS}ms, the longest a start waits unasked though the slowest of its last boots took 100000ms to announce, and the game is still running`,
    ),
    `a capped wait is named as the ceiling, not as half as long again: ${JSON.stringify(capped)}`,
  );
  // A boot whose half as long again is the ceiling exactly is both, and is said the usual way.
  const exact = runtimeVerdict(null, {
    addon: true,
    budgetMs: LONGEST_SIZED_WAIT_MS,
    sizedToMs: 40_000,
    heldAt: null,
    running: false,
    withArgs: false,
    servesAProject: true,
  });
  assert.match(
    text(get(exact, 'note')),
    new RegExp(
      `within ${LONGEST_SIZED_WAIT_MS}ms, half as long again as the 40000ms the slowest of its last boots took, and the game is no longer running`,
    ),
    `a wait that is half as long again and the ceiling at once is half as long again: ${JSON.stringify(exact)}`,
  );
  const unsized = runtimeVerdict(null, {
    addon: true,
    budgetMs: 5_000,
    heldAt: null,
    running: true,
    withArgs: false,
    servesAProject: true,
  });
  assert.match(text(get(unsized, 'note')), /within 5000ms and the game/, JSON.stringify(unsized));

  const project = mkdtempSync(join(tmpdir(), 'gdharness-boot-note-'));
  try {
    assert.equal(readBootNote(project, MAIN_SCENE), null, 'a project with no note has no boot known');
    writeBootNote(project, MAIN_SCENE, 8_200.4);
    assert.equal(readBootNote(project, MAIN_SCENE), 8_200, 'the note round-trips, whole milliseconds');
    writeBootNote(project, 'tests/bench.tscn', 900);
    assert.deepEqual(
      [
        readBootNote(project, MAIN_SCENE),
        readBootNote(project, 'tests/bench.tscn'),
        readBootNote(project, 'x.tscn'),
      ],
      [8_200, 900, null],
      'each scene its own, a second written beside the first',
    );
    // The slowest of the last five: one quiet boot does not undo a busy one, and the oldest goes.
    writeBootNote(project, MAIN_SCENE, 20_100);
    writeBootNote(project, MAIN_SCENE, 11_600);
    assert.equal(readBootNote(project, MAIN_SCENE), 20_100, 'a quiet boot after a busy one');
    for (const quiet of [11_000, 11_100, 11_200]) {
      writeBootNote(project, MAIN_SCENE, quiet);
    }
    assert.equal(readBootNote(project, MAIN_SCENE), 20_100, 'still among the last five');
    writeBootNote(project, MAIN_SCENE, 11_300);
    assert.equal(readBootNote(project, MAIN_SCENE), 11_600, 'and gone once five came after it');
    writeFileSync(bootNotePath(project), 'not json', 'utf8');
    assert.equal(readBootNote(project, MAIN_SCENE), null, 'rubbish reads as no boot known');
    writeFileSync(
      bootNotePath(project),
      JSON.stringify({ scenes: { [MAIN_SCENE]: { boots: [-3, 0] } } }),
      'utf8',
    );
    assert.equal(readBootNote(project, MAIN_SCENE), null, 'and so do boots that took no time or less');
    writeFileSync(bootNotePath(project), JSON.stringify({ announcedAfterMs: 8_000 }), 'utf8');
    assert.equal(readBootNote(project, MAIN_SCENE), null, 'a note of no scene is no scene’s');
  } finally {
    sweep(project);
  }
}

/**
 * The wait a start gives its game is sized to how long the project's last game took to announce,
 * noted per scene in the project's `.godot`. The second start names no wait and is given 9.75 s for a
 * game announcing at 6.5 s. Another scene is given the usual wait and noted under its own name.
 */
export async function testTheWaitIsSizedToTheLastBoot(): Promise<void> {
  let announcesAfterMs = 6_500;
  const games: ChildProcess[] = [];
  const openGame = (): number => {
    const game = spawnHidden(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    games.push(game);
    assert.ok(typeof game.pid === 'number', 'the fixture needs a live game to announce');
    return game.pid;
  };
  let playing = false;
  // When the stand-in took the play and when its announcement was written, since a loaded runner
  // fires timers late.
  let playedAt = 0;
  let announcedAt = 0;
  try {
    await withAPlayingEditor(
      ({ adapter, project, runtimeDir }) =>
        (tool) => {
          if (tool === 'play_scene') {
            const pid = openGame();
            playing = true;
            playedAt = Date.now();
            setTimeout(() => {
              writeFileSync(
                join(runtimeDir, `runtime-${pid}.json`),
                JSON.stringify({
                  protocol: RUNTIME_PROTOCOL,
                  pid,
                  port: 51_995,
                  address: '127.0.0.1',
                  project: { name: 'Played', path: project },
                  addon_version: SERVER_VERSION,
                  addon_digest: shippedRuntimeDigest(),
                  editor_pid: FAKE_EDITOR_PID,
                }),
                'utf8',
              );
              announcedAt = Date.now();
            }, announcesAfterMs);
            return { ok: true, playing: true, scenePath: 'res://main.tscn', debugPort: adapter };
          }
          if (tool === 'playing_status') {
            return { ok: true, playing, scenePath: playing ? 'res://main.tscn' : '', debugPort: adapter };
          }
          if (tool === 'stop_playing') {
            playing = false;
            killTheGames(games);
            return { ok: true };
          }
          return { ok: true };
        },
      async ({ server, project, runtimeDir }) => {
        writeFileSync(
          join(project, 'other.tscn'),
          '[gd_scene format=3]\n\n[node name="Other" type="Node"]\n',
        );
        const startWith = async (asked: Record<string, unknown>): Promise<unknown> =>
          parseTextContent(
            await server.request(
              'tools/call',
              {
                name: 'editor_run',
                arguments: { projectPath: project, op: 'start', headless: false, ...asked },
              },
              60_000,
            ),
          );
        const stop = (): Promise<unknown> =>
          server.request('tools/call', { name: 'editor_run', arguments: { op: 'stop' } }, 60_000);
        // The status call ties a run to the game that announced after the wait, and writes the note.
        const tieTheLast = async (): Promise<void> => {
          const pid = games.at(-1)?.pid;
          assert.ok(
            await cameTrue(
              () => existsSync(join(runtimeDir, `runtime-${pid}.json`)),
              announcesAfterMs + 5_000,
            ),
            'the game announces',
          );
          // Tied well after the announcement, so a note read from the tie would be too long.
          await delay(2_000);
          const seen = parseTextContent(
            await server.request('tools/call', { name: 'editor_status', arguments: {} }, 60_000),
          );
          assert.equal(
            asArray(get(seen, 'game', 'runtimes')).length,
            1,
            `the game is listed once it has announced: ${JSON.stringify(seen)}`,
          );
        };
        const notedFor = (scene: string): number | null => readBootNote(project, scene);
        // The run starts once the play is answered, so the note is at most the time from play to write.
        const fromThePlay = (took: number): boolean =>
          took <= announcedAt - playedAt + 100 && took >= announcedAt - playedAt - 1_500;

        const first = await startWith({});
        assert.equal(
          get(first, 'runtime', 'listening'),
          false,
          `the usual wait is not long enough for this game: ${JSON.stringify(first)}`,
        );
        assert.match(
          text(get(first, 'runtime', 'note')),
          /within 5000ms and/,
          `and the note says what the wait was, unsized: ${JSON.stringify(first)}`,
        );
        assert.equal(existsSync(bootNotePath(project)), false, 'nothing noted yet');
        await tieTheLast();
        const took = notedFor(MAIN_SCENE) ?? -1;
        assert.ok(
          fromThePlay(took),
          `the boot noted is the announcement's time against the run's start: ${took}ms for a game announcing ${announcedAt - playedAt}ms after the play`,
        );
        await stop();

        // The second start names no wait, so it is given what the last boot says it needs.
        const began = Date.now();
        const second = await startWith({});
        const waitedMs = Date.now() - began;
        assert.equal(
          get(second, 'runtime', 'listening'),
          true,
          `the second start waits long enough for this project on its own: ${JSON.stringify(second)} after ${waitedMs}ms`,
        );
        assert.equal(get(second, 'runtime', 'pid'), games[1]?.pid, JSON.stringify(second));
        console.log(`sized wait: the second start found the game after ${waitedMs}ms`);
        await stop();

        // Another scene's first start has nothing noted, so it waits the usual 5 s and misses a game at 7 s.
        // Its boot is then noted under its own name.
        announcesAfterMs = 7_000;
        const mainBefore = notedFor(MAIN_SCENE);
        const other = await startWith({ scene: 'other.tscn' });
        assert.equal(get(other, 'runtime', 'listening'), false, JSON.stringify(other));
        assert.match(text(get(other, 'runtime', 'note')), /within 5000ms and/, JSON.stringify(other));
        await tieTheLast();
        const otherTook = notedFor('other.tscn') ?? -1;
        assert.ok(
          fromThePlay(otherTook),
          `the other scene's boot, under its own name: ${otherTook}ms for a game announcing ${announcedAt - playedAt}ms after the play`,
        );
        assert.equal(notedFor(MAIN_SCENE), mainBefore, "and the main scene's is still its own");
      },
    );
  } finally {
    for (const game of games) {
      if (game.exitCode === null) {
        game.kill();
      }
    }
  }
}

function killTheGames(games: readonly ChildProcess[]): void {
  for (const game of games) {
    game.kill();
  }
}

/**
 * A play the editor has not started yet is not a game that has gone. Until the editor has reported the
 * run playing once, its "not playing" is the play on its way, and the start keeps waiting. Once it
 * reported playing and then not, the answer is "gone" at once.
 */
export async function testAPlayTheEditorHasNotStartedIsNotAGameThatHasGone(): Promise<void> {
  const startsPlayingAfterMs = 600;
  let playedAt = 0;
  let statusAsked = 0;
  const game = aPlayedStandIn();
  await withAPlayingEditor(
    ({ adapter, project, runtimeDir }) =>
      (tool) => {
        if (tool === 'play_scene') {
          playedAt = Date.now();
          setTimeout(() => {
            writeFileSync(
              join(runtimeDir, `runtime-${game.pid}.json`),
              JSON.stringify({
                protocol: RUNTIME_PROTOCOL,
                pid: game.pid,
                port: 51_993,
                address: '127.0.0.1',
                project: { name: 'Played', path: project },
                editor_pid: FAKE_EDITOR_PID,
                addon_version: SERVER_VERSION,
                addon_digest: shippedRuntimeDigest(),
              }),
              'utf8',
            );
          }, startsPlayingAfterMs + 200);
          return { ok: true, playing: false, scenePath: '', debugPort: adapter };
        }
        if (tool === 'playing_status') {
          statusAsked += 1;
          const playing = playedAt > 0 && Date.now() - playedAt >= startsPlayingAfterMs;
          return { ok: true, playing, scenePath: playing ? 'res://main.tscn' : '', debugPort: adapter };
        }
        return { ok: true };
      },
    async ({ start }) => {
      const found = await start(10_000);
      assert.equal(get(found.answer, 'through'), 'editor', JSON.stringify(found.answer));
      assert.ok(statusAsked > 0, 'the editor should have been asked whether it was playing');
      assert.equal(
        get(found.answer, 'runtime', 'listening'),
        true,
        `the start waits through an editor that has not started playing yet: ${JSON.stringify(found.answer)}`,
      );
      assert.equal(get(found.answer, 'runtime', 'pid'), game.pid, JSON.stringify(found.answer));
      assert.ok(
        found.waitedMs >= startsPlayingAfterMs,
        `and the announcement it found came after the editor began: ${found.waitedMs}ms`,
      );
    },
  ).finally(() => {
    game.end();
  });
}

/**
 * A cancelled editor_run wait stops waiting and leaves the run alone. The editor's answers are counted,
 * so the wait is seen asking before the cancel and not after. editor_output still answers about the run.
 */
export async function testACancelledWaitStopsAskingTheEditor(): Promise<void> {
  let asked = 0;
  await withAPlayingEditor(
    ({ adapter }) =>
      (tool) => {
        if (tool === 'playing_status') {
          asked += 1;
        }
        return tool === 'play_scene' || tool === 'playing_status'
          ? { ok: true, playing: true, scenePath: 'res://main.tscn', debugPort: adapter }
          : { ok: true };
      },
    async ({ server, start }) => {
      await start(200);
      const id = server.nextRequestId;
      void server
        .request('tools/call', { name: 'editor_run', arguments: { op: 'wait', timeoutMs: 60_000 } }, 70_000)
        .catch(() => {
          // A cancelled request is not answered.
        });
      const before = asked;
      assert.ok(
        await cameTrue(() => asked >= before + 3, 5_000),
        `the wait should be asking the editor: ${asked}`,
      );

      server.notify('notifications/cancelled', { requestId: id, reason: 'the caller stopped waiting' });
      await delay(1_000);
      const settled = asked;
      await delay(2_000);
      assert.equal(asked, settled, `the wait should stop asking once cancelled: ${settled} then ${asked}`);

      const output = parseTextContent(
        await server.request('tools/call', { name: 'editor_output', arguments: {} }, 60_000),
      );
      assert.equal(get(output, 'running'), true, `and the run goes on: ${JSON.stringify(output)}`);
    },
  );
}

/**
 * A game that announces after the start's wait is tied to its run when it does. The cpu reading is
 * absent with a note until then and a number after, from a real process.
 */
export async function testALateAnnouncementIsTiedToThePlayedRun(): Promise<void> {
  // A game of its own for the run to be tied to, ended by the editor's stop as a real one's is.
  const played: { game: ChildProcess | null } = { game: null };
  let gamePid = 0;
  try {
    await withAPlayingEditor(
      ({ adapter }) =>
        (tool) => {
          // The announcement is written from the body once the untied reading is taken, not on a timer, which
          // a loaded runner can outrun.
          if (tool === 'play_scene') {
            played.game = spawnHidden(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
              stdio: 'ignore',
            });
            gamePid = played.game.pid ?? 0;
            return { ok: true, playing: true, scenePath: 'res://main.tscn', debugPort: adapter };
          }
          if (tool === 'playing_status') {
            return { ok: true, playing: true, scenePath: 'res://main.tscn', debugPort: adapter };
          }
          if (tool === 'stop_playing') {
            played.game?.kill();
            return { ok: true, wasPlaying: played.game !== null, playing: false };
          }
          return { ok: true };
        },
      async ({ server, project, runtimeDir, start }) => {
        const started = await start(200);
        assert.equal(get(started.answer, 'through'), 'editor', JSON.stringify(started.answer));
        assert.equal(
          get(started.answer, 'runtime', 'mayYetAnnounce'),
          true,
          `the wait should have run out before the announcement: ${JSON.stringify(started.answer)}`,
        );
        const cpu = async (): Promise<unknown> =>
          parseTextContent(
            await server.request('tools/call', { name: 'editor_output', arguments: { cpu: true } }, 60_000),
          );
        const untied = await cpu();
        assert.equal(
          get(untied, 'cpuSeconds'),
          undefined,
          `nothing has announced yet: ${JSON.stringify(untied)}`,
        );
        assert.match(
          text(get(untied, 'note')),
          /the game announced no runtime, so nothing here has its process id/,
          `and the answer says why: ${JSON.stringify(untied)}`,
        );
        assert.equal(get(untied, 'pid'), null, `and names no process: ${JSON.stringify(untied)}`);

        writeFileSync(
          join(runtimeDir, `runtime-${gamePid}.json`),
          JSON.stringify({
            protocol: RUNTIME_PROTOCOL,
            pid: gamePid,
            port: 51_995,
            address: '127.0.0.1',
            project: { name: 'Played', path: project },
            editor_pid: FAKE_EDITOR_PID,
            addon_version: SERVER_VERSION,
            addon_digest: shippedRuntimeDigest(),
          }),
          'utf8',
        );
        const tied = await cpu();
        assert.equal(
          get(tied, 'pid'),
          gamePid,
          `once the game has announced, the run is named by that number: ${JSON.stringify(tied)}`,
        );
        // Asked by it. The reading is best effort (a PowerShell start on Windows can be slow), so the test
        // holds that the question reached that process: a number, or the note that it would not answer.
        const cpuSeconds = get(tied, 'cpuSeconds');
        assert.ok(
          (typeof cpuSeconds === 'number' && cpuSeconds >= 0) ||
            text(get(tied, 'note')).includes('this platform would not say what the run has used'),
          `and asked by it: ${JSON.stringify(tied)}`,
        );

        // The stop names the same number, since a played run has no pid here.
        const stopped = parseTextContent(
          await server.request('tools/call', { name: 'editor_run', arguments: { op: 'stop' } }, 60_000),
        );
        assert.equal(get(stopped, 'stopped'), true, JSON.stringify(stopped));
        assert.equal(
          get(stopped, 'endedPid'),
          gamePid,
          `the stop names the process the game announced: ${JSON.stringify(stopped)}`,
        );
        assert.equal(get(stopped, 'exitedBeforeStop'), false, JSON.stringify(stopped));
      },
    );
  } finally {
    played.game?.kill();
  }
}

/**
 * The editor's game is told apart from another game of the same project announced beside it, by the
 * editor id its addon puts in the environment. Two rounds, since the tie is made in the start's wait and
 * after it. Real processes stand in, since an announcement of a gone process is swept.
 */
export async function testTheEditorsGameIsToldFromAnotherOfTheSameProject(): Promise<void> {
  const games: ChildProcess[] = [];
  const aGame = (): number => {
    const game = spawnHidden(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    games.push(game);
    assert.ok(typeof game.pid === 'number', 'the fixture needs live processes to announce');
    return game.pid;
  };
  const announce = (runtimeDir: string, project: string, pid: number, editorPid?: number): void => {
    writeFileSync(
      join(runtimeDir, `runtime-${pid}.json`),
      JSON.stringify({
        protocol: RUNTIME_PROTOCOL,
        pid,
        port: 51_996,
        address: '127.0.0.1',
        project: { name: 'Played', path: project },
        addon_version: SERVER_VERSION,
        addon_digest: shippedRuntimeDigest(),
        ...(editorPid === undefined ? {} : { editor_pid: editorPid }),
      }),
      'utf8',
    );
  };
  let round = 0;
  let ours = 0;
  let theirs = 0;
  try {
    await withAPlayingEditor(
      ({ adapter, project, runtimeDir }) =>
        (tool) => {
          if (tool === 'play_scene') {
            round += 1;
            theirs = aGame();
            ours = aGame();
            if (round === 1) {
              // Theirs first and unmarked, ours 300 ms later: both inside the first wait.
              announce(runtimeDir, project, theirs);
              setTimeout(() => {
                announce(runtimeDir, project, ours, FAKE_EDITOR_PID);
              }, 300);
            }
            // The second round announces from the body once the start has answered, not on a timer, which a
            // loaded runner can outrun.
            return { ok: true, playing: true, scenePath: 'res://main.tscn', debugPort: adapter };
          }
          if (tool === 'playing_status') {
            return { ok: true, playing: true, scenePath: 'res://main.tscn', debugPort: adapter };
          }
          return { ok: true };
        },
      async ({ server, project, runtimeDir, start }) => {
        const first = await start(3_000);
        assert.equal(get(first.answer, 'through'), 'editor', JSON.stringify(first.answer));
        assert.equal(
          get(first.answer, 'runtime', 'listening'),
          true,
          `the editor's own game should have been found: ${JSON.stringify(first.answer)}`,
        );
        assert.equal(
          get(first.answer, 'runtime', 'pid'),
          ours,
          `and it is the game the editor played, not the one announced first: ${JSON.stringify(first.answer)}`,
        );

        const second = await start(200);
        assert.equal(
          get(second.answer, 'runtime', 'mayYetAnnounce'),
          true,
          `the second wait should run out before either announces: ${JSON.stringify(second.answer)}`,
        );
        // Both after the second wait, theirs naming an editor that is not this one.
        announce(runtimeDir, project, theirs, FAKE_EDITOR_PID + 1);
        announce(runtimeDir, project, ours, FAKE_EDITOR_PID);
        assert.ok(
          await cameTrue(() => existsSync(join(runtimeDir, `runtime-${ours}.json`)), 5_000),
          'both announcements should have landed',
        );
        const output = parseTextContent(
          await server.request('tools/call', { name: 'editor_output', arguments: {} }, 60_000),
        );
        assert.equal(
          get(output, 'pid'),
          ours,
          `the run is tied to the game the editor played, not the one naming another editor: ${JSON.stringify(output)}`,
        );
      },
      // The first round's game is still up when the second starts.
      { realAddon: true, env: { [SLOT_COUNT_VARIABLE]: slotCountForEngines(2) } },
    );
  } finally {
    for (const game of games) {
      if (game.exitCode === null) {
        game.kill();
      }
    }
  }
}

/**
 * A game this server spawned beside a connected editor is still its own, though it names no editor.
 * Runs a real engine, since the announcement has to come from the addon in a spawned game's environment.
 */
export async function testASpawnedGameBesideAnEditorIsStillItsOwn(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('spawned game beside an editor regression skipped (Godot not found)');
    return;
  }
  await withAPlayingEditor(
    ({ adapter }) =>
      (tool) =>
        tool === 'playing_status'
          ? { ok: true, playing: false, scenePath: '', debugPort: adapter }
          : { ok: true },
    async ({ server, project }) => {
      const answer = parseTextContent(
        await server.request(
          'tools/call',
          {
            name: 'editor_run',
            arguments: { projectPath: project, op: 'start', headless: true, runtimeWaitMs: 20_000 },
          },
          ENGINE_CALL_TIMEOUT_MS,
        ),
      );
      try {
        assert.equal(
          get(answer, 'through'),
          'gdharness',
          `a headless start is spawned: ${JSON.stringify(answer)}`,
        );
        assert.equal(
          get(answer, 'runtime', 'listening'),
          true,
          `the spawned game's own announcement is the one waited for: ${JSON.stringify(answer)}`,
        );
        const status = parseTextContent(
          await server.request(
            'tools/call',
            { name: 'editor_status', arguments: {} },
            ENGINE_CALL_TIMEOUT_MS,
          ),
        );
        assert.equal(
          get(status, 'game', 'runtimes', 0, 'editorPid'),
          undefined,
          `and it names no editor, having been started here: ${JSON.stringify(status)}`,
        );
      } finally {
        await server.request(
          'tools/call',
          { name: 'editor_run', arguments: { op: 'stop' } },
          ENGINE_CALL_TIMEOUT_MS,
        );
      }
    },
    { realAddon: true, engine, playsWindowed: true },
  );
}

/**
 * The renderer a run draws with is chosen through engineArgs and its GPU memory read through metrics.
 * The dummy driver holds nothing on the GPU, which is the contrast with the project's own. Windowed,
 * since a headless run draws with the dummy driver whatever it is asked.
 */
export async function testTheRendererIsChosenAndItsMemoryRead(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('renderer choice regression skipped (Godot not found)');
    return;
  }
  const refused = process.platform === 'win32' ? null : windowedRunRefused();
  if (refused !== null) {
    console.log(`renderer choice regression skipped (${refused})`);
    return;
  }
  const project = mkdtempSync(join(tmpdir(), 'gdharness-renderer-'));
  const runtimeDir = mkdtempSync(join(tmpdir(), 'gdharness-renderer-rt-'));
  const saves = mkdtempSync(join(tmpdir(), 'gdharness-renderer-saves-'));
  cpSync(join('src', 'godot', 'addons', 'gdharness_runtime'), join(project, 'addons', 'gdharness_runtime'), {
    recursive: true,
  });
  writeFileSync(
    join(project, 'project.godot'),
    '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Renderer"\nrun/main_scene="res://main.tscn"\n\n' +
      '[autoload]\n\nGdharnessRuntime="*res://addons/gdharness_runtime/runtime_autoload.gd"\n\n' +
      '[rendering]\n\nrenderer/rendering_method="gl_compatibility"\n',
  );
  writeFileSync(
    join(project, 'main.gd'),
    'extends Node\n\n\nfunc _ready() -> void:\n\tprint("drawn by %s, %s" % [\n' +
      '\t\tRenderingServer.get_current_rendering_driver_name(), RenderingServer.get_current_rendering_method()\n\t])\n',
  );
  writeFileSync(
    join(project, 'main.tscn'),
    '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n' +
      '[node name="Main" type="Node"]\nscript = ExtResource("1")\n\n' +
      '[node name="Screen" type="ColorRect" parent="."]\noffset_right = 200.0\noffset_bottom = 200.0\ncolor = Color(0, 0, 1, 1)\n',
  );
  const server = new ServerProcess({
    env: { GODOT_PATH: engine, GDHARNESS_RUNTIME_DIR: runtimeDir, GDHARNESS_PROJECT: project },
  });
  const gpuMemory = ['render_video_mem_used', 'render_texture_mem_used', 'render_buffer_mem_used'];
  const runWith = async (
    engineArgs: string[],
  ): Promise<{ drawnBy: string; memory: Record<string, number> }> => {
    const started = await server.request(
      'tools/call',
      {
        name: 'editor_run',
        arguments: {
          projectPath: project,
          op: 'start',
          headless: false,
          savesIn: saves,
          runtimeWaitMs: WINDOWED_BOOT_MS,
          engineArgs,
        },
      },
      WINDOWED_BOOT_MS + ENGINE_CALL_TIMEOUT_MS,
    );
    assert.equal(
      get(parseTextContent(started), 'runtime', 'listening'),
      true,
      `${JSON.stringify(engineArgs)} starts a game: ${textOf(started) ?? JSON.stringify(started)}`,
    );
    await server.request(
      'tools/call',
      { name: 'runtime_wait', arguments: { op: 'frames', frames: 30 } },
      ENGINE_CALL_TIMEOUT_MS,
    );
    const asked = await server.request(
      'tools/call',
      { name: 'runtime_inspect', arguments: { op: 'metrics', metrics: gpuMemory } },
      ENGINE_CALL_TIMEOUT_MS,
    );
    const metrics = parseTextContent(asked);
    const answered = get(metrics, 'data');
    assert.ok(
      typeof answered === 'object' && answered !== null,
      `metrics answers the GPU memory: ${textOf(asked) ?? JSON.stringify(asked)}`,
    );
    assert.deepEqual(Object.keys(answered).toSorted(), [...gpuMemory].toSorted(), JSON.stringify(metrics));
    const memory = Object.fromEntries(
      gpuMemory.map((name) => [name, asNumber(get(metrics, 'data', name), JSON.stringify(metrics))]),
    );
    const printed =
      textOf(await server.request('tools/call', { name: 'editor_output', arguments: {} })) ?? '';
    await stopItsRun(server);
    return {
      drawnBy: /drawn by ([a-z0-9_]+, [a-z_]+)/.exec(printed)?.[1] ?? `nothing said: ${printed}`,
      memory,
    };
  };
  let stopped = true;
  try {
    await server.initialize('regression-test');
    stopped = false;
    const own = await runWith([]);
    // Any OpenGL driver: a runner with no GPU falls back to ANGLE, which is still the project's renderer.
    assert.match(
      own.drawnBy,
      /^opengl3[a-z_]*, gl_compatibility$/,
      "the project's own renderer draws a run given no flag",
    );
    const shown = JSON.stringify(own.memory);
    assert.ok(
      (own.memory['render_texture_mem_used'] ?? 0) > 0,
      `the screen's textures are on the GPU: ${shown}`,
    );
    assert.ok((own.memory['render_buffer_mem_used'] ?? 0) > 0, `its buffers are too: ${shown}`);
    assert.ok(
      (own.memory['render_video_mem_used'] ?? 0) >=
        (own.memory['render_texture_mem_used'] ?? 0) + (own.memory['render_buffer_mem_used'] ?? 0),
      `video memory holds the textures and buffers: ${shown}`,
    );
    const dummy = await runWith(['--rendering-driver', 'dummy']);
    stopped = true;
    assert.equal(dummy.drawnBy, 'dummy, dummy', 'the driver engineArgs named draws the run');
    assert.deepEqual(
      dummy.memory,
      { render_video_mem_used: 0, render_texture_mem_used: 0, render_buffer_mem_used: 0 },
      'a driver that draws nothing holds nothing on the GPU',
    );
  } finally {
    if (!stopped) {
      await server.request(
        'tools/call',
        { name: 'editor_run', arguments: { op: 'stop' } },
        ENGINE_CALL_TIMEOUT_MS,
      );
    }
    await server.stop();
    sweep(project, runtimeDir, saves);
  }
}

/**
 * A game this server started is debugged by the keeper holding it, though no editor plays it. The game
 * stops on a breakpoint set before it started, then spins, and is broken into, read, stepped and let go.
 */
export async function testAStartHeldBeforeItsRuntimeSaysWhere(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('held-before-the-runtime regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(tmpdir(), 'gdharness-held-boot-'));
  const runtimeDir = mkdtempSync(join(tmpdir(), 'gdharness-held-boot-rt-'));
  // Boot loads before the runtime, so a breakpoint in its _ready holds the game before it announces.
  writeFileSync(
    join(project, 'project.godot'),
    '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="HeldBoot"\n' +
      'run/main_scene="res://main.tscn"\n\n[autoload]\n\nBoot="*res://boot.gd"\n' +
      'GdharnessRuntime="*res://addons/gdharness_runtime/runtime_autoload.gd"\n',
  );
  writeFileSync(
    join(project, 'boot.gd'),
    'extends Node\n\nvar started_at: int = 0\n\n\nfunc _ready() -> void:\n\tstarted_at = 1\n',
  );
  writeFileSync(join(project, 'main.tscn'), '[gd_scene format=3]\n\n[node name="Main" type="Node"]\n');
  cpSync(join('src', 'godot', 'addons', 'gdharness_runtime'), join(project, 'addons', 'gdharness_runtime'), {
    recursive: true,
  });
  const server = new ServerProcess({
    env: { GODOT_PATH: engine, GDHARNESS_RUNTIME_DIR: runtimeDir, GDHARNESS_PROJECT: project },
  });
  let started = false;
  try {
    await server.initialize('regression-test');
    const set = await server.request(
      'tools/call',
      {
        name: 'debug_breakpoint',
        arguments: { projectPath: project, op: 'set', scriptPath: 'boot.gd', line: 7 },
      },
      ENGINE_CALL_TIMEOUT_MS,
    );
    assert.deepEqual(get(parseTextContent(set), 'held'), [{ scriptPath: 'res://boot.gd', lines: [7] }]);
    const began = Date.now();
    const start = parseTextContent(
      await server.request(
        'tools/call',
        {
          name: 'editor_run',
          arguments: { projectPath: project, op: 'start', headless: true, runtimeWaitMs: 30_000 },
        },
        ENGINE_CALL_TIMEOUT_MS,
      ),
    );
    const took = Date.now() - began;
    started = get(start, 'started') === true;
    assert.equal(started, true, JSON.stringify(start));
    assert.deepEqual(
      [get(start, 'runtime', 'listening'), get(start, 'runtime', 'heldAt', 'reason')],
      [false, 'breakpoint'],
      `the start says the game is held, not still booting: ${JSON.stringify(start)}`,
    );
    assert.match(
      text(get(start, 'runtime', 'heldAt', 'description')),
      /^held by its debugger at res:\/\/boot\.gd:7 in _ready \(Breakpoint\)$/,
      JSON.stringify(start),
    );
    assert.match(text(get(start, 'runtime', 'note')), /the game stopped before its runtime came up/);
    assert.ok(
      took < 20_000,
      `the start answered once the game was held, not after its 30000ms wait: ${took}ms`,
    );
  } finally {
    if (started) {
      await server.request(
        'tools/call',
        { name: 'editor_run', arguments: { op: 'stop' } },
        ENGINE_CALL_TIMEOUT_MS,
      );
    }
    await server.stop();
    sweep(project, runtimeDir);
  }
}

/**
 * An engine run that does one job and quits is turned away by a real server, and an editor opened by
 * hand is not. The server reads the process's command line, since the engine hands an editor plugin
 * none of its options. The import is checked too, since it can finish before it greets.
 */
export async function testAOneShotEngineRunIsNotTheEditor(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('one-shot engine run regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-one-shot-'));
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-one-shot-rt-'));
  const port = await reservePort();
  writeFileSync(
    join(project, 'project.godot'),
    'config_version=5\n\n[application]\n\nconfig/name="One shot"\n\n' +
      '[editor_plugins]\n\nenabled=PackedStringArray("res://addons/gdharness_editor/plugin.cfg")\n',
  );
  installAddons(project);
  const server = new ServerProcess({
    env: {
      GODOT_PATH: godotPath,
      GDHARNESS_PROJECT: project,
      GDHARNESS_BRIDGE_PORT: String(port),
      GDHARNESS_RUNTIME_DIR: runtimeDir,
      GDHARNESS_DEBUG: '1',
    },
  });
  const env = { ...process.env, GDHARNESS_BRIDGE_PORT: String(port), GDHARNESS_RUNTIME_DIR: runtimeDir };
  const engines: ChildProcess[] = [];
  // What each engine printed, so a failure says what the engine said.
  const printed = new Map<number, string[]>();
  const engine = (args: string[]): ChildProcess => {
    const started = spawnHidden(godotPath, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
    const lines: string[] = [];
    printed.set(started.pid ?? 0, lines);
    started.stdout.on('data', (chunk: Buffer) => lines.push(String(chunk)));
    started.stderr.on('data', (chunk: Buffer) => lines.push(String(chunk)));
    engines.push(started);
    return started;
  };
  const said = (child: ChildProcess): string => (printed.get(child.pid ?? 0) ?? []).join('').slice(-4000);
  const editorStatus = async (): Promise<unknown> =>
    get(
      parseTextContent(await server.request('tools/call', { name: 'editor_status', arguments: {} })),
      'editor',
    );
  // Ended where the number ends, so pid 908 does not match pid 9088.
  const identified = (pid: number | undefined): boolean =>
    new RegExp(`Godot editor identified: pid ${pid}(?!\\d)`).test(server.stderr);
  // Bounded, and the whole tree after the handle, since an engine can ignore its kill.
  const end = async (child: ChildProcess): Promise<void> => {
    if (child.exitCode !== null || child.pid === undefined) {
      return;
    }
    const exited = new Promise<void>((done) => {
      child.once('exit', () => {
        done();
      });
    });
    child.kill();
    const gone = await Promise.race([exited.then(() => true), delay(10_000).then(() => false)]);
    if (!gone) {
      await killTheTree(child.pid);
    }
  };
  try {
    await server.initialize('regression-test');

    // An editor opened by hand, headless and unmarked: looked up, and served.
    const editor = engine(['-e', '--headless', '--path', project]);
    for (let waited = 0; waited < 90_000 && !identified(editor.pid); waited += 250) {
      await delay(250);
    }
    assert.ok(
      identified(editor.pid),
      `an editor opened by hand should be served:\n${server.stderr}\nthe editor said:\n${said(editor)}`,
    );
    const served = await editorStatus();
    assert.equal(get(served, 'connected'), true, JSON.stringify(served));
    assert.equal(get(served, 'editorPid'), editor.pid, JSON.stringify(served));
    await end(editor);

    // The same editor told to quit after more frames than it will draw: one job that quits.
    const quitting = engine(['-e', '--headless', '--path', project, '--quit-after', '100000000']);
    for (let waited = 0; waited < 90_000; waited += 250) {
      const away = get(await editorStatus(), 'turnedAway');
      if (away !== undefined && get(away, 'pid') === quitting.pid) {
        break;
      }
      await delay(250);
    }
    const away = await editorStatus();
    assert.equal(get(away, 'turnedAway', 'pid'), quitting.pid, `it is turned away: ${JSON.stringify(away)}`);
    assert.equal(get(away, 'turnedAway', 'option'), '--quit-after', JSON.stringify(away));
    assert.equal(get(away, 'connected'), false, 'and is not the editor');
    assert.equal(identified(quitting.pid), false, `and was never served:\n${server.stderr}`);
    // Told once, it stops dialling in: the addon backs off from three seconds.
    await delay(8_000);
    const told = server.stderr.split(`Turning away an engine run: pid ${quitting.pid} `).length - 1;
    assert.equal(told, 1, `a run turned away stops dialling in:\n${server.stderr}`);
    await end(quitting);

    // The run reported: an import, and a start for another project while it runs.
    const importing = engine(['--headless', '--path', project, '--import']);
    const elsewhere = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-one-shot-other-'));
    try {
      writeFileSync(
        join(elsewhere, 'project.godot'),
        'config_version=5\n\n[application]\n\nconfig/name="Other"\nrun/main_scene="res://main.tscn"\n',
      );
      writeFileSync(join(elsewhere, 'main.tscn'), '[gd_scene format=3]\n\n[node name="Main" type="Node"]\n');
      const start = await server.request(
        'tools/call',
        {
          name: 'editor_run',
          arguments: { projectPath: elsewhere, op: 'start', headless: true, runtimeWaitMs: 0 },
        },
        ENGINE_CALL_TIMEOUT_MS,
      );
      const answered = textOf(start) ?? '';
      // Said of a start made beside an editor that has another project open.
      assert.doesNotMatch(
        answered,
        /editor on this bridge/,
        `a start for another project during an import is not made beside an editor: ${answered}`,
      );
      assert.equal(typeof get(parseTextContent(start), 'pid'), 'number', `and it starts: ${answered}`);
      await server.request(
        'tools/call',
        { name: 'editor_run', arguments: { op: 'stop' } },
        ENGINE_CALL_TIMEOUT_MS,
      );
    } finally {
      rmSync(elsewhere, { recursive: true, force: true });
    }
    for (let waited = 0; waited < 120_000 && importing.exitCode === null; waited += 250) {
      await delay(250);
    }
    assert.equal(importing.exitCode, 0, 'the import should finish on its own');
    assert.equal(identified(importing.pid), false, `an --import run is never served:\n${server.stderr}`);
  } finally {
    for (const started of engines) {
      await end(started);
    }
    await server.stop().catch(() => undefined);
    rmSync(project, { recursive: true, force: true });
    rmSync(runtimeDir, { recursive: true, force: true });
  }
}
