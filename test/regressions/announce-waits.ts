import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, statSync, writeFileSync } from 'node:fs';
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
import { ANNOUNCE_BUDGET_MS, RUNTIME_PROTOCOL } from '../../src/runtime-announcements.js';
import { runtimeVerdict } from '../../src/server/game-announce.js';
import { SERVER_VERSION } from '../../src/server-version.js';
import { shippedRuntimeDigest } from '../../src/setup.js';
import type { ChildProcess } from '../../src/spawn.js';
import { spawnHidden } from '../../src/spawn.js';
import { asArray, get, text } from '../support/json.js';
import { parseTextContent, textOf } from '../support/json-rpc.js';
import { FAKE_EDITOR_PID, withAPlayingEditor } from '../support/regression/playing-editor.js';
import { cameTrue } from '../support/regression/stand-in-engines.js';
import { delay } from '../support/regression/waiting.js';
import { sweep } from '../support/sweep.js';

export async function testAPlayedStartStopsWaitingForAGameThatIsOver(): Promise<void> {
  let playing = false;
  let diesOnBoot = false;
  let stops = 0;
  await withAPlayingEditor(
    ({ adapter }) =>
      (tool) => {
        if (tool === 'play_scene') {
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
      assert.equal(
        server.stderr.split('\n').filter((line) => line.includes('Asked who holds debug adapter port'))
          .length,
        1,
        `the port's holder is asked once per connection:\n${server.stderr.slice(-4000)}`,
      );
      const stack =
        textOf(await server.request('tools/call', { name: 'debug_state', arguments: { op: 'stack' } })) ?? '';
      assert.match(
        stack,
        /The last run has already ended, so there is no debug session/,
        `a stack read on the run that died is refused as a run that is over: ${stack}`,
      );
      const output = parseTextContent(
        await server.request('tools/call', { name: 'editor_output', arguments: {} }),
      );
      assert.equal(get(output, 'running'), false, JSON.stringify(output));
      assert.match(
        text(get(output, 'note')),
        /The editor stopped playing this run before its game announced a runtime, so the game ended while it was starting or was closed in the editor\./,
        `the output says the game went while it was starting: ${JSON.stringify(output)}`,
      );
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

export async function testTheAnnounceWaitIsNotHeldByASlowEditor(): Promise<void> {
  const answersBeforeThePlayAfterMs = 700;
  const announcesAfterTheAskMs = 100;
  const holdsAfterThePlayForMs = 3_000;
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
      const lines = server.stderr.split('\n').map((line) => line.trim());
      const played = lines.findIndex((line) => line.includes('Tool play_scene'));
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

export async function testTheWaitIsSizedToTheLastBoot(): Promise<void> {
  let announcesAfterMs = 9_000;
  const games: ChildProcess[] = [];
  const openGame = (): number => {
    const game = spawnHidden(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    games.push(game);
    assert.ok(typeof game.pid === 'number', 'the fixture needs a live game to announce');
    return game.pid;
  };
  let playing = false;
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
        const tieTheLast = async (): Promise<void> => {
          const pid = games.at(-1)?.pid;
          assert.ok(
            await cameTrue(
              () => existsSync(join(runtimeDir, `runtime-${pid}.json`)),
              announcesAfterMs + 5_000,
            ),
            'the game announces',
          );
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

        announcesAfterMs = 9_500;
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
