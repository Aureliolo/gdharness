extends SceneTree

const CASES: String = "GDHARNESS_GUT_CASES"

var _keep: Array = []
var _drop: Array = []
var _selecting: bool = false
var _running: String = ""
var _script_running: String = ""


func _initialize() -> void:
	_read(OS.get_environment(CASES))
	_running = OS.get_environment(CASES).get_base_dir().path_join("gut-running.txt")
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
		var _began: int = node.connect("start_test", _test_started)
		var _ended: int = node.connect("end_test", _test_ended)


# Emitted before the script's first test, so what is taken out here never runs.
func _script_started(script: Object) -> void:
	var path: String = str(script.get("path"))
	var tests: Array = script.get("tests")
	script.set("tests", tests.filter(func(one: Object) -> bool: return _wanted(path, one)))
	_script_running = str(script.call("get_full_name"))
	_note(_script_running)


func _test_started(test: String) -> void:
	_note("%s:%s" % [_script_running, test])


func _test_ended() -> void:
	_note(_script_running)


# On disk rather than printed, so it is there when the engine is killed mid-test.
func _note(running: String) -> void:
	var file: FileAccess = FileAccess.open(_running, FileAccess.WRITE)
	if file != null:
		var _stored: bool = file.store_string(running)


func _wanted(path: String, one: Object) -> bool:
	var named: String = "%s:%s" % [path, str(one.get("name"))]
	return not _drop.has(named) and (not _selecting or _keep.has(named))
