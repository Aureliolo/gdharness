import assert from 'node:assert/strict';
import {
  cpSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { WebSocket } from 'ws';
import { SLOT_COUNT_VARIABLE } from '../../src/engine-slots.js';
import { readCommandLine } from '../../src/process-children.js';
import { judgeAnnouncedGame, judgeRun, runningAs, runRecordPath } from '../../src/run-record.js';
import { RUNTIME_PROTOCOL } from '../../src/runtime-client.js';
import {
  endedPreviousRun,
  endedToStartThis,
  previousRunHow,
  previousRunLeft,
} from '../../src/server/game-announce.js';
import { stopVerdict } from '../../src/server/project-stop.js';
import { SERVER_VERSION } from '../../src/server-version.js';
import { shippedRuntimeDigest } from '../../src/setup.js';
import type { ChildProcess } from '../../src/spawn.js';
import { runHidden, spawnHidden } from '../../src/spawn.js';
import { greeting } from '../support/greeting.js';
import { asNumber, asObject, get, text } from '../support/json.js';
import { parseTextContent, textOf } from '../support/json-rpc.js';
import { MetProcesses } from '../support/met.js';
import { killTheTree } from '../support/regression/other-project-editor.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { delay, isAlive } from '../support/regression/waiting.js';
import { reservePort, ServerProcess } from '../support/server.js';
import { slotCountForEngines } from '../support/slots.js';
import { sweep } from '../support/sweep.js';

/**
 * A stop that signalled nothing says so in the fields a caller reads, and so does a start.
 *
 * The stop refuses to signal a pid that no longer answers as the process the run was started as,
 * and said so only in a warning among the entries, beside `stopped: true`, an `endedPid` and a
 * note saying the process was ended. Reported by game-b: the game went on running after two
 * stops that both said it had been ended. A refusal needs a recycled pid to reach through a
 * server, which no fixture can arrange, so the verdict is rendered for every ending instead.
 */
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

  // A start that ends the run before it says the same two things a stop does.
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

  // The start that tried to end the run before it.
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

/**
 * A game given `-e` or `--editor` as its own argument is not an editor.
 *
 * The identity check refuses a process whose command line carries the editor flag, and read the
 * whole line, so a run started with `args: ["-e"]`, which the engine puts after `--` for the game,
 * could never be stopped: it read as the editor of its own project.
 */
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

  // The project as a path rather than as text: as globalize_path spells it, which is how a game that
  // restarts itself names it, and not a project whose name merely begins with this one's.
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

  // The same reading where a command line is taken apart rather than searched.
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

  // Whether the run is one job that quits, which is what tells a gate's import from an editor.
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

/**
 * A game a stop is asked to end by its number is judged from its announcement and its command line.
 *
 * There is no record of how such a game was started, so the judgement is stricter than a run's:
 * the whole command line, this project's engine run with no editor flag, and a start no later than
 * the announcement allows. Every way it can fail is a way a number can belong to something else.
 */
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

/**
 * Another project's run leaves ours stoppable, by the server that started it and by the next.
 *
 * When every run on the machine wrote one note, a run started for another project overwrote ours.
 * The server that started ours then checked the pid against that note, found another project's
 * run, and signalled nothing. A server started after a reconnect found no run of ours at all.
 * Reported by game-a and by game-b, whose sessions run side by side.
 *
 * The other project's run is written into its own note. Then one run of ours is stopped by a
 * server that never saw it start, and a second by the server that started it with its own note
 * gone, which leaves only what that server holds to say the pid is still the run.
 */
export async function testAnotherProjectsRunLeavesOursStoppable(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('another project run regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-ours-'));
  const theirs = join(realpathSync(tmpdir()), 'gdharness-theirs-not-created');
  const runtime = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-ours-runtime-'));
  const env = { GODOT_PATH: godotPath, GDHARNESS_PROJECT: project, GDHARNESS_RUNTIME_DIR: runtime };
  const first = new ServerProcess({ env });
  let second: ServerProcess | null = null;
  const games = new MetProcesses();
  const began = Date.now();
  const theirNote = JSON.stringify({
    pid: process.pid,
    transcript: join(runtime, 'theirs.log'),
    startedAt: began,
    startedBy: began,
    projectPath: theirs,
    arguments: ['--path', theirs],
    command: godotPath,
  });
  const theirRunStarts = (): void => {
    const own = runRecordPath(theirs, runtime);
    mkdirSync(dirname(own), { recursive: true });
    writeFileSync(own, theirNote);
  };
  const start = async (server: ServerProcess): Promise<number> => {
    const started = await server.request(
      'tools/call',
      {
        name: 'editor_run',
        arguments: { projectPath: project, op: 'start', headless: true, runtimeWaitMs: 0 },
      },
      ENGINE_CALL_TIMEOUT_MS,
    );
    const pid = asNumber(get(parseTextContent(started), 'pid'));
    await games.meet(pid);
    assert.ok(isAlive(pid), `the run should be going: ${textOf(started)}`);
    return pid;
  };
  const stop = async (server: ServerProcess, pid: number, what: string): Promise<void> => {
    const stopped = await server.request(
      'tools/call',
      { name: 'editor_run', arguments: { op: 'stop' } },
      ENGINE_CALL_TIMEOUT_MS,
    );
    const answer = parseTextContent(stopped);
    assert.equal(
      get(answer, 'stopped'),
      true,
      `${what}: the stop should have ended the run: ${textOf(stopped)}`,
    );
    assert.equal(get(answer, 'endedPid'), pid, `${what}: and named it: ${textOf(stopped)}`);
    for (let waited = 0; waited < 10_000 && isAlive(pid); waited += 250) {
      await delay(250);
    }
    assert.equal(isAlive(pid), false, `${what}: and pid ${pid} should be gone`);
  };
  try {
    writeFileSync(
      join(project, 'project.godot'),
      '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Ours"\n' +
        'run/main_scene="res://main.tscn"\n',
    );
    writeFileSync(
      join(project, 'main.gd'),
      'extends Node\n\n\nfunc _ready() -> void:\n\tget_tree().create_timer(90.0).timeout.connect(get_tree().quit)\n',
    );
    writeFileSync(
      join(project, 'main.tscn'),
      '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n' +
        '[node name="Main" type="Node"]\nscript = ExtResource("1")\n',
    );
    await first.initialize('regression-test');

    const firstGame = await start(first);
    theirRunStarts();
    const serverPid = first.child.pid;
    assert.ok(serverPid !== undefined, 'the server should have a pid');
    await killTheTree(serverPid);
    await delay(1_000);
    assert.ok(isAlive(firstGame), `the run should outlive its server: pid ${firstGame}`);
    second = new ServerProcess({ env });
    await second.initialize('regression-test');
    await stop(second, firstGame, 'a server that never saw it start');

    const secondGame = await start(second);
    theirRunStarts();
    const ours = runRecordPath(project, runtime);
    assert.ok(existsSync(ours), `the run should have left its note at ${ours}`);
    // When its pid came back, which the judging cases all hand in: a keeper that stopped writing it
    // would leave every stop of a slow launch refusing its own game, and pass all of them.
    const note: unknown = JSON.parse(readFileSync(ours, 'utf8'));
    const asked = asNumber(get(note, 'startedAt'));
    const by = asNumber(get(note, 'startedBy'));
    assert.ok(
      by >= asked && by <= Date.now(),
      `the note says when the pid came back: ${JSON.stringify(note)}`,
    );
    rmSync(ours);
    await stop(second, secondGame, 'the server that started it');
    assert.equal(
      readFileSync(runRecordPath(theirs, runtime), 'utf8'),
      theirNote,
      "and the other project's note is left as it was",
    );
  } finally {
    await games.end();
    await first.stop().catch(() => undefined);
    await second?.stop();
    sweep(project);
    sweep(runtime);
  }
}

