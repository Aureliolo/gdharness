import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ensureHelperCompiled, HIDDEN_DESKTOP, spawnOnDesktop } from '../../src/desktop.js';
import { editorHelperOutputPath } from '../../src/editor-log.js';
import { editorDesktopOf } from '../../src/editor-open.js';
import type { EngineRun } from '../../src/engine-run.js';
import { runEngine } from '../../src/engine-run.js';
import { GameLog } from '../../src/game-log.js';
import { gameTheEditorPlays } from '../../src/server/editor-play.js';
import { editorPickedUpRun } from '../../src/server/game-adopt.js';
import { boxThatEndedTheGame } from '../../src/server/game-announce.js';
import { spawnSyncHidden } from '../../src/spawn.js';
import {
  BOX_GAME_RAN_ON,
  BOX_GAME_TEXT,
  BOX_GAME_TITLE,
  boxGame,
  boxGameConsole,
} from '../support/box-game.js';
import { endEnginesUnder } from '../support/engines.js';
import { exitedWithin } from '../support/regression/desktop-helper-fixtures.js';
import { NO_RENDERER_END_MS } from '../support/regression/no-renderer-limit.js';
import { windowedRunRefused } from '../support/regression/played-games.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { answeredWithin, delay } from '../support/regression/waiting.js';
import { sweep } from '../support/sweep.js';

export async function testAnEditorsGameBoxIsReadFromTheHelperOutput(): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-editor-box-'));
  try {
    const output = editorHelperOutputPath(project);
    mkdirSync(dirname(output), { recursive: true });
    const box = (title: string): string =>
      `\n[gdharness] desktop-box ${JSON.stringify({ title, text: 'drivers', engine: false })}\n`;
    writeFileSync(
      output,
      `ERROR: Can't initialize an EGL display.${box('Unable to initialize video driver')}`,
    );
    const play = gameTheEditorPlays({
      log: new GameLog(),
      transcript: join(project, 'transcript'),
      projectPath: project,
      startedAt: Date.now(),
      seenPlaying: true,
    });
    assert.equal(boxThatEndedTheGame(play), null, "an earlier game's box is not this game's");
    appendFileSync(
      output,
      `WARNING: res://addons/plugin.gd:12 - an editor warning.\n${box('Unable to initialize video driver')}`,
    );
    play.log.append('stdout', Buffer.from('ERROR: Failed to create ANGLE OpenGL window.\n'));
    const verdict = boxThatEndedTheGame(play) ?? '';
    assert.match(verdict, /could not create a renderer/, 'the verdict names the renderer');
    assert.match(verdict, /Failed to create ANGLE OpenGL window/, "the played game's line is quoted");
    assert.doesNotMatch(verdict, /an editor warning/, "and the editor's own lines are not");
    assert.equal(boxThatEndedTheGame(play), verdict, 'a second reading says the same');
    assert.ok(
      play.log.all.some((entry) => entry.text === verdict),
      'and the run has it, for editor_output',
    );

    assert.deepEqual(
      editorDesktopOf(true, project),
      { desktop: HIDDEN_DESKTOP, output },
      "a hidden editor hands its helper's output to a file",
    );
    assert.deepEqual(editorDesktopOf(false, project), { noActivate: true }, 'a shown one has no desktop');
    if (process.platform !== 'win32') {
      console.log('editor helper output regression: the launch half is Windows-only');
      return;
    }
    rmSync(output, { force: true });
    const launcher = join(project, 'launch.mjs');
    const answer = join(project, 'answer.json');
    const spec = {
      command: process.execPath,
      args: ['-e', "console.log('from the editor'); setInterval(() => undefined, 1000);", '--', project],
      ...editorDesktopOf(true, project),
      desktop: `${HIDDEN_DESKTOP}-${randomUUID().slice(0, 8)}`,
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
    const ran = spawnSyncHidden(process.execPath, [launcher], { encoding: 'utf8', timeout: 90_000 });
    assert.ok(existsSync(answer), `the editor launches: ${ran.stdout}${ran.stderr}`);
    const carried = await answeredWithin(
      () =>
        existsSync(output) && readFileSync(output, 'utf8').includes('from the editor') ? true : undefined,
      30_000,
    );
    assert.equal(carried, true, 'what the editor prints reaches the helper output file');
  } finally {
    await endEnginesUnder(project);
    sweep(project);
  }
}

