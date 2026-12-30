import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EngineSlots, SLOT_COUNT_VARIABLE } from '../../src/engine-slots.js';
import { tryOsLock } from '../../src/os-lock.js';
import { RUNTIME_PROTOCOL } from '../../src/runtime-announcements.js';
import { SERVER_VERSION } from '../../src/server-version.js';
import { shippedRuntimeDigest } from '../../src/setup.js';
import type { ChildProcess } from '../../src/spawn.js';
import { spawnHidden } from '../../src/spawn.js';
import { HIDDEN_SPAWN_PRELUDE } from '../support/hidden-spawn.js';
import { get, text } from '../support/json.js';
import { parseTextContent } from '../support/json-rpc.js';
import { MetProcesses } from '../support/met.js';
import { announceAPlayedGame } from '../support/regression/other-project-editor.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { endGame, FAKE_EDITOR_PID, withAPlayingEditor } from '../support/regression/playing-editor.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { cameTrue, isHeld } from '../support/regression/stand-in-engines.js';
import { leftInSlots, slotCountForEngines } from '../support/slots.js';
import { sweep } from '../support/sweep.js';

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

const SLOTS_BUSY_NEXT = [
  'Next:',
  '- Ask again once a slot is free: a gdharness test run gives each slot back as its engine ends',
  '- A new call starts at the end of the line, so one call with a long runtimeWaitMs, such as 7200000 (there is no upper limit), gets a slot sooner than several short ones',
].join('\n');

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
        const { answer, waitedMs } = await start(45_000);
        const refused = text(get(answer, 'refused'));
        assert.equal(
          refused,
          `The game could not be played: the one engine slot on this machine (${slots}) stayed in use for 60 s, as long as a start waits for one.${SLOTS_BUSY_NEXT}`,
          JSON.stringify(answer),
        );
        assert.ok(waitedMs >= 59_000 && waitedMs < 75_000, `it answered after ${String(waitedMs)} ms`);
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

export async function testALateAnnouncementIsTiedToThePlayedRun(): Promise<void> {
  const played: { game: ChildProcess | null } = { game: null };
  let gamePid = 0;
  try {
    await withAPlayingEditor(
      ({ adapter }) =>
        (tool) => {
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
        const cpuSeconds = get(tied, 'cpuSeconds');
        assert.ok(
          (typeof cpuSeconds === 'number' && cpuSeconds >= 0) ||
            text(get(tied, 'note')).includes('this platform would not say what the run has used'),
          `and asked by it: ${JSON.stringify(tied)}`,
        );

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
              announce(runtimeDir, project, theirs);
              setTimeout(() => {
                announce(runtimeDir, project, ours, FAKE_EDITOR_PID);
              }, 300);
            }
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
