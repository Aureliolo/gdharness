import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { asNumber, get } from '../support/json.js';
import { parseTextContent, textOf } from '../support/json-rpc.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

export async function testASettingTakesWhatAPropertyTakes(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('setting values regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(tmpdir(), 'gdharness-setting-values-'));
  const runtimeDir = mkdtempSync(join(tmpdir(), 'gdharness-setting-values-rt-'));
  writeFileSync(
    join(project, 'project.godot'),
    'config_version=5\n\n[application]\n\nconfig/name="Values"\n',
  );
  const server = new ServerProcess({
    env: { GODOT_PATH: engine, GDHARNESS_RUNTIME_DIR: runtimeDir, GDHARNESS_PROJECT: project },
  });
  const set = async (setting: string, value: unknown): Promise<{ answer: unknown; said: string }> => {
    const response = await server.request(
      'tools/call',
      { name: 'project_settings', arguments: { projectPath: project, op: 'set', setting, value } },
      ENGINE_CALL_TIMEOUT_MS,
    );
    return { answer: parseTextContent(response), said: textOf(response) ?? JSON.stringify(response) };
  };
  const file = (): string => readFileSync(join(project, 'project.godot'), 'utf8');
  try {
    await server.initialize('regression-test');
    const gravity = 'physics/2d/default_gravity_vector';
    const fields = await set(gravity, { x: 0, y: 2 });
    assert.equal(get(fields.answer, 'saved'), true, `a vector written as its fields: ${fields.said}`);
    assert.match(file(), /default_gravity_vector=Vector2\(0, 2\)/, `is saved as one: ${file()}`);
    const deep = await set(gravity, { x: 0, y: 3, z: 1 });
    assert.match(
      deep.said,
      /declared as Vector2, .* cannot become one\. A Vector2 has no field called "z", so the value is not read as one\. A Vector2 is sent as \{"x": \.\.\., "y": \.\.\.\}\./,
      'one carrying a field it has not is refused naming it',
    );
    assert.match(
      file(),
      /default_gravity_vector=Vector2\(0, 2\)/,
      `and the file keeps what it held: ${file()}`,
    );

    const clear = 'rendering/environment/defaults/default_clear_color';
    const coded = await set(clear, '#336699');
    assert.equal(get(coded.answer, 'saved'), true, `a colour given as its html code: ${coded.said}`);
    assert.deepEqual(
      ['r', 'g', 'b', 'a'].map((channel) =>
        Math.round(asNumber(get(coded.answer, 'new_value', channel)) * 255),
      ),
      [0x33, 0x66, 0x99, 255],
      `is that colour: ${coded.said}`,
    );
    const alpha = await set(clear, { r: 1, g: 0, b: 0, alpha: 0.5 });
    assert.ok(
      alpha.said.includes(
        'A Color has no field called "alpha", so the value is not read as one. A Color is sent as {"r": ..., "g": ..., "b": ..., "a": ...} or as its html code, "#ff8000".',
      ),
      `a colour naming its alpha otherwise is told the key it goes under: ${alpha.said}`,
    );
  } finally {
    await server.stop();
    sweep(project, runtimeDir);
  }
}

export async function testASettingsWriteKeepsEveryOtherLine(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('settings lines regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(tmpdir(), 'gdharness-setting-lines-'));
  const runtimeDir = mkdtempSync(join(tmpdir(), 'gdharness-setting-lines-rt-'));
  const warning =
    'gdscript/warnings/unsafe_call_argument=0\ngdscript/warnings/unused_variable=1\n' +
    'gdscript/warnings/untyped_declaration=1\n';
  const filter = 'textures/canvas_textures/default_texture_filter=1\n';
  const hooks =
    'hooks/session_hooks={\n"res://tests/headless_hook.gd": true,\n"res://addons/kit/warm_hook.gd": true\n}\n';
  const override = 'config/project_settings_override="res://player.cfg"\n';
  writeFileSync(join(project, 'player.cfg'), '[display]\n\nwindow/size/mode=3\n');
  writeFileSync(
    join(project, 'project.godot'),
    `config_version=5\n\n[application]\n\nconfig/name="Lines"\n${override}\n` +
      `[debug]\n\n${warning}\n[gdunit4]\n\n${hooks}\n[rendering]\n\n${filter}`,
  );
  const server = new ServerProcess({
    env: { GODOT_PATH: engine, GDHARNESS_RUNTIME_DIR: runtimeDir, GDHARNESS_PROJECT: project },
  });
  const settings = async (args: Record<string, unknown>): Promise<{ answer: unknown; said: string }> => {
    const response = await server.request(
      'tools/call',
      { name: 'project_settings', arguments: { projectPath: project, ...args } },
      ENGINE_CALL_TIMEOUT_MS,
    );
    return { answer: parseTextContent(response), said: textOf(response) ?? JSON.stringify(response) };
  };
  const file = (): string => readFileSync(join(project, 'project.godot'), 'utf8');
  try {
    await server.initialize('regression-test');
    const other = await settings({ op: 'set', setting: 'application/config/description', value: 'kept' });
    assert.equal(get(other.answer, 'saved'), true, `another setting is written: ${other.said}`);
    assert.match(file(), /config\/description="kept"/, `and is in the file: ${file()}`);
    assert.ok(
      file().includes(`[debug]\n\n${warning}`),
      `a line holding a default stays where it was: ${file()}`,
    );
    assert.ok(
      file().includes(`[rendering]\n\n${filter}`),
      `and so does a section holding only one: ${file()}`,
    );
    assert.ok(
      file().includes(`[gdunit4]\n\n${hooks}`),
      `a dictionary keeps its keys in the order the file had them: ${file()}`,
    );
    assert.ok(
      !file().includes('window/size/mode') && !file().includes('[display]'),
      `and what the override file laid over the project stays out of it: ${file()}`,
    );

    const tagged = await settings({
      op: 'set',
      setting: 'gdharness/tests/not_searched',
      value: { _type: 'PackedStringArray', value: ['res://test/bench/'] },
    });
    assert.equal(get(tagged.answer, 'saved'), true, `a tagged packed array is written: ${tagged.said}`);
    assert.match(
      file(),
      /\[gdharness\]\n\ntests\/not_searched=PackedStringArray\("res:\/\/test\/bench\/"\)\n/,
      `as that packed array: ${file()}`,
    );

    const before = file();
    const unfit = await settings({
      op: 'set',
      setting: 'gdharness/fresh_list',
      value: { _type: 'PackedStringArray', value: ['res://a/', 7] },
    });
    assert.ok(
      unfit.said.includes(
        'The value for gdharness/fresh_list is tagged "PackedStringArray" and could not be read as one, so nothing was written. One is written as {"_type": "PackedStringArray", "value": [...]}.',
      ),
      `a tag whose list does not fit is refused: ${unfit.said}`,
    );
    const callable = await settings({ op: 'set', setting: 'gdharness/probe', value: { _type: 'Callable' } });
    assert.ok(
      callable.said.includes('A setting cannot hold a Callable written as a tag.'),
      `as is a tag no value can be built from: ${callable.said}`,
    );
    assert.equal(file(), before, 'and neither touches the file');

    const warned = 'debug/gdscript/warnings/unsafe_call_argument';
    const raised = await settings({ op: 'set', setting: warned, value: 1 });
    assert.equal(get(raised.answer, 'was_new'), false, `a setting the file holds is not new: ${raised.said}`);
    assert.ok(
      file().includes('[debug]\n\ngdscript/warnings/unsafe_call_argument=1\n'),
      `and its line changes in place: ${file()}`,
    );
    const lowered = await settings({ op: 'set', setting: warned, value: 0 });
    assert.equal(get(lowered.answer, 'saved'), true, `set back to its default: ${lowered.said}`);
    const unset = await settings({ op: 'unset', setting: warned });
    assert.equal(
      get(unset.answer, 'removed'),
      false,
      `which the engine leaves out of the file, so unset finds no line: ${unset.said}`,
    );
    assert.ok(!file().includes('unsafe_call_argument'), `the line went with the write: ${file()}`);
    const kept = await settings({ op: 'unset', setting: 'debug/gdscript/warnings/unused_variable' });
    assert.equal(get(kept.answer, 'removed'), true, `a line holding a default can be unset: ${kept.said}`);
    assert.ok(!file().includes('unused_variable'), `which takes it out: ${file()}`);
    assert.ok(file().includes(`[rendering]\n\n${filter}`), `and leaves the other: ${file()}`);
    const misspelt = await settings({ op: 'unset', setting: 'debug/gdscript/warnings/unused_variabel' });
    assert.equal(
      get(misspelt.answer, 'note'),
      'project.godot does not set debug/gdscript/warnings/unused_variabel, so there was nothing to take out. Nor does the engine declare it. The nearest settings are debug/gdscript/warnings/unused_variable, debug/gdscript/warnings/unused_private_class_variable, debug/gdscript/warnings/unassigned_variable.',
      `a misspelt unset is offered the name it likely meant: ${misspelt.said}`,
    );
  } finally {
    await server.stop();
    sweep(project, runtimeDir);
  }
}
