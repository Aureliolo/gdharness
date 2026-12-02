import assert from 'node:assert/strict';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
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
import { runImport } from '../../src/headless.js';
import {
  editorArguments,
  engineFlags,
  engineFlagsAmongGameArgs,
  environmentFor,
  envValue,
  HIDDEN_WINDOW_FPS,
  hiddenWindowFlags,
  resolveHeadless,
  resolveSilent,
  runArguments,
  savesStayPut,
  startedAs,
  userDataIn,
} from '../../src/launch.js';
import { processTree } from '../../src/process-children.js';
import { ANNOUNCE_BUDGET_MS, RUNTIME_PROTOCOL } from '../../src/runtime-client.js';
import { runtimeVerdict } from '../../src/server/game-start.js';
import { CRASH_EXIT_GRACE_MS } from '../../src/server/run-wait.js';
import { SERVER_VERSION } from '../../src/server-version.js';
import { autoloadIsOurs, installAddons, shippedRuntimeDigest } from '../../src/setup.js';
import type { ChildProcess } from '../../src/spawn.js';
import { spawnHidden, spawnSyncHidden } from '../../src/spawn.js';
import { HIDDEN_SPAWN_PRELUDE } from '../support/hidden-spawn.js';
import { asArray, asNumber, get, text } from '../support/json.js';
import type { JsonRpcMessage } from '../support/json-rpc.js';
import { parseTextContent, textOf } from '../support/json-rpc.js';
import { MetProcesses } from '../support/met.js';
import { announceAPlayedGame, killTheTree } from '../support/regression/other-project-editor.js';
import {
  ENGINE_CALL_TIMEOUT_MS,
  stopItsRun,
  WINDOWED_BOOT_MS,
  windowedRunRefused,
} from '../support/regression/played-games.js';
import {
  endGame,
  FAKE_EDITOR_PID,
  standInEngine,
  withAPlayingEditor,
} from '../support/regression/playing-editor.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { writeTree } from '../support/regression/scene-trees.js';
import { cameTrue, isHeld } from '../support/regression/stand-in-engines.js';
import { withStdioServer } from '../support/regression/stdio-server.js';
import { delay } from '../support/regression/waiting.js';
import { reservePort, ServerProcess } from '../support/server.js';
import { leftInSlots, slotCountForEngines } from '../support/slots.js';
import { sweep } from '../support/sweep.js';

/**
 * A test run writes its saves nowhere near the ones somebody keeps.
 *
 * Godot resolves `user://` from the environment, so a suite that saves a game writes into the same
 * folder as the copy of that game being played. Found by using this server on a project whose own
 * gate had been overriding these two variables for months to keep its test tier out of the saves
 * directory, which is a workaround every project would otherwise have to find for itself.
 */
export function testATestRunKeepsOutOfThePlayersSaves(): void {
  const home = join(tmpdir(), 'gdharness-tests-fixture');
  const theirs = { AppData: join('C', 'Users', 'somebody', 'AppData', 'Roaming'), TERM: 'dumb' };
  const environment = userDataIn(home, theirs);

  assert.equal(environment['APPDATA'], home, 'Windows reads the user directory out of APPDATA');
  assert.equal(environment['XDG_DATA_HOME'], home, 'and Linux out of XDG_DATA_HOME');
  assert.equal(environment['TERM'], 'dumb', 'everything else is the environment we were handed');
  assert.deepEqual(
    Object.keys(environment).filter((name) => name.toLowerCase() === 'appdata'),
    ['APPDATA'],
    'and a machine spelling it another way is left holding one of it rather than two',
  );
}

/**
 * The environment a run is given, in each shape a caller can ask for.
 *
 * A run can be asked for a `user://` of its own, for variables of its own, or for both, and the
 * runtime directory is set after all of it. That last part is the one worth holding: the addon
 * derives where it announces from `OS.get_temp_dir()` where `XDG_RUNTIME_DIR` is unset, which on
 * Windows reads `TMP` and `TEMP`, so a run given a temporary directory of its own, which is an
 * ordinary thing to want, would announce where this server never looks and its start would say no
 * runtime came up about a game that is running.
 */
export function testARunsEnvironmentIsBuiltInOrder(): void {
  const theirs = { APPDATA: 'C:/Users/somebody/AppData/Roaming', TEMP: 'C:/Temp', TERM: 'dumb' };
  const runtime = 'C:/Users/somebody/AppData/Local/Temp/gdharness';

  const plain = environmentFor({ runtimeDirectory: runtime }, theirs);
  assert.equal(plain['TERM'], 'dumb', 'a run asking for nothing is handed what this server has');
  assert.equal(plain['APPDATA'], theirs.APPDATA, 'with its saves where they were');
  assert.equal(plain['GDHARNESS_RUNTIME_DIR'], runtime, 'and the runtime directory named');

  const moved = environmentFor({ savesIn: 'D:/saves', runtimeDirectory: runtime }, theirs);
  assert.equal(moved['APPDATA'], 'D:/saves', 'a run given a directory for user:// has it on Windows');
  assert.equal(moved['XDG_DATA_HOME'], 'D:/saves', 'and on Linux');
  assert.equal(moved['TEMP'], 'C:/Temp', 'and nothing else moves with it');

  const carried = environmentFor({ env: { WORKERS: '4', TERM: 'xterm' }, runtimeDirectory: runtime }, theirs);
  assert.equal(carried['WORKERS'], '4', "a run's own variable is set");
  assert.equal(carried['TERM'], 'xterm', 'and one it names again is its value rather than ours');

  const both = environmentFor(
    { savesIn: 'D:/saves', env: { TEMP: 'D:/work' }, runtimeDirectory: runtime },
    theirs,
  );
  assert.equal(both['APPDATA'], 'D:/saves', 'both together move the saves');
  assert.equal(both['TEMP'], 'D:/work', 'and carry the variable');
  assert.equal(
    both['GDHARNESS_RUNTIME_DIR'],
    runtime,
    'and the announcement still goes where this server looks, whatever the run did to the temporary directory',
  );

  // The runtime directory is set last, so it is this server's whatever else was asked for. The
  // tool refuses a caller naming it, so nothing reaching this function through `editor_run` can
  // carry one. The guarantee is the function's own, and a second caller asking for an
  // environment would otherwise inherit an ordering that has never been read.
  const named = environmentFor(
    { env: { GDHARNESS_RUNTIME_DIR: 'D:/elsewhere' }, runtimeDirectory: runtime },
    theirs,
  );
  assert.equal(
    named['GDHARNESS_RUNTIME_DIR'],
    runtime,
    'a variable naming the runtime directory does not move it',
  );
}

/**
 * Windows compares variable names without case and an object does not, so a name given in another
 * case has to replace the server's own rather than reach the child beside it.
 */
export function testAVariableInAnotherCaseReplacesTheServersOwn(): void {
  const theirs = { APPDATA: 'C:/Users/somebody/AppData/Roaming', TEMP: 'C:/Temp', Path: 'C:/Windows' };
  const runtime = 'C:/runtime';

  const recased = environmentFor(
    { env: { temp: 'D:/work', PATH: 'D:/bin' }, runtimeDirectory: runtime },
    theirs,
    'win32',
  );
  assert.deepEqual(
    recased,
    {
      APPDATA: 'C:/Users/somebody/AppData/Roaming',
      temp: 'D:/work',
      PATH: 'D:/bin',
      GDHARNESS_RUNTIME_DIR: runtime,
    },
    'a variable named in another case replaces the server variable of that name on Windows',
  );

  const saves = environmentFor(
    { savesIn: 'D:/saves', env: { AppData: 'D:/mine' }, runtimeDirectory: runtime },
    theirs,
    'win32',
  );
  assert.deepEqual(
    Object.entries(saves).filter(([name]) => name.toLowerCase() === 'appdata'),
    [['AppData', 'D:/mine']],
    'a caller naming AppData beside moved saves leaves one of it, the caller',
  );
  assert.equal(saves['XDG_DATA_HOME'], 'D:/saves', 'and the moved saves stay on Linux');

  const shouted = environmentFor(
    { env: { gdharness_runtime_dir: 'D:/elsewhere' }, runtimeDirectory: runtime },
    theirs,
    'win32',
  );
  assert.deepEqual(
    Object.entries(shouted).filter(([name]) => name.toLowerCase() === 'gdharness_runtime_dir'),
    [['GDHARNESS_RUNTIME_DIR', runtime]],
    'and the runtime directory is the server, whatever case the caller spells it in',
  );

  const posix = environmentFor({ env: { temp: 'D:/work' }, runtimeDirectory: runtime }, theirs, 'linux');
  assert.equal(posix['TEMP'], 'C:/Temp', 'where names are case-sensitive both stay');
  assert.equal(posix['temp'], 'D:/work', 'as two variables');
}

/**
 * The engine, handed that environment, puts `user://` where it was told to.
 *
 * The fixture above checks the variables are set and says nothing about whether the engine reads
 * them, and the comment on `userDataIn` said macOS reads neither, so that a tier there writes into
 * the player's saves with nothing telling the caller. That is a claim about the engine made from
 * memory of its source, and the engine tier runs on all three platforms, so it is asked instead:
 * a script prints `OS.get_user_data_dir()` under the moved environment and the answer has to sit
 * under the directory it was moved to.
 *
 * It was first held for every platform, because the platform on which the comment was wrong either
 * way was the reading this existed to take. macOS answered `/Users/runner/Library/Application
 * Support/Godot/app_userdata/...` on Godot 4.7.2 with the variable set, so the comment was right and
 * the memory of the engine's source that was going to correct it was wrong. Now the expectation is
 * read off `savesStayPut`, which is the same function the test answer's note reads, so an engine
 * that starts honouring the variable fails here and the change that makes it pass is the change
 * that stops the note.
 */
export function testTheEngineWritesItsSavesWhereItWasTold(): void {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('user directory regression skipped (Godot not found)');
    return;
  }

  const projectDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-user-dir-'));
  const home = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-user-home-'));
  try {
    writeFileSync(
      join(projectDir, 'project.godot'),
      'config_version=5\n\n[application]\nconfig/name="UserDirRegression"\n',
    );
    writeFileSync(
      join(projectDir, 'probe.gd'),
      'extends SceneTree\n\n\nfunc _init() -> void:\n\tprint("USER_DATA_DIR=" + OS.get_user_data_dir())\n\tquit()\n',
    );
    const run = spawnSyncHidden(
      godotPath,
      ['--headless', '--path', projectDir, '--script', 'res://probe.gd'],
      {
        encoding: 'utf8',
        env: userDataIn(home),
        timeout: ENGINE_CALL_TIMEOUT_MS,
      },
    );
    const printed = /USER_DATA_DIR=(.+)/.exec(run.stdout)?.[1]?.trim();
    assert.ok(printed, `the probe should print where user:// is:\n${run.stdout}\n${run.stderr}`);
    // Compared as spellings rather than resolved, because the engine may not have created the
    // directory yet. `home` is already the real path, and separators and case are the two things
    // Windows spells differently from what it was handed.
    const spelled = (path: string): string => path.replaceAll('\\', '/').toLowerCase();
    const moved = spelled(printed).startsWith(spelled(home));
    if (savesStayPut()) {
      assert.equal(
        moved,
        false,
        `${process.platform}: the engine has started honouring the moved environment, ${printed}; savesStayPut and the note it drives should say so`,
      );
      assert.ok(
        spelled(printed).includes('/library/application support/'),
        `${process.platform}: and it wrote where the player keeps theirs, not ${printed}`,
      );
    } else {
      assert.ok(
        moved,
        `${process.platform}: user:// should be under the directory it was moved to, ${home}, not ${printed}`,
      );
    }

    // A directory that is not there yet, which is what a caller naming one for a single run has:
    // `savesIn` says the engine makes it, and a caller who had to make it first would find that
    // out by having their first run write into the player's saves instead. Several levels deep,
    // since the engine adds Godot/app_userdata/<project> under whatever it is given anyway.
    const never = join(home, 'never', 'made');
    assert.equal(existsSync(never), false, 'the fixture starts with the directory genuinely absent');
    writeFileSync(
      join(projectDir, 'writes.gd'),
      'extends SceneTree\n\n\nfunc _init() -> void:\n' +
        '\tvar file: FileAccess = FileAccess.open("user://probe.txt", FileAccess.WRITE)\n' +
        '\tif file != null:\n\t\tfile.store_string("written")\n\t\tfile.close()\n' +
        '\tprint("WROTE=" + str(FileAccess.file_exists("user://probe.txt")) + " AT=" + OS.get_user_data_dir())\n' +
        '\tquit()\n',
    );
    const made = spawnSyncHidden(
      godotPath,
      ['--headless', '--path', projectDir, '--script', 'res://writes.gd'],
      {
        encoding: 'utf8',
        env: userDataIn(never),
        timeout: ENGINE_CALL_TIMEOUT_MS,
      },
    );
    assert.match(
      made.stdout,
      /WROTE=true/,
      `the engine writes its saves whether or not the directory was there:\n${made.stdout}\n${made.stderr}`,
    );
    const wroteAt = /AT=(.+)/.exec(made.stdout)?.[1]?.trim() ?? '';
    assert.equal(
      spelled(wroteAt).startsWith(spelled(never)),
      !savesStayPut(),
      `${process.platform}: and wrote under the directory it was given, ${never}, rather than ${wroteAt}`,
    );
    assert.equal(
      existsSync(never),
      !savesStayPut(),
      `${process.platform}: which is a directory the engine made, since nothing here did:\n${made.stdout}`,
    );
  } finally {
    sweep(projectDir);
    sweep(home);
  }
}

