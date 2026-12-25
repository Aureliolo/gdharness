import assert from 'node:assert/strict';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { spawnSyncHidden } from '../../src/spawn.js';
import { runOperation, runScript } from '../support/engine/scripts.js';
import { asArray, asNumber, asString, get, lastJsonLine } from '../support/json.js';
import { sweep } from '../support/sweep.js';

export function testAGdignoreStopsTheWalk(godotPath: string, projectDir: string): void {
  const operation = (name: string, params: unknown): unknown =>
    runOperation(godotPath, projectDir, name, params);

  const vendor = join(projectDir, 'vendor');
  mkdirSync(vendor, { recursive: true });
  writeFileSync(join(vendor, '.gdignore'), '');

  const scripts = (): number =>
    asNumber(get(operation('get_project_health', {}), 'checks', 'scripts', 'total_scripts'));
  const scriptsBefore = scripts();
  writeFileSync(join(projectDir, 'made', 'errand.gd'), 'extends Node\n');
  writeFileSync(join(vendor, 'stowaway.gd'), 'class_name FixtureStowaway\nextends Node\n');
  assert.equal(
    scripts(),
    scriptsBefore + 1,
    'the visible script should count and the one under .gdignore should not',
  );

  const installed = join(projectDir, 'addons', 'installed_tool');
  const theirs = join(projectDir, 'addons', 'their_tool');
  mkdirSync(installed, { recursive: true });
  mkdirSync(theirs, { recursive: true });
  const checkedImports = (): number =>
    asNumber(get(operation('get_project_health', {}), 'checks', 'resources', 'importable_files'));
  const checkedBefore = checkedImports();
  try {
    writeFileSync(join(installed, '.gdharness-version'), '1.2.15\n');
    writeFileSync(join(installed, 'tooling.gd'), 'extends Node\n');
    writeFileSync(join(theirs, 'theirs.gd'), 'extends Node\n');
    writeFileSync(join(projectDir, 'made', 'pic.webp'), '');
    writeFileSync(join(projectDir, 'made', 'pic.webp.import'), '');
    assert.equal(
      scripts(),
      scriptsBefore + 2,
      "the project's own addon counts and the installed one does not",
    );
    assert.equal(
      checkedImports(),
      checkedBefore + 1,
      'and the WebP is counted among what the engine imports',
    );
  } finally {
    rmSync(installed, { recursive: true, force: true });
    rmSync(theirs, { recursive: true, force: true });
    rmSync(join(projectDir, 'made', 'pic.webp'), { force: true });
    rmSync(join(projectDir, 'made', 'pic.webp.import'), { force: true });
  }

  rmSync(join(projectDir, '.godot', 'global_script_class_cache.cfg'), { force: true });
  const added = asArray(get(operation('refresh_class_cache', {}), 'added')).map((name) => asString(name));
  assert.ok(added.includes('FixtureHero'), `the project's own classes are listed: ${added.join(', ')}`);
  assert.ok(
    !added.includes('FixtureStowaway'),
    `a class_name under .gdignore is not a global class: ${added.join(', ')}`,
  );

  const importable = (): number =>
    asNumber(get(operation('get_import_status', { include_up_to_date: true }), 'summary', 'total'));
  const importableBefore = importable();
  writeFileSync(join(projectDir, 'made', 'loose.png'), 'fixture bytes, never decoded');
  writeFileSync(join(vendor, 'stowed.png'), 'fixture bytes, never decoded');
  assert.equal(
    importable(),
    importableBefore + 1,
    'the visible resource should be found and the ignored one should not',
  );
}

export function testANestedProjectStopsTheWalk(godotPath: string, projectDir: string): void {
  const operation = (name: string, params: unknown): unknown =>
    runOperation(godotPath, projectDir, name, params);
  const nested = join(projectDir, 'game_copy');
  const visible = [
    join(projectDir, 'made', 'nested_errand.gd'),
    join(projectDir, 'made', 'nested_loose.png'),
  ];
  mkdirSync(nested, { recursive: true });
  mkdirSync(join(projectDir, 'made'), { recursive: true });
  writeFileSync(join(nested, 'project.godot'), 'config_version=5\n');
  try {
    const scripts = (): number =>
      asNumber(get(operation('get_project_health', {}), 'checks', 'scripts', 'total_scripts'));
    const scriptsBefore = scripts();
    writeFileSync(visible[0] ?? '', 'class_name FixtureNestedVisible\nextends Node\n');
    writeFileSync(join(nested, 'stowaway.gd'), 'class_name FixtureNestedStowaway\nextends Node\n');
    assert.equal(
      scripts(),
      scriptsBefore + 1,
      'the visible script should count and the one in the nested project should not',
    );

    rmSync(join(projectDir, '.godot', 'global_script_class_cache.cfg'), { force: true });
    const added = asArray(get(operation('refresh_class_cache', {}), 'added')).map((name) => asString(name));
    assert.ok(
      added.includes('FixtureNestedVisible'),
      `the project's own classes are listed: ${added.join(', ')}`,
    );
    assert.ok(
      !added.includes('FixtureNestedStowaway'),
      `a class_name in a nested project is not a global class: ${added.join(', ')}`,
    );

    const importable = (): number =>
      asNumber(get(operation('get_import_status', { include_up_to_date: true }), 'summary', 'total'));
    const importableBefore = importable();
    writeFileSync(visible[1] ?? '', 'fixture bytes, never decoded');
    writeFileSync(join(nested, 'stowed.png'), 'fixture bytes, never decoded');
    assert.equal(
      importable(),
      importableBefore + 1,
      'the visible resource should be found and the nested one should not',
    );
    const one = get(
      operation('get_import_status', { resource_path: 'game_copy/stowed.png' }),
      'resources',
      0,
    );
    assert.deepEqual(
      [get(one, 'status'), get(one, 'reason')],
      [
        'not_imported',
        'a project.godot in res://game_copy makes it a project of its own, which the engine does not import from here',
      ],
    );
  } finally {
    rmSync(nested, { recursive: true, force: true });
    for (const file of visible) {
      rmSync(file, { force: true });
    }
  }
}