/**
 * A run can be started on an engine other than the server's, named by godot, so a patched engine
 * can be proved on a game. editor_run took none, and changing GODOT_PATH swapped the whole server.
 * The other engine here is the same binary at another path, which only that run's process can have.
 */
export async function testARunCanBeStartedOnAnotherEngine(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('another engine regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-other-engine-'));
  const runtime = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-other-engine-runtime-'));
  const other = join(
    mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-other-godot-')),
    basename(godotPath),
  );
  const server = new ServerProcess({
    env: { GODOT_PATH: godotPath, GDHARNESS_PROJECT: project, GDHARNESS_RUNTIME_DIR: runtime },
  });
  const games = new MetProcesses();
  const run = async (args: Record<string, unknown>): ReturnType<ServerProcess['request']> =>
    await server.request(
      'tools/call',
      {
        name: 'editor_run',
        arguments: {
          projectPath: project,
          ...(args['op'] === 'start' ? { headless: true, runtimeWaitMs: 0 } : {}),
          ...args,
        },
      },
      ENGINE_CALL_TIMEOUT_MS,
    );
  const startedOn = async (godot?: string): Promise<{ answer: unknown; line: string }> => {
    const started = await run({ op: 'start', ...(godot === undefined ? {} : { godot }) });
    const answer = parseTextContent(started);
    const pid = asNumber(get(answer, 'pid'));
    await games.meet(pid);
    const line = (await runningAs(pid))?.text ?? '';
    const stopped = parseTextContent(
      await server.request(
        'tools/call',
        { name: 'editor_run', arguments: { op: 'stop' } },
        ENGINE_CALL_TIMEOUT_MS,
      ),
    );
    assert.equal(get(stopped, 'endedPid'), pid, `the stop ends that run: ${JSON.stringify(stopped)}`);
    return { answer, line };
  };
  try {
    try {
      linkSync(godotPath, other);
    } catch {
      cpSync(godotPath, other);
    }
    writeFileSync(
      join(project, 'project.godot'),
      'config_version=5\n\n[application]\nconfig/name="Other"\nrun/main_scene="res://main.tscn"\n',
    );
    writeFileSync(
      join(project, 'main.gd'),
      'extends Node\n\n\nfunc _ready() -> void:\n\tget_tree().create_timer(90.0).timeout.connect(get_tree().quit)\n',
    );
    writeFileSync(
      join(project, 'main.tscn'),
      '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n' +
        '[node name="Main" type="Node"]\nscript = ExtResource("1")\n',
    );
    await server.initialize('regression-test');

    const onOther = await startedOn(other);
    assert.ok(onOther.line.includes(other), `the run's process is the other engine: ${onOther.line}`);
    const named = String(get(onOther.answer, 'engineNote'));
    assert.ok(
      /^This ran Godot \d+\.\d+/.test(named) && named.endsWith(` at ${other}, which godot names.`),
      `the answer names the engine and its version: ${named}`,
    );
    const onOwn = await startedOn();
    assert.ok(
      onOwn.line.includes(godotPath) && !onOwn.line.includes(other),
      `the next run is on the server's engine again: ${onOwn.line}`,
    );
    assert.equal(get(onOwn.answer, 'engineNote'), undefined, 'and names none');

    const check = await run({ op: 'check', godot: other });
    const checked = parseTextContent(check);
    assert.equal(get(checked, 'booted'), true, textOf(check) ?? '');
    assert.match(String(get(checked, 'engineNote')), /which godot names\.$/, 'a check names it too');

    const bare = textOf(await run({ op: 'start', godot: 'godot.exe' })) ?? '';
    assert.match(bare, /godot must be an absolute path, not "godot\.exe"/);
    const missing = join(dirname(other), 'none', basename(other));
    const absent = textOf(await run({ op: 'start', godot: missing })) ?? '';
    assert.ok(absent.includes(`godot names ${missing}, which does not exist.`), absent);
    const folder = dirname(other);
    const inFolder = textOf(await run({ op: 'start', godot: folder })) ?? '';
    assert.ok(inFolder.includes(`godot names ${folder}, which is a folder, not a program.`), inFolder);
    const printed = (await runHidden(process.execPath, ['--version'])).stdout.trim();
    const noEngine = textOf(await run({ op: 'start', godot: process.execPath })) ?? '';
    assert.ok(
      noEngine.includes(
        `godot names ${process.execPath}, which is not a Godot engine: --version printed ${JSON.stringify(printed)}.`,
      ),
      noEngine,
    );
  } finally {
    await games.end();
    await server.stop();
    sweep(project);
    sweep(runtime);
    sweep(dirname(other));
  }
}

