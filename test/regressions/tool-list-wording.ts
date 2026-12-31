import assert from 'node:assert/strict';
import { serverInstructions } from '../../src/server-instructions.js';
import { skillFiles } from '../../src/skill.js';
import { buildToolDefinitions, toolSpec } from '../../src/tool-definitions.js';
import { renderToolsMarkdown } from '../../src/tool-reference.js';
import { asArray, get, text } from '../support/json.js';
import { listedText } from '../support/regression/scene-trees.js';
import { withStdioServer } from '../support/regression/stdio-server.js';

export function testTheToolTextSaysWhatTheCodeDoes(): void {
  assert.match(listedText('project_settings', 'enabled'), /add_autoload refuses false/);

  const printed = listedText('project_test', 'printed');
  assert.match(printed, /ignoring case/);
  assert.doesNotMatch(printed, /ordinary/, 'printed matches error and warning lines too');

  assert.equal(toolSpec('scene_create')?.operations?.['read'], undefined, 'scene_create has no read op');
  assert.doesNotMatch(listedText('scene_create'), /readBy/);

  const tileSet = toolSpec('resource_edit')?.parameters['sources'];
  const texture = text(get(tileSet, 'items', 'properties', 'texture', 'description'));
  assert.match(texture, /A texture file/, `the source's texture is a texture: ${texture}`);
  assert.doesNotMatch(texture, /\.tres/);

  assert.ok(toolSpec('editor_run')?.operations?.['wait'], 'editor_run has a wait op');
  assert.match(listedText('editor_run'), /is start, then wait\./);

  const silent = listedText('editor_run', 'silent');
  for (const spawning of ['args', 'engineArgs', 'env', 'savesIn', 'godot', 'executable']) {
    assert.ok(silent.includes(spawning), `silent names ${spawning}: ${silent}`);
    assert.ok(toolSpec('editor_run')?.parameters[spawning], `and editor_run takes ${spawning}`);
  }
  assert.match(silent, /cannot reach an executable/, 'an exported build has no debugger to reach');
  assert.match(listedText('debug_objects'), /whose editor_run start answered through gdharness\./);
  assert.match(
    toolSpec('editor_run')?.answer ?? '',
    /start answers through, gdharness for a game this server started/,
  );

  for (const [where, page] of [
    ['the reference', renderToolsMarkdown()],
    ['the skill', skillFiles('0.0.0').get('SKILL.md') ?? ''],
  ] as const) {
    assert.doesNotMatch(page, /domain_verb/, `${where} names no domain_verb`);
    assert.match(
      page,
      /each named for its area\s+and\s+what it works on/,
      `${where} says how tools are named`,
    );
  }
}

export function testTheFirstCallRulesAreInTheToolList(): void {
  const operations = (tool: string): string => {
    const described = listedText(tool);
    return described.slice(described.indexOf('Ops:'));
  };
  assert.match(
    operations('scene_node'),
    /add[^:;]*: a node of class nodeType, or an instance of the scene at instancePath/,
  );
  assert.match(
    operations('runtime_input'),
    /choose[^:]*: take an item out of a menu, by its words in text or its place in index/,
  );
  assert.match(
    operations('runtime_wait'),
    /signal \(needs nodePath and signal, or watch\): wait for the signal and answer with what it carried/,
  );
  assert.match(
    operations('runtime_wait'),
    /until[^:]*: wait for property to read as value, or for the words in says/,
  );
  assert.match(
    listedText('runtime_inspect', 'timeoutMs'),
    /requestId, which runtime_invoke op result collects/,
  );
  assert.match(listedText('scene_animation', 'track'), /add_track: the track to add/);
  const track = toolSpec('scene_animation')?.parameters['track'];
  assert.match(
    text(get(track, 'properties', 'type', 'description')),
    /add_track: property, method, bezier or audio/,
  );
  assert.match(
    listedText('project_export', 'outputPath'),
    /add_preset, set_preset: the path the preset stores/,
  );
  for (const debug of ['debug_objects', 'debug_control']) {
    const listed = `${listedText(debug)} ${JSON.stringify(buildToolDefinitions().find((entry) => entry.name === debug))}`;
    assert.match(listed, /this server started/, `${debug} says which games it reaches`);
  }
}