export function testTheRunnerListsNoFileOfANestedProject(godotPath: string): void {
  const gdunit = process.env['GDUNIT4_PATH'];
  if (!gdunit || !existsSync(join(gdunit, 'bin', 'GdUnitCmdTool.gd'))) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GDUNIT4_PATH names no gdUnit4.');
    }
    console.log('runner file list check skipped (GDUNIT4_PATH names no gdUnit4)');
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), 'gdharness-listed-files-'));
  try {
    cpSync(gdunit, join(dir, 'addons', 'gdUnit4'), { recursive: true });
    writeTreeAt(dir, {
      'project.godot': 'config_version=5\n\n[application]\n\nconfig/name="GdharnessListedFiles"\n',
      'scripts/visible.gd': 'extends Node\n',
      'game_copy/project.godot': 'config_version=5\n',
      'game_copy/stowaway.gd': 'extends Node\n',
    });
    const imported = spawnSyncHidden(godotPath, ['--headless', '--path', dir, '--import'], {
      encoding: 'utf8',
      timeout: 180000,
    });
    assert.equal(imported.status, 0, `${imported.stdout}${imported.stderr}`);
    cpSync(join('test', 'support', 'gd', 'listed_files.gd'), join(dir, 'listed_files.gd'));
    const run = runScript(godotPath, dir, join(dir, 'listed_files.gd'), [
      '--',
      resolve(join('src', 'godot', 'tests', 'listed.gd')),
    ]);
    assert.equal(run.status, 0, `${run.stdout}${run.stderr}`);
    const files = asArray(get(lastJsonLine(run.stdout, 'listed_files'), 'files')).map((file) =>
      asString(file),
    );
    assert.ok(
      files.includes('res://scripts/visible.gd'),
      `the runner lists the project's files: ${files.join(', ')}`,
    );
    assert.ok(
      !files.some((file) => file.startsWith('res://game_copy/')),
      `and none of the nested project's: ${files.join(', ')}`,
    );
  } finally {
    sweep(dir);
  }
}

export function testTheRunnerWalksPastAFolderThatDoesNotOpen(godotPath: string): void {
  const gdunit = process.env['GDUNIT4_PATH'];
  if (!gdunit || !existsSync(join(gdunit, 'bin', 'GdUnitCmdTool.gd'))) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GDUNIT4_PATH names no gdUnit4.');
    }
    console.log('runner walk check skipped (GDUNIT4_PATH names no gdUnit4)');
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), 'gdharness-runner-walks-'));
  const shut = join(dir, 'scripts', 'shut');
  const editorCache = join(dir, '.godot', 'editor');
  const unopenable = (folder: string): void => {
    if (process.platform === 'win32') {
      rmSync(folder, { recursive: true, force: true });
      const target = `${folder}-gone`;
      mkdirSync(target);
      symlinkSync(target, folder, 'junction');
      rmSync(target, { recursive: true });
    } else {
      mkdirSync(folder, { recursive: true });
      chmodSync(folder, 0o000);
    }
  };
  try {
    cpSync(gdunit, join(dir, 'addons', 'gdUnit4'), { recursive: true });
    writeTreeAt(dir, {
      'project.godot': 'config_version=5\n\n[application]\n\nconfig/name="GdharnessRunnerWalks"\n',
      'scripts/visible.gd': 'extends Node\n',
    });
    const imported = spawnSyncHidden(godotPath, ['--headless', '--path', dir, '--import'], {
      encoding: 'utf8',
      timeout: 180000,
    });
    assert.equal(imported.status, 0, `${imported.stdout}${imported.stderr}`);
    assert.ok(existsSync(editorCache), 'the import made the editor folder');
    unopenable(shut);
    unopenable(editorCache);
    cpSync(join('test', 'support', 'gd', 'runner_walks.gd'), join(dir, 'runner_walks.gd'));
    const run = runScript(godotPath, dir, join(dir, 'runner_walks.gd'), [
      '--',
      resolve(join('src', 'godot', 'tests', 'listed.gd')),
      resolve(join('src', 'godot', 'operations')),
      'res://scripts/shut',
      shut,
    ]);
    const output = `${run.stdout}${run.stderr}`;
    assert.equal(run.status, 0, output);
    const walked = lastJsonLine(run.stdout, 'runner_walks');
    assert.ok(
      asArray(get(walked, 'scripts')).includes('res://scripts/visible.gd'),
      `the walks still reach the project's scripts: ${output}`,
    );
    assert.ok(asArray(get(walked, 'files')).includes('res://scripts/visible.gd'), `and its files: ${output}`);
    assert.deepEqual(
      get(walked, 'listings'),
      { namesakes: [], imported_from: '', installed: false, editor_cache: '' },
      `each listing answers as for a folder that is not there: ${output}`,
    );
    assert.doesNotMatch(output, /Couldn't open directory/, 'no walk or listing printed an engine error');
  } finally {
    for (const folder of [shut, editorCache]) {
      if (process.platform !== 'win32' && existsSync(folder)) {
        chmodSync(folder, 0o755);
      }
    }
    sweep(dir);
  }
}

function writeTreeAt(root: string, files: Readonly<Record<string, string>>): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
}
