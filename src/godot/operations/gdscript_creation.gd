extends RefCounted

const GdhFileWalk = preload("file_walk.gd")
const GdhRead = preload("reading.gd")
const GdhLog = preload("logger.gd")
const GdhPatterns = preload("patterns.gd")
const GdhWatchedLoad = preload("watched_load.gd")
const TEMPLATE_BASES: Dictionary = {
	"singleton": "Node", "state_machine": "Node", "component": "Node", "resource": "Resource",
}

var _log: GdhLog


func _init(p_log: GdhLog) -> void:
	_log = p_log


func create_gdscript(params: Dictionary) -> Dictionary:
	var script_path: String = str(params.get("script_path", ""))
	var cls_name_param: String = str(params.get("class_name", ""))
	var content: String = str(params.get("content", ""))
	var template: String = str(params.get("template", ""))
	var extends_class: String = str(params.get("extends", ""))
	if extends_class.is_empty():
		extends_class = str(TEMPLATE_BASES.get(template, "Node"))

	_log.info("Creating GDScript: " + script_path)

	var conflict: String = _content_conflict(params, content)
	if not conflict.is_empty():
		return _log.failure(conflict)

	var full_script_path: String = script_path
	if not full_script_path.begins_with("res://"):
		full_script_path = "res://" + full_script_path

	if not full_script_path.ends_with(".gd"):
		return _log.failure(not_gdscript(full_script_path, "makes"))

	if FileAccess.file_exists(full_script_path):
		return _log.failure(
			(
				"Script file already exists: "
				+ full_script_path
				+ ". script_edit modify adds declarations to it. To change an existing line, edit "
				+ "the file's text."
			)
		)

	if content.is_empty():
		var header: String = _header_refusal(cls_name_param, extends_class)
		if header.is_empty() and not template.is_empty():
			header = _template_refusal(template, extends_class, full_script_path)
		if not header.is_empty():
			return _log.failure(header + " Nothing was written.")

	var directory_refusal: String = _make_directory(full_script_path.get_base_dir())
	if not directory_refusal.is_empty():
		return _log.failure(directory_refusal)

	var script_content: String = content
	if content.is_empty():
		if not cls_name_param.is_empty():
			script_content += "class_name " + cls_name_param + "\n"
		script_content += "extends " + extends_class + "\n"
		if not template.is_empty():
			script_content += _script_template(template)

	var file: FileAccess = FileAccess.open(full_script_path, FileAccess.WRITE)
	if not file:
		return _log.failure("Failed to create script file: " + full_script_path)

	var stored: bool = file.store_string(script_content)
	file.close()
	if not stored:
		return _log.failure("Failed to write to script file: " + full_script_path)
	# A headless engine writes no .uid until the project is imported, so the sidecar is written here
	# as the editor does.
	var uid: String = _uid_beside(full_script_path)
	return _created_answer(script_path, full_script_path, template, script_content, uid)


static func _content_conflict(params: Dictionary, content: String) -> String:
	if content.is_empty():
		return ""
	var alongside: Array[String] = []
	for name: String in ["class_name", "extends", "template"]:
		if not str(params.get(name, "")).is_empty():
			alongside.append(name)
	if alongside.is_empty():
		return ""
	return (
		"content is the whole file, so "
		+ " and ".join(alongside)
		+ " cannot be given with it: write "
		+ ("them" if alongside.size() > 1 else "it")
		+ " into content instead"
	)


func _make_directory(script_dir: String) -> String:
	var dir: DirAccess = DirAccess.open("res://")
	if script_dir != "res://" and not dir.dir_exists(script_dir.substr(6)):
		_log.debug("Creating directory: " + script_dir)
		var error: Error = dir.make_dir_recursive(script_dir.substr(6))
		if error != OK:
			return "Failed to create directory: " + script_dir + ", error: " + str(error)
	return ""