/**
 * A game of this project that no note names is ended by its number, and nothing else is.
 *
 * A server before a reconnect that left no note, which every server before per-project notes could
 * do by having its note overwritten, left a game the next server could see announced and could not
 * end: `editor_run stop` took no pid, and the refusal told the caller to end it by hand. Reported
 * by game-a, who ended it by asking it to quit through runtime_invoke, which a game
 * held at a breakpoint would not have answered.
 *
 * The run is started and its server killed, and the note is taken away, so the next server finds
 * the game only by its announcement. A stop without the number is refused and names it. A number
 * that is not a game of this project is refused and signals nothing, and so is one announced for
 * this project whose process is not its engine. The game's number ends it.
 */
export async function testAGameNoNoteNamesIsStoppedByItsNumber(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('stopped by its number regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-by-number-'));
  const runtime = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-by-number-runtime-'));
  const env = { GODOT_PATH: godotPath, GDHARNESS_PROJECT: project, GDHARNESS_RUNTIME_DIR: runtime };
  // Something alive whose number is not a game of this project, to be refused.
  const bystander = spawnHidden(process.execPath, ['--eval', 'setTimeout(() => {}, 120_000)', project], {
    stdio: 'ignore',
  });
  // The first server is started as one started from an editor's terminal would be, with that
  // editor's pid in its environment. A game it starts is not that editor's, and announced as its.
  const first = new ServerProcess({ env: { ...env, GDHARNESS_EDITOR_PID: String(bystander.pid ?? 0) } });
  let second: ServerProcess | null = null;
  let game: number;
  const met = new MetProcesses();
  try {
    writeFileSync(
      join(project, 'project.godot'),
      '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="By number"\n' +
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
    await first.initialize('regression-test');
    const started = await first.request(
      'tools/call',
      {
        name: 'editor_run',
        arguments: { projectPath: project, op: 'start', headless: true, runtimeWaitMs: 30_000 },
      },
      ENGINE_CALL_TIMEOUT_MS,
    );
    const startedAnswer = parseTextContent(started);
    assert.equal(
      get(get(startedAnswer, 'runtime'), 'listening'),
      true,
      `the game should have announced its runtime: ${textOf(started)}`,
    );
    assert.equal(
      get(startedAnswer, 'scene'),
      'res://main.tscn',
      `a start that names no scene says which the project started in: ${textOf(started)}`,
    );
    // The number the game announced, which is the engine. The run's own number is the process the
    // server launched, and under the Windows console build that is a wrapper whose child is the
    // engine: taken from the run, this case expected a number the next server has no way to know.
    game = asNumber(get(startedAnswer, 'runtime', 'pid'));
    await met.meet(game);
    const announced: unknown = JSON.parse(readFileSync(join(runtime, `runtime-${game}.json`), 'utf8'));
    assert.equal(
      get(announced, 'pid'),
      game,
      `the announcement read is the game's: ${JSON.stringify(announced)}`,
    );
    assert.equal(
      get(announced, 'editor_pid'),
      undefined,
      `a game this server started names no editor: ${JSON.stringify(announced)}`,
    );
    // Copied without the markers an install writes, so the game can say only that it cannot say.
    assert.equal(get(announced, 'addon_version'), '', JSON.stringify(announced));
    assert.equal(get(announced, 'addon_digest'), '', JSON.stringify(announced));
    const serverPid = first.child.pid;
    assert.ok(serverPid !== undefined, 'the server should have a pid');
    await killTheTree(serverPid);
    await delay(1_000);
    assert.ok(isAlive(game), `the run should outlive its server: pid ${game}`);
    rmSync(runRecordPath(project, runtime));

    second = new ServerProcess({ env });
    await second.initialize('regression-test');
    const unnamed = await second.request('tools/call', { name: 'editor_run', arguments: { op: 'stop' } });
    assert.match(
      textOf(unnamed) ?? '',
      new RegExp(`editor_run stop with pid ${game} ends it`),
      `a stop that cannot find the run names the number that would end it: ${textOf(unnamed)}`,
    );
    assert.ok(isAlive(game), 'and ends nothing');

    const stranger = bystander.pid ?? 0;
    assert.ok(stranger > 0, 'the fixture needs a process that is not a game');
    const refused = await second.request('tools/call', {
      name: 'editor_run',
      arguments: { op: 'stop', pid: stranger },
    });
    assert.match(
      textOf(refused) ?? '',
      new RegExp(`^pid ${stranger} is not a game announced for this project, so nothing was signalled`),
      `a number that is no game of this project is refused: ${textOf(refused)}`,
    );
    assert.ok(isAlive(stranger), 'and left alone');

    // Announced for this project under the bystander's number, which is what a game that went and
    // had its number taken leaves behind until a sweep notices: the announcement says it is ours
    // and only the process can say it is not.
    writeFileSync(
      join(runtime, `runtime-${stranger}.json`),
      JSON.stringify({
        protocol: RUNTIME_PROTOCOL,
        pid: stranger,
        port: 51_234,
        address: '127.0.0.1',
        project: { name: 'By number', path: project },
        addon_version: SERVER_VERSION,
        addon_digest: shippedRuntimeDigest(),
      }),
      'utf8',
    );
    const unlike = await second.request('tools/call', {
      name: 'editor_run',
      arguments: { op: 'stop', pid: stranger },
    });
    assert.match(
      textOf(unlike) ?? '',
      new RegExp(
        `^pid ${stranger} announced itself as a game of this project, but the operating system does not describe it as this project's engine run`,
      ),
      `an announced number whose process is not this project's engine is refused: ${textOf(unlike)}`,
    );
    assert.ok(isAlive(stranger), 'and left alone as well');

    const named = await second.request(
      'tools/call',
      { name: 'editor_run', arguments: { op: 'stop', pid: game } },
      ENGINE_CALL_TIMEOUT_MS,
    );
    const answer = parseTextContent(named);
    assert.equal(get(answer, 'stopped'), true, `the game's own number ends it: ${textOf(named)}`);
    assert.equal(get(answer, 'endedPid'), game, `and names it: ${textOf(named)}`);
    assert.match(
      text(get(answer, 'note')),
      /identified by its announcement and by its command line/,
      `and says what identified it: ${textOf(named)}`,
    );
    assert.equal(await met.gone(game, 10_000), true, `pid ${game} should be gone`);
  } finally {
    bystander.kill();
    await met.end();
    await first.stop().catch(() => undefined);
    await second?.stop();
    sweep(project);
    sweep(runtime);
  }
}

