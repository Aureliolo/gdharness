import assert from 'node:assert/strict';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { readProfileMark, writeProfileMark } from '../../src/profile-files.js';
import { runLine } from '../../src/runner.js';
import { serverInstructions } from '../../src/server-instructions.js';
import { ownLine, runtimeAddonUnknown, SERVER_VERSION } from '../../src/server-version.js';
import {
  ADDONS,
  autoloadPaths,
  gdUnit4Unusable,
  inspectProject,
  installAddons,
  installedAddonVersion,
  installedRuntimeVersion,
  loaderState,
  RUNTIME_AUTOLOAD,
  removeAddons,
  removeLoader,
  SHARE_SCRIPT,
  shippedAddonsDirectory,
  shippedListedRunner,
  shippedLoader,
  shippedOperationsScript,
  worktreeAddonVersion,
  writeLoader,
} from '../../src/setup.js';
import { spawnSyncHidden } from '../../src/spawn.js';
import { get } from '../support/json.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { sweep } from '../support/sweep.js';

export function testDoctorJudgesAddonsByTheirCodeAndNotTheirVersionMarker(): void {
  const project = mkdtempSync(join(tmpdir(), 'gdharness-current-'));
  const addonProblems = (): string[] =>
    inspectProject(project).problems.filter((problem) => problem.startsWith('addons/'));
  const currentFlags = (): boolean[] => inspectProject(project).addons.map((addon) => addon.current);
  try {
    mkdirSync(join(project, '.godot'), { recursive: true });
    writeFileSync(join(project, '.godot', 'global_script_class_cache.cfg'), 'list=Array[Dictionary]([])\n');
    writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
    installAddons(project);
    assert.deepEqual(currentFlags(), [true, true, true, true], 'a whole install is current');
    assert.deepEqual(addonProblems(), []);

    for (const name of ADDONS) {
      writeFileSync(join(project, 'addons', name, '.gdharness-version'), '0.0.1\n');
    }
    assert.deepEqual(
      currentFlags(),
      [true, true, true, false],
      'an old version marker over the same code is current for every addon the digest covers',
    );
    assert.deepEqual(addonProblems(), [
      `addons/gdharness_tests is 0.0.1, this gdharness is ${SERVER_VERSION}. Run  ${ownLine('setup')}`,
    ]);

    for (const name of ['gdharness_tests', 'gdharness_editor', 'auto_reload']) {
      writeFileSync(join(project, 'addons', name, '.gdharness-version'), `${SERVER_VERSION}\n`);
    }
    rmSync(join(project, 'addons', 'gdharness_editor', '.gdharness-digest'));
    assert.deepEqual(
      currentFlags(),
      [false, true, false, true],
      'a missing digest marker is not current, for the editor plugins it covers',
    );
    assert.deepEqual(addonProblems(), [
      `addons/gdharness_editor is not the ${SERVER_VERSION} code this gdharness ships. Run  ${ownLine('setup')}`,
      `addons/auto_reload is not the ${SERVER_VERSION} code this gdharness ships. Run  ${ownLine('setup')}`,
    ]);

    writeFileSync(join(project, 'addons', 'gdharness_tests', '.gdharness-version'), '\n');
    assert.deepEqual(
      inspectProject(project).addons.map((addon) => addon.version),
      [SERVER_VERSION, '0.0.1', SERVER_VERSION, null],
      'an empty version marker is no version',
    );
    assert.equal(worktreeAddonVersion(project), SERVER_VERSION, 'the editor addon is the one asked');
    rmSync(join(project, 'addons', 'gdharness_editor'), { recursive: true });
    assert.equal(worktreeAddonVersion(project), '0.0.1', 'and the next one when it is gone');
    writeFileSync(join(project, 'addons', 'gdharness_runtime', '.gdharness-version'), '\n');
    assert.equal(
      worktreeAddonVersion(project),
      null,
      'an empty marker is an unmarked copy, not an empty version',
    );
  } finally {
    sweep(project);
  }
}

