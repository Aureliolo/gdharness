import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readCommandLine } from '../../src/process-children.js';
import { judgeAnnouncedGame, judgeRun } from '../../src/run-record.js';
import {
  endedPreviousRun,
  endedToStartThis,
  previousRunHow,
  previousRunLeft,
} from '../../src/server/game-announce.js';
import { stopVerdict } from '../../src/server/project-stop.js';

export function testAStopThatSignalsNothingSaysSo(): void {
  const refused = stopVerdict({
    wasRunning: true,
    ending: 'refused',
    endedPid: 4242,
    throughEditor: false,
    exitSignal: null,
    clean: true,
  });
  assert.equal(refused.stopped, false, 'a stop that signalled nothing did not stop anything');
  assert.equal(refused.notSignalled, 4242, 'and names the pid it left alone');
  assert.equal(refused.endedPid, undefined, 'which it does not call ended');
  assert.equal(refused.clean, undefined, 'and gives no verdict on a run that is still going');
  assert.match(
    refused.note,
    /^Nothing was ended: pid 4242 /,
    `the note says nothing was ended: ${refused.note}`,
  );
  assert.doesNotMatch(refused.note, /was ended\./, `and nowhere that it was: ${refused.note}`);
  const why = 'that process started 14 seconds after the run had';
  const said = stopVerdict({
    wasRunning: true,
    ending: 'refused',
    endedPid: 4242,
    throughEditor: false,
    exitSignal: null,
    clean: true,
    notEndedBecause: why,
  }).note;
  assert.ok(said.includes(`(${why})`), `a refusal names the property the pid failed on: ${said}`);

  assert.deepEqual(previousRunHow({ pid: 7, ending: 'gone', through: 'keeper' }), {
    endedPreviousRunThrough: 'keeper',
  });
  assert.deepEqual(previousRunHow({ pid: 7, ending: 'lingering', through: 'signal' }), {
    endedPreviousRunThrough: 'signal',
  });
  assert.deepEqual(previousRunHow({ pid: 7, ending: 'refused', notEndedBecause: why }), {
    previousRunLeftBecause: why,
  });
  assert.deepEqual(previousRunHow(null), {}, 'a start with no run before it says nothing of one');

  const gone = stopVerdict({
    wasRunning: true,
    ending: 'gone',
    endedPid: 4242,
    throughEditor: false,
    exitSignal: 'SIGTERM',
    clean: false,
  });
  assert.equal(gone.stopped, true, 'a run the signal ended is stopped');
  assert.equal(gone.endedPid, 4242, 'under the pid it was ended by');
  assert.equal(gone.notSignalled, undefined, 'with nothing left unsignalled');
  assert.equal(gone.clean, false, 'and its verdict counts its errors');
  assert.match(gone.note, /^The process named under endedPid was ended\. It was ended by SIGTERM/, gone.note);
  assert.equal(gone.withChildren, true, 'and goes on to say what became of what it started');

  const lingering = stopVerdict({
    wasRunning: true,
    ending: 'lingering',
    endedPid: 4242,
    throughEditor: false,
    exitSignal: null,
    clean: true,
  });
  assert.equal(lingering.stopped, false, 'a run still going after the wait has not stopped');
  assert.equal(lingering.stillGoing, 4242, 'and the process still going is named');
  assert.equal(lingering.endedPid, undefined, 'and not as ended');
  assert.equal(lingering.clean, undefined, 'with no verdict on a run that is not over');
  assert.match(
    lingering.note,
    /^pid 4242 was told to end and was still running \d+ seconds later/,
    lingering.note,
  );

  const over = stopVerdict({
    wasRunning: false,
    ending: 'gone',
    endedPid: 4242,
    throughEditor: false,
    exitSignal: null,
    clean: true,
  });
  assert.match(over.note, /^This run was over before the stop/, over.note);
  assert.equal(over.withChildren, false, 'a run already over says nothing about what it started');

  const played = stopVerdict({
    wasRunning: true,
    ending: 'gone',
    endedPid: null,
    throughEditor: true,
    exitSignal: null,
    clean: true,
  });
  assert.match(
    played.note,
    /^The editor was asked to stop the scene it is playing\. Its game had not announced/,
    played.note,
  );

  const left = { pid: 4242, ending: 'refused' } as const;
  assert.equal(endedPreviousRun(left), undefined, 'a start that ended nothing says it ended nothing');
  assert.equal(previousRunLeft(left), 4242, 'and names the run it left going');
  assert.match(
    endedToStartThis(left),
    /pid 4242, was not ended: .*nothing was signalled/,
    endedToStartThis(left),
  );
  const ended = { pid: 4242, ending: 'gone' } as const;
  assert.equal(endedPreviousRun(ended), 4242, 'a start that ended a run names it');
  assert.equal(previousRunLeft(ended), undefined, 'and leaves nothing going');
  assert.match(endedToStartThis(ended), /pid 4242, was ended to start this one/, endedToStartThis(ended));
  const slow = { pid: 4242, ending: 'lingering' } as const;
  assert.equal(endedPreviousRun(slow), undefined, 'a run still going after the wait was not ended');
  assert.equal(previousRunLeft(slow), 4242, 'and is named as left going beside the new one');
  assert.match(
    endedToStartThis(slow),
    /pid 4242, was told to end to start this one and was still running \d+ seconds later, so it is running beside this one/,
    endedToStartThis(slow),
  );
  const unnumbered = { pid: null, ending: 'refused' } as const;
  assert.equal(previousRunLeft(unnumbered), undefined, 'a run with no number has none to name');
  assert.equal(
    endedPreviousRun({ pid: null, ending: 'gone' }),
    true,
    'and one ended with none is still said',
  );
}

