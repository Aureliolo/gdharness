import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { runImport } from '../../../src/headless.js';
import { get, text } from '../json.js';
import type { JsonRpcMessage } from '../json-rpc.js';
import { parseTextContent, textOf } from '../json-rpc.js';
import { reservePort, ServerProcess } from '../server.js';

export function resolveGodotPath(): string | null {
  const candidate = process.env['GODOT_PATH'];
  return candidate && existsSync(candidate) ? candidate : null;
}

/** What a case of scene writes through a headless engine needs: a project, a call and the files. */
export interface SceneWriteProject {
  call: (name: string, args: Record<string, unknown>) => Promise<JsonRpcMessage>;
  written: (name: string, args: Record<string, unknown>) => Promise<unknown>;
  fileOf: (file: string) => string;
  put: (file: string, content: string | Buffer) => void;
  project: string;
}

/** Runs [run] against a headless server over a project holding [files], or skips without Godot. */
export async function withASceneProject(
  label: string,
  files: Record<string, string>,
  run: (scenes: SceneWriteProject) => Promise<void>,
): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log(`${label} regression skipped (Godot not found)`);
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-scene-write-'));
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-scene-write-rt-'));
  const put = (file: string, content: string | Buffer): void => {
    mkdirSync(dirname(join(project, file)), { recursive: true });
    writeFileSync(join(project, file), content);
  };
  put('project.godot', 'config_version=5\n\n[application]\n\nconfig/name="SceneWrite"\n');
  for (const [file, content] of Object.entries(files)) {
    put(file, content);
  }
  const server = new ServerProcess({
    env: {
      GODOT_PATH: godotPath,
      GDHARNESS_PROJECT: project,
      GDHARNESS_BRIDGE_PORT: String(await reservePort()),
      GDHARNESS_LSP_PORT: String(await reservePort()),
      GDHARNESS_RUNTIME_DIR: runtimeDir,
    },
  });
  const call = async (name: string, args: Record<string, unknown>): Promise<JsonRpcMessage> =>
    await server.request('tools/call', { name, arguments: { projectPath: project, ...args } }, 240_000);
  try {
    const imported = await runImport(godotPath, project);
    assert.ok(imported.ok, `the fixture's first import failed: ${JSON.stringify(imported)}`);
    await server.initialize('scene-write');
    await run({
      call,
      written: async (name, args) => {
        const answer = await call(name, args);
        const payload = parseTextContent(answer);
        assert.match(
          text(get(payload, 'writtenBy')),
          /^a headless engine, since no editor serves this project$/,
          `${name} ${String(args['op'])}: ${textOf(answer) ?? JSON.stringify(answer)}`,
        );
        return payload;
      },
      fileOf: (file) => readFileSync(join(project, file), 'utf8'),
      put,
      project,
    });
  } finally {
    await server.stop();
    rmSync(project, { recursive: true, force: true });
    rmSync(runtimeDir, { recursive: true, force: true });
  }
}

/** What `withAKinProject` hands a fixture. */
interface KinStage {
  readonly project: string;
  /** Every file the project started with. */
  readonly files: Readonly<Record<string, string>>;
  readonly call: (name: string, args: Record<string, unknown>) => Promise<JsonRpcMessage>;
  /** The same call, held to have been written by a headless engine, answered with its payload. */
  readonly written: (name: string, args: Record<string, unknown>) => Promise<unknown>;
  readonly fileOf: (file: string) => string;
}

/**
 * An inherited scene and an instance with editable children, with no editor, through the server and
 * a real engine: the two ways a scene keeps its own values for nodes another scene makes. The base
 * scene's root script is not a tool and tints the root in _init, which a headless engine runs, so
 * no write here may save a modulate. The project every such fixture starts from, with [param files]
 * written over its own, is imported and handed to [param body], and removed after it whatever
 * [param body] did.
 */
