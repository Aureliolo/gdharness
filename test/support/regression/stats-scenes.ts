export const statsReference = '[ext_resource type="Script" path="res://stats.gd" id="1_stats"]\n\n';

export const statsScript =
  'class_name Stats\nextends Resource\n\n@export var max_hp: int = 10:\n\tset(value):\n\t\tmax_hp = value\n\t\thp = value\n' +
  '@export var hp: int = 10\n@export var tags: PackedStringArray = PackedStringArray()\n' +
  '@export var spot: Vector2 = Vector2.ZERO\n\n\n' +
  'func _init() -> void:\n\tresource_name = "made by _init"\n';

export const holderScene =
  `[gd_scene format=3]\n\n${statsReference}[ext_resource type="Script" path="res://keeps.gd" id="2_keeps"]\n\n` +
  '[sub_resource type="Resource" id="Resource_stats"]\nscript = ExtResource("1_stats")\nmax_hp = 20\n\n' +
  '[node name="Holder" type="Node"]\nscript = ExtResource("2_keeps")\nstats = SubResource("Resource_stats")\n\n' +
  '[node name="Other" type="Node2D" parent="."]\n';
