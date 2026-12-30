import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { asArray, get } from '../support/json.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { type ToolCall, withStdioServer } from '../support/regression/stdio-server.js';
import { sweep } from '../support/sweep.js';

const ENGINE_CALL_MS = 180_000;
const MAIN = `[gd_scene format=3 uid="uid://bmain000000001"]

[ext_resource type="Script" path="res://old/player.gd" id="1"]
[ext_resource type="Script" uid="uid://bshield0000001" path="res://old/shield.gd" id="2"]

[node name="Main" type="Node"]
script = ExtResource("1")

[node name="Btn" type="Button" parent="."]

[node name="Shield" type="Node" parent="."]
script = ExtResource("2")

[node name="Sfx" type="AudioStreamPlayer" parent="."]
bus = &"Sfxx"

[connection signal="pressed" from="Btn" to="." method="_on_btn_pressed"]
`;

const PROJECT = {
  'project.godot':
    'config_version=5\n\n[application]\n\nconfig/name="Reports"\nrun/main_scene="res://main.tscn"\n',
  'main.tscn': MAIN,
  'moved/player.gd':
    'extends Node\n\nconst Helper = preload("res://old/helper.gd")\n\n\nfunc _on_btn_pressed() -> void:\n\tpass\n\n\nfunc _on_nothing() -> void:\n\tpass\n',
  'moved/armour.gd': 'extends Node\n',
  'moved/armour.gd.uid': 'uid://bshield0000001\n',
  'lib/helper.gd': 'extends RefCounted\n',
  'a/thing.gd': 'extends Node\n',
  'b/thing.gd': 'extends Node\n',
  'uses.gd': 'extends Node\n\nconst Thing = preload("res://gone/thing.gd")\n',
  'dead.tres': '[gd_resource type="Resource" format=3]\n\n[resource]\nmetadata/kept = 3\n',
};

async function answered(call: ToolCall, tool: string, args: Record<string, unknown>): Promise<unknown> {
  const said = await call(tool, args, ENGINE_CALL_MS);
  assert.ok(said.startsWith('{'), said);
  return JSON.parse(said);
}

const column = (answer: unknown, list: string, key: string): unknown[] =>
  asArray(get(answer, list)).map((entry) => get(entry, key));

export async function testMovedFilesAreRepairedOnlyWhereProvenAndTheRestOfTheProjectIsReported(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('project reports regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-reports-'));
  for (const [path, content] of Object.entries(PROJECT)) {
    mkdirSync(dirname(join(project, path)), { recursive: true });
    writeFileSync(join(project, path), content);
  }
  const text = (path: string): string => readFileSync(join(project, path), 'utf8');
  try {
    await withStdioServer(
      async (call) => {
        const write = { op: 'repair', projectPath: project, write: true };
        const stamp = { op: 'refresh_uids', projectPath: project, resources: true };
        assert.match(await call('resource_edit', write, ENGINE_CALL_MS), /res:\/\/moved\/player\.gd is in/);
        assert.match(await call('project_import', stamp, ENGINE_CALL_MS), /res:\/\/dead\.tres is in/);
        assert.equal(text('main.tscn'), MAIN);
        assert.equal(text('dead.tres'), PROJECT['dead.tres']);
      },
      { GODOT_PATH: godotPath, GDHARNESS_PROTECT: 'moved,dead.tres' },
    );
    await withStdioServer(
      async (call) => {
        const repair = { op: 'repair', projectPath: project };
        const preview = await answered(call, 'resource_edit', repair);
        assert.deepEqual(column(preview, 'repairs', 'from'), [
          'res://old/helper.gd',
          'res://old/player.gd',
          'res://old/shield.gd',
        ]);
        assert.deepEqual(column(preview, 'repairs', 'proof'), ['name', 'name', 'uid']);
        assert.deepEqual(column(preview, 'unrepaired', 'candidates'), [
          ['res://a/thing.gd', 'res://b/thing.gd'],
        ]);
        assert.equal(text('main.tscn'), MAIN);

        await answered(call, 'resource_edit', { ...repair, write: true });
        assert.match(text('main.tscn'), /path="res:\/\/moved\/player\.gd"/);
        assert.match(text('main.tscn'), /path="res:\/\/moved\/armour\.gd"/);
        assert.match(text('moved/player.gd'), /preload\("res:\/\/lib\/helper\.gd"\)/);
        assert.match(text('uses.gd'), /res:\/\/gone\/thing\.gd/);

        const unused = await answered(call, 'project_dependencies', { op: 'unused', projectPath: project });
        assert.deepEqual(column(unused, 'unused', 'file'), [
          'res://a/thing.gd',
          'res://b/thing.gd',
          'res://dead.tres',
          'res://uses.gd',
        ]);

        const map = await answered(call, 'project_dependencies', { op: 'map', projectPath: project });
        assert.deepEqual(column(map, 'signals', 'to'), ['res://moved/player.gd']);
        assert.deepEqual(column(map, 'uses', 'script'), ['res://moved/player.gd', 'res://uses.gd']);

        const health = await answered(call, 'project_info', {
          projectPath: project,
          include: ['validation'],
        });
        const warned = asArray(get(health, 'validation', 'warnings'));
        const said = warned.map((one) => String(get(one, 'message'))).join('\n');
        assert.match(said, /declares _on_nothing, which no scene connects/);
        assert.doesNotMatch(said, /_on_btn_pressed/);
        assert.match(said, /No audio bus is named Sfxx/);

        const stamped = await answered(call, 'project_import', {
          op: 'refresh_uids',
          projectPath: project,
          resources: true,
        });
        assert.deepEqual(get(stamped, 'resourcesStamped'), ['res://dead.tres']);
        assert.match(text('dead.tres'), /^\[gd_resource [^\n]*uid="uid:\/\/\w+"\]\n\n\[resource\]\n/);
        assert.match(text('dead.tres'), /metadata\/kept = 3/);
      },
      { GODOT_PATH: godotPath },
    );
  } finally {
    sweep(project);
  }
}