/**
 * A window on the hidden desktop starts with vsync off and a cap standing in for a refresh, the
 * cap left out when the caller or the project sets one, and a headless run is given neither.
 */
export function testAHiddenWindowStartsWithVsyncOff(): void {
  const cap = String(HIDDEN_WINDOW_FPS);
  assert.deepEqual(hiddenWindowFlags([], false), ['--screen', '0', '--disable-vsync', '--max-fps', cap]);
  assert.deepEqual(hiddenWindowFlags(['--max-fps', '30'], false), ['--screen', '0', '--disable-vsync']);
  assert.deepEqual(hiddenWindowFlags([], true), ['--screen', '0', '--disable-vsync']);
  assert.deepEqual(
    hiddenWindowFlags(['--screen', '1'], true),
    ['--disable-vsync'],
    'a screen the caller names stands',
  );
  assert.deepEqual(
    runArguments({
      projectPath: '/p',
      headless: false,
      scene: 'a.tscn',
      engineArgs: ['--verbose'],
      hiddenWindow: { projectCapsFrames: false },
    }),
    ['--path', '/p', '--screen', '0', '--disable-vsync', '--max-fps', cap, '--verbose', 'res://a.tscn'],
  );
  assert.deepEqual(
    runArguments({
      projectPath: '/p',
      headless: false,
      scene: null,
      engineArgs: ['--max-fps', '30'],
      hiddenWindow: { projectCapsFrames: false },
    }),
    ['--path', '/p', '--screen', '0', '--disable-vsync', '--max-fps', '30'],
  );
  assert.deepEqual(
    runArguments({
      projectPath: '/p',
      headless: true,
      scene: null,
      hiddenWindow: { projectCapsFrames: false },
    }),
    ['--headless', '--path', '/p'],
  );
}

/**
 * The engine's argument list is not visible from any response, so it is asserted directly.
 * No -d in either branch: the local debugger it turns on breaks into a `debug>` prompt on the
 * first script error and, with no stdin to read a command from, loops on that prompt forever.
 */
export function testRunArgumentsLeaveTheLocalDebuggerOff(): void {
  assert.deepEqual(runArguments({ projectPath: '/p', headless: true, scene: null }), [
    '--headless',
    '--path',
    '/p',
  ]);
  assert.deepEqual(runArguments({ projectPath: '/p', headless: false, scene: null }), ['--path', '/p']);

  // editor_launch spawns detached with its output dropped, so the only thing that can be
  // asserted about it is the argv, and the only thing that can go wrong quietly is the argv.
  // The two ports are named on it because Godot keeps one language server and one debug adapter
  // per machine rather than per editor, and the second editor open otherwise binds neither. The
  // log file is the only way anything reads what an editor prints, since its console reaches no
  // plugin: an editor spawned without it is one whose startup nobody can see.
  // A visible editor by default, which is the user's. Headless only when asked to be hidden. Silent
  // by default, which a headless one is already.
  const opened = [
    '--path',
    '/p',
    '--lsp-port',
    '6005',
    '--dap-port',
    '6006',
    '--log-file',
    '/p/.godot/gdharness-editor.log',
  ];
  assert.deepEqual(
    editorArguments('/p', { lsp: 6005, dap: 6006 }, '/p/.godot/gdharness-editor.log', false, true),
    ['-e', '--audio-driver', 'Dummy', ...opened],
  );
  assert.deepEqual(
    editorArguments('/p', { lsp: 6005, dap: 6006 }, '/p/.godot/gdharness-editor.log', false, false),
    ['-e', ...opened],
  );
  assert.deepEqual(
    editorArguments('/p', { lsp: 6005, dap: 6006 }, '/p/.godot/gdharness-editor.log', true, true, 'linux'),
    ['-e', '--headless', ...opened],
  );
  // On Windows a hidden editor is a window on the hidden desktop, which draws its views.
  assert.deepEqual(
    editorArguments('/p', { lsp: 6005, dap: 6006 }, '/p/.godot/gdharness-editor.log', true, false, 'win32'),
    [
      '-e',
      '--screen',
      '0',
      '--disable-vsync',
      '--max-fps',
      '60',
      '--audio-driver',
      'Dummy',
      ...opened,
      '--',
      '--gdharness-hidden',
    ],
  );
  assert.deepEqual(
    [
      startedAs(
        editorArguments('/p', { lsp: 1, dap: 2 }, '/log', true, false, 'win32')
          .map((word) => `"${word}"`)
          .join(' '),
      ),
      startedAs('godot -e --path /p'),
      startedAs(
        editorArguments('/p', { lsp: 1, dap: 2 }, '/log', false, false, 'linux', 4242)
          .map((word) => `"${word}"`)
          .join(' '),
      ),
    ],
    [
      { hidden: true, silent: true, until: null },
      { hidden: false, silent: false, until: null },
      { hidden: false, silent: false, until: 4242 },
    ],
    'and a restart reads it back as hidden, and as held by the process it quits with',
  );
  // The process an editor quits with goes after `--` as well, where the engine reads nothing.
  assert.deepEqual(
    editorArguments(
      '/p',
      { lsp: 6005, dap: 6006 },
      '/p/.godot/gdharness-editor.log',
      true,
      true,
      'linux',
      4242,
    ),
    ['-e', '--headless', ...opened, '--', '--gdharness-until=4242'],
  );
  assert.deepEqual(
    editorArguments(
      '/p',
      { lsp: 6005, dap: 6006 },
      '/p/.godot/gdharness-editor.log',
      true,
      true,
      'win32',
      4242,
    ).slice(-3),
    ['--', '--gdharness-hidden', '--gdharness-until=4242'],
  );
  // The scene as a res:// path and last: the engine reads it positionally, so text beginning
  // with a dash would otherwise be another option to it.
  assert.deepEqual(runArguments({ projectPath: '/p', headless: false, scene: 'scenes/-odd.tscn' }), [
    '--path',
    '/p',
    'res://scenes/-odd.tscn',
  ]);
  // A boot check quits on its own, and the option goes before the scene for the same reason.
  assert.deepEqual(runArguments({ projectPath: '/p', headless: true, scene: 'a.tscn', quitAfter: 3 }), [
    '--headless',
    '--path',
    '/p',
    '--quit-after',
    '3',
    'res://a.tscn',
  ]);
  // The game's own arguments go behind a bare `--`, which is where the engine stops reading them
  // as its own and OS.get_cmdline_user_args() starts. Without the separator every one of them is
  // an option the engine has never heard of, and the game is handed nothing.
  assert.deepEqual(
    runArguments({ projectPath: '/p', headless: true, scene: null, userArgs: ['--screen=shop'] }),
    ['--headless', '--path', '/p', '--', '--screen=shop'],
  );
  // And no separator at all when there are none: a bare `--` is itself something a game can see,
  // so a run nobody gave arguments to should look exactly like one from before there were any.
  assert.deepEqual(runArguments({ projectPath: '/p', headless: false, scene: null, userArgs: [] }), [
    '--path',
    '/p',
  ]);
  // A silent windowed run names the Dummy audio driver among the engine's own options, before the
  // scene and the separator, where the engine reads it rather than handing it to the game. A
  // headless run is silent already and names nothing more.
  assert.deepEqual(
    runArguments({ projectPath: '/p', headless: false, scene: 'a.tscn', userArgs: ['--x'], silent: true }),
    ['--path', '/p', '--audio-driver', 'Dummy', 'res://a.tscn', '--', '--x'],
  );
  assert.deepEqual(runArguments({ projectPath: '/p', headless: true, scene: null, silent: true }), [
    '--headless',
    '--path',
    '/p',
  ]);
  // The engine's own flags go where it reads them: before the scene, which it reads positionally,
  // and before the separator, after which it reads nothing.
  assert.deepEqual(
    runArguments({
      projectPath: '/p',
      headless: true,
      scene: 'a.tscn',
      quitAfter: 3,
      userArgs: ['--x'],
      engineArgs: ['--verbose', '--fixed-fps', '30'],
    }),
    [
      '--headless',
      '--path',
      '/p',
      '--quit-after',
      '3',
      '--verbose',
      '--fixed-fps',
      '30',
      'res://a.tscn',
      '--',
      '--x',
    ],
  );
}

/**
 * The engine flags a run may be handed are a list, because the engine's command line also runs
 * scripts (`--script`), opens other projects (`--path`, `-e`) and writes files (`--export-release`,
 * `--log-file`), and a caller is handed exactly what this lets through. The flags this server sets
 * itself are refused by the argument that sets them, and a value goes as the next entry and is
 * checked there, since an unchecked one is another argument the engine reads.
 */
