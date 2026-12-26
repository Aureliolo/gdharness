import assert from 'node:assert/strict';
import { GameLog } from '../../src/game-log.js';
import type { GodotProcess } from '../../src/godot-process.js';
import { runtimeVerdict } from '../../src/server/game-announce.js';
import { enterASilentCrash } from '../../src/server/run-facts.js';
import { endedWithoutACode, noCodeWillCome } from '../../src/server/run-output.js';
import { PLAY_STARTS_WITHIN_MS, runIsUp } from '../../src/server/run-polling.js';
import { ourRunEnded } from '../../src/server/runtime-calls.js';
import { SERVER_VERSION } from '../../src/server-version.js';

export function testACrashWithNoReportIsAnError(): void {
  const entered = (exitCode: number | null, exitSignal: string | null, printed = ''): GameLog => {
    const log = new GameLog();
    if (printed !== '') {
      log.append('stderr', printed);
    }
    enterASilentCrash({ exitCode, exitSignal, log });
    return log;
  };
  const errorsOf = (log: GameLog): string[] =>
    log.all.filter((entry) => entry.severity === 'error').map((entry) => entry.text);

  const violation = entered(0xc0000005, null);
  assert.deepEqual(errorsOf(violation), [
    'The engine ended with exit code 0xC0000005, a crash on an access violation. It printed no crash report.',
  ]);
  enterASilentCrash({ exitCode: 0xc0000005, exitSignal: null, log: violation });
  assert.equal(violation.count('error'), 1, 'entered once, however often a verdict is read');
  assert.deepEqual(
    errorsOf(entered(-1073741819, null)),
    errorsOf(violation),
    'a status read signed is the same crash',
  );
  assert.deepEqual(errorsOf(entered(0xc0000123, null)), [
    'The engine ended with exit code 0xC0000123, a Windows error status. It printed no crash report.',
  ]);
  assert.deepEqual(errorsOf(entered(null, 'SIGSEGV')), [
    'The engine crashed on SIGSEGV. It printed no crash report.',
  ]);

  for (const [exitCode, exitSignal, why] of [
    [0, null, 'a game that quit'],
    [1, null, 'a game that quit with a code'],
    [0xc000013a, null, 'a console closed or sent Ctrl+C'],
    [null, 'SIGTERM', 'a stop by signal'],
    [null, 'SIGKILL', 'a stop that killed it'],
  ] as const) {
    assert.deepEqual(errorsOf(entered(exitCode, exitSignal)), [], `${why} is not a crash`);
  }
  const reported = entered(0xc0000005, null, 'CrashHandlerException: Program crashed\nEngine version: x\n');
  assert.ok(reported.crashReport() !== undefined, 'the crash handler report is read as the crash');
  assert.deepEqual(
    errorsOf(reported).filter((said) => said.includes('no crash report')),
    [],
    'and a crash with its report is not entered twice',
  );
}

export function testARuntimeCallAfterOurRunEndedSaysSo(): void {
  const base = { pid: 41, throughEditor: false, exitCode: null, exitSignal: null } as const;
  const quit = ourRunEnded({ ...base, exitCode: 3, endedAt: 10_000 }, 15_000);
  assert.equal(
    quit,
    'No game with the runtime addon is running: the game this server started (pid 41) ended 5s ago, and it exited by itself with exit code 3. editor_output has what it printed, and editor_run start runs it again.',
  );
  const crashed = ourRunEnded({ ...base, exitCode: 0xc0000005, endedAt: 10_000 }, 15_000);
  assert.match(
    crashed,
    /, and it exited by itself with exit code 0xC0000005, a crash on an access violation\. editor_output/,
    crashed,
  );
  const signalled = ourRunEnded({ ...base, exitSignal: 'SIGKILL', endedAt: 10_000 }, 10_000);
  assert.match(signalled, /ended 0s ago, and it was ended by SIGKILL\./, signalled);
  const played = ourRunEnded({ ...base, pid: null, throughEditor: true, endedThrough: 'editor' }, 0);
  assert.match(
    played,
    /the game this server played in the editor ended, and this server asked the editor to stop it\./,
    played,
  );
  const unseen = ourRunEnded(base, 0);
  assert.match(unseen, /\(pid 41\) ended, and it is no longer running\./, unseen);
}