export function testTheSetupAndInstructionHelpersAnswerWhatTheyAreAsked(): void {
  assert.equal(runLine('npx', '1.2.3', 'upgrade'), 'npx -y gdharness@1.2.3 upgrade');
  assert.equal(runLine('bunx', '1.2.3', 'upgrade'), 'bunx gdharness@1.2.3 upgrade');
  const packaged: unknown = JSON.parse(readFileSync('package.json', 'utf8'));
  assert.equal(SERVER_VERSION, get(packaged, 'version'), 'the server runs as the version the package says');
  assert.deepEqual(
    [
      runtimeAddonUnknown({ version: '', digest: '' }),
      runtimeAddonUnknown({ version: '1.0.0', digest: '' }),
      runtimeAddonUnknown({ version: '', digest: 'abc' }),
    ],
    [true, false, false],
  );
  const instructions = serverInstructions();
  for (const named of ['editor_status', 'editor_run start', 'editor_output', 'runtime_*', 'debug_*']) {
    assert.ok(instructions.includes(named), `the instructions name ${named}: ${instructions}`);
  }
  for (const said of [
    "`projectPath`, the project folder's absolute path,",
    '"scenes/main.tscn" or "res://scenes/main.tscn"',
    'which needs the runtime addon',
    'whether this server started the game or the editor plays it',
    'writtenBy says which',
    'alsoSaved',
  ]) {
    assert.ok(instructions.includes(said), `the instructions say ${said}: ${instructions}`);
  }
  assert.doesNotMatch(instructions, /\s{2}/, 'and read as plain sentences');

  for (const shipped of [
    join(shippedAddonsDirectory(), 'gdharness_tests', basename(SHARE_SCRIPT)),
    shippedOperationsScript(),
    shippedListedRunner(),
    shippedLoader(),
  ]) {
    assert.ok(existsSync(shipped), `the shipped file is there: ${shipped}`);
  }

  const project = mkdtempSync(join(tmpdir(), 'gdharness-helpers-'));
  try {
    assert.deepEqual([installedAddonVersion(project), installedRuntimeVersion(project)], [null, null]);
    installAddons(project);
    assert.deepEqual(
      [installedAddonVersion(project), installedRuntimeVersion(project)],
      [SERVER_VERSION, SERVER_VERSION],
    );
    assert.equal(removeLoader(project), false, 'no loader to take out');
    writeLoader(project);
    assert.equal(removeLoader(project), true, 'the loader written is taken out');
    assert.equal(existsSync(join(project, 'gdharness')), false, 'with the folder it made');

    assert.deepEqual(gdUnit4Unusable(project), {
      missing: true,
      reason: 'gdUnit4 is not installed in this project: no addons/gdUnit4/plugin.cfg',
    });
    mkdirSync(join(project, 'addons', 'gdUnit4'), { recursive: true });
    writeFileSync(join(project, 'addons', 'gdUnit4', 'plugin.cfg'), '');
    assert.equal(gdUnit4Unusable(project)?.missing, false, 'an older gdUnit4 is installed and unusable');
    mkdirSync(join(project, 'addons', 'gdUnit4', 'src', 'core', 'runners'), { recursive: true });
    writeFileSync(join(project, 'addons', 'gdUnit4', 'src', 'core', 'runners', 'GdUnitTestCIRunner.gd'), '');
    assert.equal(gdUnit4Unusable(project), null, 'and one with the runner is usable');

    assert.deepEqual(
      [
        ...autoloadPaths(
          { autoload: { A: '*res://a.gd', B: 'res://b.gd', C: '*uid://nowhere', D: 3 } },
          project,
        ),
      ],
      [
        ['A', 'a.gd'],
        ['B', 'b.gd'],
      ],
      'the star is dropped, and what is not a path of the project is left out',
    );

    const file = join(project, 'mark.json');
    const mark = {
      takenAt: 5,
      projectPath: null,
      runStartedAt: 4,
      coveredMs: 100,
      totals: {
        startedAt: 1,
        lastFrameAt: 2,
        frames: 1,
        complete: false,
        unreadable: 0,
        functions: { 'res://a.gd::3::A.f': { calls: 1, selfSeconds: 0.5, totalSeconds: 1 } },
      },
    };
    assert.equal(readProfileMark(file), null, 'no mark yet');
    assert.equal(writeProfileMark(file, mark), true);
    assert.deepEqual(
      Object.entries(readProfileMark(file)?.totals.functions ?? {}),
      Object.entries(mark.totals.functions),
    );
    assert.equal(readProfileMark(file)?.coveredMs, 100);
    writeFileSync(file, '{"takenAt":"soon"}');
    assert.equal(readProfileMark(file), null, 'a mark that is not one is no mark');
  } finally {
    sweep(project);
  }
}