export function testEngineFlagsAreAListNotAPassage(): void {
  assert.deepEqual(engineFlags([]), { ok: true });
  assert.deepEqual(engineFlags(['--verbose', '--debug-collisions', '--print-fps']), { ok: true });
  assert.deepEqual(
    engineFlags([
      '--fixed-fps',
      '60',
      '--time-scale',
      '0.5',
      '--windowed',
      '--resolution',
      '640x360',
      '--quiet',
    ]),
    { ok: true },
  );
  const refused = (given: string[]): string => {
    const checked = engineFlags(given);
    if (checked.ok) {
      assert.fail(`${JSON.stringify(given)} should be refused`);
    }
    return checked.reason;
  };
  for (const unsafe of [
    ['--script', 'res://x.gd'],
    ['--path', '/elsewhere'],
    ['-e'],
    ['--export-release', 'Linux', '/tmp/x'],
    ['--log-file', '/tmp/x'],
    ['--verbose', '-s', 'x.gd'],
    ['res://other.tscn'],
  ]) {
    assert.match(
      refused(unsafe),
      /is not one of the engine flags engineArgs takes, which are those that change what the engine logs.*--verbose, --quiet/,
      `${JSON.stringify(unsafe)} names what is taken`,
    );
  }
  // A name every object answers to is not on the list for having been inherited.
  for (const inherited of ['constructor', '__proto__', 'toString', 'hasOwnProperty']) {
    assert.match(refused([inherited]), /is not one of the engine flags/, inherited);
  }
  assert.match(refused(['--headless']), /--headless is set by this tool's own argument, headless/);
  assert.match(
    refused(['--audio-driver', 'Dummy']),
    /--audio-driver is set by this tool's own argument, silent/,
  );
  assert.match(refused(['--quit-after', '5']), /--quit-after is set by this tool's own argument, frames/);
  // The value is the next entry, and is checked: a flag left at the end has none, and a value that
  // is another flag would be read by the engine as one.
  assert.match(
    refused(['--fixed-fps']),
    /--fixed-fps takes a number as the next entry, and nothing followed it/,
  );
  assert.match(
    refused(['--fixed-fps', '--script']),
    /--fixed-fps takes a number as the next entry, and "--script" is not one/,
  );
  assert.match(refused(['--max-fps', '-1']), /"-1" is not one/);
  assert.match(
    refused(['--resolution', '1280']),
    /--resolution takes a size such as 1280x720.*"1280" is not one/,
  );
  assert.match(refused(['--resolution', '1280x720', '--resolution']), /nothing followed it/);
  // Movie Maker's file is a value of its own kind: present, and not another flag. Where it may be
  // written is the server's to judge, with the project in hand (movieRefusal).
  assert.deepEqual(engineFlags(['--write-movie', 'D:/out/trailer.avi', '--fixed-fps', '60']), { ok: true });
  assert.match(
    refused(['--write-movie']),
    /--write-movie takes a file path as the next entry, and nothing followed it/,
  );
  assert.match(refused(['--write-movie', '--verbose']), /"--verbose" is not one/);
  // The renderer is chosen by name, so a scene can be measured on another driver, and a value that
  // is not one the engine draws with is refused naming those it takes.
  assert.deepEqual(engineFlags(['--rendering-driver', 'vulkan', '--rendering-method', 'mobile']), {
    ok: true,
  });
  assert.deepEqual(engineFlags(['--rendering-driver', 'opengl3', '--rendering-method', 'gl_compatibility']), {
    ok: true,
  });
  assert.match(
    refused(['--rendering-driver', 'directx']),
    /--rendering-driver takes a rendering driver: vulkan, d3d12, .* "directx" is not one/,
  );
  assert.match(refused(['--rendering-driver', 'vulkan --script x.gd']), /is not one/);
  assert.match(
    refused(['--rendering-method', 'forward']),
    /--rendering-method takes a rendering method: forward_plus, mobile or gl_compatibility.* "forward" is not one/,
  );
  assert.match(refused(['--rendering-method']), /nothing followed it/);
  // Whether the engine builds the tree a screen reader reads, by the engine's own three names.
  assert.deepEqual(engineFlags(['--accessibility', 'always']), { ok: true });
  assert.match(
    refused(['--accessibility', 'on']),
    /--accessibility takes an accessibility mode: auto, always or disabled.* "on" is not one/,
  );

  // A game's own arguments are not refused for holding a flag of the same name, since the game may
  // read one itself, and the ones the engine would have read are picked out to be said.
  assert.deepEqual(engineFlagsAmongGameArgs(['--level=2', '--verbose', '--headless', 'toString']), [
    '--verbose',
    '--headless',
  ]);
  assert.deepEqual(engineFlagsAmongGameArgs(['--level=2']), []);
}

/**
 * What this server starts is silent unless the call asks for sound.
 *
 * A session's test run played a game's music on the owner's machine. Sound is for the call that
 * asks for it with `silent: false`, and nothing else turns it on.
 */
export function testWhatThisServerStartsIsSilentUnlessAsked(): void {
  assert.equal(resolveSilent(undefined), true, 'not asked');
  assert.equal(resolveSilent(true), true, 'asked for silence');
  assert.equal(resolveSilent(false), false, 'asked for sound');
  const silentEditor = editorArguments('/p', { lsp: 1, dap: 2 }, '/log', false, true);
  assert.deepEqual(
    silentEditor.slice(silentEditor.indexOf('--audio-driver'), silentEditor.indexOf('--audio-driver') + 2),
    ['--audio-driver', 'Dummy'],
    `an editor this server opens is silent: ${silentEditor.join(' ')}`,
  );
  assert.ok(
    !editorArguments('/p', { lsp: 1, dap: 2 }, '/log', false, false).includes('--audio-driver'),
    'and one asked for sound is not',
  );
  assert.ok(
    !editorArguments('/p', { lsp: 1, dap: 2 }, '/log', true, true, 'linux').includes('--audio-driver'),
    'a headless editor is silent already',
  );
}

/**
 * CI is both the place that needs headless and the place with no display, so with no explicit
 * argument the display decides. An exported-but-empty display variable is no display.
 */
export function testHeadlessFollowsTheDisplay(): void {
  const linux = (variables: NodeJS.ProcessEnv) => ({ platform: 'linux' as const, variables });

  assert.equal(resolveHeadless(true, linux({ DISPLAY: ':0' })), true, 'an explicit true wins over a desktop');
  assert.equal(resolveHeadless(false, linux({})), false, 'an explicit false wins over no display');
  assert.equal(resolveHeadless(undefined, linux({})), true, 'no display means headless');
  assert.equal(resolveHeadless(undefined, linux({ DISPLAY: '' })), true, 'an empty DISPLAY is no display');
  assert.equal(resolveHeadless(undefined, linux({ DISPLAY: ':0' })), false, 'an X display is a desktop');
  assert.equal(resolveHeadless(undefined, linux({ WAYLAND_DISPLAY: 'wayland-0' })), false, 'so is Wayland');
  assert.equal(resolveHeadless('yes', linux({})), true, 'anything but a boolean is left to the environment');
  for (const platform of ['win32', 'darwin'] as const) {
    assert.equal(
      resolveHeadless(undefined, { platform, variables: {} }),
      false,
      `${platform} always has a display`,
    );
  }

  assert.equal(envValue('X', { X: '' }), undefined, 'exported empty reads as unset');
  assert.equal(envValue('X', {}), undefined);
  assert.equal(envValue('X', { X: 'set' }), 'set');
}

/**
 * Parameters cross from the server into the engine through a temp file and a case conversion,
 * and neither is visible from a response that reads "updated". So a tagged value is written
 * into project.godot and read back off disk, and the depth limit is checked by what the walk
 * returns: `depth` has to arrive as the `max_depth` the operation reads, or the walk ignores it.
 */
export async function testParametersReachTheEngine(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('engine parameter regression skipped (Godot not found)');
    return;
  }

  const projectDir = mkdtempSync(join(tmpdir(), 'gdharness-engine-params-'));
  try {
    writeFileSync(
      join(projectDir, 'project.godot'),
      '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="ParamsRegression"\n',
    );
    mkdirSync(join(projectDir, 'chain'));
    writeFileSync(join(projectDir, 'chain', 'leaf.gd'), 'extends Node\n');
    writeFileSync(
      join(projectDir, 'chain', 'middle.gd'),
      'extends Node\n\nconst Leaf = preload("res://chain/leaf.gd")\n',
    );
    writeFileSync(
      join(projectDir, 'chain', 'top.gd'),
      'extends Node\n\nconst Middle = preload("res://chain/middle.gd")\n',
    );

    await withStdioServer(
      async (call) => {
        const updated = await call(
          'project_settings',
          {
            projectPath: projectDir,
            op: 'set',
            setting: 'fixture/anchor',
            value: { _type: 'Vector2', x: 3, y: 4 },
          },
          ENGINE_CALL_TIMEOUT_MS,
        );
        assert.equal(get(JSON.parse(updated), 'saved'), true, updated);
        const written = readFileSync(join(projectDir, 'project.godot'), 'utf8');
        assert.match(
          written,
          /\[fixture\]\s+anchor=Vector2\(3, 4\)/,
          `the tagged value should land as an engine value:\n${written}`,
        );

        const namesAt = async (depth: number): Promise<string[]> => {
          const answer = await call(
            'project_dependencies',
            { projectPath: projectDir, resourcePath: 'chain/top.gd', depth },
            ENGINE_CALL_TIMEOUT_MS,
          );
          const walk: unknown = JSON.parse(answer);
          const names: string[] = [];
          const collect = (entries: unknown): void => {
            for (const entry of asArray(entries)) {
              names.push(text(get(entry, 'path')));
              collect(get(entry, 'dependencies') ?? []);
            }
          };
          collect(get(walk, 'dependencies', 'res://chain/top.gd'));
          return names;
        };

        const shallow = await namesAt(1);
        assert.ok(shallow.includes('res://chain/middle.gd'), `depth 1 reaches middle: ${shallow.join(', ')}`);
        assert.ok(
          !shallow.includes('res://chain/leaf.gd'),
          `depth 1 stops before leaf: ${shallow.join(', ')}`,
        );

        const deep = await namesAt(3);
        assert.ok(deep.includes('res://chain/leaf.gd'), `depth 3 reaches leaf: ${deep.join(', ')}`);

        // Detail levels, while the project still has something to complain about: summary names
        // the finding, full says what to do about it, and the two have to differ or the argument
        // is decoration.
        const complaint = async (detail: string): Promise<unknown> =>
          JSON.parse(
            await call(
              'project_info',
              { projectPath: projectDir, include: ['validation'], detail },
              ENGINE_CALL_TIMEOUT_MS,
            ),
          );
        const finding = (report: unknown): unknown =>
          asArray(get(report, 'validation', 'issues')).find((issue) => get(issue, 'check') === 'main_scene');
        const summarised = finding(await complaint('summary'));
        const full = finding(await complaint('full'));
        assert.ok(summarised, 'a project with no main scene should be an issue at either detail');
        assert.equal(get(summarised, 'suggestion'), undefined, 'summary should stop at the finding');
        assert.match(text(get(full, 'suggestion')), /Main Scene/, 'and full should say what to do');

        // Export presets, which this project has none of: the answer is that there are none,
        // rather than an empty list that reads the same as a project with no presets configured.
        const presets: unknown = JSON.parse(
          await call('project_export', { projectPath: projectDir, op: 'list' }, ENGINE_CALL_TIMEOUT_MS),
        );
        assert.equal(get(presets, 'presets_file_exists'), false, JSON.stringify(presets));
        assert.match(text(get(presets, 'note')), /No export_presets\.cfg/);

        // The boot check. With no main scene the engine would block on a modal box rather than
        // exit, so that is refused before anything is spawned.
        const noScene = await call(
          'editor_run',
          { projectPath: projectDir, op: 'check' },
          ENGINE_CALL_TIMEOUT_MS,
        );
        assert.match(noScene, /no main scene/, `a project with nothing to run is refused: ${noScene}`);

        // Then a project that comes up clean, then the same project with an autoload that cannot
        // parse, which is the one kind of break a green test tier never sees.
        writeFileSync(
          join(projectDir, 'main.tscn'),
          '[gd_scene format=3]\n\n[node name="Main" type="Node"]\n',
        );
        const chosen = await call(
          'project_settings',
          { projectPath: projectDir, op: 'set_main_scene', scenePath: 'main.tscn' },
          ENGINE_CALL_TIMEOUT_MS,
        );
        assert.equal(get(JSON.parse(chosen), 'new_main_scene'), 'res://main.tscn', chosen);
        const clean: unknown = JSON.parse(
          await call('editor_run', { projectPath: projectDir, op: 'check' }, ENGINE_CALL_TIMEOUT_MS),
        );
        assert.equal(get(clean, 'booted'), true, `a bare project boots clean: ${JSON.stringify(clean)}`);
        assert.equal(get(clean, 'exitCode'), 0);
        assert.equal(get(clean, 'errors'), 0);
        assert.equal(get(clean, 'hung'), false);

        // The audio bus layout lives in a file the engine loads at startup, and each of these
        // is a separate engine process: the name and the volume have to survive between them.
        // The name once did not, because the operation read a spelling the server never sent.
        const bus: unknown = JSON.parse(
          await call(
            'project_settings',
            { projectPath: projectDir, op: 'add_audio_bus', busName: 'Music' },
            ENGINE_CALL_TIMEOUT_MS,
          ),
        );
        assert.equal(get(bus, 'bus', 'name'), 'Music', JSON.stringify(bus));
        const busIndex = asNumber(get(bus, 'bus', 'index'));
        const quieter: unknown = JSON.parse(
          await call(
            'project_settings',
            { projectPath: projectDir, op: 'set_audio_bus_volume', busIndex, volumeDb: -6 },
            ENGINE_CALL_TIMEOUT_MS,
          ),
        );
        assert.equal(get(quieter, 'bus', 'name'), 'Music', JSON.stringify(quieter));
        // The strip's toggles, each set only when given, so the volume stays where it was.
        const muted: unknown = JSON.parse(
          await call(
            'project_settings',
            {
              projectPath: projectDir,
              op: 'set_audio_bus_volume',
              busIndex,
              mute: true,
              bypassEffects: true,
            },
            ENGINE_CALL_TIMEOUT_MS,
          ),
        );
        assert.deepEqual(
          ['volume_db', 'mute', 'solo', 'bypass_effects'].map((field) => get(muted, 'bus', field)),
          [-6, true, false, true],
          JSON.stringify(muted),
        );
        assert.match(
          await call(
            'project_settings',
            { projectPath: projectDir, op: 'set_audio_bus_volume', busIndex },
            ENGINE_CALL_TIMEOUT_MS,
          ),
          /Give volumeDb, mute, solo or bypassEffects: nothing to set was given\./,
        );
        const jump = await call(
          'project_settings',
          {
            projectPath: projectDir,
            op: 'add_input_action',
            actionName: 'jump',
            events: [{ type: 'key', keycode: 'Space' }],
          },
          ENGINE_CALL_TIMEOUT_MS,
        );
        assert.equal(get(JSON.parse(jump), 'events_count'), 1, jump);
        const listed: unknown = JSON.parse(
          await call(
            'project_info',
            { projectPath: projectDir, include: ['audio_buses', 'input_actions'] },
            ENGINE_CALL_TIMEOUT_MS,
          ),
        );
        const actions = asArray(get(listed, 'input_actions', 'actions'));
        assert.deepEqual(
          actions.map((entry) => [get(entry, 'name'), get(entry, 'events', 0, 'keycode')]),
          [['jump', 32]],
          `the action a fresh process reads is the one written, and no engine action is left at its default:\n${JSON.stringify(listed, null, 2)}`,
        );
        const music = asArray(get(listed, 'audio_buses', 'buses')).find(
          (entry) => get(entry, 'name') === 'Music',
        );
        assert.ok(music, `the bus is still there in a fresh process:\n${JSON.stringify(listed, null, 2)}`);
        assert.equal(asNumber(get(music, 'volume_db')), -6, 'and so is its volume');
        assert.deepEqual(
          ['mute', 'solo', 'bypass_effects'].map((field) => get(music, field)),
          [true, false, true],
          `and its toggles: ${JSON.stringify(music)}`,
        );
        assert.equal(get(listed, 'mainScene'), 'res://main.tscn');

        writeFileSync(
          join(projectDir, 'broken.gd'),
          'extends Node\n\nfunc _ready() -> void:\n\tthis is not gdscript\n',
        );
        writeFileSync(
          join(projectDir, 'project.godot'),
          `${readFileSync(join(projectDir, 'project.godot'), 'utf8')}\n[autoload]\n\nBroken="*res://broken.gd"\n`,
        );
        const broken: unknown = JSON.parse(
          await call('editor_run', { projectPath: projectDir, op: 'check' }, ENGINE_CALL_TIMEOUT_MS),
        );
        assert.equal(
          get(broken, 'booted'),
          false,
          `a broken autoload fails the boot: ${JSON.stringify(broken)}`,
        );
        assert.ok(asNumber(get(broken, 'errors')) > 0, 'the parse error is counted');
        const mentions = asArray(get(broken, 'entries')).filter(
          (entry) =>
            get(entry, 'severity') === 'error' &&
            [text(get(entry, 'text')), ...asArray(get(entry, 'detail')).map(text)].some((line) =>
              line.includes('broken.gd'),
            ),
        );
        assert.ok(mentions.length > 0, `the error names the script:\n${JSON.stringify(broken, null, 2)}`);
      },
      { GODOT_PATH: godotPath },
    );
  } finally {
    sweep(projectDir);
  }
}

/**
 * Which autoload entries this tool may rewrite: the shipped loader, and the addon's own script that
 * earlier versions wrote.
 *
 * Covered without an engine as well as through the CLI, because the engine-backed test is skipped
 * on any machine without Godot. Nothing else in a project can see the difference: a project's own
 * loader stays on disk and correct, and a suite that exercises the script rather than reading
 * project.godot passes either way.
 */
export function testOnlyOurOwnAutoloadIsRewritten(): void {
  assert.equal(autoloadIsOurs('res://gdharness/loader.gd'), true, 'the loader gdharness writes');
  assert.equal(
    autoloadIsOurs('res://addons/gdharness_runtime/runtime_autoload.gd'),
    true,
    'and the old entry',
  );
  assert.equal(autoloadIsOurs(null), true, 'nothing registered is ours to register');
  assert.equal(
    autoloadIsOurs('res://boot/gdharness_loader.gd'),
    false,
    'a project that brings the runtime up its own way owns that line',
  );
  assert.equal(
    autoloadIsOurs('res://addons/gdharness_runtime/runtime_autoload.gd.uid'),
    false,
    'and a path that merely starts the same is not the same path',
  );
}

/**
 * A silent windowed run is started by this server with the Dummy audio driver, and the answer says
 * why it did not go through the editor.
 *
 * A windowed run is kept off the desktop somebody is using, and its sound came out of the machine's
 * speakers all the same, and a session's test run once played a game's music on the owner's machine.
 * Silence is an engine flag, and the editor takes none for a game it plays, so a silent run is
 * spawned the way a run with arguments is, which the answer says rather than leave to be found. By
 * default, asked for, and sound asked for with silent: false, each against a connected editor that
 * would otherwise play it in a window. And an editor whose project plays its games headless, which
 * are silent already and so are played through it.
 */
export async function testASilentRunIsStartedHereAndSaysWhy(): Promise<void> {
  const cases = [
    { how: 'by default', silent: undefined as boolean | undefined, spawned: true, playsWindowed: true },
    { how: 'asked for', silent: true, spawned: true, playsWindowed: true },
    { how: 'sound asked for', silent: false, spawned: false, playsWindowed: true },
    { how: 'played headless', silent: undefined, spawned: false, playsWindowed: false },
  ];
  for (const one of cases) {
    let plays = 0;
    // Ended by a stop, as a real editor's play is: a stand-in still playing after stop_playing is
    // an editor that did not take the stop, and the stop at the end of each case waits that out.
    let playing = false;
    await withAPlayingEditor(
      ({ adapter }) =>
        (tool) => {
          if (tool === 'play_scene') {
            plays += 1;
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
        const response = await server.request(
          'tools/call',
          {
            name: 'editor_run',
            arguments: {
              projectPath: project,
              op: 'start',
              headless: false,
              runtimeWaitMs: 500,
              ...(one.silent === undefined ? {} : { silent: one.silent }),
            },
          },
          ENGINE_CALL_TIMEOUT_MS,
        );
        const answer = parseTextContent(response);
        const said = JSON.stringify(answer);
        if (one.spawned) {
          assert.equal(get(answer, 'through'), 'gdharness', `${one.how}: started here: ${said}`);
          const argv = asArray(get(answer, 'arguments')).map(text);
          assert.deepEqual(
            argv.slice(argv.indexOf('--audio-driver'), argv.indexOf('--audio-driver') + 2),
            ['--audio-driver', 'Dummy'],
            `${one.how}: with the Dummy audio driver: ${said}`,
          );
          assert.match(
            text(get(answer, 'message')),
            /The editor cannot play a game silent, which takes an engine flag, so this one was started here, silent as every run is unless asked otherwise, and silent: false plays it through the editor, with sound\./,
            `${one.how}: and says why: ${said}`,
          );
          assert.equal(plays, 0, `${one.how}: and the editor is not asked to play`);
        } else {
          assert.equal(get(answer, 'through'), 'editor', `${one.how}: played through the editor: ${said}`);
          assert.equal(plays, 1, `${one.how}: the editor is asked to play`);
        }
        await server.request('tools/call', { name: 'editor_run', arguments: { op: 'stop' } });
      },
      { playsWindowed: one.playsWindowed },
    );
  }
}

/**
 * A headless run of a project whose editor plays its games with a window is started by this
 * server, and the answer says why and what lets the editor play it (probe 159).
 *
 * The editor plays a game headless only with --headless in the project's run arguments, so a
 * headless start against a connected editor was started here and said nothing of it: a caller who
 * had opened an editor to debug through it read the debug tools' answers as the editor's. Against
 * a project whose editor plays headless, the same start goes through the editor.
 */
export async function testAHeadlessRunTheEditorWouldShowIsStartedHere(): Promise<void> {
  for (const one of [
    { how: 'an editor playing with a window', playsWindowed: true, spawned: true },
    { how: 'an editor playing headless', playsWindowed: false, spawned: false },
  ]) {
    let plays = 0;
    let playing = false;
    await withAPlayingEditor(
      ({ adapter }) =>
        (tool) => {
          if (tool === 'play_scene') {
            plays += 1;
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
        const answer = parseTextContent(
          await server.request(
            'tools/call',
            {
              name: 'editor_run',
              arguments: { projectPath: project, op: 'start', headless: true, runtimeWaitMs: 500 },
            },
            ENGINE_CALL_TIMEOUT_MS,
          ),
        );
        const said = JSON.stringify(answer);
        if (one.spawned) {
          assert.deepEqual(
            [
              get(answer, 'through'),
              asArray(get(answer, 'arguments')).map(text).includes('--headless'),
              plays,
            ],
            ['gdharness', true, 0],
            `${one.how}: started here, headless, and the editor not asked: ${said}`,
          );
          assert.match(
            text(get(answer, 'message')),
            / The editor plays this project's games with a window, so a headless run was started here\. With --headless in the project's editor\/run\/main_run_args, which project_settings sets, the editor plays it headless\. Its debugger is the keeper/,
            `${one.how}: and says why: ${said}`,
          );
        } else {
          assert.deepEqual(
            [get(answer, 'through'), plays],
            ['editor', 1],
            `${one.how}: played by the editor: ${said}`,
          );
        }
        await server.request('tools/call', { name: 'editor_run', arguments: { op: 'stop' } });
      },
      { playsWindowed: one.playsWindowed },
    );
  }
}

/**
 * What a headless start given --fixed-fps is told, held to the engine: given it, a headless game's
 * game time runs far ahead of the clock, --max-fps beside it does not hold it back, and without it
 * the game keeps to the clock. Should the engine change, this fails and the note goes.
 */
export function testAHeadlessGameGivenAFixedRateRacesTheClock(): void {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names nothing usable.');
    }
    console.log('fixed rate regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-fixed-rate-'));
  try {
    writeTree(project, {
      'project.godot':
        '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Fixed rate"\nrun/main_scene="res://main.tscn"\n',
      'main.tscn':
        '[gd_scene format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n[node name="Main" type="Node"]\nscript = ExtResource("1")\n',
      // The engine gives a frame no more delta than its physics steps allow, eight at 60 a second,
      // and drops the rest: a frame stalled for 300ms left 0.86s of game time in a second, and a
      // loaded macOS runner read 0.86 here. So the game counts what each frame ran past that cap,
      // and keeping to the clock is game time and that together. Only past the cap: counting what
      // a frame ran past its own delta would pass a game whose time fell behind on short frames.
      'main.gd': [
        'extends Node',
        '',
        'var game_time := 0.0',
        'var lost := 0.0',
        'var began := 0',
        'var last := 0',
        '',
        '',
        'func _ready() -> void:',
        '\tbegan = Time.get_ticks_usec()',
        '\tlast = began',
        '',
        '',
        'func _process(delta: float) -> void:',
        '\tvar now: int = Time.get_ticks_usec()',
        '\tvar cap: float = float(Engine.max_physics_steps_per_frame) / Engine.physics_ticks_per_second',
        '\tlost += maxf(0.0, (now - last) / 1000000.0 - cap)',
        '\tlast = now',
        '\tgame_time += delta',
        '\tif now - began >= 1000000:',
        '\t\tprint("game seconds in one: %.2f, past the cap: %.2f" % [game_time, lost])',
        '\t\tget_tree().quit()',
        '',
      ].join('\n'),
    });
    const gameSeconds = (flags: readonly string[]): { game: number; lost: number } => {
      const ran = spawnSyncHidden(godotPath, ['--headless', '--path', project, ...flags], {
        encoding: 'utf8',
        timeout: 60000,
      });
      const said = /game seconds in one: ([\d.]+), past the cap: ([\d.]+)/.exec(`${ran.stdout}${ran.stderr}`);
      assert.ok(said !== null, `the game said how far it got: ${ran.stdout}${ran.stderr}`);
      return { game: Number(said[1]), lost: Number(said[2]) };
    };
    for (const [flags, what] of [
      [[], 'without the flag the game keeps to the clock'],
      [['--max-fps', '60'], '--max-fps alone keeps it to the clock'],
    ] as const) {
      const { game, lost } = gameSeconds(flags);
      assert.ok(game + lost >= 0.9 && game < 2, `${what}: ${game} game seconds and ${lost} past the cap`);
    }
    for (const flags of [
      ['--fixed-fps', '60'],
      ['--fixed-fps', '60', '--max-fps', '60'],
    ]) {
      const { game } = gameSeconds(flags);
      assert.ok(game > 60, `${flags.join(' ')}: more than a minute of game time in a second, got ${game}`);
    }
  } finally {
    sweep(project);
  }
}

/**
 * A run given engine flags is started by this server, with the flags where the engine reads them,
 * and a flag outside the list is refused before anything is asked of the editor.
 *
 * The editor fixes a played game's command line when it opens the project, so a play through it
 * would drop the flags as quietly as `args` once dropped them behind the separator. A game's own
 * arguments holding an engine flag are run as asked, and the answer says the engine did not read it.
 */
export async function testARunGivenEngineFlagsIsStartedHere(): Promise<void> {
  let plays = 0;
  await withAPlayingEditor(
    ({ adapter }) =>
      (tool) => {
        if (tool === 'play_scene') {
          plays += 1;
          return { ok: true, playing: true, scenePath: 'res://main.tscn', debugPort: adapter };
        }
        return tool === 'playing_status'
          ? { ok: true, playing: false, scenePath: '', debugPort: adapter }
          : { ok: true };
      },
    async ({ server, project }) => {
      const run = async (asked: Record<string, unknown>): Promise<{ answer: unknown; said: string }> => {
        const response = await server.request(
          'tools/call',
          {
            name: 'editor_run',
            arguments: { projectPath: project, op: 'start', headless: false, runtimeWaitMs: 500, ...asked },
          },
          ENGINE_CALL_TIMEOUT_MS,
        );
        const answer = parseTextContent(response) ?? { refused: textOf(response) };
        return { answer, said: JSON.stringify(answer) };
      };

      // Engine flags alone, since a game argument beside them would route the run by itself.
      const flagged = await run({ engineArgs: ['--verbose', '--fixed-fps', '30'] });
      assert.equal(get(flagged.answer, 'through'), 'gdharness', `started here: ${flagged.said}`);
      const argv = asArray(get(flagged.answer, 'arguments')).map(text);
      assert.deepEqual(
        argv.slice(argv.indexOf('--verbose')),
        ['--verbose', '--fixed-fps', '30'],
        `with the flags on its command line: ${flagged.said}`,
      );
      assert.match(
        text(get(flagged.answer, 'message')),
        /The editor cannot be handed arguments for a game it plays, so this one was started here/,
        flagged.said,
      );
      assert.equal(get(flagged.answer, 'argsNote'), undefined, `nothing misplaced to say: ${flagged.said}`);
      // A window's refresh holds its frames, so only a headless start is told its game time races.
      assert.equal(
        get(flagged.answer, 'framesNote'),
        undefined,
        `a windowed run waits on its window: ${flagged.said}`,
      );
      await server.request('tools/call', { name: 'editor_run', arguments: { op: 'stop' } });

      const racing = await run({ headless: true, engineArgs: ['--fixed-fps', '60'], runtimeWaitMs: 15000 });
      assert.equal(get(racing.answer, 'started'), true, racing.said);
      assert.equal(
        get(racing.answer, 'framesNote'),
        "--fixed-fps 60 gives every frame 1/60 of a second of game time and stops holding frames to the clock, and a headless game has no window's refresh to wait on, so its game time races ahead: one given --fixed-fps 60 ran about two hours of game time in a second, and an animation or timer is over before the next call reaches it. --max-fps does not hold it back. Start it without --fixed-fps to keep it to the clock, and with --max-fps alone to cap its frames.",
        racing.said,
      );
      await server.request('tools/call', { name: 'editor_run', arguments: { op: 'stop' } });

      const misplaced = await run({ args: ['--verbose', '--level=2'] });
      assert.equal(get(misplaced.answer, 'through'), 'gdharness', misplaced.said);
      assert.deepEqual(
        asArray(get(misplaced.answer, 'arguments')).map(text).slice(-3),
        ['--', '--verbose', '--level=2'],
        `the game's arguments are run as asked: ${misplaced.said}`,
      );
      assert.match(
        text(get(misplaced.answer, 'argsNote')),
        /^--verbose is a flag the engine reads, and args goes to the game after --, where the engine does not read it\. engineArgs hands the engine its own flags/,
        misplaced.said,
      );
      await server.request('tools/call', { name: 'editor_run', arguments: { op: 'stop' } });

      const refused = await run({ engineArgs: ['--script', 'res://main.gd'] });
      assert.match(
        text(get(refused.answer, 'refused')),
        /--script is not one of the engine flags engineArgs takes/,
        refused.said,
      );

      // A movie goes to a windowed run with its file on the command line, and is refused headless,
      // where the engine crashes writing one, before anything is started.
      const movies = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-movie-run-'));
      try {
        const trailer = join(movies, 'trailer.avi');
        const filmed = await run({ engineArgs: ['--write-movie', trailer] });
        assert.equal(get(filmed.answer, 'through'), 'gdharness', filmed.said);
        const filmedArgv = asArray(get(filmed.answer, 'arguments')).map(text);
        assert.deepEqual(
          filmedArgv.slice(filmedArgv.indexOf('--write-movie'), filmedArgv.indexOf('--write-movie') + 2),
          ['--write-movie', trailer],
          filmed.said,
        );
        await server.request('tools/call', { name: 'editor_run', arguments: { op: 'stop' } });
        const headlessMovie = await run({ engineArgs: ['--write-movie', trailer], headless: true });
        assert.match(
          text(get(headlessMovie.answer, 'refused')),
          /needs a run that draws, and this one is headless/,
          headlessMovie.said,
        );
        const checkedMovie = await server.request(
          'tools/call',
          {
            name: 'editor_run',
            arguments: { projectPath: project, op: 'check', engineArgs: ['--write-movie', trailer] },
          },
          ENGINE_CALL_TIMEOUT_MS,
        );
        assert.match(
          textOf(checkedMovie) ?? '',
          /needs a run that draws, and this one is headless/,
          textOf(checkedMovie) ?? '',
        );
        const misplacedMovie = await run({ engineArgs: ['--write-movie', join(project, 'trailer.avi')] });
        assert.match(
          text(get(misplacedMovie.answer, 'refused')),
          /is inside the project/,
          misplacedMovie.said,
        );
      } finally {
        sweep(movies);
      }
      const malformed = await run({ engineArgs: '--verbose' });
      assert.match(
        text(get(malformed.answer, 'refused')),
        /takes engineArgs as array, not a string/,
        malformed.said,
      );
      // Another engine is the server's own stand-in here, and the editor still plays only on its own.
      const onAnother = await run({ godot: standInEngine() });
      assert.equal(get(onAnother.answer, 'through'), 'gdharness', onAnother.said);
      assert.match(
        text(get(onAnother.answer, 'message')),
        /The editor plays a game only on its own engine, so a run on another was started here/,
        onAnother.said,
      );
      await server.request('tools/call', { name: 'editor_run', arguments: { op: 'stop' } });
      assert.equal(plays, 0, 'and the editor is never asked to play');
    },
  );
}

/**
 * A run that crashes the engine is an error, from a check and from a started run alike.
 *
 * Issue #1059: a scene whose _ready segfaulted Godot answered `booted: false` with no entries from
 * check, and `clean: true` with the crash report as info lines from wait and editor_output, so a
 * caller judging the run by `clean` read a crash as a good run. `OS.crash` is the engine's own way
 * to reach its crash handler, called from a function so the GDScript backtrace has two frames.
 *
 * `OS.crash` prints an `ERROR` line of its own before the handler runs, which a segfault does not,
 * so here that line alone keeps `errors` above zero and `clean` false: with the crash read as info
 * again, both still held. What only the crash handling makes true is the crash entry being an error
 * with its backtrace, which is what fails when it is broken. test/game-log.ts holds the count for a
 * report with no line before it.
 *
 * The prints before the crash are what explains it, and a check's run is kept nowhere editor_output
 * reads, so the check answers them itself. A model-driven probe was told `printedLinesNotShown: 3`
 * and then "No game is running" by editor_output, with no way to read the three.
 */
export async function testACrashedRunIsNeverClean(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('crashed run regression skipped (Godot not found)');
    return;
  }
  const projectDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-crashed-'));
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-crashed-rt-'));
  try {
    writeFileSync(
      join(projectDir, 'project.godot'),
      'config_version=5\n\n[application]\nconfig/name="Crashed"\nrun/main_scene="res://main.tscn"\n',
    );
    writeFileSync(
      join(projectDir, 'main.gd'),
      'extends Node\n\n\nfunc _ready() -> void:\n\tfor i in 60:\n\t\tprint("line %d" % i)\n' +
        '\tfor i in 3:\n\t\tprint("again")\n\tprint("about to crash")\n\tboom()\n\n\n' +
        'func boom() -> void:\n\tOS.crash("deliberate")\n',
    );
    writeFileSync(
      join(projectDir, 'main.tscn'),
      '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n' +
        '[node name="Main" type="Node"]\nscript = ExtResource("1")\n',
    );
    const theCrash = (answer: unknown): unknown =>
      asArray(get(answer, 'entries')).find((entry) =>
        /Program crashed with signal \d+/.test(text(get(entry, 'text'))),
      );
    const backtraced = (entry: unknown): boolean =>
      asArray(get(entry, 'detail') ?? []).some((line) => text(line).includes('boom (res://main.gd:14)'));
    await withStdioServer(
      async (call) => {
        const checked: unknown = JSON.parse(
          await call('editor_run', { projectPath: projectDir, op: 'check' }, ENGINE_CALL_TIMEOUT_MS),
        );
        const said = JSON.stringify(checked);
        assert.equal(get(checked, 'booted'), false, said);
        assert.ok(asNumber(get(checked, 'errors')) >= 1, `the crash is counted: ${said}`);
        const checkCrash = theCrash(checked);
        assert.equal(get(checkCrash, 'severity'), 'error', `the crash is an entry, as an error: ${said}`);
        assert.ok(backtraced(checkCrash), `with its GDScript backtrace: ${said}`);
        // A check's run is kept nowhere else, so its prints are read here or not at all: the newest
        // fifty distinct ones, the repeat folded, and the rest counted.
        const printed = asArray(get(checked, 'printed')).map((entry) => [
          text(get(entry, 'text')),
          get(entry, 'times'),
        ]);
        assert.equal(printed.length, 50, said);
        const again = printed.findIndex(([line]) => line === 'again');
        assert.deepEqual(
          printed.slice(again, again + 2),
          [
            ['again', 3],
            ['about to crash', undefined],
          ],
          said,
        );
        // The newest are kept: the crash handler's own lines come after the game's, so the cut falls
        // a little past line 10 rather than at a number this case could fix.
        const firstShown = text(printed[0]?.[0]);
        assert.match(firstShown, /^line 1\d$/, said);
        const afterTheCheck = await call('editor_output', {});
        assert.match(
          afterTheCheck,
          /^No game is running\. The editor_run check \d+s ago kept no run: its answer held what the game printed, under entries and printed\./,
          afterTheCheck,
        );

        const started: unknown = JSON.parse(
          await call(
            'editor_run',
            { projectPath: projectDir, op: 'start', headless: true, runtimeWaitMs: 0 },
            ENGINE_CALL_TIMEOUT_MS,
          ),
        );
        assert.equal(get(started, 'started'), true, JSON.stringify(started));
        const waited: unknown = JSON.parse(
          await call('editor_run', { op: 'wait', timeoutMs: 60_000 }, ENGINE_CALL_TIMEOUT_MS),
        );
        const read = JSON.stringify(waited);
        // Ended, or still held by the system reporting the crash, which the wait says rather than
        // sitting out its budget. Windows Error Reporting once held one for over a minute.
        const heldAfterTheCrash = text(get(waited, 'note')).includes(
          'because the game crashed and printed its crash report',
        );
        if (get(waited, 'running') !== false && !heldAfterTheCrash) {
          // Naming what is attached to the engine tells the platform holding it from gdharness.
          const pid = asNumber(get(waited, 'pid'));
          const tree = await processTree();
          const attached =
            tree === undefined
              ? 'a process table the platform would not list'
              : [...tree]
                  .filter(
                    ([, listed]) =>
                      listed.parent === pid || new RegExp(`-p ${String(pid)}\\b`).test(listed.command),
                  )
                  .map(([one, listed]) => `${String(one)} ${listed.command}`)
                  .join('; ') || 'nothing attached';
          assert.fail(`the crashed engine ${String(pid)} still runs, with ${attached}: ${read}`);
        }
        assert.equal(get(waited, 'clean'), false, `a crashed run is not clean: ${read}`);
        assert.ok(asNumber(get(waited, 'errors')) >= 1, read);
        const waitCrash = theCrash(waited);
        assert.equal(get(waitCrash, 'severity'), 'error', read);
        assert.ok(backtraced(waitCrash), read);
        const output: unknown = JSON.parse(await call('editor_output', { severity: 'error' }));
        assert.equal(get(output, 'clean'), false, JSON.stringify(output));
        assert.ok(
          theCrash(output) !== undefined,
          `editor_output names the crash as an error: ${JSON.stringify(output)}`,
        );
        // The started run prints what the check's did, so what comes before the first line the
        // check showed is what it counted as left out.
        const lines = asArray(
          get(JSON.parse(await call('editor_output', { severity: 'info', limit: 500 })), 'entries'),
        ).filter((entry) => get(entry, 'severity') === 'info');
        const cut = lines.findIndex((entry) => text(get(entry, 'text')) === firstShown);
        assert.ok(cut > 10, JSON.stringify(lines));
        const before = lines
          .slice(0, cut)
          .reduce((sum: number, entry) => sum + asNumber(get(entry, 'times') ?? 1), 0);
        assert.equal(get(checked, 'printedLinesNotShown'), before, said);
        if (heldAfterTheCrash) {
          await call('editor_run', { op: 'stop' }, ENGINE_CALL_TIMEOUT_MS);
        }
      },
      { GODOT_PATH: godotPath, GDHARNESS_RUNTIME_DIR: runtimeDir },
    );
  } finally {
    sweep(projectDir);
    sweep(runtimeDir);
  }
}