export function testARunEndedWithoutACodeSaysWhy(): void {
  const other = endedWithoutACode({
    throughEditor: false,
    announced: true,
    couldAnnounce: true,
    endedHere: false,
    pickedUp: true,
  });
  assert.match(other, /^This run was started by another server/, other);
  const ours = endedWithoutACode({
    throughEditor: false,
    announced: true,
    couldAnnounce: true,
    endedHere: false,
    pickedUp: false,
  });
  assert.match(ours, /^This run was started here, and the keeper holding it wrote no exit code/, ours);
  assert.doesNotMatch(ours, /another server/, ours);
  const starting = endedWithoutACode({
    throughEditor: true,
    announced: false,
    couldAnnounce: true,
    endedHere: false,
    pickedUp: false,
  });
  assert.match(
    starting,
    /^The editor stopped playing this run before its game announced a runtime, so the game ended while it was starting or was closed in the editor\. /,
    starting,
  );
  assert.match(starting, /exit code stays with the editor/, starting);
  assert.match(starting, /editor_output with op "editor"/, starting);
  for (const [announced, couldAnnounce] of [
    [true, true],
    [false, false],
  ] as const) {
    const said = endedWithoutACode({
      throughEditor: true,
      announced,
      couldAnnounce,
      endedHere: false,
      pickedUp: false,
    });
    assert.equal(
      said,
      "The editor stopped playing this run. A game the editor plays is the editor's own child, so its exit code stays with the editor and none was collected here. What it printed is below.",
      `announced ${String(announced)}, could announce ${String(couldAnnounce)}: ${said}`,
    );
  }
  const stoppedHere = endedWithoutACode({
    throughEditor: true,
    announced: false,
    couldAnnounce: true,
    endedHere: true,
    pickedUp: false,
  });
  assert.equal(
    stoppedHere,
    "A game the editor plays is the editor's own child, so its exit code stays with the editor and none was collected here. What it printed is below.",
    stoppedHere,
  );
  const otherEndedHere = endedWithoutACode({
    throughEditor: false,
    announced: false,
    couldAnnounce: true,
    endedHere: true,
    pickedUp: true,
  });
  assert.match(
    otherEndedHere,
    /^This run was started by another server, so nothing here held it/,
    otherEndedHere,
  );
  for (const said of [other, ours, starting, stoppedHere, otherEndedHere]) {
    assert.doesNotMatch(said, /outlived/, said);
  }

  assert.equal(noCodeWillCome({ exitCode: null, exitSignal: null }), true, 'nothing wrote this one down');
  assert.equal(noCodeWillCome({ exitCode: 0, exitSignal: null }), false, 'and this one has its code');
  assert.equal(
    noCodeWillCome({ exitCode: null, exitSignal: 'SIGTERM' }),
    false,
    'and this one has its ending, which was a signal',
  );
}

