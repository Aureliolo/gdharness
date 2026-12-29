import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, parse } from 'node:path';
import { spawnSyncHidden } from '../../src/spawn.js';
import { asArray, get } from '../support/json.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { type ToolCall, withStdioServer } from '../support/regression/stdio-server.js';
import { sweep } from '../support/sweep.js';

const ENGINE_CALL_MS = 180_000;

function scratch(): string {
  return mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-files-'));
}

function put(root: string, files: Record<string, string>): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
}

async function answered(call: ToolCall, tool: string, args: Record<string, unknown>): Promise<unknown> {
  const said = await call(tool, args, ENGINE_CALL_MS);
  assert.ok(said.startsWith('{'), said);
  return JSON.parse(said);
}

export async function testProjectsAndFilesAreFoundAndTextReplacedWithNoEngine(): Promise<void> {
  const root = scratch();
  const project = join(root, 'games', 'one');
  put(root, {
    'games/one/project.godot': 'config_version=5\n\n[application]\n\nconfig/name="One"\n',
    'games/one/data/level.json': '{ "boss": "Ogre" }\r\n',
    'games/one/notes.md': 'ogre, Ogre and $1\n',
  });
  try {
    await withStdioServer(async (call) => {
      const found = await answered(call, 'project_info', { projectPath: root, findProjects: true });
      assert.deepEqual(asArray(get(found, 'projects')), [{ path: project, name: 'One', mainScene: null }]);
      const drive = await call('project_info', { projectPath: parse(root).root, findProjects: true });
      assert.match(drive, /is a whole drive: give a folder below it/);

      const listed = await answered(call, 'project_search', { projectPath: project, path: 'res://data' });
      assert.deepEqual(get(listed, 'files'), ['res://data/level.json']);
      assert.match(await call('project_search', { projectPath: project }), /give path, such as "res:\/\/"/);

      const replace = {
        op: 'replace',
        projectPath: project,
        resourcePath: 'res://',
        query: 'Ogre',
        replacement: '$& Troll',
        fileTypes: ['json', 'md'],
      };
      const preview = await answered(call, 'resource_edit', replace);
      assert.equal(get(preview, 'summary', 'replacements'), 3, JSON.stringify(preview));
      assert.equal(readFileSync(join(project, 'notes.md'), 'utf8'), 'ogre, Ogre and $1\n');
      await answered(call, 'resource_edit', { ...replace, caseSensitive: true, write: true });
      assert.equal(readFileSync(join(project, 'notes.md'), 'utf8'), 'ogre, $& Troll and $1\n');
      assert.equal(readFileSync(join(project, 'data/level.json'), 'utf8'), '{ "boss": "$& Troll" }\r\n');

      const writing = { op: 'write_text', projectPath: project, resourcePath: 'res://data/new/a.json' };
      await answered(call, 'resource_edit', { ...writing, content: '{}' });
      const again = await call('resource_edit', { ...writing, content: '[]' });
      assert.match(again, /already exists, so nothing was written/);
      assert.equal(readFileSync(join(project, 'data/new/a.json'), 'utf8'), '{}');
      const scripted = await call('resource_edit', { ...writing, resourcePath: 'res://a.gd', content: '' });
      assert.match(scripted, /script_edit create writes a script/);
    });
  } finally {
    sweep(root);
  }
}

export async function testANewProjectsFilesAreCopiedDeletedAndItsAutoloadsReordered(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('project files regression skipped (Godot not found)');
    return;
  }
  const root = scratch();
  const project = join(root, 'game');
  try {
    await withStdioServer(
      async (call) => {
        await answered(call, 'project_settings', {
          op: 'create_project',
          projectPath: project,
          name: 'Game',
        });
        assert.match(
          await call('project_settings', { op: 'create_project', projectPath: project }),
          /already holds a project\.godot/,
        );
        put(project, {
          'first.gd': 'extends Node\n',
          'second.gd': 'extends Node\n',
          'enemy/enemy.gd': 'class_name Enemy\nextends Node\n',
          'enemy/enemy.tscn':
            '[gd_scene load_steps=2 format=3 uid="uid://bakwpqk2m5uvn"]\n\n[ext_resource type="Script" path="res://enemy/enemy.gd" id="1"]\n\n[node name="Enemy" type="Node"]\nscript = ExtResource("1")\n',
          'main.tscn':
            '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="PackedScene" uid="uid://bakwpqk2m5uvn" path="res://enemy/enemy.tscn" id="1"]\n\n[node name="Main" type="Node"]\n\n[node name="Enemy" parent="." instance=ExtResource("1")]\n',
        });
        const autoload = { op: 'add_autoload', projectPath: project };
        await answered(call, 'project_settings', { ...autoload, name: 'First', path: 'res://first.gd' });
        const ordered = await answered(call, 'project_settings', {
          ...autoload,
          name: 'Second',
          path: 'res://second.gd',
          index: 0,
        });
        assert.deepEqual(get(ordered, 'autoloads'), ['Second', 'First']);
        const again = await answered(call, 'project_settings', {
          ...autoload,
          name: 'First',
          path: 'res://first.gd',
          index: 0,
        });
        assert.deepEqual(get(again, 'autoloads'), ['First', 'Second']);

        const file = { op: 'copy', projectPath: project, resourcePath: 'res://enemy', newPath: 'res://boss' };
        const copied = await answered(call, 'resource_edit', file);
        assert.equal(get(copied, 'ok'), true, JSON.stringify(copied));
        assert.deepEqual(get(copied, 'classNamesDropped'), [
          { file: 'res://boss/enemy.gd', className: 'Enemy' },
        ]);
        const scene = readFileSync(join(project, 'boss/enemy.tscn'), 'utf8');
        assert.ok(scene.includes('path="res://boss/enemy.gd"'), scene);
        assert.ok(!scene.includes('uid://bakwpqk2m5uvn'), scene);

        const deleting = { op: 'delete', projectPath: project, resourcePath: 'res://enemy/enemy.tscn' };
        const refused = await call('resource_edit', deleting, ENGINE_CALL_MS);
        assert.match(refused, /still referred to by 1 file: res:\/\/main\.tscn line 3/);
        assert.ok(existsSync(join(project, 'enemy/enemy.tscn')));
        const forced = await answered(call, 'resource_edit', { ...deleting, force: true });
        assert.equal(get(forced, 'leftReferring', 0, 'file'), 'res://main.tscn');
        assert.ok(!existsSync(join(project, 'enemy/enemy.tscn')));

        put(project, {
          'probe.gd':
            'extends SceneTree\n\n\nfunc _init() -> void:\n\tvar boss: PackedScene = load("res://boss/enemy.tscn")\n\tprint("LOADED ", boss.instantiate().get_script().resource_path)\n\tquit(0)\n',
        });
        const run = spawnSyncHidden(godotPath, ['--headless', '--path', project, '-s', 'res://probe.gd'], {
          encoding: 'utf8',
          timeout: ENGINE_CALL_MS,
        });
        assert.match(`${run.stdout}${run.stderr}`, /LOADED res:\/\/boss\/enemy\.gd/);
      },
      { GODOT_PATH: godotPath },
    );
  } finally {
    sweep(root);
  }
}