export function testAPickedUpEditorRunDoesNotTakeAnEarlierGamesBox(): void {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-picked-up-box-'));
  try {
    const output = editorHelperOutputPath(project);
    mkdirSync(dirname(output), { recursive: true });
    const box = `\n[gdharness] desktop-box ${JSON.stringify({ title: 'Unable to initialize video driver', text: 'drivers', engine: false })}\n`;
    writeFileSync(output, box);
    const run = editorPickedUpRun(project, null, null);
    assert.equal(boxThatEndedTheGame(run), null, "an earlier game's box is not the picked-up run's");
    appendFileSync(output, box);
    assert.match(boxThatEndedTheGame(run) ?? '', /could not create a renderer/, 'a box after the pickup is');
  } finally {
    sweep(project);
  }
}

async function runBoxGame(where: 'main' | 'text' | 'worker' | 'child' | 'wrapper'): Promise<EngineRun> {
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-box-game-'));
  try {
    const program = where === 'wrapper' ? await boxGameConsole() : await boxGame();
    const run = await Promise.race([
      runEngine(program, [where], { desktop: { directory: scratch, scratch } }),
      delay(NO_RENDERER_END_MS * 2).then(() => null),
    ]);
    assert.ok(run !== null, `the run of the ${where} box ends`);
    return run;
  } finally {
    sweep(scratch);
  }
}

export async function testABoxOnTheMainThreadEndsTheGame(): Promise<void> {
  if (process.platform !== 'win32') {
    console.log('main thread box regression skipped (desktops are a Windows boundary)');
    return;
  }
  const run = await runBoxGame('main');
  assert.match(run.failure ?? '', /message box on the hidden desktop.*Game alert.*Hello from the game/s);
  assert.equal(JSON.stringify(run.log.all.map((entry) => entry.text)).includes(BOX_GAME_RAN_ON), false);
}

export async function testABoxOnAWorkerThreadLeavesTheGameRunning(): Promise<void> {
  if (process.platform !== 'win32') {
    console.log('worker thread box regression skipped (desktops are a Windows boundary)');
    return;
  }
  const run = await runBoxGame('worker');
  assert.equal(run.failure, null, 'the game is not ended');
  assert.equal(run.exitCode, 0, 'it runs to its own end');
  assert.ok(
    run.log.all.some((entry) => entry.text === BOX_GAME_RAN_ON),
    'and says so',
  );
}

export async function testAChildProcessesBoxIsEndedAndTheGamesOutcomeStands(): Promise<void> {
  if (process.platform !== 'win32') {
    console.log('child process box regression skipped (desktops are a Windows boundary)');
    return;
  }
  const run = await runBoxGame('child');
  assert.equal(run.failure, null, 'the game finished by itself');
  assert.equal(run.exitCode, 0, 'with its own exit code');
  assert.ok(
    run.log.all.some((entry) => entry.text === BOX_GAME_RAN_ON),
    'having run on',
  );
  const note = run.log.all.find((entry) => entry.text.includes('a process the engine started'));
  assert.ok(note !== undefined, 'and the run notes the process that was ended');
  assert.match(note.text, /Game alert.*Hello from the game/s, 'with its box');
}

export async function testAConsoleWrappersEngineBoxEndsTheRun(): Promise<void> {
  if (process.platform !== 'win32') {
    console.log('console wrapper box regression skipped (desktops are a Windows boundary)');
    return;
  }
  const run = await runBoxGame('wrapper');
  assert.match(run.failure ?? '', /message box on the hidden desktop.*Game alert/s, 'the engine is ended');
}

export async function testABoxWithLettersOutsideAsciiReachesTheVerdictAsWritten(): Promise<void> {
  if (process.platform !== 'win32') {
    console.log('non-ASCII box regression skipped (desktops are a Windows boundary)');
    return;
  }
  const run = await runBoxGame('text');
  assert.ok(
    (run.failure ?? '').includes(`"${BOX_GAME_TITLE}", ${BOX_GAME_TEXT}`),
    `the verdict has the box as written: ${run.failure}`,
  );
}

const QUIET_HELPER_CPU_MS = 150;