static func _created_answer(
	script_path: String,
	full_script_path: String,
	template: String,
	script_content: String,
	uid: String
) -> Dictionary:
	var load_of: GdhWatchedLoad = GdhWatchedLoad.new(full_script_path)
	var written: Script = load_of.loaded
	var parses: bool = load_of.parses
	var answer: Dictionary = {
		"success": true,
		"script_path": script_path,
		"full_path": full_script_path,
		"absolute_path": ProjectSettings.globalize_path(full_script_path),
		"template_used": template if not template.is_empty() else "none",
		"parses": parses,
		"uid": null,
	}
	if not uid.is_empty():
		answer["uid"] = uid
	if not load_of.others.is_empty():
		answer["dependencies_with_errors"] = load_of.others
	if parses:
		answer["extends"] = _base_named(written)
		var declared: String = str(written.get_global_name())
		answer["class_name"] = null
		if not declared.is_empty():
			answer["class_name"] = declared
	else:
		answer.merge(_header_written(script_content))
	return answer


static func _uid_beside(path: String) -> String:
	var sidecar: String = path + ".uid"
	if FileAccess.file_exists(sidecar):
		return FileAccess.get_file_as_string(sidecar).strip_edges()
	var text: String = ResourceUID.id_to_text(ResourceUID.create_id_for_path(path))
	var file: FileAccess = FileAccess.open(sidecar, FileAccess.WRITE)
	if file == null:
		return ""
	var stored: bool = file.store_string(text + "\n")
	file.close()
	return text if stored else ""


static func not_gdscript(path: String, doing: String) -> String:
	var refusal: String = "%s is not a .gd file, and script_edit %s GDScript only." % [path, doing]
	if path.get_extension() != "gdshader":
		return refusal
	if doing == "makes":
		return refusal + " resource_edit create_shader makes a shader, with its source as code."
	return refusal + " A shader's text is edited as a file."


static func _header_written(text: String) -> Dictionary:
	var header: Dictionary = { "extends": "RefCounted", "class_name": null }
	for line: String in text.split("\n"):
		if line.begins_with(" ") or line.begins_with("\t"):
			continue
		var bare: String = GdhPatterns.without_annotations(GdhPatterns.without_comment(line))
		var found: RegExMatch = GdhPatterns.declared_class(bare)
		if found != null:
			header["class_name"] = found.get_string(1)
			if not found.get_string(2).is_empty():
				header["extends"] = found.get_string(2)
		elif bare.begins_with("extends "):
			header["extends"] = bare.substr(8).strip_edges()
	return header


static func _header_refusal(named: String, base: String) -> String:
	var declared: Dictionary = declared_classes()
	if not named.is_empty():
		if ClassDB.class_exists(named):
			return (
				(
					"class_name %s is the name of an engine class, which a script cannot take. "
					+ "Give it another class_name, or leave className out."
				)
				% named
			)
		if declared.has(named):
			return (
				(
					"class_name %s is taken: %s declares it, and a second script of that name does "
					+ "not compile. Give this one another class_name, or script_edit rename the "
					+ "first."
				)
				% [named, declared[named]]
			)
	if base.begins_with('"') or base.begins_with("'") or "." in base:
		return ""
	if ClassDB.class_exists(base) or declared.has(base):
		return ""
	var said: String = (
		"extends names %s, which is neither an engine class nor a class_name this project declares"
		% base
	)
	var close: PackedStringArray = GdhRead.nearest(base, PackedStringArray(declared.keys()))
	if close.is_empty():
		close = GdhRead.nearest(base, ClassDB.get_class_list())
	if close.is_empty():
		return said + "."
	return said + ". The nearest %s." % GdhRead.are_named(close)


static func _template_refusal(template: String, base: String, script_path: String) -> String:
	var wanted: String = str(TEMPLATE_BASES.get(template, ""))
	var native: String = _engine_class_of(base, script_path)
	if wanted.is_empty() or native.is_empty():
		return ""
	if native == wanted or ClassDB.is_parent_class(native, wanted):
		return ""
	var named: String = base if native == base else "%s, a %s," % [base, native]
	return (
		(
			"The %s template is written for a %s, and extends %s is not one. Give extends a %s "
			+ "class, or leave it out for %s."
		)
		% [template, wanted, named, wanted, wanted]
	)