export function testAnObjectSlotIsEmptiedByTheTextNull(): void {
  const value = listedText('runtime_invoke', 'value');
  assert.match(value, /An object property takes a path to one the game holds, or the text null to empty it/);
}

export function testTheLaunchAndRunWarningsAreInTheToolList(): void {
  const launch = listedText('editor_launch');
  assert.match(launch, /open and close save project\.godot, dropping keys set to their default\./);
  assert.match(launch, /Restarting an editor this server opened quits and relaunches it,/);
  assert.match(launch, /ending this server between them, as a reconnect does, leaves no editor\./);
  assert.match(launch, /rebind: end the connected editor's debug sessions/);
  assert.match(launch, /close and restart save the open scenes\./);
  assert.match(
    listedText('editor_run'),
    /A start ends the run of its project and user:\/\/ folder, and goes beside any other\./,
  );
  const last =
    "The resource godot://guide/tools (the gdharness skill's tool reference) and the site say what each answer field means.";
  assert.ok(serverInstructions().endsWith(` ${last}`), serverInstructions());
}

const SAID_BEFORE_THE_CALL: readonly (readonly [string, string | undefined, RegExp])[] = [
  ['editor_rescan', undefined, /A scan rewrites the class list in \.godot, writes missing \.uid files/],
  [
    'editor_rescan',
    'reloadScript',
    /One with unsaved edits in a script tab is recompiled from the file\. The tab keeps its edits/,
  ],
  ['script_edit', undefined, /ok false after a write leaves the files changed\./],
  [
    'script_edit',
    undefined,
    /create writes a \.uid and puts its class_name in the class list, and an open editor then scans/,
  ],
  ['script_edit', undefined, /A rename's lists past 300 lines go to a file under \.godot\./],
  ['resource_edit', undefined, /A modify drops the lines read lists under notLoaded\./],
  [
    'resource_edit',
    undefined,
    /move with no editor writes \.uid and \.import files, and leaves paths in \.scn and \.res/,
  ],
  ['resource_edit', 'unset', /An editor's next save writes an unset shader parameter back\./],
  ['resource_edit', 'controlType', /A name that is no class is set as a variation\./],
  ['resource_edit', 'item', /with its base_type when it is a variation\./],
  [
    'scene_node',
    undefined,
    /A rename or a reparent rewrites the paths naming the node, here and in the scenes/,
  ],
  ['scene_node', undefined, /A delete rewrites none\./],
  ['scene_node', 'properties', /\{"_type": "Vector2", "x": 1, "y": 2\}/],
  ['scene_node', 'properties', /\{"_type": "Dictionary", "entries": \[\[key, value\]\]\}/],
  ['scene_node', 'properties', /an enum takes its name/],
  ['scene_node', 'properties', /A "metadata\/" key adds metadata, and null takes it off\./],
  ['scene_node', 'properties', /2\^53 or more is \{"_type": "int", "value": "9007199254740993"\}/],
  ['scene_node', 'properties', /"sources\/0\/0:0\/0\/probability" writes inside a built-in resource\./],
  ['scene_animation', undefined, /create[^:]*: a new animation, and its library when the player lacks it/],
  [
    'scene_animation',
    undefined,
    /add_state[^:]*: a state playing an animation, written even when the player lacks it/,
  ],
  [
    'scene_animation',
    undefined,
    /remove_track[^:]*: every matching track, or some of its keys, and a track left with no key goes/,
  ],
  [
    'scene_animation',
    undefined,
    /remove[^:_]*: an animation, clearing the player's autoplay when it named it/,
  ],
  ['scene_animation', 'fromState', /One from Start sets the first state\./],
  ['scene_animation', undefined, /Headless, it refreshes \.godot's cache and starts autoloads\./],
  ['scene_tree', undefined, /Headless, it refreshes \.godot's cache and starts autoloads\./],
  ['project_info', undefined, /Headless, it refreshes \.godot's cache/],
  ['project_dependencies', undefined, /Headless, it refreshes \.godot's cache/],
  ['editor_classes', undefined, /Headless, it refreshes \.godot's cache/],
  ['script_diagnostics', undefined, /Headless, it refreshes \.godot's cache/],
  ['scene_create', undefined, /Headless, it refreshes \.godot's cache/],
  ['scene_node', undefined, /Headless, it refreshes \.godot's cache/],
  ['scene_signal', undefined, /Headless, it refreshes \.godot's cache/],
  ['resource_edit', undefined, /Headless, it refreshes \.godot's cache/],
  ['scene_create', undefined, /create makes any missing folder of the path\./],
  ['scene_signal', undefined, /A missing method is refused with binds or unbinds\./],
  ['scene_signal', undefined, /A write puts back each connection the engine dropped on load/],
  ['project_settings', 'parentBusIndex', /every later bus moves one along\./],
  [
    'project_settings',
    'newBusName',
    /every scene and resource line giving a node the old bus is rewritten\./,
  ],
  ['project_settings', undefined, /remove_audio_bus[^:]*: its senders go on to where it sent/],
  [
    'project_settings',
    'value',
    /Infinity is \{"_type": "float", "value": "inf"\}, and "" writes an empty string\./,
  ],
  ['project_settings', 'enabled', /whether the effect is on, a kept one too\./],
  ['project_export', 'exportFilter', /leave out a file named only in a string or by class_name\./],
  [
    'project_import',
    undefined,
    /reimport and set_options import every file that is behind, not only resourcePath\./,
  ],
  ['project_import', undefined, /An open editor scans the project first\./],
  ['project_import', 'options', /\{"opentype_features": \{"liga": 0\}\}/],
  ['project_test', undefined, /It first updates \.godot's class list and imports what is behind\./],
  [
    'project_test',
    undefined,
    /The run's user:\/\/ is its own and is deleted after, but on macOS it is the player's\./,
  ],
  ['project_test', undefined, /A suite needing a window shows one on Linux and macOS\./],
  ['editor_run', undefined, /start and check first import what changed on disk since its import\./],
  ['editor_run', 'visible', /with --disable-vsync and --max-fps 60\./],
  ['editor_run', 'scene', /Put other scripts on a scene's root\./],
  ['editor_run', 'engineArgs', /--fixed-fps lets a headless game run faster than the clock\./],
  ['editor_run', 'suites', /Needs gdUnit4 and this release's tests addon in the project\./],
  ['editor_launch', undefined, /close and restart save the open scenes\./],
  ['editor_launch', undefined, /close also ends an unconnected editor this server opened\./],
  ['editor_launch', undefined, /Games a visible editor plays open a window\./],
  ['runtime_input', undefined, /A control hidden in a ScrollContainer is scrolled to first\./],
  ['runtime_input', undefined, /After a lone wheel press, every click lands on the control that took it\./],
  [
    'runtime_input',
    'action',
    /A button whose Shortcut holds it is pressed too\. ui_cancel does not close an AcceptDialog\./,
  ],
  ['runtime_input', 'replace', /with text "" empties it/],
  ['runtime_input', 'button', /wheel_down or a button number/],
  [
    'runtime_inspect',
    'property',
    /calls an engine method marked as only reading, with literal arguments, 'get_theme_constant\("separation"\)'/,
  ],
  [
    'runtime_inspect',
    'property',
    /A negative index counts from the end, and a key holding a colon is quoted/,
  ],
  ['runtime_inspect', undefined, /or accessibility_support at Always Active/],
  ['runtime_invoke', 'method', /"get_world_2d\(\):direct_space_state:intersect_point"/],
  [
    'runtime_wait',
    'value',
    /compared at its precision\. An enum takes a name or a number, and an object property the text null\./,
  ],
  ['runtime_wait', 'watch', /used up by the answer\./],
  ['runtime_wait', undefined, /A game held by its debugger answers nothing until it resumes\./],
  ['debug_breakpoint', undefined, /The set is kept in the project until removed\./],
  ['debug_breakpoint', undefined, /The addon turns on network\/debug_adapter\/sync_breakpoints\./],
  ['editor_run', 'stopOnError', /^Stop at the first script error\. Default false\./],
  [
    'debug_breakpoint',
    undefined,
    /remove[^:]*: remove a breakpoint, whoever set it, the editor's gutter included/,
  ],
  ['debug_state', undefined, /evaluate[^:]*: [^;]*the first loading every global class/],
  [
    'runtime_inspect',
    'property',
    /It also calls a game method taking no arguments unless declared -> void, even one that changes the game, and runtime_wait until calls it every frame\./,
  ],
  [
    'editor_run',
    'visible',
    /By default on Windows it goes on a desktop of its own.*On Linux and macOS the window shows either way\./,
  ],
  [
    'editor_run',
    'savesIn',
    /whose path runtime\.userDir answers\. macOS ignores it, so the run writes the player's own saves\./,
  ],
  ['runtime_wait', undefined, /A call sent beside a wait can run during it, noted in ranAlongside\./],
  [
    'scene_animation',
    'track.update',
    /continuous for a whole float, vector, colour or transform property, else discrete, position:x too\./,
  ],
  ['scene_node', 'index', /Default last, or right after the original for a copy under its parent\./],
  [
    'resource_edit',
    undefined,
    /A relative path stays as written in text, tooltip_text, placeholder_text, resource_name, node names, groups, ; comment lines and \.import files\. A GDScript comment stays whole\./,
  ],
  ['script_edit', 'newScriptPath', /The paths naming it are rewritten as resource_edit move rewrites them\./],
  [
    'editor_output',
    undefined,
    /clean is absent when the console was lost, or when a game the editor played left no runtime report \(errorsUnread true\)\./,
  ],
  [
    'scene_node',
    undefined,
    /bake_navigation[^:]*: [^;]*into the scene or the navigation resource's own file, which every scene using it shares/,
  ],
  ['scene_node', undefined, /saving an animation library kept in its own \.tres\./],
  ['scene_node', 'unset', /An editor's next save writes an unset shader parameter back\./],
  [
    'project_settings',
    'newBusName',
    /A script naming it in a string is left as it is and listed under namedInScripts\./,
  ],
  [
    'scene_animation',
    'track.method',
    /A missing method or args that do not fit are written too, with methodFound or argumentsFit false\./,
  ],
  [
    'scene_signal',
    undefined,
    /A connect to a missing method, or one that cannot take the signal's arguments, is written, with methodFound or argumentsFit false\./,
  ],
  [
    'script_edit',
    'modifications.items.exportGroup',
    /or "" for none\. Without it, an export joins the group open below the last variable\./,
  ],
  ['project_export', 'options', /An enum takes the name the dialog shows, or its number\./],
  [
    'editor_capture',
    'inline',
    /Default true, as a JPEG when smaller than the PNG and nothing is transparent\./,
  ],
  [
    'runtime_capture',
    'inline',
    /Default true, as a JPEG when smaller than the PNG and nothing is transparent\./,
  ],
];

export async function testTheHazardsAndWorkingFormsAreInTheToolList(): Promise<void> {
  await withStdioServer(async (_call, request) => {
    const listed = asArray(get((await request('tools/list', {}, 30_000)).result, 'tools'));
    const said = (tool: string, argument: string | undefined): string => {
      const entry = listed.find((one) => get(one, 'name') === tool);
      assert.ok(entry, `${tool} is in tools/list`);
      return argument === undefined
        ? text(get(entry, 'description'))
        : text(
            get(
              entry,
              'inputSchema',
              ...argument.split('.').flatMap((name) => (name === 'items' ? [name] : ['properties', name])),
              'description',
            ),
          );
    };
    for (const [tool, argument, form] of SAID_BEFORE_THE_CALL) {
      assert.match(said(tool, argument), form, `${tool}${argument === undefined ? '' : `.${argument}`}`);
    }
    const exported = text(toolSpec('project_export')?.answer);
    assert.match(exported, /is written to \.godot\/export_credentials\.cfg/);
    assert.match(exported, /the next preset of the platform that becomes runnable/);
    assert.match(exported, /takes a secret the preset held with it/);
  });
}
