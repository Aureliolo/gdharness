extends SceneTree

const CASES: String = "GDHARNESS_GUT_CASES"

var _keep: Array = []
var _drop: Array = []
var _selecting: bool = false


func _initialize() -> void:
	_read(OS.get_environment(CASES))
	var _connected: int = node_added.connect(_added)
	# The tree is not inside itself until its first frame, and GUT asks it for get_tree().
	_start.call_deferred()


func _start() -> void:
	# gut_cmdln.gd loads this first, so that GUT's static state is set up.
	var _loader: Resource = load("res://addons/gut/gut_loader.gd")
	var script: GDScript = load("res://addons/gut/cli/gut_cli.gd")
	@warning_ignore("unsafe_method_access", "unsafe_cast")
	var cli: Node = script.new() as Node
	root.add_child(cli)
	var _ran: Variant = cli.call("main")


func _read(path: String) -> void:
	if path.is_empty():
		return
	var read: Variant = JSON.parse_string(FileAccess.get_file_as_string(path))
	if not read is Dictionary:
		return
	var cases: Dictionary = read
	_selecting = cases.get("keep") != null
	if _selecting:
		_keep = cases["keep"]
	_drop = cases.get("drop", [])


func _added(node: Node) -> void:
	if node.has_signal("start_script"):
		var _connected: int = node.connect("start_script", _script_started)


# Emitted before the script's first test, so what is taken out here never runs.
func _script_started(script: Object) -> void:
	var path: String = str(script.get("path"))
	var tests: Array = script.get("tests")
	script.set("tests", tests.filter(func(one: Object) -> bool: return _wanted(path, one)))


func _wanted(path: String, one: Object) -> bool:
	var named: String = "%s:%s" % [path, str(one.get("name"))]
	return not _drop.has(named) and (not _selecting or _keep.has(named))
