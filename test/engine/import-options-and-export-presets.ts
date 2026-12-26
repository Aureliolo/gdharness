import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { containedEngine } from '../support/contained-engine.js';
import type { OperationsRig } from '../support/engine/rig.js';
import { runOperation, runOperationScript, runRefusedOperation } from '../support/engine/scripts.js';
import { asArray, asString, get } from '../support/json.js';
import { sweep } from '../support/sweep.js';

function checkTemplatesArePerPlatform(godotPath: string, projectDir: string): void {
  const home = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-contained-'));
  try {
    const engine = containedEngine(godotPath, home);
    const add = (preset: string, platform: string): unknown =>
      runOperation(engine, projectDir, 'add_export_preset', { preset, platform });

    const bare = add('Contained Linux', 'Linux');
    const templates = asString(get(bare, 'templates'));
    assert.equal(
      resolve(templates).startsWith(resolve(home, 'editor_data', 'export_templates')),
      true,
      `a self-contained engine keeps its templates beside it: ${JSON.stringify(bare)}`,
    );
    assert.equal(get(bare, 'templates_installed'), false, JSON.stringify(bare));
    assert.match(
      asString(get(bare, 'templates_note')),
      /^No Linux export templates for this engine are at .*, and an export for Linux needs them\. An export with pack true needs none\. The editor installs/,
    );

    mkdirSync(templates, { recursive: true });
    writeFileSync(join(templates, 'windows_release_x86_64.exe'), '');
    const other = add('Contained Linux 2', 'Linux');
    assert.deepEqual(
      [get(other, 'templates'), get(other, 'templates_installed')],
      [templates, false],
      `the Windows templates are not the Linux ones: ${JSON.stringify(other)}`,
    );
    const windows = add('Contained Windows', 'Windows Desktop');
    assert.deepEqual(
      [get(windows, 'templates_installed'), get(windows, 'templates_note')],
      [true, undefined],
      JSON.stringify(windows),
    );
    const listed = runOperation(engine, projectDir, 'list_export_presets', {});
    assert.equal(get(listed, 'templates'), templates, JSON.stringify(listed));
    assert.deepEqual(
      asArray(get(listed, 'presets'))
        .filter((preset) => asString(get(preset, 'name')).startsWith('Contained'))
        .map((preset) => [get(preset, 'name'), get(preset, 'templates_installed')]),
      [
        ['Contained Linux', false],
        ['Contained Linux 2', false],
        ['Contained Windows', true],
      ],
      `the list judges each preset by its own platform: ${JSON.stringify(listed)}`,
    );
  } finally {
    sweep(home);
  }
}

