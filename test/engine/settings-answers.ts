import assert from 'node:assert/strict';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createProject } from '../support/engine/project.js';
import { runOperation } from '../support/engine/scripts.js';
import { asArray, asNumber, asString, get } from '../support/json.js';
import { sweep } from '../support/sweep.js';

export function testASettingARunLaysOverIsNotTheProjects(godotPath: string, _projectDir: string): void {
  const dir = createProject(godotPath);
  const operation = (name: string, params: unknown): unknown => runOperation(godotPath, dir, name, params);
  try {
    const settings = join(dir, 'project.godot');
    writeFileSync(
      settings,
      `${readFileSync(settings, 'utf8').replace(
        '[application]\n',
        '[application]\nconfig/project_settings_override="res://laid.cfg"\n',
      )}\n[display]\n\nwindow/size/viewport_width=800\n`,
    );
    writeFileSync(
      join(dir, 'override.cfg'),
      '[display]\n\nwindow/size/viewport_width=1000\nwindow/size/viewport_height=500\n',
    );
    writeFileSync(join(dir, 'laid.cfg'), '[display]\n\nwindow/size/viewport_width=1280\n');

    const width = operation('get_project_setting', { setting: 'display/window/size/viewport_width' });
    assert.deepEqual(
      [get(width, 'value'), get(width, 'at_default'), get(width, 'overridden_in')],
      [800, false, { file: 'res://laid.cfg', value: 1280 }],
      `the project's value, and the last file to set it: ${JSON.stringify(width)}`,
    );
    const height = operation('get_project_setting', { setting: 'display/window/size/viewport_height' });
    assert.deepEqual(
      [get(height, 'value'), get(height, 'at_default'), get(height, 'overridden_in')],
      [648, true, { file: 'res://override.cfg', value: 500 }],
      `the default, where project.godot has no line: ${JSON.stringify(height)}`,
    );
    const name = operation('get_project_setting', { setting: 'application/config/name' });
    assert.equal(get(name, 'overridden_in'), undefined, `one no file sets: ${JSON.stringify(name)}`);
    const family = operation('get_project_setting', { prefix: 'display/window/size/viewport_h' });
    assert.deepEqual(
      asArray(get(family, 'settings')).map((one) => [get(one, 'value'), get(one, 'overridden_in')]),
      [[648, { file: 'res://override.cfg', value: 500 }]],
      `a family read the same way: ${JSON.stringify(family)}`,
    );

    const set = operation('set_project_setting', {
      setting: 'display/window/size/viewport_height',
      value: 500,
    });
    assert.deepEqual(
      [get(set, 'old_value'), get(set, 'saved'), get(set, 'overridden_in')],
      [648, true, { file: 'res://override.cfg', value: 500 }],
      `the value the file holds is still a change to the project: ${JSON.stringify(set)}`,
    );
    assert.match(String(get(set, 'overriddenNote')), /reads 500 for it from res:\/\/override\.cfg/);
    assert.match(readFileSync(settings, 'utf8'), /^window\/size\/viewport_height=500$/m);
    const unset = operation('unset_project_setting', { setting: 'display/window/size/viewport_width' });
    assert.deepEqual(
      [get(unset, 'removed'), get(unset, 'old_value')],
      [true, 800],
      `and an unset says what the project held: ${JSON.stringify(unset)}`,
    );
  } finally {
    sweep(dir);
  }
}

