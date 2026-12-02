import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
import { autoloadIsOurs } from '../../src/setup.js';
import { spawnSyncHidden } from '../../src/spawn.js';
import { asArray, asNumber, get, text } from '../support/json.js';
import type { JsonRpcMessage } from '../support/json-rpc.js';
import { parseTextContent, textOf } from '../support/json-rpc.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { standInEngine, withAPlayingEditor } from '../support/regression/playing-editor.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { writeTree } from '../support/regression/scene-trees.js';
import { withStdioServer } from '../support/regression/stdio-server.js';
import { reservePort, ServerProcess } from '../support/server.js';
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
