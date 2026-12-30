import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { environmentFor, savesStayPut, userDataIn } from '../../src/launch.js';
import { spawnSyncHidden } from '../../src/spawn.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { sweep } from '../support/sweep.js';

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

export function testARunsEnvironmentIsBuiltInOrder(): void {
  const theirs = { APPDATA: 'C:/Users/somebody/AppData/Roaming', TEMP: 'C:/Temp', TERM: 'dumb' };
  const runtime = 'C:/Users/somebody/AppData/Local/Temp/gdharness';

  const plain = environmentFor({ runtimeDirectory: runtime }, theirs);
  assert.equal(plain['TERM'], 'dumb', 'a run asking for nothing is handed what this server has');
  assert.equal(plain['APPDATA'], theirs.APPDATA, 'with its saves where they were');
  assert.equal(plain['GDHARNESS_RUNTIME_DIR'], runtime, 'and the runtime directory named');
  assert.equal(plain['GDHARNESS_RUN_PROJECT'], undefined, 'no folder is handed to a run of the project');
  const built = environmentFor({ exportedFrom: 'D:/game', runtimeDirectory: runtime }, theirs);
  assert.equal(built['GDHARNESS_RUN_PROJECT'], 'D:/game', "an exported build has its project's folder");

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
