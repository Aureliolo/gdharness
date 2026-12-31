import assert from 'node:assert/strict';
import { asArray, get } from '../support/json.js';
import { parseTextContent } from '../support/json-rpc.js';
import { withASceneProject } from '../support/regression/scene-projects.js';

const SUB = `[gd_scene format=3]

[node name="Sub" type="Node2D"]

[node name="Inner" type="Node2D" parent="."]
unique_name_in_owner = true
`;

const HOLDER = `extends Node2D

@export var target: Node
@export var others: Array[Node]
@export var route: NodePath
`;

const MAIN = `[gd_scene load_steps=3 format=3]

[ext_resource type="Script" path="res://holder.gd" id="1"]
[ext_resource type="PackedScene" path="res://sub.tscn" id="2"]

[node name="Main" type="Node2D" node_paths=PackedStringArray("target", "others")]
script = ExtResource("1")
target = NodePath("Gone")
others = [NodePath("Sub"), NodePath("Lost")]
route = NodePath("")

[node name="Sub" parent="." instance=ExtResource("2")]

[node name="Found" type="RemoteTransform2D" parent="."]
remote_path = NodePath("../Sub/Inner")

[node name="ByName" type="RemoteTransform2D" parent="."]
remote_path = NodePath("../%Inner")

[node name="Above" type="RemoteTransform2D" parent="."]
remote_path = NodePath("../../Elsewhere")

[node name="Short" type="RemoteTransform2D" parent="."]
remote_path = NodePath("../Sub/Missing")
`;

const DERIVED = `[gd_scene load_steps=2 format=3]

[ext_resource type="PackedScene" path="res://main.tscn" id="1"]

[node name="Main" instance=ExtResource("1")]
`;

export async function testValidationNamesStoredNodePathsThatPointNowhere(): Promise<void> {
  await withASceneProject(
    'stored node path',
    { 'sub.tscn': SUB, 'holder.gd': HOLDER, 'main.tscn': MAIN, 'derived.tscn': DERIVED },
    async ({ call }) => {
      const answer = parseTextContent(await call('project_info', { include: ['validation'] }));
      const lost = asArray(get(answer, 'validation', 'warnings'))
        .filter((warning) => get(warning, 'check') === 'node_paths')
        .map((warning) => ['scene', 'node', 'property', 'path'].map((field) => get(warning, field)));
      assert.deepEqual(
        lost,
        [
          ['res://main.tscn', '.', 'target', 'Gone'],
          ['res://main.tscn', '.', 'others', 'Lost'],
          ['res://main.tscn', 'Short', 'remote_path', '../Sub/Missing'],
        ],
        JSON.stringify(answer),
      );
    },
  );
}