export function testAnUninstallRemovesALinkWhoseFolderIsGone(): void {
  const project = mkdtempSync(join(tmpdir(), 'gdharness-dead-link-'));
  try {
    mkdirSync(join(project, 'addons'), { recursive: true });
    const elsewhere = join(project, 'elsewhere');
    mkdirSync(elsewhere);
    const link = join(project, 'addons', 'gdharness_runtime');
    symlinkSync(elsewhere, link, 'junction');
    rmSync(elsewhere, { recursive: true });
    assert.equal(existsSync(link), false, 'the link points at nothing');
    assert.deepEqual(removeAddons(project), [link, join(project, 'addons')]);
    assert.equal(existsSync(join(project, 'addons')), false, 'and the folder it sat in is gone with it');
    assert.deepEqual(removeAddons(project), [], 'a second uninstall finds nothing');
  } finally {
    sweep(project);
  }
}

export function testUninstallLeavesAddonsItDidNotMake(): void {
  const projectDir = mkdtempSync(join(tmpdir(), 'gdharness-uninstall-'));
  try {
    installAddons(projectDir);
    mkdirSync(join(projectDir, 'addons', 'someone_else'));
    writeFileSync(join(projectDir, 'addons', 'someone_else', 'plugin.cfg'), '[plugin]\n');
    const kept = removeAddons(projectDir);
    assert.equal(kept.length, ADDONS.length, JSON.stringify(kept));
    assert.deepEqual(
      readdirSync(join(projectDir, 'addons')),
      ['someone_else'],
      'their addon keeps the directory',
    );

    rmSync(join(projectDir, 'addons', 'someone_else'), { recursive: true });
    assert.deepEqual(removeAddons(projectDir), [], 'nothing of gdharness was there');
    assert.ok(
      existsSync(join(projectDir, 'addons')),
      'so the empty directory is left where the project had it',
    );
  } finally {
    sweep(projectDir);
  }
}