export async function testAHelperWatchingNoBoxUsesNoProcessorTime(): Promise<void> {
  if (process.platform !== 'win32') {
    console.log('helper cost regression skipped (desktops are a Windows boundary)');
    return;
  }
  assert.equal(await ensureHelperCompiled(), null, 'the helper is compiled');
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-helper-cost-'));
  const start = spawnOnDesktop(
    { desktop: HIDDEN_DESKTOP, directory: scratch, scratch, endsWithHelper: true },
    process.execPath,
    ['-e', 'setTimeout(() => undefined, 16000)'],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );
  const cpuMs = (pid: number): number => {
    const ran = spawnSyncHidden(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `(Get-Process -Id ${String(pid)}).TotalProcessorTime.TotalMilliseconds`,
      ],
      { encoding: 'utf8' },
    );
    return Number(ran.stdout.trim());
  };
  try {
    const helper = start.child.pid ?? 0;
    await delay(3000);
    const early = cpuMs(helper);
    await delay(10_000);
    const late = cpuMs(helper);
    assert.ok(Number.isFinite(early) && Number.isFinite(late), 'the helper is read');
    assert.ok(late - early < QUIET_HELPER_CPU_MS, `the helper used ${late - early} ms in ten seconds`);
  } finally {
    start.stop();
    await exitedWithin(start.child, 60_000);
    sweep(scratch);
  }
}

const REAL_BOX_SCRIPT = [
  'extends Node',
  '',
  'var _worker: Thread',
  '',
  'func _ready() -> void:',
  '\tmatch OS.get_cmdline_user_args()[0]:',
  '\t\t"file":',
  '\t\t\tDisplayServer.file_dialog_show("Pick a file", "", "", false, DisplayServer.FILE_DIALOG_MODE_OPEN_FILE, PackedStringArray(), func(_ok, _paths, _filter, _index): pass)',
  '\t\t"worker":',
  '\t\t\t_worker = Thread.new()',
  '\t\t\t_worker.start(func(): OS.alert("from a thread", "Threaded alert"))',
  '\t\t"main":',
  '\t\t\tOS.alert("on the main thread", "Game alert")',
  '\t\t"dialog":',
  '\t\t\tDisplayServer.dialog_show("Dialog", "on the main thread", ["OK"], func(_button): pass)',
  '\tawait get_tree().create_timer(4.0).timeout',
  `\tprint("${BOX_GAME_RAN_ON}")`,
  '\tget_tree().quit()',
  '',
].join('\n');

async function runRealBox(how: 'file' | 'worker' | 'main' | 'dialog'): Promise<EngineRun | null> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log(`real engine ${how} box regression skipped (Godot not found)`);
    return null;
  }
  const refused = windowedRunRefused();
  if (process.platform !== 'win32' || refused !== null) {
    console.log(
      `real engine ${how} box regression skipped (${refused ?? 'desktops are a Windows boundary'})`,
    );
    return null;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-real-box-'));
  try {
    writeFileSync(
      join(project, 'project.godot'),
      'config_version=5\n\n[application]\nconfig/name="Box"\nrun/main_scene="res://main.tscn"\n',
    );
    writeFileSync(
      join(project, 'main.tscn'),
      '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n[node name="Main" type="Node"]\nscript = ExtResource("1")\n',
    );
    writeFileSync(join(project, 'main.gd'), REAL_BOX_SCRIPT);
    const run = await Promise.race([
      runEngine(engine, ['--path', project, '--', how], {
        desktop: { directory: project, scratch: project },
        timeout: { ms: 90_000, said: 'it ran past its limit' },
      }),
      delay(NO_RENDERER_END_MS * 3).then(() => null),
    ]);
    assert.ok(run !== null, `the ${how} box run ends`);
    return run;
  } finally {
    sweep(project);
  }
}

export async function testARealGameKeepsRunningBehindAFileDialogAndAWorkersAlert(): Promise<void> {
  for (const how of ['file', 'worker'] as const) {
    const run = await runRealBox(how);
    if (run === null) {
      return;
    }
    assert.equal(run.failure, null, `the ${how} box does not end the game: ${run.failure}`);
    // Godot ends with an access violation when it quits with a native file dialog open, so only the worker box exit code shows the game ran out.
    if (how === 'worker') {
      assert.equal(run.exitCode, 0, `the game runs to its own end after the ${how} box`);
    }
    assert.ok(
      run.log.all.some((entry) => entry.text === BOX_GAME_RAN_ON),
      `and says so after the ${how} box`,
    );
  }
}

export async function testARealGamesMainThreadBoxEndsIt(): Promise<void> {
  for (const how of ['main', 'dialog'] as const) {
    const run = await runRealBox(how);
    if (run === null) {
      return;
    }
    const last = run.log.all
      .slice(-8)
      .map((entry) => entry.text)
      .join(' | ');
    assert.match(
      run.failure ?? '',
      /message box on the hidden desktop/,
      `the ${how} box ends the game: ${run.failure}, exit code ${run.exitCode}, after ${last}`,
    );
  }
}