export async function withAKinProject(
  godotPath: string,
  files: Readonly<Record<string, string>>,
  body: (stage: KinStage) => Promise<void>,
): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-kin-engine-'));
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-kin-engine-rt-'));
  mkdirSync(join(project, 'parts'));
  const own: Record<string, string> = {
    'project.godot': 'config_version=5\n\n[application]\n\nconfig/name="Kin"\n',
    'crate.gd':
      'extends StaticBody2D\n\n\nfunc _init() -> void:\n\tmodulate = Color(1, 0, 0)\n' +
      '\tvar spare: Node = load("res://parts/bolt.tscn").instantiate()\n\tspare.name = "Spare"\n\tadd_child(spare)\n',
    'heavy.gd': 'class_name HeavyCrate\nextends StaticBody2D\n',
    'panel.gd': 'extends Control\n',
    // Hit's shape and Mark's mesh are built into this file, so a scene instancing it cannot write
    // into them.
    'parts/crate.tscn':
      '[gd_scene format=3 uid="uid://dcratehw2x"]\n\n[ext_resource type="Script" path="res://crate.gd" id="1_crate"]\n' +
      '[ext_resource type="PackedScene" path="res://parts/bolt.tscn" id="2_bolt"]\n\n' +
      '[sub_resource type="CircleShape2D" id="CircleShape2D_hit"]\nradius = 5.0\n\n' +
      '[sub_resource type="StandardMaterial3D" id="StandardMaterial3D_mark"]\nalbedo_color = Color(1, 0, 0, 1)\n\n' +
      '[sub_resource type="BoxMesh" id="BoxMesh_mark"]\nmaterial = SubResource("StandardMaterial3D_mark")\n\n' +
      '[node name="Crate" type="StaticBody2D"]\nscript = ExtResource("1_crate")\n\n' +
      '[node name="Look" type="Sprite2D" parent="."]\n\n' +
      '[node name="Hit" type="CollisionShape2D" parent="."]\nshape = SubResource("CircleShape2D_hit")\n\n' +
      '[node name="Bolt" parent="." instance=ExtResource("2_bolt")]\n\n' +
      '[node name="Mark" type="MeshInstance3D" parent="."]\nmesh = SubResource("BoxMesh_mark")\n',
    // A node with no visible to hide it by, in a scene another inherits.
    'parts/tally.tscn':
      '[gd_scene format=3]\n\n[node name="Tally" type="Node"]\n\n[node name="Count" type="Node" parent="."]\n',
    'parts/tally_kin.tscn':
      '[gd_scene format=3]\n\n[ext_resource type="PackedScene" path="res://parts/tally.tscn" id="1_tally"]\n\n' +
      '[node name="Tally" instance=ExtResource("1_tally")]\n',
    'parts/bolt.tscn':
      '[gd_scene format=3]\n\n[node name="Bolt" type="Node2D"]\n\n[node name="Head" type="Sprite2D" parent="."]\n',
    'gloss.tres': '[gd_resource type="AnimationNodeStateMachine" format=3]\n\n[resource]\n',
    // Peg's Tip has the id Grain has: ids are numbered within a file, so a search by id stops at an
    // instance, whose nodes are numbered in its own file.
    'parts/peg.tscn':
      '[gd_scene format=3]\n\n[node name="Peg" type="Node2D" unique_id=20]\n\n' +
      '[node name="Tip" type="Sprite2D" parent="." unique_id=12]\n',
    'parts/plank.tscn':
      '[gd_scene format=3]\n\n[ext_resource type="PackedScene" path="res://parts/peg.tscn" id="1_peg"]\n\n' +
      '[node name="Plank" type="Node2D" unique_id=11]\n\n' +
      '[node name="Peg" parent="." unique_id=13 instance=ExtResource("1_peg")]\n\n' +
      '[node name="Grain" type="Sprite2D" parent="." unique_id=12]\n',
    'wide_plank.tscn':
      '[gd_scene format=3]\n\n[ext_resource type="PackedScene" path="res://parts/plank.tscn" id="1_plank"]\n\n' +
      '[node name="Plank" instance=ExtResource("1_plank")]\n\n[node name="Grain" parent="." unique_id=12]\nscale = Vector2(2, 2)\n',
    'main.tscn':
      '[gd_scene format=3]\n\n[ext_resource type="PackedScene" path="res://parts/crate.tscn" id="1_crate"]\n\n' +
      '[node name="Main" type="Node2D"]\n\n[node name="Floor" type="Node2D" parent="."]\n\n' +
      '[node name="Crate1" parent="." instance=ExtResource("1_crate")]\n\n' +
      '[node name="Crate2" parent="." instance=ExtResource("1_crate")]\nposition = Vector2(30, 0)\n',
  };
  const laid = { ...own, ...files };
  for (const [path, content] of Object.entries(laid)) {
    writeFileSync(join(project, path), content);
  }
  const server = new ServerProcess({
    env: {
      GODOT_PATH: godotPath,
      GDHARNESS_PROJECT: project,
      GDHARNESS_BRIDGE_PORT: String(await reservePort()),
      GDHARNESS_LSP_PORT: String(await reservePort()),
      GDHARNESS_RUNTIME_DIR: runtimeDir,
    },
  });
  const call = async (name: string, args: Record<string, unknown>): Promise<JsonRpcMessage> =>
    await server.request('tools/call', { name, arguments: { projectPath: project, ...args } }, 240_000);
  const written = async (name: string, args: Record<string, unknown>): Promise<unknown> => {
    const answer = await call(name, args);
    const payload = parseTextContent(answer);
    assert.match(
      text(get(payload, 'writtenBy')),
      /^a headless engine, since no editor serves this project$/,
      `${name} ${String(args['op'])}: ${textOf(answer) ?? JSON.stringify(answer)}`,
    );
    // A reference written with a uid the uid cache does not hold warns on every later load.
    assert.doesNotMatch(JSON.stringify(payload), /invalid UID/, JSON.stringify(payload));
    return payload;
  };
  const fileOf = (file: string): string => readFileSync(join(project, file), 'utf8');
  try {
    const imported = await runImport(godotPath, project);
    assert.ok(imported.ok, `the fixture's first import failed: ${JSON.stringify(imported)}`);
    await server.initialize('kin-engine');
    await body({ project, files: laid, call, written, fileOf });
  } finally {
    await server.stop();
    rmSync(project, { recursive: true, force: true });
    rmSync(runtimeDir, { recursive: true, force: true });
  }
}

// level has a default, so what _init sets it to is put back rather than left out of the save.
export const busyScript =
  'extends Node2D\n\n@export var size: int = 1:\n\tset(value):\n\t\tsize = value\n\t\tscale = Vector2(value, value)\n' +
  '@export var level: int = 1\n\n\nfunc _init() -> void:\n\tmodulate = Color(1, 0, 0)\n\tlevel = 9\n';

/**
 * What a section of a scene file sets, one line each, with resource ids left out since a save may
 * renumber them.
 */
export function setsOf(fileOf: (file: string) => string): (file: string, head: string) => string[] {
  return (file, head) => {
    const whole = fileOf(file);
    const start = whole.indexOf(head);
    assert.ok(start >= 0, `${file} has ${head}:\n${whole}`);
    const next = whole.indexOf('\n[', start + 1);
    return whole
      .slice(start, next === -1 ? undefined : next)
      .split('\n')
      .slice(1)
      .filter((line) => line !== '')
      .map((line) => line.replace(/(Ext|Sub)Resource\("[^"]+"\)/, '$1Resource'));
  };
}