/**
 * A server of one project, with no editor connected, reaches the games of another project a call
 * names. Such a call looked among the server's own project's games unless an editor of another
 * project was connected, so a stop by number refused a worktree's game that editor_status listed.
 *
 * A server of the game's project starts it and is killed, and its note is taken away. A server of
 * another project then names the game's project: a stop without a number names the number, a start
 * says the game was already running, and the number with the project ends it.
 */
export async function testAStopByNumberReachesAnotherProjectsGameWithNoEditor(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('another project stopped by its number regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-other-number-'));
  const own = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-other-number-own-'));
  const runtime = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-other-number-runtime-'));
  // Each project's game is up at once.
  const shared = {
    GODOT_PATH: godotPath,
    GDHARNESS_RUNTIME_DIR: runtime,
    [SLOT_COUNT_VARIABLE]: slotCountForEngines(2),
  };
  const first = new ServerProcess({ env: { ...shared, GDHARNESS_PROJECT: project } });
  let second: ServerProcess | null = null;
  const met = new MetProcesses();
  const start = { projectPath: project, op: 'start', headless: true, runtimeWaitMs: 30_000 };
  try {
    writeFileSync(
      join(own, 'project.godot'),
      '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Own"\n',
    );
    writeFileSync(
      join(project, 'project.godot'),
      '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Other number"\n' +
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
    const started = await first.request(
      'tools/call',
      { name: 'editor_run', arguments: start },
      ENGINE_CALL_TIMEOUT_MS,
    );
    const game = asNumber(get(parseTextContent(started), 'runtime', 'pid'));
    await met.meet(game);
    const serverPid = first.child.pid;
    assert.ok(serverPid !== undefined, 'the server should have a pid');
    await killTheTree(serverPid);
    await delay(1_000);
    assert.ok(isAlive(game), `the run should outlive its server: pid ${game}`);
    rmSync(runRecordPath(project, runtime));

    const beside = new ServerProcess({ env: { ...shared, GDHARNESS_PROJECT: own } });
    second = beside;
    await beside.initialize('regression-test');
    const stop = async (args: Record<string, unknown>): ReturnType<ServerProcess['request']> =>
      await beside.request(
        'tools/call',
        { name: 'editor_run', arguments: { op: 'stop', ...args } },
        ENGINE_CALL_TIMEOUT_MS,
      );

    const unnamed = await stop({ projectPath: project });
    assert.ok(
      (textOf(unnamed) ?? '').includes(`editor_run stop with pid ${game} and projectPath ${project} ends it`),
      `a stop naming the project names the number and the project: ${textOf(unnamed)}`,
    );
    const ownOnly = await stop({ pid: game });
    assert.match(
      textOf(ownOnly) ?? '',
      new RegExp(`^pid ${game} is not a game announced for this project, so nothing was signalled`),
      `the number alone is looked for among this server's project's games: ${textOf(ownOnly)}`,
    );
    assert.ok(isAlive(game), 'and neither ended it');

    const again = await beside.request(
      'tools/call',
      { name: 'editor_run', arguments: start },
      ENGINE_CALL_TIMEOUT_MS,
    );
    const later = asNumber(get(parseTextContent(again), 'runtime', 'pid'));
    await met.meet(later);
    assert.ok(
      text(get(parseTextContent(again), 'message')).includes(
        `editor_run stop with pid ${game} and projectPath ${project} ends it and leaves this run going.`,
      ),
      `a start says the project's game was already running: ${textOf(again)}`,
    );

    const answer = parseTextContent(await stop({ pid: game, projectPath: project }));
    assert.deepEqual(
      [get(answer, 'stopped'), get(answer, 'endedPid')],
      [true, game],
      `the number with its project ends the game: ${JSON.stringify(answer)}`,
    );
    assert.equal(await met.gone(game, 10_000), true, `pid ${game} should be gone`);
    assert.ok(isAlive(later), 'and the run started here goes on');
    const held = parseTextContent(await stop({ projectPath: project }));
    assert.equal(get(held, 'stopped'), true, `the run held here stops as before: ${JSON.stringify(held)}`);
    assert.equal(await met.gone(later, 10_000), true, `pid ${later} should be gone`);
  } finally {
    await met.end();
    await first.stop().catch(() => undefined);
    await second?.stop();
    sweep(project);
    sweep(own);
    sweep(runtime);
  }
}