export function testAFamilyOfSettingsAnswersWithItsTypes(godotPath: string, projectDir: string): void {
  const payload = runOperation(godotPath, projectDir, 'get_project_setting', {
    prefix: 'debug/gdscript/warnings/',
  });
  const settings = asArray(get(payload, 'settings'));
  assert.ok(settings.length > 40, `the family should have been named: ${JSON.stringify(payload)}`);
  assert.equal(asNumber(get(payload, 'count')), settings.length);

  const byName = new Map(
    settings.map((entry) => [asString(get(entry, 'setting')), asString(get(entry, 'type'))]),
  );
  assert.equal(byName.get('debug/gdscript/warnings/unsafe_call_argument'), 'int');
  assert.equal(byName.get('debug/gdscript/warnings/renamed_in_godot_4_hint'), 'bool');
  assert.equal(byName.get('debug/gdscript/warnings/directory_rules'), 'Dictionary');

  const none = runOperation(godotPath, projectDir, 'get_project_setting', { prefix: 'nothing/starts/here/' });
  assert.equal(asNumber(get(none, 'count')), 0);

  const typed = createProject(godotPath);
  try {
    appendFileSync(
      join(typed, 'project.godot'),
      [
        '',
        '[kinds]',
        '',
        'flags=Dictionary[String, bool]({"a": true})',
        'names=Array[String](["x"])',
        'loose=Dictionary[StringName, Variant]({})',
        'plain={}',
        '',
        '[autoload]',
        '',
        'Zeta="*res://zeta.gd"',
        'Alpha="*res://alpha.gd"',
        'Mid="*res://mid.gd"',
        '',
      ].join('\n'),
    );
    for (const name of ['zeta', 'alpha', 'mid']) {
      writeFileSync(join(typed, `${name}.gd`), 'extends Node\n');
    }
    const kinds = asArray(
      get(runOperation(godotPath, typed, 'get_project_setting', { prefix: 'kinds/' }), 'settings'),
    );
    assert.deepEqual(
      kinds.map((entry) => [get(entry, 'setting'), get(entry, 'type')]),
      [
        ['kinds/flags', 'Dictionary[String, bool]'],
        ['kinds/names', 'Array[String]'],
        ['kinds/loose', 'Dictionary[StringName, Variant]'],
        ['kinds/plain', 'Dictionary'],
      ],
      JSON.stringify(kinds),
    );
    const autoloads = asArray(
      get(runOperation(godotPath, typed, 'get_project_setting', { prefix: 'autoload/' }), 'settings'),
    );
    assert.deepEqual(
      autoloads.map((entry) => get(entry, 'setting')),
      ['autoload/Zeta', 'autoload/Alpha', 'autoload/Mid'],
      JSON.stringify(autoloads),
    );
    const layers = asArray(
      get(
        runOperation(godotPath, typed, 'get_project_setting', { prefix: 'layer_names/2d_physics/' }),
        'settings',
      ),
    );
    assert.deepEqual(
      layers.slice(0, 3).map((entry) => get(entry, 'setting')),
      ['layer_names/2d_physics/layer_1', 'layer_names/2d_physics/layer_2', 'layer_names/2d_physics/layer_3'],
      JSON.stringify(layers),
    );
    assert.equal(layers.length, 32);
  } finally {
    sweep(typed);
  }
}