/**
 * A metadata key adds the entry when there is none, and null takes it off, on a node or a resource,
 * as the inspector's Add Metadata and delete button do. The answer names what was taken off. A null
 * for an entry that is not there, or a name no entry can have, is refused with nothing written.
 */
export async function testANullTakesAMetadataEntryOff(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('metadata removal regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-meta-off-'));
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-meta-off-rt-'));
  writeTree(project, {
    'project.godot': 'config_version=5\n\n[application]\n\nconfig/name="MetaOff"\n',
    'widget.tscn':
      '[gd_scene format=3]\n\n[node name="Widget" type="Node2D"]\nmetadata/_stale = []\nmetadata/kept = 3\n',
    'stats.tres':
      '[gd_resource type="Resource" format=3]\n\n[resource]\nmetadata/old = "x"\nmetadata/kept = 4\n',
  });
  const server = new ServerProcess({
    env: {
      GODOT_PATH: godotPath,
      GDHARNESS_PROJECT: project,
      GDHARNESS_BRIDGE_PORT: String(await reservePort()),
      GDHARNESS_LSP_PORT: String(await reservePort()),
      GDHARNESS_RUNTIME_DIR: runtimeDir,
    },
  });
  const call = async (tool: string, args: Record<string, unknown>): Promise<JsonRpcMessage> =>
    await server.request('tools/call', { name: tool, arguments: { projectPath: project, ...args } }, 240_000);
  const answered = async (tool: string, args: Record<string, unknown>): Promise<unknown> => {
    const answer = await call(tool, args);
    assert.notEqual(get(answer, 'result', 'isError'), true, textOf(answer) ?? JSON.stringify(answer));
    return parseTextContent(answer);
  };
  const file = (name: string): string => readFileSync(join(project, name), 'utf8');
  try {
    const imported = await runImport(godotPath, project);
    assert.ok(imported.ok, `the fixture's first import failed: ${JSON.stringify(imported)}`);
    await server.initialize('regression-test');

    const set = await answered('scene_node', {
      op: 'set',
      scenePath: 'widget.tscn',
      nodePath: '.',
      properties: { 'metadata/_stale': null, 'metadata/kept': 5 },
    });
    assert.deepEqual(get(set, 'metadataRemoved'), ['metadata/_stale'], JSON.stringify(set));
    assert.deepEqual(get(set, 'properties'), { 'metadata/kept': 5 }, JSON.stringify(set));
    assert.equal(get(set, 'alsoChanged'), undefined, JSON.stringify(set));
    assert.doesNotMatch(file('widget.tscn'), /_stale/, file('widget.tscn'));
    assert.match(file('widget.tscn'), /metadata\/kept = 5\n/, file('widget.tscn'));

    const modified = await answered('resource_edit', {
      op: 'modify',
      resourcePath: 'res://stats.tres',
      properties: { 'metadata/old': null },
    });
    assert.deepEqual(get(modified, 'metadataRemoved'), ['metadata/old'], JSON.stringify(modified));
    assert.doesNotMatch(file('stats.tres'), /metadata\/old/, file('stats.tres'));
    assert.match(file('stats.tres'), /metadata\/kept = 4\n/, file('stats.tres'));

    const added = await answered('scene_node', {
      op: 'set',
      scenePath: 'widget.tscn',
      nodePath: '.',
      properties: {
        'metadata/count': 2,
        'metadata/tags': ['a', 'b'],
        'metadata/at': { _type: 'Vector2', x: 1, y: 2 },
      },
    });
    assert.deepEqual(
      get(added, 'properties'),
      { 'metadata/count': 2, 'metadata/tags': ['a', 'b'], 'metadata/at': { _type: 'Vector2', x: 1, y: 2 } },
      JSON.stringify(added),
    );
    assert.equal(get(added, 'metadataRemoved'), undefined, JSON.stringify(added));
    assert.equal(get(added, 'alsoChanged'), undefined, JSON.stringify(added));
    assert.match(file('widget.tscn'), /metadata\/count = 2\n/, file('widget.tscn'));
    assert.match(file('widget.tscn'), /metadata\/tags = \["a", "b"\]\n/, file('widget.tscn'));
    assert.match(file('widget.tscn'), /metadata\/at = Vector2\(1, 2\)\n/, file('widget.tscn'));
    const read = await answered('scene_node', { op: 'get', scenePath: 'widget.tscn', nodePath: '.' });
    assert.equal(get(read, 'properties', 'metadata/count'), 2, JSON.stringify(read));
    // A tag says the type of a new entry, which has none to fit to: an int tag holding a number
    // saved a dictionary holding the tag (probe 401).
    const tagged = await answered('scene_node', {
      op: 'set',
      scenePath: 'widget.tscn',
      nodePath: '.',
      properties: {
        'metadata/whole': { _type: 'int', value: 6 },
        'metadata/ratio': { _type: 'float', value: 2 },
      },
    });
    assert.deepEqual(
      get(tagged, 'properties'),
      { 'metadata/whole': 6, 'metadata/ratio': 2 },
      JSON.stringify(tagged),
    );
    assert.match(file('widget.tscn'), /metadata\/whole = 6\n/, file('widget.tscn'));
    assert.match(file('widget.tscn'), /metadata\/ratio = 2\.0\n/, file('widget.tscn'));
    // Untagged, the same field is no int: {"value": 7} meant for some other shape is not 7.
    const shaped = await call('scene_node', {
      op: 'set',
      scenePath: 'widget.tscn',
      nodePath: '.',
      properties: { 'metadata/kept': { value: 7 } },
    });
    assert.equal(get(shaped, 'result', 'isError'), true, textOf(shaped) ?? JSON.stringify(shaped));
    assert.match(file('widget.tscn'), /metadata\/kept = 5\n/, file('widget.tscn'));

    const made = await answered('resource_edit', {
      op: 'modify',
      resourcePath: 'res://stats.tres',
      properties: { 'metadata/fresh': 'y' },
    });
    assert.deepEqual(get(made, 'properties'), { 'metadata/fresh': 'y' }, JSON.stringify(made));
    assert.match(file('stats.tres'), /metadata\/fresh = "y"\n/, file('stats.tres'));
    await answered('resource_edit', {
      op: 'create',
      resourcePath: 'made.tres',
      resourceType: 'Resource',
      properties: { 'metadata/a': 1, 'metadata/b': 'two' },
    });
    assert.match(file('made.tres'), /metadata\/a = 1\nmetadata\/b = "two"\n/, file('made.tres'));

    const before = file('widget.tscn');
    const absent = await call('scene_node', {
      op: 'set',
      scenePath: 'widget.tscn',
      nodePath: '.',
      properties: { 'metadata/kept': 9, 'metadata/absent': null },
    });
    assert.equal(
      textOf(absent),
      'Node2D has no metadata entry absent, so there is nothing to remove. None of the 2 properties given was written.',
    );
    const unnamed = await call('scene_node', {
      op: 'set',
      scenePath: 'widget.tscn',
      nodePath: '.',
      properties: { 'metadata/2nd': 1 },
    });
    assert.equal(
      textOf(unnamed),
      'metadata/2nd is not a name a metadata entry can have: letters, digits and underscores, not starting with a digit.',
    );
    assert.equal(file('widget.tscn'), before);
  } finally {
    await server.stop();
    sweep(project);
    sweep(runtimeDir);
  }
}