static func _engine_class_of(base: String, script_path: String) -> String:
	if ClassDB.class_exists(base):
		return base
	var path: String = ""
	if base.begins_with('"') or base.begins_with("'"):
		path = base.substr(1, base.length() - 2)
		if not path.begins_with("res://") and not path.begins_with("uid://"):
			path = script_path.get_base_dir().path_join(path)
	else:
		path = str(declared_classes().get(base, ""))
	if path.is_empty() or not ResourceLoader.exists(path):
		return ""
	var script: Script = ResourceLoader.load(path, "Script") as Script
	return "" if script == null else str(script.get_instance_base_type())


static func declared_classes() -> Dictionary:
	var declared: Dictionary = {}
	for entry: Dictionary in ProjectSettings.get_global_class_list():
		var path: String = str(entry.get("path", ""))
		if FileAccess.file_exists(path):
			declared[str(entry.get("class", ""))] = path
	for path: String in GdhFileWalk.new().find_files("res://", ".gd"):
		var source: String = FileAccess.get_file_as_string(path)
		if not source.contains("class_name"):
			continue
		for line: String in source.split("\n"):
			if not line.contains("class_name"):
				continue
			var found: RegExMatch = GdhPatterns.declared_class(
				GdhPatterns.without_annotations(line)
			)
			if found != null and not declared.has(found.get_string(1)):
				declared[found.get_string(1)] = path
	return declared


static func _base_named(script: Script) -> String:
	var base: Script = script.get_base_script()
	if base == null:
		return str(script.get_instance_base_type())
	var named: String = str(base.get_global_name())
	return named if not named.is_empty() else base.resource_path


func _script_template(template_name: String) -> String:
	match template_name:
		"singleton":
			return """## One instance for the whole game, made at start as an autoload.


func _ready() -> void:
\tpass
"""
		"state_machine":
			# The made script's first line, which is under the limit in the file it is written to.
			# gdstyle:ignore=format/max-line-length
			return """## A finite state machine: one state at a time, entered and left through change_state.

signal state_changed(old_state: String, new_state: String)

var current_state: String = ""
## State objects by name. A state may define enter(), exit(), process(delta) and
## physics_process(delta). Whichever it has are called.
var states: Dictionary = {}


func _ready() -> void:
\t_setup_states()
\tif states.size() > 0:
\t\tchange_state(str(states.keys()[0]))


func _setup_states() -> void:
\t# Override this to add states
\t# Example: states["idle"] = IdleState.new()
\tpass


func _process(delta: float) -> void:
\t_call_state(current_state, "process", [delta])


func _physics_process(delta: float) -> void:
\t_call_state(current_state, "physics_process", [delta])


func change_state(new_state: String) -> void:
\tif not states.has(new_state):
\t\tpush_error("State not found: " + new_state)
\t\treturn

\tvar old_state: String = current_state
\t_call_state(old_state, "exit", [])
\tcurrent_state = new_state
\t_call_state(current_state, "enter", [])
\tstate_changed.emit(old_state, new_state)


## Calls a method on the named state when it has one; a state without it is left alone.
func _call_state(state_name: String, method: String, args: Array) -> void:
\tif state_name.is_empty() or not states.has(state_name):
\t\treturn
\tvar state: Object = states[state_name]
\tif state != null and state.has_method(method):
\t\tstate.callv(method, args)
"""
		"component":
			# gdstyle:ignore=format/max-line-length
			return """## A component: a child node that adds one behaviour to its parent, switched off with disable().

@export var enabled: bool = true


func _ready() -> void:
\tif not enabled:
\t\tset_process(false)
\t\tset_physics_process(false)


func _process(_delta: float) -> void:
\tif not enabled:
\t\treturn
\t# Component logic here
\tpass


func enable() -> void:
\tenabled = true
\tset_process(true)
\tset_physics_process(true)


func disable() -> void:
\tenabled = false
\tset_process(false)
\tset_physics_process(false)
"""
		"resource":
			return """## Data kept in a .tres file that the game loads.

@export var id: String = ""
@export var display_name: String = ""
@export var description: String = ""


func _init(p_id: String = "", p_name: String = "", p_desc: String = "") -> void:
\tid = p_id
\tdisplay_name = p_name
\tdescription = p_desc
"""
		_:
			return ""
