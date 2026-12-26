import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runImport } from '../../src/headless.js';
import { asArray, asNumber, get, text } from '../support/json.js';
import { parseTextContent } from '../support/json-rpc.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { reservePort, ServerProcess } from '../support/server.js';

export async function testAMovedNodeNamesTheScriptLinesReadingIt(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('script lines regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-script-lines-'));
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-script-lines-rt-'));
  const hud = [
    'extends CanvasLayer',
    '',
    'const Day: int = 7',
    '',
    '@onready var gold: Label = $Bar/Gold',
    '@onready var day: Label = get_node("Bar/Day")',
    'var note: String = "costs $Bar/Gold"',
    '# $Bar/Gold in a comment',
    'var week: int = 30 % Day',
    '',
    '',
    'func _ready() -> void:',
    '\tprint($"Bar/Gold".text)',
    '\tprint(self.get_node_or_null(^"Bar/Gold"))',
    '\tprint(other().get_node("Bar/Gold"))',
    '',
    '',
    'func other() -> Node:',
    '\treturn self',
    '',
    '',
    'func today() -> Label:',
    '\treturn %Day',
    '',
    '',
    'func shown() -> String:',
    '\treturn "%s" % $Bar/Gold.text',
    '',
  ];
  const mainScript = [
    'extends "res://base.gd"',
    '',
    '@onready var status: Label = $Status',
    '@onready var gold: Label = $Hud/Bar/Gold',
    '@onready var sign_label: Label = $Sign',
    '',
  ];
  const files: Record<string, string> = {
    'project.godot': 'config_version=5\n\n[application]\n\nconfig/name="Script lines"\n',
    'hud.gd': hud.join('\n'),
    'main.gd': mainScript.join('\n'),
    'base.gd': 'extends Node\n\n\nfunc toast() -> Node:\n\treturn $Toast\n',
    'hud.tscn':
      '[gd_scene format=3]\n\n[ext_resource type="Script" path="res://hud.gd" id="1_hud"]\n\n' +
      // The engine's get_path_to gives a root's unique path only from a node it owns.
      '[node name="Hud" type="CanvasLayer"]\nscript = ExtResource("1_hud")\nmetadata/day = NodePath("%Day")\n\n' +
      '[node name="Bar" type="HBoxContainer" parent="."]\n\n' +
      '[node name="Gold" type="Label" parent="Bar"]\n\n' +
      '[node name="Day" type="Label" parent="Bar"]\nunique_name_in_owner = true\n',
    'main.tscn':
      '[gd_scene format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1_main"]\n' +
      '[ext_resource type="PackedScene" path="res://hud.tscn" id="2_hud"]\n\n' +
      '[node name="Main" type="Node"]\nscript = ExtResource("1_main")\n\n' +
      '[node name="Status" type="Label" parent="."]\n\n[node name="Toast" type="Label" parent="."]\n\n' +
      '[node name="Sign" type="Label" parent="."]\n\n[node name="Overlay" type="Control" parent="."]\n\n' +
      '[node name="Hud" parent="." instance=ExtResource("2_hud")]\n',
  };
  for (const [path, content] of Object.entries(files)) {
    writeFileSync(join(project, path), content);
  }
  const at = (script: string[], fragment: string): number => {
    const index = script.findIndex((line) => line.includes(fragment));
    assert.ok(index >= 0, fragment);
    return index + 1;
  };
  const server = new ServerProcess({
    env: {
      GODOT_PATH: godotPath,
      GDHARNESS_PROJECT: project,
      GDHARNESS_BRIDGE_PORT: String(await reservePort()),
      GDHARNESS_LSP_PORT: String(await reservePort()),
      GDHARNESS_RUNTIME_DIR: runtimeDir,
    },
  });
  const call = async (args: Record<string, unknown>): Promise<unknown> => {
    const result = await server.request(
      'tools/call',
      { name: 'scene_node', arguments: { projectPath: project, ...args } },
      240_000,
    );
    const parsed = parseTextContent(result);
    assert.ok(parsed !== null, `scene_node ${String(args['op'])} answered: ${JSON.stringify(result)}`);
    return parsed;
  };
  const named = (answer: unknown): string[] =>
    asArray(get(answer, 'scriptsNaming') ?? [])
      .map((entry) => {
        const to = get(entry, 'to');
        return (
          `${text(get(entry, 'scenePath')).replace('res://', '')} ${text(get(entry, 'nodePath'))} ` +
          `${text(get(entry, 'script')).replace('res://', '')}:${asNumber(get(entry, 'line'))} ` +
          `${text(get(entry, 'from'))}${to === undefined ? '' : ` -> ${text(to)}`}`
        );
      })
      .toSorted((a, b) => a.localeCompare(b, 'en', { numeric: true }));
  try {
    const imported = await runImport(godotPath, project);
    assert.ok(imported.ok, `the fixture's first import failed: ${JSON.stringify(imported)}`);
    await server.initialize('script-lines');

    const coins = await call({
      op: 'set',
      scenePath: 'hud.tscn',
      nodePath: 'Bar/Gold',
      properties: { name: 'Coins' },
    });
    assert.deepEqual(
      named(coins),
      [
        `hud.tscn . hud.gd:${at(hud, '= $Bar/Gold')} Bar/Gold -> Bar/Coins`,
        `hud.tscn . hud.gd:${at(hud, '$"Bar/Gold"')} Bar/Gold -> Bar/Coins`,
        `hud.tscn . hud.gd:${at(hud, 'self.get_node_or_null')} Bar/Gold -> Bar/Coins`,
        `hud.tscn . hud.gd:${at(hud, '% $Bar/Gold')} Bar/Gold -> Bar/Coins`,
        `main.tscn . main.gd:${at(mainScript, '$Hud/Bar/Gold')} Hud/Bar/Gold -> Hud/Bar/Coins`,
      ],
      JSON.stringify(coins),
    );
    assert.equal(
      readFileSync(join(project, 'hud.gd'), 'utf8'),
      files['hud.gd'],
      'the script is left as it was',
    );

    const date = await call({
      op: 'set',
      scenePath: 'hud.tscn',
      nodePath: 'Bar/Day',
      properties: { name: 'Date' },
    });
    assert.deepEqual(
      named(date),
      [
        `hud.tscn . hud.gd:${at(hud, 'get_node("Bar/Day")')} Bar/Day -> Bar/Date`,
        `hud.tscn . hud.gd:${at(hud, 'return %Day')} %Day -> %Date`,
      ],
      JSON.stringify(date),
    );
    assert.deepEqual(
      asArray(get(date, 'retargeted')).map(
        (entry) => `${text(get(entry, 'from'))} -> ${text(get(entry, 'to'))}`,
      ),
      ['%Day -> %Date'],
      JSON.stringify(date),
    );
    assert.ok(
      readFileSync(join(project, 'hud.tscn'), 'utf8').includes('metadata/day = NodePath("%Date")'),
      readFileSync(join(project, 'hud.tscn'), 'utf8'),
    );

    const goldLabel = await call({
      op: 'set',
      scenePath: 'main.tscn',
      nodePath: 'Status',
      properties: { name: 'GoldLabel' },
    });
    assert.deepEqual(
      named(goldLabel),
      [`main.tscn . main.gd:${at(mainScript, '$Status')} Status -> GoldLabel`],
      JSON.stringify(goldLabel),
    );

    const toast = await call({
      op: 'reparent',
      scenePath: 'main.tscn',
      nodePath: 'Toast',
      newParentPath: 'Overlay',
    });
    assert.deepEqual(named(toast), ['main.tscn . base.gd:5 Toast -> Overlay/Toast'], JSON.stringify(toast));

    const sign = await call({ op: 'delete', scenePath: 'main.tscn', nodePath: 'Sign' });
    assert.deepEqual(
      named(sign),
      [`main.tscn . main.gd:${at(mainScript, '$Sign')} Sign`],
      JSON.stringify(sign),
    );
    assert.equal(readFileSync(join(project, 'main.gd'), 'utf8'), files['main.gd'], 'and so is this one');
  } finally {
    await server.stop();
    rmSync(project, { recursive: true, force: true });
    rmSync(runtimeDir, { recursive: true, force: true });
  }
}