/**
 * A whole number inside a list or map that declares no type keeps whether it is an int or a float
 * through a read and a write. The read answers a whole float there tagged, so a bare whole number is
 * an int, and the answer written back saves what was read. Typed lists answer bare numbers.
 */
export async function testAWholeNumberInAnUntypedDictionaryKeepsItsType(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('untyped numbers regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-untyped-numbers-'));
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-untyped-numbers-rt-'));
  writeTree(project, {
    'project.godot': 'config_version=5\n\n[application]\n\nconfig/name="UntypedNumbers"\n',
    'sample.gd':
      'extends Node\n\n@export var sample: Dictionary = {}\n@export var copy: Dictionary = {}\n' +
      '@export var counts: Array[int] = []\n@export var ratios: Array[float] = []\n' +
      '@export var marks: Array = []\n@export_storage var loose = 1.5\n@export_storage var empty\n',
    'sample.tscn':
      '[gd_scene format=3]\n\n[ext_resource type="Script" path="res://sample.gd" id="1_s"]\n\n' +
      '[node name="Sample" type="Node"]\nscript = ExtResource("1_s")\n' +
      'sample = {\n"lines": 7,\n"ratio": 7.0,\n"rows": [["186", false, 1, 2.0]]\n}\n' +
      'counts = Array[int]([1, 2])\nratios = Array[float]([1.0, 2.5])\nmarks = [3, 3.0, 2.5, [4.0]]\n' +
      'loose = 7.0\n',
  });
  const server = new ServerProcess({
    env: {
      GODOT_PATH: godotPath,
      GDHARNESS_PROJECT: project,
      GDHARNESS_BRIDGE_PORT: String(await reservePort()),
      GDHARNESS_LSP_PORT: String(await reservePort()),
      GDHARNESS_RUNTIME_DIR: runtimeDir,
    },
  });
  const answered = async (tool: string, args: Record<string, unknown>): Promise<unknown> => {
    const answer = await server.request(
      'tools/call',
      { name: tool, arguments: { projectPath: project, ...args } },
      240_000,
    );
    assert.notEqual(get(answer, 'result', 'isError'), true, textOf(answer) ?? JSON.stringify(answer));
    return parseTextContent(answer);
  };
  const file = (): string => readFileSync(join(project, 'sample.tscn'), 'utf8');
  try {
    const imported = await runImport(godotPath, project);
    assert.ok(imported.ok, `the fixture's first import failed: ${JSON.stringify(imported)}`);
    await server.initialize('regression-test');

    const read = await answered('scene_node', { op: 'get', scenePath: 'sample.tscn', nodePath: '.' });
    const sample = get(read, 'properties', 'sample');
    assert.deepEqual(
      sample,
      {
        lines: 7,
        ratio: { _type: 'float', value: 7 },
        rows: [['186', false, 1, { _type: 'float', value: 2 }]],
      },
      JSON.stringify(read),
    );
    assert.deepEqual(get(read, 'properties', 'counts'), [1, 2], JSON.stringify(read));
    assert.deepEqual(get(read, 'properties', 'ratios'), [1, 2.5], JSON.stringify(read));
    // A list property itself, not one inside a map, read item by item for the node paths it holds.
    const marks = get(read, 'properties', 'marks');
    assert.deepEqual(
      marks,
      [3, { _type: 'float', value: 3 }, 2.5, [{ _type: 'float', value: 4 }]],
      JSON.stringify(read),
    );

    await answered('scene_node', {
      op: 'set',
      scenePath: 'sample.tscn',
      nodePath: '.',
      properties: { copy: sample, marks },
    });
    assert.match(file(), /^marks = \[3, 3\.0, 2\.5, \[4\.0\]\]$/m, file());
    const saved = file();
    const copied = /^copy = \{\n([^}]*)\}\n/m.exec(saved)?.[1];
    assert.equal(copied, '"lines": 7,\n"ratio": 7.0,\n"rows": [["186", false, 1, 2.0]]\n', saved);

    await answered('scene_node', {
      op: 'set',
      scenePath: 'sample.tscn',
      nodePath: '.',
      properties: { copy: { n: 3, half: 0.5, list: [4, { _type: 'float', value: 4 }] } },
    });
    const bare = (/^copy = \{\n([^}]*)\}\n/m.exec(file())?.[1] ?? '').split(/,?\n/).filter(Boolean);
    assert.deepEqual(bare.toSorted(), ['"half": 0.5', '"list": [4, 4.0]', '"n": 3'], file());

    // A property that declares no type keeps the float it holds, which a read answers as a bare 7,
    // so a bare whole number written to it is a float. One holding nothing takes it as the int
    // GDScript reads the literal as.
    assert.equal(get(read, 'properties', 'loose'), 7, JSON.stringify(read));
    await answered('scene_node', {
      op: 'set',
      scenePath: 'sample.tscn',
      nodePath: '.',
      properties: { loose: 9, empty: 3 },
    });
    assert.deepEqual(
      [/^loose = (.*)$/m.exec(file())?.[1], /^empty = (.*)$/m.exec(file())?.[1]],
      ['9.0', '3'],
      file(),
    );
  } finally {
    await server.stop();
    sweep(project);
    sweep(runtimeDir);
  }
}