export function testANotYetRuntimeIsNotTheSameAsNoRuntime(): void {
  const played: GodotProcess = {
    pid: null,
    log: new GameLog(),
    transcript: null,
    readOffset: 0,
    projectPath: '/p',
    startedAt: Date.now(),
    exitCode: null,
    exitSignal: null,
    throughEditor: true,
    brokeOn: null,
    seenPlaying: true,
  };
  assert.equal(runIsUp(played, false), false, 'the editor saying it is not playing settles it');
  assert.equal(runIsUp(played, true), true, 'and so does the editor saying it is');
  assert.equal(runIsUp(played, null), true, 'an editor that will not say leaves the record');

  const unstarted = { ...played, seenPlaying: false };
  assert.equal(runIsUp(unstarted, false), true, 'a play the editor has not started yet is on its way');
  assert.equal(
    runIsUp(unstarted, false, null, played.startedAt + PLAY_STARTS_WITHIN_MS),
    false,
    'and an editor that has not started it within the grace is believed',
  );
  assert.equal(
    runIsUp(unstarted, false, null, played.startedAt + PLAY_STARTS_WITHIN_MS - 1),
    true,
    'up to the last moment of it',
  );

  const announced = { ...played, announcedPid: 999_999_999 };
  assert.equal(
    runIsUp(announced, true),
    false,
    'a game whose own process is gone is over, whatever the editor still believes',
  );
  assert.equal(
    runIsUp(announced, null),
    false,
    'and an editor that will not say is not the last word either, once the game has announced',
  );
  assert.equal(
    runIsUp({ ...played, announcedPid: process.pid }, null),
    true,
    'a game whose process is still there stays up when nothing else can say',
  );
  assert.equal(
    runIsUp({ ...played, announcedPid: process.pid }, false),
    false,
    'and the editor saying it has stopped playing still settles it',
  );
  assert.equal(
    runIsUp({ ...played, throughEditor: false, pid: 999_999_999 }, true),
    false,
    'a run this server spawned is asked of the operating system, whatever the editor is playing',
  );
  assert.equal(runIsUp(null, true), false, 'and no run at all is not a run that is up');

  const third = { ...played, play: { play: 3, editorPid: 4242 } };
  assert.equal(runIsUp(third, true, { play: 3, editorPid: 4242 }), true, 'its own play is still going');
  assert.equal(
    runIsUp(third, true, { play: 4, editorPid: 4242 }),
    false,
    'a play the editor has begun since means this one is over, though the editor says playing',
  );
  assert.equal(
    runIsUp(third, true, { play: 3, editorPid: 4343 }),
    false,
    'and so does the same count from another editor, which a restart starts again from nothing',
  );
  assert.equal(
    runIsUp({ ...third, seenPlaying: false }, false, { play: 4, editorPid: 4242 }),
    false,
    'with no grace for a play still on its way, since a later play is never this one arriving',
  );
  assert.equal(
    runIsUp(third, true, null),
    true,
    'and an editor that does not number its plays leaves its word on playing as the answer',
  );
  assert.equal(
    runIsUp(played, true, { play: 4, editorPid: 4242 }),
    true,
    'as does a run that cannot say which play it is',
  );

  const listening = runtimeVerdict(
    {
      pid: 4242,
      port: 51_300,
      address: '127.0.0.1',
      project: { name: 'F', path: '/p' },
      file: 'runtime-4242.json',
      addon: { version: SERVER_VERSION, digest: '' },
    },
    { addon: true, budgetMs: 5_000, heldAt: null, running: true, withArgs: false, servesAProject: true },
  );
  assert.deepEqual(listening, { listening: true, pid: 4242, port: 51_300 }, 'a runtime that answered');

  const none = runtimeVerdict(null, {
    addon: false,
    budgetMs: 5_000,
    heldAt: null,
    running: true,
    withArgs: false,
    servesAProject: true,
  });
  assert.equal(none['listening'], false);
  assert.equal(none['mayYetAnnounce'], false, 'a project with no addon is never going to announce');

  const booting = runtimeVerdict(null, {
    addon: true,
    budgetMs: 5_000,
    heldAt: null,
    running: true,
    withArgs: false,
    servesAProject: true,
  });
  assert.equal(booting['listening'], false);
  assert.equal(booting['mayYetAnnounce'], true, 'a game still running may still announce');
  assert.match(String(booting['note']), /runtimeWaitMs/, 'and the answer names the way to wait longer');
  const unserved = runtimeVerdict(null, {
    addon: true,
    budgetMs: 5_000,
    heldAt: null,
    running: true,
    withArgs: false,
    servesAProject: false,
  });
  assert.match(
    String(booting['note']),
    /Until it does, a runtime_\* call for it waits briefly and is then refused/,
    String(booting['note']),
  );
  assert.match(
    String(unserved['note']),
    /Until it does, a runtime_\* call naming no projectPath reaches whichever game is the only one announced, another project's included/,
    String(unserved['note']),
  );
  assert.doesNotMatch(String(booting['note']), /reaches whichever game/, String(booting['note']));

  const carrying = runtimeVerdict(null, {
    addon: true,
    budgetMs: 5_000,
    heldAt: null,
    running: true,
    withArgs: true,
    servesAProject: true,
  });
  assert.match(
    String(carrying['note']),
    /arguments/,
    'a run given arguments of its own is told they are inside the wait',
  );
  assert.doesNotMatch(
    String(booting['note']),
    /arguments/,
    'and a run given none is not told about arguments it did not pass',
  );

  const over = runtimeVerdict(null, {
    addon: true,
    budgetMs: 5_000,
    heldAt: null,
    running: false,
    withArgs: false,
    servesAProject: true,
  });
  assert.equal(over['listening'], false);
  assert.equal(over['mayYetAnnounce'], false, 'a game that has ended is not going to announce');
  assert.match(String(over['note']), /editor_output/, 'and the answer says where its output went');
  assert.doesNotMatch(String(over['note']), /Until it does/, 'and is told nothing about waiting for it');
  assert.match(String(over['note']), /^nothing announced itself/, 'a game that ended without its runtime');
  const cameAndWent = runtimeVerdict(null, {
    addon: true,
    budgetMs: 5_000,
    heldAt: null,
    running: false,
    withArgs: false,
    servesAProject: true,
    runtimeCameUp: true,
  });
  assert.equal(cameAndWent['mayYetAnnounce'], false, 'is not going to announce again');
  assert.match(
    String(cameAndWent['note']),
    /^the game's runtime came up and the game quit before this start could reach it/,
    String(cameAndWent['note']),
  );
  assert.doesNotMatch(String(cameAndWent['note']), /nothing announced/, String(cameAndWent['note']));
  const stillUp = runtimeVerdict(null, {
    addon: true,
    budgetMs: 5_000,
    heldAt: null,
    running: true,
    withArgs: false,
    servesAProject: true,
    runtimeCameUp: true,
  });
  assert.equal(stillUp['mayYetAnnounce'], true, String(stillUp['note']));

  const held = runtimeVerdict(null, {
    addon: true,
    budgetMs: 5_000,
    heldAt: { reason: 'breakpoint', description: 'Paused on breakpoint', text: 'res://main.gd:12' },
    running: true,
    withArgs: false,
    servesAProject: true,
  });
  assert.equal(held['mayYetAnnounce'], true, 'a held game announces once it is let go');
  assert.match(String(held['note']), /debug_control continue/, 'and the answer says what lets it go');
}
