import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { asArray, asObject, get, text } from '../support/json.js';
import type { JsonRpcMessage } from '../support/json-rpc.js';
import { parseTextContent, textOf } from '../support/json-rpc.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

export async function testAnElementIsToldWhatItsTypeTakes(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('element values regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(tmpdir(), 'gdharness-element-values-'));
  const runtimeDir = mkdtempSync(join(tmpdir(), 'gdharness-element-values-rt-'));
  writeFileSync(
    join(project, 'project.godot'),
    'config_version=5\n\n[application]\n\nconfig/name="Elements"\n',
  );
  writeFileSync(
    join(project, 'bag.gd'),
    'extends Resource\n\n@export var marks: Dictionary[String, Vector2] = {}\n',
  );
  writeFileSync(
    join(project, 'bag.tres'),
    '[gd_resource type="Resource" format=3]\n\n[ext_resource type="Script" path="res://bag.gd" id="1_bag"]\n\n' +
      '[resource]\nscript = ExtResource("1_bag")\n',
  );
  const server = new ServerProcess({
    env: { GODOT_PATH: engine, GDHARNESS_RUNTIME_DIR: runtimeDir, GDHARNESS_PROJECT: project },
  });
  const edit = async (args: Record<string, unknown>): Promise<{ answer: unknown; said: string }> => {
    const response = await server.request(
      'tools/call',
      { name: 'resource_edit', arguments: { projectPath: project, ...args } },
      ENGINE_CALL_TIMEOUT_MS,
    );
    return { answer: parseTextContent(response), said: textOf(response) ?? JSON.stringify(response) };
  };
  const file = (name: string): string => readFileSync(join(project, name), 'utf8');
  try {
    await server.initialize('regression-test');
    const made = await edit({ op: 'create', resourcePath: 'res://shade.tres', resourceType: 'Gradient' });
    assert.ok(made.answer !== null, `the gradient is made: ${made.said}`);
    const before = file('shade.tres');
    const red = { r: 1, g: 0, b: 0, a: 1 };
    const colours = await edit({
      op: 'modify',
      resourcePath: 'res://shade.tres',
      properties: { colors: [red, { r: 0, g: 1, b: 0, a: 1, z: 3 }] },
    });
    assert.equal(
      colours.said,
      'Gradient.colors is PackedColorArray and item 1 of the list given is Dictionary, not Color. A Color has no field called "z", so the value is not read as one. A Color is sent as {"r": ..., "g": ..., "b": ..., "a": ...} or as its html code, "#ff8000". Setting it would save a different value than the one asked for.',
    );
    assert.equal(file('shade.tres'), before, 'and the file is as it was');
    const taken = await edit({
      op: 'modify',
      resourcePath: 'res://shade.tres',
      properties: { colors: [red, { r: 0, g: 1, b: 0, a: 1 }] },
    });
    assert.ok(taken.answer !== null, `while the list without it is written: ${taken.said}`);
    assert.match(
      file('shade.tres'),
      /colors = PackedColorArray\(1, 0, 0, 1, 0, 1, 0, 1\)/,
      file('shade.tres'),
    );

    const marks = await edit({
      op: 'modify',
      resourcePath: 'res://bag.tres',
      properties: { marks: { home: { x: 1, y: 2, z: 3 } } },
    });
    assert.match(
      marks.said,
      /\.marks holds Vector2 values, and the one given for "home" is .*\. A Vector2 has no field called "z", so the value is not read as one\. A Vector2 is sent as \{"x": \.\.\., "y": \.\.\.\}\. Setting it would save/,
      marks.said,
    );
    const marked = await edit({
      op: 'modify',
      resourcePath: 'res://bag.tres',
      properties: { marks: { home: { x: 1, y: 2 } } },
    });
    assert.ok(marked.answer !== null, `while a map of points is written: ${marked.said}`);
    assert.match(
      file('bag.tres'),
      /marks = Dictionary\[String, Vector2\]\(\{\s*"home": Vector2\(1, 2\)/,
      file('bag.tres'),
    );
  } finally {
    await server.stop();
    sweep(project, runtimeDir);
  }
}

export async function testAResourceWriteWithNoEditorSaysWhatStoppedIt(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('resource refusals regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(tmpdir(), 'gdharness-refusals-'));
  const runtimeDir = mkdtempSync(join(tmpdir(), 'gdharness-refusals-rt-'));
  writeFileSync(
    join(project, 'project.godot'),
    'config_version=5\n\n[application]\n\nconfig/name="Refusals"\n',
  );
  writeFileSync(
    join(project, 'item.gd'),
    'class_name Item\nextends Resource\n\n@export var title: String = ""\n@export var parts: Array[Item] = []\n' +
      '@export var stock: int = 0:\n\tset(value):\n\t\tstock = maxi(value, 0)\n',
  );
  writeFileSync(
    join(project, 'shop.gd'),
    'class_name Shop\nextends Resource\n\n@export var items: Array[Item] = []\n@export var counts: Dictionary[String, int] = {}\n',
  );
  writeFileSync(
    join(project, 'stats.gd'),
    'class_name Stats\nextends Resource\n\n@export var health: int = 10:\n\tset(value):\n\t\thealth = value\n' +
      '\t\tlabel = "hp %d" % value\n\n@export var label: String = ""\n@export var tags: Array[String] = []\n\n\n' +
      'func _init() -> void:\n\ttags = ["base"]\n',
  );
  writeFileSync(
    join(project, 'bag.gd'),
    'class_name Bag\nextends Resource\n\n@export var counts: Dictionary[StringName, int] = {}\n' +
      '@export var tags: Array[StringName] = []\n@export var spots: Dictionary[NodePath, int] = {}\n',
  );
  writeFileSync(
    join(project, 'rolls.gd'),
    'class_name Rolls\nextends Resource\n\n@export var marks: Array = [3, 3.0]\n' +
      '@export var level: int = 0:\n\tset(value):\n\t\tlevel = value\n\t\tmarks.append(float(value))\n',
  );
  const server = new ServerProcess({
    env: { GODOT_PATH: engine, GDHARNESS_RUNTIME_DIR: runtimeDir, GDHARNESS_PROJECT: project },
  });
  const request = async (args: Record<string, unknown>): Promise<JsonRpcMessage> =>
    await server.request(
      'tools/call',
      { name: 'resource_edit', arguments: { projectPath: project, ...args } },
      ENGINE_CALL_TIMEOUT_MS,
    );
  const answered = async (args: Record<string, unknown>): Promise<unknown> => {
    const response = await request(args);
    const answer = parseTextContent(response);
    assert.ok(answer !== null, `${JSON.stringify(args)}: ${textOf(response) ?? JSON.stringify(response)}`);
    return answer;
  };
  // Every engine that loads item.gd reports the script it never frees at exit.
  let lastRefusal = '';
  let lastReport = '';
  const refused = async (args: Record<string, unknown>): Promise<string> => {
    const response = await request(args);
    assert.equal(get(response, 'result', 'isError'), true, `${JSON.stringify(args)} is refused`);
    lastRefusal = textOf(response) ?? '';
    lastReport =
      asArray(get(response, 'result', 'content'))
        .map((block) => text(get(block, 'text')))
        .find((block) => block.startsWith('{"engine_messages"')) ?? '';
    return lastReport === '' ? lastRefusal : lastRefusal.slice(0, lastRefusal.indexOf(lastReport));
  };
  try {
    await server.initialize('regression-test');
    await server.request('tools/call', {
      name: 'project_import',
      arguments: { projectPath: project, op: 'refresh_classes' },
    });

    const clamped = await refused({
      op: 'create',
      resourcePath: 'res://sword.tres',
      resourceType: 'Item',
      properties: { title: 'Sword', stock: -5 },
    });
    assert.match(
      clamped,
      /^Item\.stock was given -5 and holds 0 after it was set: the engine changed or refused the value, so nothing was written\. res:\/\/item\.gd is not a tool script, so its setter ran in the headless engine writing this as it runs in the game\. An editor runs none and would have saved the value given\. Open the project's editor \(editor_launch with hidden: true\) and ask again/,
      clamped,
    );
    assert.ok(
      lastRefusal.includes(
        `editor_launch opens no editor here yet: the gdharness editor addon is not installed in ${project}. No gdharness tool installs the addon: run  `,
      ),
      lastRefusal,
    );
    assert.equal(existsSync(join(project, 'sword.tres')), false, 'and nothing was written');
    const made = await answered({
      op: 'create',
      resourcePath: 'res://sword.tres',
      resourceType: 'Item',
      properties: { title: 'Sword', stock: 4 },
    });
    assert.deepEqual(
      [get(made, 'resourceType'), get(made, 'script'), get(made, 'scriptClass')],
      ['Resource', 'res://item.gd', 'Item'],
      `a create names the engine class and the script it attached, as a read does: ${JSON.stringify(made)}`,
    );
    const madeRead = await answered({ op: 'read', resourcePath: 'res://sword.tres' });
    assert.deepEqual(
      [get(madeRead, 'resourceType'), get(madeRead, 'scriptClass')],
      [get(made, 'resourceType'), get(made, 'scriptClass')],
      `a read of the file names the class the create named: ${JSON.stringify(madeRead)}`,
    );
    assert.match(
      text(get(made, 'engine_messages_after_answer_note')),
      / Godot never frees a script exporting an array or dictionary typed with its own class once a run has loaded it, and reports it as leaked at exit: res:\/\/item\.gd \(Item\.parts\) does, so a run loading it ends with this report whatever else it frees\./,
      JSON.stringify(made),
    );
    const plain = await answered({
      op: 'create',
      resourcePath: 'res://plain.tres',
      resourceType: 'Resource',
      script: 'res://item.gd',
      properties: { title: 'Plain' },
    });
    assert.deepEqual(
      [get(plain, 'resourceType'), get(plain, 'script'), get(plain, 'scriptClass')],
      ['Resource', 'res://item.gd', 'Item'],
      `given by its script, the class is named too: ${JSON.stringify(plain)}`,
    );
    const bag = await answered({
      op: 'create',
      resourcePath: 'res://bag.tres',
      resourceType: 'Bag',
      properties: { counts: { sword: 1, potion: 3 }, tags: ['rare'], spots: { 'Shelf/Top': 2 } },
    });
    assert.deepEqual(
      get(bag, 'properties'),
      {
        counts: { sword: 1, potion: 3 },
        tags: ['rare'],
        spots: { _type: 'Dictionary', entries: [[{ _type: 'NodePath', path: 'Shelf/Top' }, 2]] },
      },
      JSON.stringify(bag),
    );
    const bagFile = readFileSync(join(project, 'bag.tres'), 'utf8');
    for (const line of [
      'counts = Dictionary[StringName, int]({',
      '&"potion": 3,',
      'tags = Array[StringName]([&"rare"])',
      'spots = Dictionary[NodePath, int]({',
      'NodePath("Shelf/Top"): 2',
    ]) {
      assert.ok(bagFile.includes(line), `${line} in ${bagFile}`);
    }
    const retagged = await answered({
      op: 'modify',
      resourcePath: 'res://bag.tres',
      properties: { counts: { _type: 'Dictionary', entries: [['shield', 2]] } },
    });
    assert.deepEqual(get(retagged, 'properties'), { counts: { shield: 2 } }, JSON.stringify(retagged));
    const untagged = await refused({
      op: 'modify',
      resourcePath: 'res://bag.tres',
      properties: { counts: { _type: 'Dictionary', shield: 2 } },
    });
    assert.match(
      untagged,
      /^The value given is tagged \{"_type": "Dictionary"\} with no "entries" list of \[key, value\] pairs/,
    );
    assert.ok(
      !lastRefusal.includes('opens no editor here yet'),
      `a refusal not advising an editor: ${lastRefusal}`,
    );
    assert.ok(
      readFileSync(join(project, 'bag.tres'), 'utf8').includes('&"shield": 2'),
      'the refused write left the file as the last write saved it',
    );
    const setNote =
      "res://grunt.tres's script is not a tool, so it ran in the headless engine that wrote the file, and set label as it did. The file does not hold it, as a save from the editor, where the script does not run, would not. The script sets it again when it runs in the game.";
    for (const args of [
      { op: 'create', resourcePath: 'res://grunt.tres', resourceType: 'Stats', properties: { health: 5 } },
      { op: 'modify', resourcePath: 'res://grunt.tres', properties: { health: 9 } },
    ]) {
      const wrote = await answered(args);
      assert.deepEqual(
        [
          get(wrote, 'alsoChanged'),
          Object.keys(asObject(get(wrote, 'setByScript') ?? {})),
          get(wrote, 'setByScriptNote'),
        ],
        [undefined, ['label'], setNote],
        `${args.op}: ${JSON.stringify(wrote)}`,
      );
    }
    assert.doesNotMatch(readFileSync(join(project, 'grunt.tres'), 'utf8'), /label|tags/);
    const grunt = await answered({ op: 'read', resourcePath: 'res://grunt.tres' });
    assert.deepEqual(
      get(grunt, 'properties'),
      { health: 9 },
      `a read gives what the file sets: ${JSON.stringify(grunt)}`,
    );

    const float = (value: number): unknown => ({ _type: 'float', value });
    const rolled = await answered({
      op: 'create',
      resourcePath: 'res://rolls.tres',
      resourceType: 'Rolls',
      properties: { marks: [3, float(3)] },
    });
    assert.deepEqual(
      [get(rolled, 'notStored'), get(rolled, 'notStoredNote'), get(rolled, 'loadsAs')],
      [['marks'], 'marks now holds the default, so the file does not store it.', undefined],
      JSON.stringify(rolled),
    );
    assert.doesNotMatch(readFileSync(join(project, 'rolls.tres'), 'utf8'), /marks/);
    await answered({ op: 'modify', resourcePath: 'res://rolls.tres', properties: { level: 4 } });
    const loadsAs = await answered({
      op: 'modify',
      resourcePath: 'res://rolls.tres',
      properties: { marks: [5, float(5)] },
    });
    assert.deepEqual(
      [
        get(loadsAs, 'properties'),
        get(loadsAs, 'loadsAs'),
        get(loadsAs, 'loadsAsNote'),
        get(loadsAs, 'notStored'),
      ],
      [
        { marks: [5, float(5)] },
        { marks: [5, float(5), float(4)] },
        "The file gives marks the value asked for, which the editor shows. res://rolls.tres's script is not a tool, so in the game it runs as the file loads and changes it to what loadsAs gives.",
        undefined,
      ],
      JSON.stringify(loadsAs),
    );
    assert.match(readFileSync(join(project, 'rolls.tres'), 'utf8'), /^marks = \[5, 5\.0\]$/m);
    const both = await answered({
      op: 'modify',
      resourcePath: 'res://rolls.tres',
      properties: { marks: [3, float(3)] },
    });
    assert.deepEqual(
      [get(both, 'notStored'), get(both, 'loadsAs')],
      [['marks'], { marks: [3, float(3), float(4)] }],
      JSON.stringify(both),
    );
    assert.doesNotMatch(readFileSync(join(project, 'rolls.tres'), 'utf8'), /marks/);

    writeFileSync(
      join(project, 'camp.tres'),
      '[gd_resource type="Resource" format=3]\n\n[ext_resource type="Script" path="res://stats.gd" id="1_stats"]\n\n' +
        '[sub_resource type="Resource" id="Stats_guard"]\nscript = ExtResource("1_stats")\nhealth = 3\n\n' +
        '[resource]\nmetadata/guard = SubResource("Stats_guard")\n',
    );
    const guard = await answered({ op: 'read', resourcePath: 'res://camp.tres::Stats_guard' });
    assert.deepEqual(
      get(guard, 'properties'),
      { health: 3 },
      `and so does a read of one kept inside a file: ${JSON.stringify(guard)}`,
    );
    const physics = await answered({
      op: 'create',
      resourcePath: 'res://bounce.tres',
      resourceType: 'PhysicsMaterial',
      properties: { bounce: 0.5 },
    });
    assert.deepEqual(
      [get(physics, 'script'), get(physics, 'engine_messages_after_answer')],
      [undefined, undefined],
      `a resource with no script names none, and the engine reports nothing held: ${JSON.stringify(physics)}`,
    );

    const before = readFileSync(join(project, 'sword.tres'), 'utf8');
    assert.equal(
      await refused({
        op: 'modify',
        resourcePath: 'res://sword.tres',
        properties: { parts: ['res://sword.tres'] },
      }),
      'Item.parts would hold res://sword.tres itself, and a resource cannot hold the file it is saved as: Godot saves the reference as null. Nothing was written.',
    );
    assert.equal(readFileSync(join(project, 'sword.tres'), 'utf8'), before, 'and the file is as it was');
    assert.match(
      text(get(JSON.parse(lastReport), 'engine_messages_note')),
      /res:\/\/item\.gd \(Item\.parts\) does/,
      `a refusal names the script beside the engine's report among its own messages: ${lastRefusal}`,
    );
    await answered({
      op: 'modify',
      resourcePath: 'res://plain.tres',
      properties: { parts: ['res://sword.tres'] },
    });
    assert.match(readFileSync(join(project, 'plain.tres'), 'utf8'), /path="res:\/\/sword\.tres"/);
    assert.equal(
      await refused({ op: 'modify', resourcePath: 'res://nowhere.tres', properties: { title: 'x' } }),
      'No resource at res://nowhere.tres. op=create makes one there.',
    );

    const stepped = await refused({
      op: 'create',
      resourcePath: 'res://ramp.tres',
      resourceType: 'Gradient',
      properties: {
        colors: [
          { _type: 'Color', r: 1, g: 0, b: 0, a: 1 },
          { _type: 'Color', r: 0, g: 1, b: 0, a: 1 },
          { _type: 'Color', r: 0, g: 0, b: 1, a: 1 },
        ],
        offsets: [0, 1],
      },
    });
    assert.equal(
      stepped,
      'Gradient.colors was given [{"r":1.0,"g":0.0,"b":0.0,"a":1.0,"_type":"Color"},{"r":0.0,"g":1.0,"b":0.0,"a":1.0,"_type":"Color"},{"r":0.0,"g":0.0,"b":1.0,"a":1.0,"_type":"Color"}] and holds [{"r":1.0,"g":0.0,"b":0.0,"a":1.0,"_type":"Color"},{"r":0.0,"g":1.0,"b":0.0,"a":1.0,"_type":"Color"}] once offsets was set as well: the engine keeps the two in step, so they cannot hold these values together. Nothing was written.',
    );
    assert.equal(existsSync(join(project, 'ramp.tres')), false);
    const agreeing = await answered({
      op: 'create',
      resourcePath: 'res://ramp.tres',
      resourceType: 'Gradient',
      properties: {
        offsets: [0, 0.5, 1],
        colors: [
          { _type: 'Color', r: 1, g: 0, b: 0, a: 1 },
          { _type: 'Color', r: 0, g: 1, b: 0, a: 1 },
          { _type: 'Color', r: 0, g: 0, b: 1, a: 1 },
        ],
      },
    });
    assert.deepEqual(get(agreeing, 'properties', 'offsets'), [0, 0.5, 1], JSON.stringify(agreeing));

    await answered({
      op: 'create',
      resourcePath: 'res://shop.tres',
      resourceType: 'Shop',
      properties: { items: ['res://sword.tres', { _type: 'Item', title: 'Shield' }] },
    });
    const shop = await answered({ op: 'read', resourcePath: 'res://shop.tres' });
    const items = asArray(get(shop, 'properties', 'items'));
    assert.deepEqual(
      [get(items[0], 'scriptClass'), items[1]],
      ['Item', { _type: 'Item', title: 'Shield' }],
      JSON.stringify(shop),
    );
    await answered({ op: 'modify', resourcePath: 'res://shop.tres', properties: { items: [items[1]] } });
    assert.match(
      readFileSync(join(project, 'shop.tres'), 'utf8'),
      /^title = "Shield"$/m,
      'and the read form writes back',
    );

    const titled = (...titles: string[]): Record<string, unknown> => ({
      items: titles.map((title) => ({ _type: 'Item', title })),
    });
    await answered({
      op: 'create',
      resourcePath: 'res://stall.tres',
      resourceType: 'Shop',
      properties: titled('a', 'b', 'c'),
    });
    const rewritten = await answered({
      op: 'modify',
      resourcePath: 'res://stall.tres',
      properties: titled('a', 'B', 'c'),
    });
    const titlesOf = (answer: unknown): unknown[] =>
      asArray(get(answer, 'properties', 'items')).map((item) => get(item, 'title'));
    assert.deepEqual(titlesOf(rewritten), ['a', 'B', 'c'], JSON.stringify(rewritten));
    assert.deepEqual(
      titlesOf(await answered({ op: 'read', resourcePath: 'res://stall.tres' })),
      ['a', 'B', 'c'],
      readFileSync(join(project, 'stall.tres'), 'utf8'),
    );
    writeFileSync(join(project, 'holder.gd'), 'extends Node\n\n@export var items: Array[Item] = []\n');
    writeFileSync(
      join(project, 'stall.tscn'),
      '[gd_scene format=3]\n\n[ext_resource type="Script" path="res://holder.gd" id="1_holder"]\n\n' +
        '[node name="Stall" type="Node"]\nscript = ExtResource("1_holder")\n',
    );
    const onTheStall = async (args: Record<string, unknown>): Promise<unknown> => {
      const response = await server.request(
        'tools/call',
        {
          name: 'scene_node',
          arguments: { projectPath: project, scenePath: 'res://stall.tscn', nodePath: '.', ...args },
        },
        ENGINE_CALL_TIMEOUT_MS,
      );
      const answer = parseTextContent(response);
      assert.ok(answer !== null, `${JSON.stringify(args)}: ${textOf(response) ?? JSON.stringify(response)}`);
      return answer;
    };
    await onTheStall({ op: 'set', properties: titled('a', 'b', 'c') });
    await onTheStall({ op: 'set', properties: titled('a', 'B', 'c') });
    assert.deepEqual(
      titlesOf(await onTheStall({ op: 'get' })),
      ['a', 'B', 'c'],
      readFileSync(join(project, 'stall.tscn'), 'utf8'),
    );

    const third = await answered({
      op: 'modify',
      resourcePath: 'res://stall.tres',
      properties: { 'items/2/title': 'C' },
    });
    assert.deepEqual(get(third, 'properties'), { 'items/2/title': 'C' }, JSON.stringify(third));
    assert.deepEqual(
      titlesOf(await answered({ op: 'read', resourcePath: 'res://stall.tres' })),
      ['a', 'B', 'C'],
      readFileSync(join(project, 'stall.tres'), 'utf8'),
    );
    await onTheStall({ op: 'set', properties: { 'items/0/title': 'A' } });
    assert.deepEqual(
      titlesOf(await onTheStall({ op: 'get' })),
      ['A', 'B', 'c'],
      readFileSync(join(project, 'stall.tscn'), 'utf8'),
    );
    const stallRefusal = async (properties: Record<string, unknown>): Promise<string> =>
      textOf(
        await server.request(
          'tools/call',
          {
            name: 'resource_edit',
            arguments: { projectPath: project, op: 'modify', resourcePath: 'res://stall.tres', properties },
          },
          ENGINE_CALL_TIMEOUT_MS,
        ),
      ) ?? '';
    assert.match(
      await stallRefusal({ 'items/3/title': 'D' }),
      /Shop\.items holds 3 elements, so items\/3\/title names none: an index goes from 0 to 2\. To add an element, give items whole with it at the end\./,
    );
    const pastNext = await stallRefusal({ 'items/5/title': 'D' });
    assert.match(pastNext, /so items\/5\/title names none: an index goes from 0 to 2\./, pastNext);
    assert.doesNotMatch(pastNext, /To add/, 'an index past the next one is not offered as an addition');
    assert.match(
      await stallRefusal({ 'items/first/title': 'D' }),
      /Shop\.items is a list, so the step after it is the index of one of its elements, from 0 to 2, not first\./,
    );
    assert.match(
      await stallRefusal({ 'items:1:title': 'D' }),
      /A property of a resource in it is reached with slashes and the element's index: items\/1\/title\./,
    );
    assert.match(
      await stallRefusal({ 'items/1': 'D' }),
      /items\/1 is an element of Shop\.items, which a path does not replace alone: give items a whole list, or write a property of the element, as items\/1\/<property>\./,
    );
    const cleared = await answered({
      op: 'modify',
      resourcePath: 'res://stall.tres',
      properties: { 'items/1/title': '' },
    });
    assert.deepEqual(get(cleared, 'notStored'), ['items/1/title'], JSON.stringify(cleared));
    const relisted = await answered({
      op: 'modify',
      resourcePath: 'res://stall.tres',
      properties: titled('', 'x'),
    });
    assert.deepEqual(get(relisted, 'notStored'), ['items/0/title'], JSON.stringify(relisted));
    assert.equal(
      readFileSync(join(project, 'stall.tres'), 'utf8').match(/title = /g)?.length,
      1,
      readFileSync(join(project, 'stall.tres'), 'utf8'),
    );
    const intoCounts = await stallRefusal({ 'counts/keys': 2 });
    assert.match(
      intoCounts,
      /Shop\.counts is a dictionary, which a path does not reach into: give counts whole, with every entry it keeps\./,
    );
    assert.doesNotMatch(intoCounts, /nearest/, 'and offers no name as a misspelling');
    assert.match(
      await stallRefusal({ items: [5] }),
      /Shop\.items holds Item, and item 0 of the list given is 5\.(?!\d)/,
      'a whole number given is quoted as it was sent',
    );
    await answered({
      op: 'modify',
      resourcePath: 'res://stall.tres',
      properties: { items: ['res://sword.tres'] },
    });
    assert.match(
      await stallRefusal({ 'items/0/title': 'D' }),
      /Shop\.items\/0 is res:\/\/sword\.tres, a file of its own, so title is written there, with resource_edit modify on res:\/\/sword\.tres\./,
    );
    assert.doesNotMatch(
      readFileSync(join(project, 'sword.tres'), 'utf8'),
      /"D"/,
      'and nothing was written to it',
    );

    const broken = await answered({
      op: 'create_shader',
      resourcePath: 'res://broken.gdshader',
      shaderType: 'canvas_item',
      code: 'shader_type canvas_item;\n\nvoid fragment() {\n\tCOLOR = vec4(1.0, 0.0, 0.0, 1.0)\n}\n',
    });
    assert.deepEqual(
      [get(broken, 'compiles'), get(broken, 'compileErrors')],
      [false, [{ line: 5, message: "Expected a ';'." }]],
      JSON.stringify(broken),
    );
    assert.equal(get(broken, 'engine_messages'), undefined, 'and only there');
    assert.ok(existsSync(join(project, 'broken.gdshader')), 'the shader is written as given');
    const empty = await answered({
      op: 'create_shader',
      resourcePath: 'res://plain.gdshader',
      shaderType: 'spatial',
    });
    assert.deepEqual(
      [get(empty, 'compiles'), get(empty, 'compileErrors')],
      [true, undefined],
      JSON.stringify(empty),
    );
    const reread = await answered({ op: 'read', resourcePath: 'res://broken.gdshader' });
    assert.deepEqual(
      [get(reread, 'resourceType'), get(reread, 'compiles'), get(reread, 'compileErrors')],
      ['Shader', false, [{ line: 5, message: "Expected a ';'." }]],
      JSON.stringify(reread),
    );
    assert.equal(get(reread, 'engine_messages'), undefined, 'and only there');
    const plainRead = await answered({ op: 'read', resourcePath: 'res://plain.gdshader' });
    assert.deepEqual(
      [get(plainRead, 'compiles'), get(plainRead, 'compileErrors')],
      [true, undefined],
      JSON.stringify(plainRead),
    );
  } finally {
    await server.stop();
    sweep(project, runtimeDir);
  }
}