/**
 * project_settings set writes a typed Dictionary or Array setting back with its type, since a
 * script reading it into a typed variable fails on an untyped one. A member that does not fit the
 * type is refused, naming it, with nothing written.
 */
export async function testATypedSettingKeepsItsType(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('typed setting regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-typed-setting-'));
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-typed-setting-rt-'));
  writeTree(project, {
    'project.godot':
      'config_version=5\n\n[application]\n\nconfig/name="TypedSetting"\n\n[gdunit4]\n\n' +
      'hooks/session_hooks=Dictionary[String, bool]({\n"res://a.gd": true\n})\n' +
      'hooks/order=Array[int]([1, 2])\n',
  });
  const server = new ServerProcess({
    env: {
      GODOT_PATH: godotPath,
      GDHARNESS_PROJECT: project,
      GDHARNESS_BRIDGE_PORT: String(await reservePort()),
      GDHARNESS_LSP_PORT: String(await reservePort()),
      GDHARNESS_RUNTIME_DIR: runtimeDir,
    },
  });
  const call = async (args: Record<string, unknown>): Promise<JsonRpcMessage> =>
    await server.request(
      'tools/call',
      { name: 'project_settings', arguments: { projectPath: project, op: 'set', ...args } },
      240_000,
    );
  const settings = (): string => readFileSync(join(project, 'project.godot'), 'utf8');
  try {
    await server.initialize('regression-test');

    const hooks = await call({
      setting: 'gdunit4/hooks/session_hooks',
      value: { 'res://a.gd': true, 'res://b.gd': true },
    });
    assert.notEqual(get(hooks, 'result', 'isError'), true, textOf(hooks) ?? JSON.stringify(hooks));
    assert.match(
      settings(),
      /^hooks\/session_hooks=Dictionary\[String, bool\]\(\{\n"res:\/\/a\.gd": true,\n"res:\/\/b\.gd": true\n\}\)$/m,
      settings(),
    );

    const order = await call({ setting: 'gdunit4/hooks/order', value: [3, 4] });
    assert.notEqual(get(order, 'result', 'isError'), true, textOf(order) ?? JSON.stringify(order));
    assert.match(settings(), /^hooks\/order=Array\[int\]\(\[3, 4\]\)$/m, settings());

    const before = settings();
    const misfit = await call({ setting: 'gdunit4/hooks/session_hooks', value: { 'res://c.gd': 'yes' } });
    assert.equal(
      textOf(misfit),
      'gdunit4/hooks/session_hooks holds a Dictionary[String, bool], and "yes" does not fit it, so nothing was written.',
    );
    assert.equal(settings(), before);
  } finally {
    await server.stop();
    sweep(project);
    sweep(runtimeDir);
  }
}

/**
 * An instance is marked Load as Placeholder by scene_node add and set, as the editor's toggle marks
 * it: the file holds `instance_placeholder`, the reads say so, and a game gets an
 * InstancePlaceholder there that names the scene. Unmarked, it is an ordinary instance again. A
 * write to a scene holding a placeholder keeps it. A placeholder without an instance, or on a node
 * that is no instance this scene places, is refused.
 */