export function checksImportOptions({ godotPath, projectDir, operation }: OperationsRig): void {
  const sidecarFile = join(projectDir, 'art.png.import');
  writeFileSync(
    sidecarFile,
    readFileSync(sidecarFile, 'utf8').replace('[params]\n', '[params]\n\nextent=Vector3(1, 2, 3)\n'),
  );
  const extent = get(operation('get_import_options', { resource_path: 'art.png' }), 'params', 'extent');
  assert.deepEqual(extent, { _type: 'Vector3', x: 1, y: 2, z: 3 }, JSON.stringify(extent));
  operation('set_import_options', {
    resource_path: 'art.png',
    options: { extent: { ...(extent as object), z: 6 } },
  });
  assert.match(readFileSync(sidecarFile, 'utf8'), /^extent=Vector3\(1, 2, 6\)$/m, 'written back as a vector');
  const kept = readFileSync(sidecarFile, 'utf8');
  const wrong = runRefusedOperation(godotPath, projectDir, 'set_import_options', {
    resource_path: 'art.png',
    options: { extent: '(4, 5, 6)', 'compress/mode': 2.5 },
  });
  assert.equal(wrong.answer, null, 'an option given something it cannot hold is refused');
  assert.match(
    wrong.stderr,
    /Nothing was written: extent holds a Vector3, and "\(4, 5, 6\)" is not one; compress\/mode holds an int, and 2\.5 is not one/,
    wrong.stderr,
  );
  assert.equal(readFileSync(sidecarFile, 'utf8'), kept, 'and the sidecar is left as it was');
  const unlisted = runOperationScript(godotPath, projectDir, 'set_import_options', {
    resource_path: 'art.png',
    options: { 'compress/mod': 1 },
  });
  assert.deepEqual(get(unlisted.answer, 'changed', 'compress/mod'), { now: 1 }, unlisted.stderr);
  assert.doesNotMatch(unlisted.stderr, /Couldn't find the given section/, 'read without an engine error');
  writeFileSync(sidecarFile, kept);
  writeFileSync(
    join(projectDir, 'gone.png.import'),
    '[remap]\n\nimporter="texture"\n\n[params]\n\ncompress/mode=0\n',
  );
  const orphan = runRefusedOperation(godotPath, projectDir, 'set_import_options', {
    resource_path: 'gone.png',
    options: { 'compress/mode': 1 },
  });
  rmSync(join(projectDir, 'gone.png.import'));
  assert.equal(orphan.answer, null, 'options for a source that is gone are refused');
  assert.match(
    orphan.stderr,
    /res:\/\/gone\.png is not on disk, so there is nothing its import options apply to/,
  );
  const misspeltExtension = runRefusedOperation(godotPath, projectDir, 'get_import_options', {
    resource_path: 'art.pgn',
  });
  assert.match(
    misspeltExtension.stderr,
    /res:\/\/art\.pgn is not on disk\. res:\/\/art\.png has that name with another extension\./,
  );
  const misspeltName = runRefusedOperation(godotPath, projectDir, 'get_import_options', {
    resource_path: 'arts.png',
  });
  assert.match(
    misspeltName.stderr,
    /res:\/\/arts\.png is not on disk\. The nearest \.png files? (is|are) [^\n]*res:\/\/art\.png/,
  );

  assert.equal(
    get(operation('get_import_status', { resource_path: 'art.png' }), 'resources', 0, 'status'),
    'needs_reimport',
  );

  const statusOf = (path: string): unknown[] => {
    const one = get(operation('get_import_status', { resource_path: path }), 'resources', 0);
    return [get(one, 'status'), get(one, 'reason')];
  };
  assert.deepEqual(statusOf('fixture_scene.tscn'), [
    'not_imported',
    'the engine loads .tscn files as they are, without importing them',
  ]);
  mkdirSync(join(projectDir, 'kept_out'), { recursive: true });
  writeFileSync(join(projectDir, 'kept_out', '.gdignore'), '');
  writeFileSync(join(projectDir, 'kept_out', 'raw.png'), '');
  writeFileSync(join(projectDir, 'fresh.png'), '');
  writeFileSync(join(projectDir, 'model.blend'), '');
  writeFileSync(join(projectDir, 'layers.psd'), '');
  const orphanSidecar = '[remap]\n\nimporter="texture"\n';
  writeFileSync(join(projectDir, 'kept_out', 'packed.png.import'), orphanSidecar);
  writeFileSync(join(projectDir, 'stray.png.import'), orphanSidecar);
  try {
    const sourceless = asArray(get(operation('get_import_status', {}), 'resources'))
      .filter((one) => get(one, 'status') === 'missing_source')
      .map((one) => get(one, 'path'));
    const said = JSON.stringify(sourceless);
    assert.ok(sourceless.includes('res://stray.png'), `a sourceless sidecar is listed: ${said}`);
    assert.ok(
      !sourceless.some((path) => String(path).startsWith('res://kept_out/')),
      `and one under a .gdignore is not: ${said}`,
    );
    assert.deepEqual(statusOf('kept_out/raw.png'), [
      'not_imported',
      'a .gdignore in res://kept_out keeps the engine from importing anything under it',
    ]);
    assert.deepEqual(statusOf('fresh.png'), ['needs_reimport', 'it has not been imported']);
    assert.match(String(statusOf('layers.psd')[1]), /^no importer built into the engine takes \.psd files/);
    assert.match(
      String(statusOf('model.blend')[1]),
      /^the engine imports \.blend files through Blender, which it finds through the editor setting filesystem\/import\/blender\/blender_path\./,
    );
    const freshOptions = runRefusedOperation(godotPath, projectDir, 'get_import_options', {
      resource_path: 'fresh.png',
    });
    assert.match(
      freshOptions.stderr,
      /res:\/\/fresh\.png has not been imported yet, so it has no import file: project_import reimport imports it with the importer's defaults and writes that file/,
      freshOptions.stderr,
    );
    const neverImported =
      'res://fresh.png has never been imported, so nothing can load it until project_import reimport imports it';
    const resources = get(operation('get_project_health', {}), 'checks', 'resources');
    assert.deepEqual(get(resources, 'details'), [neverImported], JSON.stringify(resources));
    const unimported = asArray(get(operation('validate_project', {}), 'warnings')).filter(
      (warning) => get(warning, 'check') === 'imports',
    );
    assert.deepEqual(
      unimported.map((warning) => get(warning, 'message')),
      [neverImported],
      JSON.stringify(unimported),
    );
  } finally {
    rmSync(join(projectDir, 'kept_out'), { recursive: true, force: true });
    rmSync(join(projectDir, 'fresh.png'), { force: true });
    rmSync(join(projectDir, 'model.blend'), { force: true });
    rmSync(join(projectDir, 'layers.psd'), { force: true });
    rmSync(join(projectDir, 'stray.png.import'), { force: true });
  }
}

export function checksExportPresets({ godotPath, projectDir, operation }: OperationsRig): void {
  const sceneOptions = runRefusedOperation(godotPath, projectDir, 'get_import_options', {
    resource_path: 'fixture_scene.tscn',
  });
  assert.equal(sceneOptions.answer, null);
  assert.match(
    sceneOptions.stderr,
    /res:\/\/fixture_scene\.tscn has no import options: the engine loads \.tscn files as they are/,
    sceneOptions.stderr,
  );

  const presets = operation('list_export_presets', {});
  assert.equal(get(presets, 'presets_file_exists'), false, 'the fixture project configures no exports');
  assert.match(asString(get(presets, 'note')), /export_presets\.cfg/);

  const validation = operation('validate_project', {});
  assert.ok(asArray(get(validation, 'checks_performed')).includes('main_scene'));
  assert.equal(
    get(validation, 'valid'),
    true,
    `the main scene was set above, so the project validates: ${JSON.stringify(get(validation, 'issues'))}`,
  );
  assert.ok(
    asArray(get(validation, 'warnings')).some((warning) => get(warning, 'check') === 'export_presets'),
    'a project with no export presets should be warned about',
  );

  const presetsFile = join(projectDir, 'export_presets.cfg');
  const desktop = operation('add_export_preset', {
    preset: 'Desktop',
    platform: 'Windows Desktop',
    output_path: 'build/game.exe',
  });
  assert.deepEqual(
    [get(desktop, 'index'), get(desktop, 'runnable'), get(desktop, 'export_path')],
    [0, true, 'build/game.exe'],
    JSON.stringify(desktop),
  );
  assert.match(
    asString(get(desktop, 'templates')),
    /export_templates[\\/]\d+\.\d+(\.\d+)?\.\w+/,
    JSON.stringify(desktop),
  );
  assert.equal(typeof get(desktop, 'templates_installed'), 'boolean', JSON.stringify(desktop));
  const debugPreset = operation('add_export_preset', {
    preset: 'Desktop Debug',
    platform: 'Windows Desktop',
  });
  assert.equal(
    get(debugPreset, 'runnable'),
    false,
    `the platform has its runnable preset: ${JSON.stringify(debugPreset)}`,
  );
  const presetsText = readFileSync(presetsFile, 'utf8');
  assert.match(presetsText, /\[runnable_presets\]\s*\n\s*"?Windows Desktop"?="Desktop"/, presetsText);
  assert.match(presetsText, /\[preset\.1\.options\]/, presetsText);
  const presetList = asArray(get(operation('list_export_presets', {}), 'presets'));
  assert.deepEqual(
    presetList.map((preset) => [
      get(preset, 'name'),
      get(preset, 'platform'),
      get(preset, 'runnable'),
      get(preset, 'templates_installed'),
    ]),
    [
      ['Desktop', 'Windows Desktop', true, get(desktop, 'templates_installed')],
      ['Desktop Debug', 'Windows Desktop', false, get(desktop, 'templates_installed')],
    ],
    `the list reads templates as add_preset does: ${JSON.stringify(presetList)}`,
  );
  const optionsRead = operation('list_export_presets', { preset: 'Desktop Debug' });
  assert.match(
    presetsText,
    /\[preset\.1\.options\]\n\ncustom_template\/debug=""\ncustom_template\/release=""\n/,
    presetsText,
  );
  assert.deepEqual(
    get(optionsRead, 'options'),
    { 'custom_template/debug': '', 'custom_template/release': '' },
    JSON.stringify(optionsRead),
  );
  assert.equal(get(operation('list_export_presets', {}), 'options'), undefined, 'and none without a preset');
  const unnamed = runRefusedOperation(godotPath, projectDir, 'list_export_presets', { preset: 'Nowhere' });
  assert.match(
    unnamed.stderr,
    /No preset is named "Nowhere"\. The presets are Desktop, Desktop Debug\./,
    unnamed.stderr,
  );
  const presetsHeld = readFileSync(presetsFile, 'utf8');
  try {
    writeFileSync(presetsFile, '[runnable_presets]\n');
    const noneHeld = runRefusedOperation(godotPath, projectDir, 'list_export_presets', { preset: 'Desktop' });
    assert.match(
      noneHeld.stderr,
      /No preset is named "Desktop"\. export_presets\.cfg holds none\./,
      noneHeld.stderr,
    );
  } finally {
    writeFileSync(presetsFile, presetsHeld);
  }
  const taken = runRefusedOperation(godotPath, projectDir, 'add_export_preset', {
    preset: 'Desktop',
    platform: 'Linux',
  });
  assert.match(
    taken.stderr,
    /There is already an export preset named 'Desktop', for Windows Desktop, exporting to 'build\/game\.exe'\. project_export run exports with it\. Give another name to add a second\./,
    taken.stderr,
  );
  const pathless = runRefusedOperation(godotPath, projectDir, 'add_export_preset', {
    preset: 'Desktop Debug',
    platform: 'Linux',
  });
  assert.match(
    pathless.stderr,
    /There is already an export preset named 'Desktop Debug', for Windows Desktop, with no export path set\. project_export run/,
    pathless.stderr,
  );
  const unknown = runRefusedOperation(godotPath, projectDir, 'add_export_preset', {
    preset: 'Other',
    platform: 'Windows',
  });
  assert.match(
    unknown.stderr,
    /Unknown platform 'Windows'\. The platforms are Windows Desktop, Linux/,
    unknown.stderr,
  );
  checkTemplatesArePerPlatform(godotPath, projectDir);
  rmSync(presetsFile);
}