export function testTheShippedLoaderBringsTheRuntimeUpFirst(): void {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('shipped loader regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-loader-'));
  const runtime = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-loader-runtime-'));
  try {
    writeFileSync(
      join(project, 'project.godot'),
      '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Loader"\n' +
        `run/main_scene="res://main.tscn"\n\n[autoload]\n\n${RUNTIME_AUTOLOAD.name}="res://${RUNTIME_AUTOLOAD.path}"\n`,
    );
    writeFileSync(
      join(project, 'main.gd'),
      [
        'extends Node',
        '',
        '',
        'func _ready() -> void:',
        '\tvar found: Node = get_node_or_null("/root/GdharnessRuntime/GdharnessRuntime")',
        '\tprint("runtime before main: %s" % (found != null and found.is_node_ready()))',
        '\tprint("serving: %s" % get_node("/root/GdharnessRuntime").call("serving"))',
        '\tget_tree().quit.call_deferred()',
        '',
      ].join('\n'),
    );
    writeFileSync(
      join(project, 'main.tscn'),
      '[gd_scene format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n' +
        '[node name="Main" type="Node"]\nscript = ExtResource("1")\n',
    );
    assert.equal(writeLoader(project), true, 'the loader is written into a project that has none');
    assert.equal(loaderState(project), 'current');
    const loaderUid = join(project, ...`${RUNTIME_AUTOLOAD.path}.uid`.split('/'));
    assert.equal(
      readFileSync(loaderUid, 'utf8'),
      readFileSync(`${shippedLoader()}.uid`, 'utf8'),
      'its .uid goes with it, so no scan writes one for a file the project did not write',
    );
    assert.equal(writeLoader(project), false, 'and left alone once it is the shipped one');
    writeFileSync(loaderUid, 'uid://cprojectowned\n');
    writeFileSync(join(project, ...RUNTIME_AUTOLOAD.path.split('/')), 'extends Node\n');
    assert.equal(writeLoader(project), true, 'a loader that differs is put back');
    assert.equal(
      readFileSync(loaderUid, 'utf8'),
      'uid://cprojectowned\n',
      'and the uid the project knows it by kept',
    );
    rmSync(loaderUid);
    assert.equal(writeLoader(project), true, 'a current loader missing its .uid gets it');
    assert.equal(readFileSync(loaderUid, 'utf8'), readFileSync(`${shippedLoader()}.uid`, 'utf8'));
    rmSync(loaderUid);
    writeLoader(project);
    const play = (): string => {
      const ran = spawnSyncHidden(godotPath, ['--headless', '--path', project, '--quit-after', '600'], {
        encoding: 'utf8',
        timeout: ENGINE_CALL_TIMEOUT_MS,
        env: { ...process.env, GDHARNESS_RUNTIME_DIR: runtime },
      });
      assert.equal(ran.status, 0, `${ran.stdout}${ran.stderr}`);
      return stripVTControlCharacters(`${ran.stdout}${ran.stderr}`);
    };

    const bare = play();
    assert.match(bare, /^runtime before main: false$/m, bare);
    assert.match(bare, /^serving: false$/m, `the loader answers that nothing serves: ${bare}`);
    assert.doesNotMatch(bare, /ERROR/, `nothing is missing when the addon is not there: ${bare}`);
    assert.deepEqual(readdirSync(runtime), [], 'and no runtime announced');

    cpSync(
      join('src', 'godot', 'addons', 'gdharness_runtime'),
      join(project, 'addons', 'gdharness_runtime'),
      {
        recursive: true,
      },
    );
    const served = play();
    assert.match(served, /^runtime before main: true$/m, served);
    assert.doesNotMatch(served, /ERROR/, served);
    assert.match(served, /\[gdharness\] runtime listening on [\d.]+:\d+, announced at /, served);
    assert.match(served, /^serving: true$/m, `and the loader says it serves: ${served}`);

    writeFileSync(
      join(project, 'probe.gd'),
      [
        'extends SceneTree',
        '',
        '',
        'func _initialize() -> void:',
        '\tvar asked: Error = process_frame.connect(_ask, CONNECT_ONE_SHOT) as Error',
        '\tassert(asked == OK)',
        '',
        '',
        'func _ask() -> void:',
        '\tvar loader: Node = root.get_node_or_null("GdharnessRuntime")',
        '\tvar inner: Node = root.get_node_or_null("GdharnessRuntime/GdharnessRuntime")',
        '\tprint("script run: %s, %s, serving %s" % [loader != null, inner != null, loader.call("serving")])',
        '\tquit()',
        '',
      ].join('\n'),
    );
    const scripted = spawnSyncHidden(godotPath, ['--headless', '--path', project, '-s', 'res://probe.gd'], {
      encoding: 'utf8',
      timeout: ENGINE_CALL_TIMEOUT_MS,
      env: { ...process.env, GDHARNESS_RUNTIME_DIR: runtime },
    });
    const said = stripVTControlCharacters(`${scripted.stdout}${scripted.stderr}`);
    assert.equal(scripted.status, 0, said);
    assert.match(
      said,
      /^script run: true, true, serving false$/m,
      `a script run has both nodes and is not served: ${said}`,
    );
  } finally {
    sweep(project, runtime);
  }
}