export async function testAnInstanceIsMarkedAsAPlaceholder(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('placeholder regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-placeholder-'));
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-placeholder-rt-'));
  writeTree(project, {
    'project.godot': 'config_version=5\n\n[application]\n\nconfig/name="Placeholder"\n',
    'world.tscn':
      '[gd_scene format=3]\n\n[node name="World" type="Node3D"]\n\n[node name="Sky" type="Node3D" parent="."]\n',
    'main.tscn':
      '[gd_scene format=3]\n\n[node name="Main" type="Node"]\n\n[node name="Plain" type="Node" parent="."]\n',
    'hub.gd': 'extends Node\n\n\nfunc gone() -> void:\n\tpass\n',
    'held.tscn':
      '[gd_scene format=3]\n\n[ext_resource type="Script" path="res://hub.gd" id="1_hub"]\n\n' +
      '[node name="Hub" type="Node" unique_id=4141]\nscript = ExtResource("1_hub")\n\n' +
      '[node name="World" parent="." unique_id=4242 instance_placeholder="res://world.tscn"]\nvisible = false\n\n' +
      '[node name="Rooms" type="Node" parent="." unique_id=4343]\n\n' +
      '[node name="Annex" parent="Rooms" unique_id=4444 instance_placeholder="res://world.tscn"]\n\n' +
      '[connection signal="tree_exited" from="World" to="." method="gone"]\n' +
      '[connection signal="ready" from="." to="World" method="queue_free"]\n',
    'probe.gd':
      'extends SceneTree\n\n\nfunc _initialize() -> void:\n' +
      '\tvar main: Node = (load("res://main.tscn") as PackedScene).instantiate()\n' +
      '\tvar world: Node = main.get_node("World")\n' +
      '\tvar named: String = (world as InstancePlaceholder).get_instance_path() if world is InstancePlaceholder else ""\n' +
      '\tprint("probe class=%s path=%s" % [world.get_class(), named])\n\tmain.free()\n\tquit()\n',
  });
  const server = new ServerProcess({
    env: {
      GODOT_PATH: godotPath,
      GDHARNESS_PROJECT: project,
      GDHARNESS_BRIDGE_PORT: String(await reservePort()),
      GDHARNESS_LSP_PORT: String(await reservePort()),
      GDHARNESS_RUNTIME_DIR: runtimeDir,
    },
  });
  const call = async (tool: string, args: Record<string, unknown>): Promise<JsonRpcMessage> =>
    await server.request(
      'tools/call',
      { name: tool, arguments: { projectPath: project, scenePath: 'main.tscn', ...args } },
      240_000,
    );
  const node = async (args: Record<string, unknown>): Promise<unknown> => {
    const answer = await call('scene_node', args);
    assert.notEqual(
      get(answer, 'result', 'isError'),
      true,
      `${String(args['op'])}: ${textOf(answer) ?? JSON.stringify(answer)}`,
    );
    return parseTextContent(answer);
  };
  const refusal = async (args: Record<string, unknown>): Promise<string> => {
    const answer = await call('scene_node', args);
    assert.equal(get(answer, 'result', 'isError'), true, textOf(answer) ?? JSON.stringify(answer));
    return textOf(answer) ?? '';
  };
  const mainFile = (): string => readFileSync(join(project, 'main.tscn'), 'utf8');
  const found = (entry: unknown, path: string): unknown => {
    if (get(entry, 'path') === path) {
      return entry;
    }
    const inside = typeof entry === 'object' && entry !== null ? Object.values(entry) : [];
    return inside.map((one) => found(one, path)).find((one) => one !== undefined);
  };
  const played = (): string => {
    const ran = spawnSyncHidden(godotPath, ['--headless', '--path', project, '-s', 'res://probe.gd'], {
      encoding: 'utf8',
      timeout: 120_000,
    });
    return /^probe .*$/m.exec(ran.stdout)?.[0] ?? `no probe line: ${ran.stdout}${ran.stderr}`;
  };
  try {
    const imported = await runImport(godotPath, project);
    assert.ok(imported.ok, `the fixture's first import failed: ${JSON.stringify(imported)}`);
    await server.initialize('regression-test');

    assert.match(
      await refusal({ op: 'add', nodeName: 'Lone', nodeType: 'Node', placeholder: true }),
      /placeholder marks an instance of a scene, so add takes it with instancePath/,
    );
    assert.doesNotMatch(mainFile(), /Lone/, 'the refused add wrote nothing');

    const added = await node({
      op: 'add',
      nodeName: 'World',
      instancePath: 'res://world.tscn',
      placeholder: true,
    });
    assert.deepEqual(
      [get(added, 'instanceOf'), get(added, 'placeholder')],
      ['res://world.tscn', true],
      JSON.stringify(added),
    );
    assert.match(
      mainFile(),
      /\[node name="World" parent="\."(?: unique_id=\d+)? instance_placeholder="res:\/\/world\.tscn"\]/,
      mainFile(),
    );
    // The id an inheriting scene finds the node by stays through every write after.
    const worldId = (): string | undefined =>
      /\[node name="World" parent="\." unique_id=(\d+)/.exec(mainFile())?.[1];
    const firstId = worldId();
    assert.ok(firstId !== undefined, mainFile());
    const tree = parseTextContent(await call('scene_tree', {}));
    assert.deepEqual(
      ['type', 'instanceOf', 'placeholder'].map((key) => get(found(tree, 'World'), key)),
      ['InstancePlaceholder', 'res://world.tscn', true],
      JSON.stringify(tree),
    );
    const read = await node({ op: 'get', nodePath: 'World' });
    assert.deepEqual(
      [get(read, 'instanceOf'), get(read, 'placeholder')],
      ['res://world.tscn', true],
      JSON.stringify(read),
    );
    assert.equal(played(), 'probe class=InstancePlaceholder path=res://world.tscn');

    const unmarked = await node({ op: 'set', nodePath: 'World', placeholder: false });
    assert.equal(get(unmarked, 'placeholder'), false, JSON.stringify(unmarked));
    assert.doesNotMatch(mainFile(), /instance_placeholder/, mainFile());
    assert.match(
      mainFile(),
      /\[node name="World" parent="\."(?: unique_id=\d+)? instance=ExtResource\("[^"]+"\)\]/,
      mainFile(),
    );
    assert.equal(get(await node({ op: 'get', nodePath: 'World' }), 'placeholder'), false);
    assert.equal(played(), 'probe class=Node3D path=');
    assert.equal(worldId(), firstId, mainFile());

    const marked = await node({ op: 'set', nodePath: 'World', placeholder: true });
    assert.equal(get(marked, 'placeholder'), true, JSON.stringify(marked));
    assert.match(mainFile(), /instance_placeholder="res:\/\/world\.tscn"/, mainFile());

    // A placeholder loads without its children, so the two settings are only ever exchanged.
    const placeholderOnly = mainFile();
    assert.match(
      await refusal({ op: 'set', nodePath: 'World', editableChildren: true }),
      /World is a placeholder, which loads without its children\. Pass placeholder false with editableChildren true\./,
    );
    assert.equal(mainFile(), placeholderOnly, 'the refused editableChildren wrote nothing');
    const opened = await node({ op: 'set', nodePath: 'World', editableChildren: true, placeholder: false });
    assert.deepEqual(
      [get(opened, 'editableChildren'), get(opened, 'placeholder')],
      [true, false],
      JSON.stringify(opened),
    );
    assert.match(mainFile(), /\n\[editable path="World"\]\n/, mainFile());
    assert.doesNotMatch(mainFile(), /instance_placeholder/, mainFile());
    const editableOnly = mainFile();
    assert.match(
      await refusal({ op: 'set', nodePath: 'World', placeholder: true }),
      /World has editable children, which a placeholder cannot keep\. Pass editableChildren false with placeholder true/,
    );
    assert.match(
      await refusal({ op: 'set', nodePath: 'World', placeholder: true, editableChildren: true }),
      /placeholder and editableChildren cannot both be true/,
    );
    assert.equal(mainFile(), editableOnly, 'the refused placeholders wrote nothing');
    const exchanged = await node({
      op: 'set',
      nodePath: 'World',
      placeholder: true,
      editableChildren: false,
    });
    assert.equal(get(exchanged, 'placeholder'), true, JSON.stringify(exchanged));
    assert.doesNotMatch(mainFile(), /\[editable/, mainFile());
    assert.match(mainFile(), /instance_placeholder="res:\/\/world\.tscn"/, mainFile());
    await node({ op: 'set', nodePath: 'Plain', properties: { editor_description: 'beside' } });
    assert.equal(worldId(), firstId, mainFile());

    // A write that never names the placeholder keeps it, with its values, its id and its connections
    // both ways, below the root and deeper. An engine with no editor opens it as an InstancePlaceholder, which packed back as a node
    // of that class.
    await node({
      op: 'set',
      scenePath: 'held.tscn',
      nodePath: '.',
      properties: { editor_description: 'kept' },
    });
    const held = readFileSync(join(project, 'held.tscn'), 'utf8');
    for (const line of [
      /\[node name="World" parent="\." unique_id=4242 instance_placeholder="res:\/\/world\.tscn"\]\nvisible = false\n/,
      /\[node name="Annex" parent="Rooms" unique_id=4444 instance_placeholder="res:\/\/world\.tscn"\]/,
      /\[connection signal="tree_exited" from="World" to="\." method="gone"\]/,
      /\[connection signal="ready" from="\." to="World" method="queue_free"\]/,
      /editor_description = "kept"/,
    ]) {
      assert.match(held, line, held);
    }
    assert.doesNotMatch(held, /InstancePlaceholder/, held);

    const before = mainFile();
    for (const nodePath of ['Plain', '.']) {
      // The whole answer is the refusal, with nothing the engine printed while reaching it.
      assert.equal(
        await refusal({ op: 'set', nodePath, placeholder: true }),
        `placeholder is a setting of an instance this scene places, and ${nodePath} is not one.`,
      );
    }
    assert.equal(mainFile(), before, 'the refused sets wrote nothing');
  } finally {
    await server.stop();
    sweep(project);
    sweep(runtimeDir);
  }
}

/**
 * A wait answers once the game has printed a crash report, though its process lives on. Windows
 * holds a crashed engine while Windows Error Reporting reports it, once for over a minute, and the
 * wait sat out its budget. The game here prints a crash report and keeps running, which is that
 * held process as far as anything reading it can tell.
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
 * The flags reach the engine, which is the property the issue was about: `--verbose` among a game's
 * own arguments was accepted, sent, and never read. A leaked object is what tells them apart, since
 * the engine reports the leak either way and names the leaked instance only when verbose.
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
        // A started run is read back whole, prints included, so whether the engine went verbose is
        // read off the same answer either way.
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
        // ordinary lines and are read nowhere else.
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
        // The command line the check ran, as a start names its own, so a caller can see where each
        // flag went without inferring it from the output.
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
 * A played run whose errors reach nothing here gives no verdict on them.
 *
 * The editor's debugger relays what a game prints and not what it reports, so a played game's
 * `push_error` and the engine's own errors arrive only through the runtime addon's report. With no
 * report found (a project without the addon, or a game that never announced) the run was answered
 * `clean: true` and `errors: 0`, which a gate reads as a run that raised nothing. `consoleLost`
 * already left `clean` out for a source that stopped arriving. This is a source that never did.
 * The report-found side, where `clean` is said, is held by the played-report case above with a real
 * engine.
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

/** What the fake editor of the engine-slot case needs to play a game: the slot's lock, the game it holds and how it announces. */
interface PlayedGameInASlot {
  readonly lock: string;
  readonly held: { game: ChildProcess | null };
  readonly announces: boolean;
  readonly adapter: number;
  readonly project: string;
  readonly runtimeDir: string;
  readonly atThePlay: { held: boolean | null };
}

/** The fake editor's answer to one tool call: a play notes who holds the slot, then starts a game. */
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
              // Ended by the stop, as a real editor's game is. Left running, the stop waited it out
              // and answered for a game still going, which a real editor's stop never leaves.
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

/** What announces a game and its worker both, and leaves the report of the error the game raised. */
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
 *
 * `testAStartStopsWaitingForAGameThatIsOver` holds this for a run this server spawned, which has
 * a process to ask. A run the editor plays has none, and the wait for its announcement read the
 * record, which says a played run is going for as long as it lasts. So a scene that died on a
 * parse error was waited for the whole budget and then reported, correctly, as no longer
 * running: the right answer, five seconds late by default and as late as `runtimeWaitMs` asks.
 * The editor is what knows, and the wait asks it the way `editor_run wait` does.
 *
 * The first start is the positive: while the editor says it is playing, the wait runs its
 * budget out and says the game may yet announce. Without it the second half is satisfied by a
 * wait that gives up on every played run at once.
 *
 * A socket for the editor and a scripted adapter, because what is under test is which source the
 * wait reads, and a real editor can only be made to play a game that dies by being given one.
 */
export async function testAPlayedStartStopsWaitingForAGameThatIsOver(): Promise<void> {
  let playing = false;
  let diesOnBoot = false;
  let stops = 0;
  await withAPlayingEditor(
    ({ adapter }) =>
      (tool) => {
        if (tool === 'play_scene') {
          // Answered as the editor answers it, with the game just spawned. Whether that game is
          // still there by the time anybody asks is the variable below.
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
      // The editor is playing a game this server has never heard of, the way a replacement server
      // after a reconnect finds one, and the start is the first call to notice. It ends that game
      // to play its own and says so: a played run that announced no runtime has no number of any
      // kind, and the answer used to say nothing about it, as though the caller's game had stopped
      // on its own. The replacement's start said nothing either way, because it never asked the
      // editor what was playing before deciding there was nothing to end.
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
      // Printed on every run, since the Windows leg once answered in 8930ms with nothing else in
      // the log to say where the time went: the number on the runs that pass is what that one
      // has to be read against.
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
      // Two plays through one adapter connection, and who holds its port asked once: the answer
      // cannot change while the connection lasts, and asking starts a process, which is what a
      // loaded machine is slowest at. Once rather than never, which would be a check that had
      // stopped being made.
      assert.equal(
        server.stderr.split('\n').filter((line) => line.includes('Asked who holds debug adapter port'))
          .length,
        1,
        `the port's holder is asked once per connection:\n${server.stderr.slice(-4000)}`,
      );
      // With an adapter that answers everything, so the refusal can only come from the editor's
      // word: attached and read, the adapter would say the game is running with no stack.
      const stack =
        textOf(await server.request('tools/call', { name: 'debug_state', arguments: { op: 'stack' } })) ?? '';
      assert.match(
        stack,
        /The last run has already ended, so there is no debug session/,
        `a stack read on the run that died is refused as a run that is over: ${stack}`,
      );
      // And its output says what is known about how it went: before it announced, with its code
      // left with the editor. This server started it a moment ago, and the note once said it had
      // outlived the server that started it.
      const output = parseTextContent(
        await server.request('tools/call', { name: 'editor_output', arguments: {} }),
      );
      assert.equal(get(output, 'running'), false, JSON.stringify(output));
      assert.match(
        text(get(output, 'note')),
        /The editor stopped playing this run before its game announced a runtime, so the game ended while it was starting or was closed in the editor\./,
        `the output says the game went while it was starting: ${JSON.stringify(output)}`,
      );
      // A start after a game that died ends nothing, and says nothing about ending one: the
      // record alone read as a run still going, so the editor was told to stop and the answer
      // reported a run ended that had ended itself.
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
 * The announce wait is not held up by an editor that is slow to say whether it is playing.
 *
 * The wait asks the editor about a played run so a game that died on boot is not waited for.
 * Asked in line with the looks for the announcement, a question the editor holds for a second
 * (an addon that does not serve it, an editor busy with something else) held the looks with it,
 * and a runtime that announced inside that second was found only when the editor let go. The
 * question is asked beside the looks, and the last answer is what each look reads.
 *
 * Before the play the editor here answers `playing_status` after 700 ms. After it, the editor
 * holds the question until the start has returned, with a cap of three seconds. The game announces
 * 100 ms after the wait first asks that question, so the start has to find it with the question
 * still open, which is before the start gives up on the answer after a second. Written after the
 * play alone, the announcement was found before any question when the start's notes were slow,
 * and a run that never asked passed without testing anything.
 *
 * The editor's answer is an event and not a clock reading, because the announcement and the
 * answer are both written by timers of this process. A stall of this process on a loaded runner
 * delays both together, so the answer then came right behind the announcement and a wait that was
 * never held read as one the editor held. The two lengths that are bounded are read from the
 * server's clock and the file's own timestamp, so a stall of this process moves neither: how far
 * into the wait the server first asked, and from the announcement's modification time to the wall
 * time the server says its wait ended.
 */
export async function testTheAnnounceWaitIsNotHeldByASlowEditor(): Promise<void> {
  const answersBeforeThePlayAfterMs = 700;
  const announcesAfterTheAskMs = 100;
  const holdsAfterThePlayForMs = 3_000;
  // Fifty-millisecond looks find an announcement within a look or two. A look every 900 ms, or a
  // first look 800 ms late, does not.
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
          // Asked by the wait, so not once the server has said the wait ended.
          if (askedAfterThePlayAt === 0 && endSaidAt === 0) {
            askedAfterThePlayAt = Date.now();
            // From a process that is alive: a dead one is swept by the reader and the start would
            // have nothing to find.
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
              // The file's own timestamp, which a stall of this process after the write does not move.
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
      // The lines from the play on, since a question before it is answered against the same
      // second of patience and one answered late there says nothing about the wait.
      const lines = server.stderr.split('\n').map((line) => line.trim());
      const played = lines.findIndex((line) => line.includes('Tool play_scene'));
      // Printed on every run, with the server's own account of the wait, so a slow one on a loaded
      // runner can be read against the passing ones and against where the time went.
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
 * A live process for a game the fake editor plays to announce under, which [method end] ends. A
 * played game's slot is handed to the pid that announces, so a game announced under this process
 * would hold its slot until the whole run ends.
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
 * The arithmetic of a sized wait, and what a start says when the wait it sized ran out.
 *
 * Half as long again as the last boot, never less than the usual budget and never more than a
 * minute. And a note that names the boot it was sized to, so a caller reading "wait longer" does
 * not pass a runtimeWaitMs shorter than the one they just had. The note on disk round-trips, and
 * a note that is missing or rubbish reads as no boot known.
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
  // A boot the ceiling cut short of half as long again: the wait is named as the ceiling and the
  // boot is given whole, since "half as long again as 100000ms" is not what 60000ms is, and the
  // boot is the number a caller sizes their own runtimeWaitMs to.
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
    // The slowest of the last five: one quiet boot does not undo a busy one, and the oldest goes
    // when a sixth comes. Reported from game-a: a menu announcing at 11.6 s on a
    // quiet machine and at 20.1 s beside its sweeps, and the wait sized to the quiet one missed.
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
 * The wait a start gives its game is sized to how long the project's last game took to announce.
 *
 * A project downstream announces at eight seconds on its machine, every time, and every start
 * with the usual budget answered `listening: false` about a game that was fine. The way through
 * was to pass `runtimeWaitMs` on every call. So the announcement's time is noted against the
 * run's start, in the project's own `.godot`, and the next start without a `runtimeWaitMs` waits
 * half as long again as that, never less than the usual and never more than a minute.
 *
 * The game here announces 6.5 s after the first plays, from a live process. The first start is
 * given the usual 5 s and does not find it. The status call after the announcement ties the run
 * late and writes the note. The second start names no wait, is given 9.75 s, and finds it. Disarmed
 * to the usual budget, the second start runs out at 5 s on a game that announces at 6.5.
 *
 * The note is the scene's. game-a starts a harness scene that announces as it quits,
 * a hundred seconds in, beside its menu, and one note for the project would size the menu's next
 * start to the harness. So a start of another scene is given the usual wait rather than the main
 * scene's, its boot is noted under its own name, and the main scene's 6.5 s stays where it was.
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
  // fires the timer seconds late and the note is rightly read from the write, not the schedule.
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
        // The status call is what ties a run to the game that announced after the wait, and the tie
        // is what writes the note.
        const tieTheLast = async (): Promise<void> => {
          const pid = games.at(-1)?.pid;
          assert.ok(
            await cameTrue(
              () => existsSync(join(runtimeDir, `runtime-${pid}.json`)),
              announcesAfterMs + 5_000,
            ),
            'the game announces',
          );
          // Tied well after the announcement, so a note taken when the tie is made reads seconds
          // longer than one taken from the announcement's own time.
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
        // The run starts once the play is answered, after the stand-in took it, so the note is at
        // most the time from the play to the write, and short of it by the answer's way back.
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

        // Another scene's boot is its own. Its first start has nothing noted, so it waits the usual
        // 5 s and misses a game announcing at 7, where the main scene's note would have waited 9.75.
        // Then its boot is noted under its name, with the main scene's left alone.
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

/** Ends every game the stand-in editor started. */
function killTheGames(games: readonly ChildProcess[]): void {
  for (const game of games) {
    game.kill();
  }
}

/**
 * A play the editor has not started yet is not a game that has gone.
 *
 * A restarted editor plays once its scan is over: it answered the play with "not playing", went
 * on saying so for a moment, and then the game came up. Read as the editor's word on the run,
 * that said "the game is no longer running" about a game that had not yet begun, and the answer
 * was final where the truth was one more call away. Until the editor has reported the run playing
 * once, its "not playing" is the play still on its way, and the start keeps waiting for the
 * announcement. The editor here says "not playing" to the play and for 600 ms after, then plays,
 * and the game announces from a live process. The start has to find it. The other side stays:
 * the case beside this one, whose editor reported playing and then not, is still answered "gone"
 * at once.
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
          // The editor's answer to the play, as a restarted one gave it: not playing yet.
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
 * A cancelled editor_run wait stops waiting, and leaves the run alone.
 *
 * The same gap as a cancelled test tier, one step removed: the wait loops for up to ten minutes,
 * and for a run the editor plays each pass asks the editor whether it is still playing. A caller
 * that cancelled left that going for the rest of the budget. The editor's answers are counted, so
 * the wait is seen asking before the cancel and seen to stop after it. The run is not the wait's to
 * end, and editor_output still answers about it.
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
 * A game that announces after the start's wait is tied to its run when it does.
 *
 * A game announcing inside the wait is tied there, and that number is what a played run is asked
 * of the operating system by: whether it is still there, and what it has used. One announcing
 * after the wait, a project that boots for longer than the budget, was never tied at all, so the
 * run went on being judged from the editor's word alone and `editor_output` answered cpu with
 * "nothing here has its process id" while the same call listed the game under runtimes.
 *
 * The cpu reading is the observable: absent with the note while nothing has announced, which is
 * the positive for the untied state, and a number once the announcement has landed. The process
 * announced is this one, so the number is real.
 */
export async function testALateAnnouncementIsTiedToThePlayedRun(): Promise<void> {
  // A game of its own for the run to be tied to, started by the play and ended by the editor's stop
  // as a real one's is. It was this process, which no stop can end, so every stop here waited out a
  // game still going.
  const played: { game: ChildProcess | null } = { game: null };
  let gamePid = 0;
  try {
    await withAPlayingEditor(
      ({ adapter }) =>
        (tool) => {
          // The announcement is written from the body once the untied reading is taken, rather than
          // on a timer from here: the rest of the start lies between the play and the end of its
          // wait, and a loaded runner can take longer over it than any timer that has to lose to the
          // wait allows.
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
        // And asked by it. The reading is best effort by design, a PowerShell start on Windows that
        // a loaded runner can hold past its budget, so what is held is that the question was put to
        // that process: a number, or the note that the platform would not answer about it.
        const cpuSeconds = get(tied, 'cpuSeconds');
        assert.ok(
          (typeof cpuSeconds === 'number' && cpuSeconds >= 0) ||
            text(get(tied, 'note')).includes('this platform would not say what the run has used'),
          `and asked by it: ${JSON.stringify(tied)}`,
        );

        // The stop names the same number. A played run has no pid here, and the stop answered null
        // under endedPid about a process the same server had been reading cpu for.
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
 * The editor's game is told apart from another game of the same project announced beside it.
 *
 * A played run is tied to the process its game announced, and the tie went by freshness alone:
 * the one game of the project announced since the play. A game of the same project that some
 * other server started in that window is exactly as fresh, and the start took it for its own. It
 * answered listening about a process it did not start while its game was still booting, and the
 * tie after the wait did the same. Freshness is a property every game of the project shares, so
 * the mark is one they cannot: the editor addon puts its process id into its environment, every
 * game the editor plays inherits it, and the runtime announces it. A game announcing another
 * editor, or none where the project's addon announces one, is somebody else's.
 *
 * Two rounds, because the tie is made in two places. In the first the foreign game announces
 * first and inside the start's wait, naming no editor, and the wait has to pass over it for the
 * editor's own. In the second both announce after the wait, the foreign one naming another
 * editor, and the tie made on the next answer has to pick the editor's own. Real processes stand
 * in for the games, since an announcement of a process that is gone is swept before it is read.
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
            // The second round announces from the body once the start has answered, rather than on
            // a timer from here: what lies between the play and the end of the wait is the rest of
            // the start, and a loaded Windows runner took longer over it than a 600 ms timer allowed,
            // so the game announced inside a 200 ms wait and the round measured nothing.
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
 *
 * The rule that tells the editor's game from a stranger's reads an announcement naming no editor,
 * in a project whose addon announces editors, as somebody else's. That is right for a run the
 * editor plays and wrong for a run this server started: a spawned game inherited no editor to
 * name, so under the played rule a spawned start waited its whole budget on its own game and
 * answered that nothing had announced. The editor tier found it on the first run, with a real
 * engine, which is why this one runs a real engine too: the announcement has to come from the
 * addon as it is, in the environment a spawned game actually gets.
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
 * The renderer a run draws with is chosen through engineArgs, and the memory it holds on the GPU is
 * read through metrics.
 *
 * A game's memory on the GPU is not in memory_static, so a game committing gigabytes answered a few
 * hundred megabytes and the rest could not be asked about. And telling which driver holds it takes
 * the same scene on another one. The game prints the driver and method that draw it, so the second
 * run shows the flag reached the engine and was obeyed rather than only passing the check. The dummy
 * driver is the one every runner has besides the project's own, and it holds nothing on the GPU,
 * which is the contrast: the first run's memory is the renderer's, not a number every run reports.
 *
 * Windowed, since a headless run draws with the dummy driver whatever it is asked. On Windows it
 * runs on a desktop of its own.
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
  // The game's user data, which would otherwise go in the user's own application data.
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
  // The driver the game says draws it, and the GPU memory it answers after its first frames.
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
    // Any of the OpenGL drivers: a runner with no GPU falls back to ANGLE, which is the project's
    // renderer all the same.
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
 * A game this server started is debugged by the keeper holding it.
 *
 * Only a game the editor plays had a debugger, and a run given args, savesIn, env or silent cannot be
 * played by the editor, so such a run could not be debugged at all: a game hung on its first frame,
 * its main thread spinning in a script loop and its runtime served on that thread, could be asked
 * nothing. The game here stops on a breakpoint set with no editor connected before it started, and
 * then spins forever the way that game did, and is broken into, read, stepped and let go.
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
  // Boot is loaded before the runtime, so a breakpoint in its _ready holds the game before the
  // runtime can announce, and the start's wait has only the debugger to learn the hold from.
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
 * An engine run that does one job and quits is turned away by a real server, and an editor opened
 * by hand is not.
 *
 * A gate's `godot --headless --path <main> --import` loaded the editor addon, which connected as
 * the editor, and for as long as the import ran a start for another project on the same server was
 * answered as one made beside "the editor on this bridge", which had <main> open (#834). The engine
 * hands an editor plugin none of its options, so the server reads the process's command line. The
 * closest thing to the
 * target is an editor opened by hand, headless and unmarked as the one the editor leg runs, so it
 * is the one that must be served. The same editor told `--quit-after` is the one that must not. An
 * import can finish before it greets, so it is checked as well rather than instead.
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
  // What each engine printed, so a failure says what the engine said rather than only that it did
  // not arrive.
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
  // Ended where the number ends: pid 908 is the start of pid 9088, the editor served a step earlier,
  // and an unanchored match read that line as the quitting run having been served.
  const identified = (pid: number | undefined): boolean =>
    new RegExp(`Godot editor identified: pid ${pid}(?!\\d)`).test(server.stderr);
  // Bounded, and the whole tree after the handle: a wait on an engine that ignored its kill held the
  // suite for twenty minutes with nothing said.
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
    // Told once, and it stops dialling in: the addon backs off from three seconds, so an addon that
    // kept trying would have been turned away again inside this wait.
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
      // Said of a start made beside an editor that has another project open, so an import run
      // taken for the editor would put it in the answer.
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