export function testAGamesOwnArgumentsDoNotMakeItAnEditor(): void {
  const project = join(tmpdir(), 'identity-project');
  const record = {
    pid: 1,
    transcript: join(tmpdir(), 'none.log'),
    startedAt: Date.now(),
    startedBy: Date.now(),
    projectPath: project,
    arguments: [],
    command: join(tmpdir(), 'godot.exe'),
  };
  const line = (rest: string) =>
    ({ kind: 'commandLine', text: `${record.command} --path ${project}${rest}` }) as const;
  assert.equal(judgeRun(record, line(' -- -e'), 'confirmed'), true, 'the game given -e is still the run');
  assert.equal(judgeRun(record, line(' -- --editor'), 'confirmed'), true, 'and given --editor');
  assert.equal(judgeRun(record, line(' -e'), 'confirmed'), false, 'the engine given -e is the editor');
  assert.equal(judgeRun(record, line(' --editor -- x'), 'confirmed'), false, 'before the separator too');

  const named = (path: string) =>
    ({ kind: 'commandLine', text: `${record.command} --path ${path}` }) as const;
  const forward = `${project.replaceAll('\\', '/')}/`;
  assert.equal(judgeRun(record, named(forward), 'confirmed'), true, `${forward} is the project`);
  if (process.platform === 'win32') {
    assert.equal(judgeRun(record, named(forward.toUpperCase()), 'confirmed'), true, 'in any case on Windows');
  }
  assert.equal(judgeRun(record, named(`${project}-other`), 'confirmed'), false, 'a project beside it is not');
  assert.equal(
    judgeRun(record, { kind: 'commandLine', text: `${record.command} ${project}` }, 'confirmed'),
    true,
    'a line without --path is still searched',
  );

  assert.equal(
    readCommandLine(`godot --path ${project} -- -e`).editor,
    false,
    'a game given -e is not an editor',
  );
  assert.equal(readCommandLine(`godot -e --path ${project}`).editor, true, 'an engine given it is');
  assert.equal(
    readCommandLine(`godot --headless -- --path ${project}`).projectPath,
    null,
    "and a --path among the game's own arguments points the engine nowhere",
  );
  assert.equal(
    readCommandLine('godot --path C:/Games/My%20Game --remote-debug tcp://127.0.0.1:6007').projectPath,
    'C:/Games/My Game',
    'the editor writes a space in the project path as %20, and the engine reads it back as a space',
  );

  assert.equal(readCommandLine(`godot --headless --path ${project} --import`).oneShot, '--import');
  assert.equal(
    readCommandLine(`godot -e --headless --path ${project} --quit-after 600`).oneShot,
    '--quit-after',
  );
  assert.equal(
    readCommandLine(`godot -e --headless --path ${project}`).oneShot,
    null,
    'an editor is not one',
  );
  assert.equal(
    readCommandLine(`godot --path ${project} -- --import`).oneShot,
    null,
    "and an option among the game's own arguments is not the engine's",
  );
}

export function testAnAnnouncedGameIsJudgedBeforeItIsEnded(): void {
  const project = join(tmpdir(), 'announced-project');
  const announcedAt = Date.now();
  const running = (line: string, startedAt: number | null = announcedAt - 3_000) =>
    ({ kind: 'commandLine', text: line, ...(startedAt === null ? {} : { startedAt }) }) as const;
  const game = `godot.exe --path ${project} --remote-debug tcp://127.0.0.1:6007`;
  assert.equal(
    judgeAnnouncedGame(running(game), project, announcedAt)?.executable,
    'godot.exe',
    "this project's engine run, started before it announced, is the game",
  );
  assert.equal(
    judgeAnnouncedGame(running(`${game} -- -e`), project, announcedAt)?.executable,
    'godot.exe',
    'and stays one when its own arguments carry -e',
  );
  assert.equal(
    judgeAnnouncedGame(running(game, announcedAt + 60_000), project, announcedAt),
    null,
    'a process that started after the announcement took the number from the game',
  );
  assert.equal(
    judgeAnnouncedGame(running(game, null), project, announcedAt),
    null,
    'a platform that will not say when it started has not said yes',
  );
  assert.equal(
    judgeAnnouncedGame(running(`godot.exe -e --path ${project}`), project, announcedAt),
    null,
    "the project's editor is not its game",
  );
  assert.equal(
    judgeAnnouncedGame(running(`godot.exe --path ${join(tmpdir(), 'elsewhere')}`), project, announcedAt),
    null,
    "another project's game is not this one's",
  );
  assert.equal(
    judgeAnnouncedGame(
      { kind: 'image', text: 'godot.exe', startedAt: announcedAt - 3_000 },
      project,
      announcedAt,
    ),
    null,
    'an executable name says nothing about the project',
  );
  assert.equal(judgeAnnouncedGame(null, project, announcedAt), null, 'nor does no answer');
}
