export const JUDGED_PROJECT = {
  'project.godot': 'config_version=5\n\n[autoload]\n\nGame="*res://game.gd"\n',
  'game.gd': 'extends Node\n',
  'helper.gd': 'class_name Helper\nextends RefCounted\nconst TABLE = preload("res://data/table.tres")\n',
  'data/table.tres':
    '[gd_resource type="Resource" format=3]\n[ext_resource path="res://data/icon.png" type="Texture2D" id="1"]\n',
  'data/icon.png': 'png',
  'reader.gd':
    'extends Node\n\n\nfunc read(path: String) -> String:\n\treturn FileAccess.get_file_as_string(path)\n',
  'tests/a_test.gd': 'extends GdUnitTestSuite\n\nfunc test_a() -> void:\n\tHelper.new()\n',
  'tests/b_test.gd':
    'extends GdUnitTestSuite\n\nconst READER = preload("res://reader.gd")\n\nfunc test_b() -> void:\n\tpass\n',
};