export function testASettingSaysWhatReplacesIt(godotPath: string): void {
  const dir = createProject(godotPath);
  try {
    writeFileSync(
      join(dir, 'project.godot'),
      `${readFileSync(join(dir, 'project.godot'), 'utf8')}\n[application]\n\nconfig/description="plain"\nconfig/description.windows="on windows"\nconfig/description.editor="in the editor"\n`,
    );
    const read = runOperation(godotPath, dir, 'get_project_setting', {
      setting: 'application/config/description',
    });
    assert.deepEqual(
      [get(read, 'value'), get(read, 'overrides')],
      ['plain', { windows: 'on windows', editor: 'in the editor' }],
      JSON.stringify(read),
    );
    const bare = runOperation(godotPath, dir, 'get_project_setting', { setting: 'application/config/name' });
    assert.equal(get(bare, 'overrides'), undefined, 'and a setting with none carries none');

    const set = runOperation(godotPath, dir, 'get_project_setting', {
      setting: 'application/config/description.windows',
    });
    assert.deepEqual(
      [get(set, 'exists'), get(set, 'value'), get(set, 'override_of'), get(set, 'message')],
      [true, 'on windows', 'application/config/description', undefined],
      JSON.stringify(set),
    );
    const unsetOverride = runOperation(godotPath, dir, 'get_project_setting', {
      setting: 'application/config/description.mobile',
    });
    assert.deepEqual(
      [
        get(unsetOverride, 'exists'),
        get(unsetOverride, 'override_of'),
        get(unsetOverride, 'holds'),
        get(unsetOverride, 'message'),
      ],
      [
        false,
        'application/config/description',
        'plain',
        'project.godot sets no mobile override of application/config/description, so a build with the mobile feature reads application/config/description, the value under holds, unless it also has a feature with an override: editor, windows.',
      ],
      JSON.stringify(unsetOverride),
    );
    const unknown = runOperation(godotPath, dir, 'get_project_setting', {
      setting: 'application/config/nothing.mobile',
    });
    assert.deepEqual(
      [get(unknown, 'exists'), get(unknown, 'holds'), get(unknown, 'message')],
      [false, undefined, 'Setting does not exist'],
      `an override of a setting nothing declares has nothing to fall back to: ${JSON.stringify(unknown)}`,
    );
    const family = asArray(
      get(
        runOperation(godotPath, dir, 'get_project_setting', { prefix: 'application/config/description' }),
        'settings',
      ),
    );
    assert.deepEqual(
      family.map((one) => [get(one, 'setting'), get(one, 'override_of')]),
      [
        ['application/config/description', undefined],
        ['application/config/description.editor', 'application/config/description'],
        ['application/config/description.windows', 'application/config/description'],
      ],
      JSON.stringify(family),
    );

    const taken = runOperation(godotPath, dir, 'unset_project_setting', {
      setting: 'application/config/description.windows',
    });
    const fallsBack =
      'project.godot sets no windows override of application/config/description, so a build with the windows feature reads application/config/description, the value under holds, unless it also has a feature with an override: editor.';
    assert.deepEqual(
      [get(taken, 'removed'), get(taken, 'override_of'), get(taken, 'holds'), get(taken, 'note')],
      [true, 'application/config/description', 'plain', fallsBack],
      JSON.stringify(taken),
    );
    assert.doesNotMatch(readFileSync(join(dir, 'project.godot'), 'utf8'), /description\.windows/);
    const again = runOperation(godotPath, dir, 'unset_project_setting', {
      setting: 'application/config/description.windows',
    });
    assert.deepEqual(
      [get(again, 'removed'), get(again, 'holds'), get(again, 'note')],
      [
        false,
        'plain',
        `project.godot does not set application/config/description.windows, so there was nothing to take out. ${fallsBack}`,
      ],
      JSON.stringify(again),
    );
    const back = runOperation(godotPath, dir, 'set_project_setting', {
      setting: 'application/config/description.windows',
      value: 'on windows again',
    });
    assert.deepEqual([get(back, 'saved'), get(back, 'note')], [true, undefined], JSON.stringify(back));
  } finally {
    sweep(dir);
  }
}

export function testAFamilySaysWhatTheProjectSets(godotPath: string): void {
  const dir = createProject(godotPath);
  try {
    writeFileSync(
      join(dir, 'project.godot'),
      `${readFileSync(join(dir, 'project.godot'), 'utf8')}\n[input]\n\njump={\n"deadzone": 0.5,\n"events": []\n}\n`,
    );
    const entry = (prefix: string, setting: string): unknown =>
      asArray(get(runOperation(godotPath, dir, 'get_project_setting', { prefix }), 'settings')).find(
        (one) => get(one, 'setting') === setting,
      );
    const changed = entry('debug/gdscript/warnings/', 'debug/gdscript/warnings/unsafe_call_argument');
    assert.equal(
      get(changed, 'at_default'),
      false,
      `a setting the project changed: ${JSON.stringify(changed)}`,
    );
    assert.equal(typeof get(changed, 'default_value'), 'number', JSON.stringify(changed));
    assert.notEqual(get(changed, 'default_value'), get(changed, 'value'), JSON.stringify(changed));
    const untouched = entry('application/run/', 'application/run/max_fps');
    assert.equal(get(untouched, 'at_default'), true, `one it left alone: ${JSON.stringify(untouched)}`);
    assert.equal(get(untouched, 'default_value'), undefined, JSON.stringify(untouched));
    const shipped = entry('input/', 'input/ui_accept');
    assert.equal(get(shipped, 'at_default'), true, `an action the engine ships: ${JSON.stringify(shipped)}`);
    const own = entry('input/', 'input/jump');
    assert.ok(own !== undefined, 'the project-defined action is listed');
    assert.equal(get(own, 'at_default'), undefined, `and has no default to be at: ${JSON.stringify(own)}`);
  } finally {
    sweep(dir);
  }
}