/**
 * A stop by the number of this project's own game that names another project says the number is
 * this project's game and the call names another one. The server holds no run at that point, and
 * the wording for a held run of another project told of a run it did not hold. Checked with no
 * editor, with an editor of this project and with one and no project of the server's own.
 */
export async function testAStopByNumberNamingAnotherProjectSaysWhoseGameItIs(): Promise<void> {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-number-names-'));
  const projectOf = (name: string): string => {
    const dir = join(root, name);
    mkdirSync(dir);
    writeFileSync(
      join(dir, 'project.godot'),
      `; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="${name}"\n`,
    );
    return dir;
  };
  const here = projectOf('here');
  const there = projectOf('there');
  const games: ChildProcess[] = [];
  const cases = [
    { label: 'no editor', own: here, editor: undefined },
    { label: 'an editor of the game', own: here, editor: here },
    { label: 'an editor and no project of its own', own: undefined, editor: here },
  ];
  try {
    for (const one of cases) {
      const runtimeDir = mkdtempSync(join(root, 'runtime-'));
      const game = spawnHidden(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
      games.push(game);
      const pid = game.pid ?? 0;
      assert.ok(pid > 0, 'the fixture needs a stand-in game');
      writeFileSync(
        join(runtimeDir, `runtime-${pid}.json`),
        JSON.stringify({
          protocol: RUNTIME_PROTOCOL,
          pid,
          port: 51_997,
          address: '127.0.0.1',
          project: { name: 'Stand-in', path: here },
          addon_version: SERVER_VERSION,
          addon_digest: shippedRuntimeDigest(),
        }),
        'utf8',
      );
      const port = await reservePort();
      const server = new ServerProcess({
        env: {
          GDHARNESS_BRIDGE_PORT: String(port),
          GDHARNESS_RUNTIME_DIR: runtimeDir,
          ...(one.own === undefined ? {} : { GDHARNESS_PROJECT: one.own }),
        },
      });
      let socket: WebSocket | null = null;
      try {
        await server.initialize('regression-test');
        if (one.editor !== undefined) {
          const editor = one.editor;
          socket = new WebSocket(`ws://127.0.0.1:${port}/godot`);
          const open = socket;
          await new Promise<void>((settle, reject) => {
            open.once('open', () => {
              settle();
            });
            open.once('error', reject);
          });
          open.on('message', (raw: Buffer) => {
            const message = asObject(JSON.parse(String(raw)) as unknown);
            if (message['type'] === 'tool_invoke') {
              open.send(
                JSON.stringify({
                  type: 'tool_result',
                  id: message['id'],
                  success: true,
                  result: { ok: true, playing: false },
                }),
              );
            }
          });
          open.send(JSON.stringify(greeting(editor)));
          let greeted = false;
          for (let waited = 0; waited < 10_000 && !greeted; waited += 100) {
            await delay(100);
            const seen = parseTextContent(
              await server.request('tools/call', { name: 'editor_status', arguments: {} }),
            );
            greeted = text(get(seen, 'editor', 'projectPath')) === editor;
          }
          assert.ok(greeted, `${one.label}: the editor should have been greeted`);
        }
        const answer = await server.request(
          'tools/call',
          { name: 'editor_run', arguments: { op: 'stop', pid, projectPath: there } },
          60_000,
        );
        assert.equal(
          textOf(answer),
          `pid ${pid} is a game of ${here}, and this call names ${there}, so nothing was signalled. Stop it with editor_run stop and that pid, without projectPath or with projectPath ${here}.`,
          one.label,
        );
        assert.ok(isAlive(pid), `${one.label}: and the game was left alone`);
      } finally {
        socket?.terminate();
        await server.stop();
      }
    }
  } finally {
    for (const game of games) {
      game.kill();
    }
    await delay(500);
    rmSync(root, { recursive: true, force: true });
  }
}
