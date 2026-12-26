import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { get, text } from '../json.js';
import type { JsonRpcMessage } from '../json-rpc.js';
import { parseTextContent, textOf } from '../json-rpc.js';
import { reservePort, ServerProcess } from '../server.js';

interface AnimationStage {
  readonly server: ServerProcess;
  readonly project: string;
  readonly call: (args: Record<string, unknown>) => Promise<JsonRpcMessage>;
  readonly written: (args: Record<string, unknown>) => Promise<unknown>;
  readonly fileOf: (file: string) => string;
}

export async function withAnAnimationProject(
  godotPath: string,
  files: Readonly<Record<string, string>>,
  body: (stage: AnimationStage) => Promise<void>,
): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-animation-engine-'));
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-animation-engine-rt-'));
  const player = (library: string) =>
    `[gd_scene format=3]\n\n[ext_resource type="AnimationLibrary" path="res://${library}" id="1_library"]\n` +
    '[ext_resource type="Script" path="res://root.gd" id="2_root"]\n\n' +
    '[sub_resource type="AnimationNodeStateMachine" id="StateMachine_1"]\n\n' +
    '[sub_resource type="Shader" id="Glow"]\ncode = "shader_type canvas_item;\nuniform float flash = 0.0;\n"\n\n' +
    '[sub_resource type="ShaderMaterial" id="Lit"]\nshader = SubResource("Glow")\n\n' +
    '[node name="Root" type="Node2D"]\nscript = ExtResource("2_root")\n\n' +
    '[node name="Body" type="Sprite2D" parent="."]\nmaterial = SubResource("Lit")\n\n' +
    '[node name="Player" type="AnimationPlayer" parent="."]\nlibraries = {\n&"moves": ExtResource("1_library")\n}\n\n' +
    '[node name="Tree" type="AnimationTree" parent="."]\ntree_root = SubResource("StateMachine_1")\n' +
    'anim_player = NodePath("../Player")\n\n[node name="Bare" type="AnimationTree" parent="."]\n';
  const own: Record<string, string> = {
    'project.godot': 'config_version=5\n\n[application]\n\nconfig/name="Animation"\n',
    'root.gd':
      'extends Node2D\n\n\nfunc _init() -> void:\n\tposition = Vector2(9, 9)\n\n\n' +
      'func cheer(word: String, times: int = 1) -> void:\n\tprint(word.repeat(times))\n\n\n' +
      'func hold(node: Node) -> void:\n\tprint(node)\n\n\nfunc lean(by: float) -> void:\n\tprint(by)\n',
    'library.tres':
      '[gd_resource type="AnimationLibrary" format=3]\n\n[sub_resource type="Animation" id="Animation_idle"]\n' +
      'resource_name = "idle"\n\n[resource]\n_data = {\n&"idle": SubResource("Animation_idle")\n}\n',
    'moves.tscn': player('library.tres'),
    'stretched.gd': 'extends Animation\n\n\nfunc _init() -> void:\n\tlength = 3.0\n',
    'stretched.tres':
      '[gd_resource type="AnimationLibrary" format=3]\n\n[ext_resource type="Script" path="res://stretched.gd" id="1_stretched"]\n\n' +
      '[sub_resource type="Animation" id="Animation_long"]\nscript = ExtResource("1_stretched")\nresource_name = "long"\n\n' +
      '[resource]\n_data = {\n&"long": SubResource("Animation_long")\n}\n',
    'stretched.tscn': `${player('stretched.tres')}\n[node name="Root" type="Node" parent="."]\n`,
    'lone.tscn': '[gd_scene format=3]\n\n[node name="Lone" type="Node2D"]\n',
    'treed.tscn':
      '[gd_scene format=3]\n\n[ext_resource type="AnimationLibrary" path="res://library.tres" id="1_library"]\n\n' +
      '[sub_resource type="AnimationNodeAnimation" id="Plays_idle"]\nanimation = &"moves/idle"\n\n' +
      '[sub_resource type="AnimationNodeAnimation" id="Plays_gone"]\nanimation = &"moves/gone"\n\n' +
      '[sub_resource type="AnimationNodeStateMachine" id="StateMachine_1"]\n' +
      'states/Idle/node = SubResource("Plays_idle")\nstates/Idle/position = Vector2(300, 100)\n' +
      'states/Gone/node = SubResource("Plays_gone")\nstates/Gone/position = Vector2(500, 100)\n\n' +
      '[node name="Root" type="Node2D"]\n\n[node name="Body" type="Node2D" parent="."]\n\n' +
      '[node name="Player" type="AnimationPlayer" parent="Body"]\nlibraries = {\n&"moves": ExtResource("1_library")\n}\n\n' +
      '[node name="Rig" type="Node2D" parent="."]\n\n[node name="Tree" type="AnimationTree" parent="Rig"]\n' +
      'tree_root = SubResource("StateMachine_1")\nanim_player = NodePath("../../Body/Player")\n',
    'machine.gd':
      'extends Node2D\n\nvar _frames: int = 0\n\n\nfunc _process(_delta: float) -> void:\n\t_frames += 1\n' +
      '\tvar tree: AnimationTree = $Tree\n' +
      '\tvar playback: AnimationNodeStateMachinePlayback = tree.get("parameters/playback")\n' +
      '\tif _frames == 4:\n\t\tpush_warning("in %s" % playback.get_current_node())\n' +
      '\t\ttree.set("parameters/conditions/jumped", true)\n' +
      '\telif _frames == 8:\n\t\tpush_warning("then in %s" % playback.get_current_node())\n',
    'machine.tscn':
      '[gd_scene format=3]\n\n[ext_resource type="AnimationLibrary" path="res://library.tres" id="1_library"]\n' +
      '[ext_resource type="Script" path="res://machine.gd" id="2_machine"]\n\n' +
      '[sub_resource type="AnimationNodeStateMachine" id="StateMachine_1"]\n\n' +
      '[node name="Root" type="Node2D"]\nscript = ExtResource("2_machine")\n\n' +
      '[node name="Player" type="AnimationPlayer" parent="."]\nlibraries = {\n&"moves": ExtResource("1_library")\n}\n\n' +
      '[node name="Tree" type="AnimationTree" parent="."]\ntree_root = SubResource("StateMachine_1")\n' +
      'anim_player = NodePath("../Player")\n',
    'held.tscn':
      '[gd_scene format=3]\n\n[sub_resource type="AnimationNodeAnimation" id="Plays_gone"]\nanimation = &"gone"\n\n' +
      '[sub_resource type="AnimationNodeStateMachine" id="StateMachine_1"]\n' +
      'states/Gone/node = SubResource("Plays_gone")\nstates/Gone/position = Vector2(300, 100)\n\n' +
      '[node name="Player" type="AnimationPlayer"]\n\n[node name="Tree" type="AnimationTree" parent="."]\n' +
      'tree_root = SubResource("StateMachine_1")\nanim_player = NodePath("..")\n',
    'astray.tscn':
      '[gd_scene format=3]\n\n[sub_resource type="AnimationNodeAnimation" id="Plays_idle"]\nanimation = &"idle"\n\n' +
      '[sub_resource type="AnimationNodeStateMachine" id="StateMachine_1"]\n' +
      'states/Lost/node = SubResource("Plays_idle")\nstates/Lost/position = Vector2(300, 100)\n\n' +
      '[node name="Root" type="Node2D"]\n\n[node name="Body" type="Node2D" parent="."]\n\n' +
      '[node name="Astray" type="AnimationTree" parent="."]\ntree_root = SubResource("StateMachine_1")\n' +
      'anim_player = NodePath("../Missing")\n\n' +
      '[node name="Aside" type="AnimationTree" parent="."]\ntree_root = SubResource("StateMachine_1")\n' +
      'anim_player = NodePath("../Body")\n',
    'warned.gd': 'extends Node2D\n',
    'warned.tscn':
      '[gd_scene format=3]\n\n[ext_resource type="Script" uid="uid://kwuaqmq5q26f" path="res://warned.gd" id="1_warned"]\n\n' +
      '[node name="Warned" type="Node2D"]\nscript = ExtResource("1_warned")\n',
  };
  for (const [path, content] of Object.entries({ ...own, ...files })) {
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
  const call = async (args: Record<string, unknown>): Promise<JsonRpcMessage> =>
    await server.request(
      'tools/call',
      { name: 'scene_animation', arguments: { projectPath: project, scenePath: 'moves.tscn', ...args } },
      240_000,
    );
  const written = async (args: Record<string, unknown>): Promise<unknown> => {
    const answer = await call(args);
    const payload = parseTextContent(answer);
    assert.match(
      text(get(payload, 'writtenBy')),
      /^a headless engine, since no editor serves this project$/,
      `${String(args['op'])}: ${textOf(answer) ?? JSON.stringify(answer)}`,
    );
    return payload;
  };
  const fileOf = (file: string): string => readFileSync(join(project, file), 'utf8');
  try {
    await server.initialize('animation-engine');
    await body({ server, project, call, written, fileOf });
  } finally {
    await server.stop();
    rmSync(project, { recursive: true, force: true });
    rmSync(runtimeDir, { recursive: true, force: true });
  }
}
