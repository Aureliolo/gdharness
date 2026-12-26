@tool
extends Node

const GdhResourceReads = preload("../resource_reads.gd")
const GdhShaderCheck = preload("../shader_check.gd")
const GdhHeadlessCheck = preload("../headless_check.gd")
const GdhPropertyPaths = preload("../property_paths.gd")
const GdhPropertyValues = preload("../property_values.gd")
const GdhRead = preload("../reading.gd")
const GdhSame = preload("../same_values.gd")
const GdhDiskPaths = preload("../disk_paths.gd")
const GdhEditorFiles = preload("../editor_files.gd")
const GdhScriptClasses = preload("../script_classes.gd")
const GdhSceneUids = preload("../scene_uids.gd")
const GdhSerialisation = preload("../serialisation.gd")
const GdhUnset = preload("../unset_values.gd")
const SHADER_EMPTY: String = """shader_type %s;

void %s() {
}
"""
const SHADER_ENTRY: Dictionary[String, String] = {
	"canvas_item": "fragment",
	"spatial": "fragment",
	"particles": "process",
	"sky": "sky",
	"fog": "fog",
}

var _editor_plugin: EditorPlugin = null
var property_values: GdhPropertyValues = GdhPropertyValues.new()
var _values: GdhSerialisation = GdhSerialisation.new()


func set_editor_plugin(plugin: EditorPlugin) -> void:
	_editor_plugin = plugin


func ensure_res_path(path: String) -> String:
	if path.begins_with("res://"):
		return path
	if path.begins_with("/"):
		var project_abs: String = ProjectSettings.globalize_path("res://")
		if path.begins_with(project_abs):
			var rel: String = path.substr(project_abs.length())
			return "res://" + rel
	return "res://" + path


func note_written(path: String) -> void:
	if ResourceLoader.has_cached(path):
		var _replaced: Resource = ResourceLoader.load(path, "", ResourceLoader.CACHE_MODE_REPLACE)
	if _editor_plugin:
		GdhEditorFiles.scan_later()


func _taken(path: String, op: String, remedy: String = "Change it with op=modify") -> String:
	if not FileAccess.file_exists(path):
		return ""
	return (
		(
			"%s already exists, and %s would replace everything in it. %s, or create the new one "
			+ "under another path."
		)
		% [path, op, remedy]
	)


func _parse_properties_dict(raw: Variant) -> Dictionary:
	if typeof(raw) == TYPE_DICTIONARY:
		return raw
	if typeof(raw) == TYPE_STRING and raw != "":
		var text: String = raw
		var parsed: Variant = GdhRead.json_or_null(text)
		if parsed is Dictionary:
			var data: Dictionary = parsed
			return data
	return {}


func _save_checked(
	resource: Resource,
	path: String,
	asked: Dictionary,
	previous: Variant,
	answer: Dictionary,
	unset: Array[String] = [],
) -> String:
	var names: Array = asked.keys()
	var carried: Dictionary = GdhHeadlessCheck.embedded_in(
		GdhHeadlessCheck.stored(resource).values(), {}
	)
	var saving: Error = GdhSceneUids.save_keeping_uid(resource, path)
	if saving != OK:
		return "Failed to save %s: %s" % [path, error_string(saving)]
	var unkept: String = unkept_headless(
		resource, path, names + property_values.moved_by_engine.keys(), previous, carried
	)
	if not unkept.is_empty():
		return "Nothing was written: " + unkept + GdhHeadlessCheck.put_back(path, previous)
	var loaded: Resource = ResourceLoader.load(path, "", ResourceLoader.CACHE_MODE_IGNORE)
	var saved: Dictionary = (
		GdhHeadlessCheck.main_entries(FileAccess.get_file_as_string(path))
		if path.ends_with(".tres")
		else {}
	)
	var loads_as: Dictionary = {}
	var lost: String = ""
	if loaded == null:
		lost = "%s did not load back after it was saved." % path
	else:
		for key: Variant in names:
			var property: String = str(key)
			var read: Variant = property_values.read_at(loaded, property)
			var given: Variant = property_values.read_at(resource, property)
			if GdhSame.same(read, given):
				continue
			if resource.get_script() != null and _file_gives(resource, saved, property, given):
				loads_as[property] = _values.serialize_value(read)
				continue
			lost = (
				(
					"%s.%s would load from the file as %s: it is not a property the file keeps, "
					+ "so nothing was changed."
				)
				% [path, property, property_values.shown(read)]
			)
			break
	if not lost.is_empty():
		return lost + GdhHeadlessCheck.put_back(path, previous)
	note_written(path)
	_note_loads_as(answer, resource, path, loads_as)
	if path.ends_with(".tres"):
		var inside: Array = names.filter(func(key: Variant) -> bool: return not unset.has(str(key)))
		for key: Variant in asked:
			_given_inside(str(key), asked[key], inside)
		_note_not_stored(answer, resource, inside, FileAccess.get_file_as_string(path))
	return ""


static func _given_inside(prefix: String, value: Variant, into: Array) -> void:
	if value is Dictionary:
		var fields: Dictionary = value
		for key: Variant in fields:
			if str(key).begins_with("_"):
				continue
			var path: String = prefix + "/" + str(key)
			into.append(path)
			_given_inside(path, fields[key], into)
	elif value is Array:
		var elements: Array = value
		for at: int in elements.size():
			_given_inside("%s/%d" % [prefix, at], elements[at], into)


static func _file_gives(
	resource: Resource, entries: Dictionary, property: String, value: Variant
) -> bool:
	if not entries.has(property):
		return GdhSame.same(value, GdhHeadlessCheck.default_of(resource, property))
	if "Resource(" in str(entries[property]):
		return false
	return GdhSame.same(str_to_var(str(entries[property])), value)


static func _note_loads_as(
	answer: Dictionary, resource: Resource, path: String, loads_as: Dictionary
) -> void:
	if loads_as.is_empty():
		return
	answer["loadsAs"] = loads_as
	var names: String = ", ".join(loads_as.keys())
	var pronoun: String = "it" if loads_as.size() == 1 else "them"
	if GdhHeadlessCheck.untooled(resource.get_script()):
		answer["loadsAsNote"] = (
			(
				"The file gives %s the value asked for, which the editor shows. %s's script is not "
				+ "a tool, so in the game it runs as the file loads and changes %s to what loadsAs "
				+ "gives."
			)
			% [names, path, pronoun]
		)
	else:
		answer["loadsAsNote"] = (
			(
				"The file gives %s the value asked for. %s's script runs as the file loads, in the "
				+ "editor and in the game, and changes %s to what loadsAs gives."
			)
			% [names, path, pronoun]
		)


static func _note_not_stored(
	answer: Dictionary, resource: Resource, names: Array, text: String
) -> void:
	var all: Dictionary = GdhHeadlessCheck.sections(text)
	var left: Array[String] = []
	for key: Variant in names:
		var property: String = str(key)
		var spot: Array = GdhPropertyPaths.holder_of(resource, property, resource.resource_path)
		var holder: Object = spot[0]
		var leaf: String = spot[1]
		var section: Dictionary = all.get("resource", {})
		if holder != resource:
			var built_in: Resource = holder as Resource
			if built_in == null or not all.has("sub:" + built_in.resource_scene_unique_id):
				continue
			section = all["sub:" + built_in.resource_scene_unique_id]
		if not GdhHeadlessCheck.stored(holder).has(leaf):
			continue
		if not GdhHeadlessCheck.entries_of(section).has(leaf):
			left.append(property)
	if left.is_empty():
		return
	answer["notStored"] = left
	var verb: String = "holds" if left.size() == 1 else "hold"
	var pronoun: String = "it" if left.size() == 1 else "them"
	answer["notStoredNote"] = (
		"%s now %s the default, so the file does not store %s." % [", ".join(left), verb, pronoun]
	)


func unkept_headless(
	resource: Resource, path: String, names: Array, previous: Variant, carried: Dictionary
) -> String:
	if Engine.is_editor_hint():
		return ""
	var script: Script = resource.get_script()
	var scripted: bool = script != null and not script.is_tool()
	if not path.ends_with(".tres"):
		if scripted or GdhHeadlessCheck.holds_scripted_embedded(resource, {}):
			return (
				(
					(
						"%s is a binary resource with a script that is not a tool, and what that "
						+ "script changed when a headless engine loaded it cannot be told apart "
						+ "from the file here. "
					)
					% path
				)
				+ GdhHeadlessCheck.REMEDY
			)
		return ""
	var before: String = ""
	if previous is PackedByteArray:
		var bytes: PackedByteArray = previous
		before = bytes.get_string_from_utf8()
	var asked: Dictionary = { "script": true }
	var reached: Dictionary = {}
	for key: Variant in names:
		var property: String = str(key)
		asked[property] = true
		asked[property.get_slice(":", 0)] = true
		GdhHeadlessCheck.spare(reached, GdhHeadlessCheck.reached(resource, property))
	var just_saved: GdhHeadlessCheck.GdhSaved = GdhHeadlessCheck.GdhSaved.new(
		path, before, func() -> Error: return GdhSceneUids.save_keeping_uid(resource, path)
	)
	return GdhHeadlessCheck.settle_saved(
		just_saved,
		GdhHeadlessCheck.stored(resource).values(),
		resource if scripted else null,
		asked,
		reached,
		carried
	)


static func _class_refusal(resource_type: String) -> String:
	if not ClassDB.class_exists(resource_type):
		return (
			"%s is neither an engine class nor a class_name in the project's class list."
			% resource_type
		)
	if (
		not ClassDB.is_parent_class(resource_type, "Resource")
		or not ClassDB.can_instantiate(resource_type)
	):
		return "%s is not a resource class that can be created." % resource_type
	return ""


func _attach_script(resource: Resource, resource_type: String, script_path: String) -> String:
	if script_path == "":
		return ""
	var script_file: String = ensure_res_path(script_path)
	var found: Variant = GdhScriptClasses.script_at(script_file)
	if found is String:
		return str(found)
	var script: Script = found
	var uncompiled: String = GdhScriptClasses.uncompiled(script, script_file)
	if not uncompiled.is_empty():
		return uncompiled
	var base: String = str(script.get_instance_base_type())
	if not ClassDB.is_parent_class(resource_type, base):
		return "%s extends %s, so it cannot be on a %s." % [script_file, base, resource_type]
	resource.set_script(script)
	return ""


static func _extension_refusal(
	resource: Resource, resource_type: String, res_path: String
) -> String:
	var extensions: PackedStringArray = ResourceSaver.get_recognized_extensions(resource)
	if extensions.has(res_path.get_extension().to_lower()):
		return ""
	return (
		"The engine saves %s as %s, not .%s. Give resourcePath one of those."
		% [
			GdhRead.with_article(resource_type),
			", ".join(Array(extensions).map(func(one: String) -> String: return "." + one)),
			res_path.get_extension(),
		]
	)


func create_resource(args: Dictionary) -> Dictionary:
	var res_path: String = ensure_res_path(str(args.get("resourcePath", "")))
	var resource_type: String = str(args.get("resourceType", "Resource"))
	if res_path == "res://":
		return { "ok": false, "error": "resourcePath is required" }
	var taken: String = _taken(res_path, "resource_edit op=create")
	if not taken.is_empty():
		return { "ok": false, "error": taken }

	var script_path: String = str(args.get("script", ""))
	var made: Dictionary = GdhScriptClasses.made_as(
		resource_type,
		"" if script_path == "" else ensure_res_path(script_path),
		"Resource",
		"resourceType"
	)
	if made.has("error"):
		return { "ok": false, "error": made["error"] }
	resource_type = str(made["type"])
	script_path = str(made["script"])
	var unmade: String = _class_refusal(resource_type)
	if not unmade.is_empty():
		return { "ok": false, "error": unmade }
	var resource: Resource = ClassDB.instantiate(resource_type)

	var unscripted: String = _attach_script(resource, resource_type, script_path)
	if not unscripted.is_empty():
		return { "ok": false, "error": unscripted }

	var properties: Dictionary = _parse_properties_dict(args.get("properties", {}))
	var refused: String = property_values.write_all(resource, properties)
	if not refused.is_empty():
		return {
			"ok": false, "error": GdhHeadlessCheck.setter_ran(
				resource,
				property_values.unheld,
				refused,
			),
		}

	var misnamed: String = _extension_refusal(resource, resource_type, res_path)
	if not misnamed.is_empty():
		return { "ok": false, "error": misnamed }
	var folder: String = GdhDiskPaths.make_folder_for(res_path)
	if not folder.is_empty():
		return { "ok": false, "error": folder }
	var answer: Dictionary = { "ok": true, "resourcePath": res_path, "resourceType": resource_type }
	var scripted: Variant = resource.get_script()
	if scripted is Script:
		var attached: Script = scripted
		answer["script"] = attached.resource_path
		if not attached.get_global_name().is_empty():
			answer["scriptClass"] = str(attached.get_global_name())
	property_values.note_write(answer)
	var failed: String = _save_checked(resource, res_path, properties, null, answer)
	if not failed.is_empty():
		return { "ok": false, "error": failed }
	_note_put_back(answer, resource, res_path)
	if not properties.is_empty():
		answer["properties"] = _held(resource, properties.keys())
	return answer


func modify_resource(args: Dictionary) -> Dictionary:
	var res_path: String = ensure_res_path(str(args.get("resourcePath", "")))
	if res_path == "res://":
		return { "ok": false, "error": "resourcePath is required" }
	if not FileAccess.file_exists(res_path):
		return { "ok": false, "error": "No resource at %s. op=create makes one there." % res_path }
	# The editor's copy of an imported file is rebuilt from the source on every import, and a save
	# to it fails.
	if FileAccess.file_exists(res_path + ".import"):
		return {
			"ok": false,
			"error":
			(
				(
					"%s is imported, so what it holds comes from its source file and its import "
					+ "options. Change those with project_import op=set_options."
				)
				% res_path
			),
		}

	var resource: Resource = ResourceLoader.load(res_path, "", ResourceLoader.CACHE_MODE_IGNORE)
	if resource == null:
		return { "ok": false, "error": "%s did not load as a resource." % res_path }
	if resource is PackedScene:
		return {
			"ok": false,
			"error":
			(
				(
					"%s is a scene: scene_node set changes one node's properties, the root's at "
					+ "nodePath \".\"."
				)
				% res_path
			),
		}

	var properties: Dictionary = _parse_properties_dict(args.get("properties", ""))
	var unsetting: Array[String] = GdhUnset.asked(args)
	if properties.is_empty() and unsetting.is_empty():
		return { "ok": false, "error": "modify takes properties, unset or both." }
	var refused: String = property_values.write_all(resource, properties)
	if refused.is_empty():
		refused = _holding_itself(resource, res_path, properties.keys())
	else:
		refused = GdhHeadlessCheck.setter_ran(resource, property_values.unheld, refused)
	if refused.is_empty():
		refused = _unset_on(resource, res_path, unsetting, properties)
	if not refused.is_empty():
		return { "ok": false, "error": refused }
	var answer: Dictionary = { "ok": true, "resourcePath": res_path }
	property_values.note_write(answer)
	var previous: PackedByteArray = FileAccess.get_file_as_bytes(res_path)
	var checked: Dictionary = properties.duplicate()
	for path: String in unsetting:
		checked[path] = null
	var failed: String = _save_checked(resource, res_path, checked, previous, answer, unsetting)
	if not failed.is_empty():
		return { "ok": false, "error": failed }
	_note_put_back(answer, resource, res_path)
	var also: Array[Dictionary] = _also_saved(
		resource, res_path, checked.keys(), previous, answer
	)
	if not also.is_empty():
		answer["alsoSaved"] = also
	var kept: Array = properties.keys().filter(
		func(key: Variant) -> bool: return not property_values.metadata_removed.has(str(key))
	)
	answer["properties"] = _held(resource, kept)
	if not unsetting.is_empty():
		answer["unset"] = _held(resource, unsetting)
	return answer


func _unset_on(
	resource: Resource, path: String, paths: Array[String], given: Dictionary
) -> String:
	var places: Array[Array] = []
	for asked: String in paths:
		var place: Array = GdhUnset.place_of(resource, asked, given)
		if place[0] == null:
			return str(place[1])
		var holder: Resource = place[0]
		var leaf: String = place[1]
		if not GdhUnset.resource_stores(path, holder, resource, leaf):
			var lines: Array = GdhUnset.resource_lines(path, holder, resource)
			return GdhUnset.not_stored(asked, leaf, path, lines)
		places.append([holder, leaf, GdhUnset.resource_default(holder, leaf)])
	for place: Array in places:
		var held_by: Object = place[0]
		GdhUnset.take_back(held_by, str(place[1]), place[2])
	return ""


func _also_saved(
	resource: Resource, path: String, names: Array, previous: Variant, answer: Dictionary
) -> Array[Dictionary]:
	var noted: Array[Dictionary] = []
	if not previous is PackedByteArray or not path.ends_with(".tres"):
		return noted
	var bytes: PackedByteArray = previous
	var asked: Dictionary = {}
	var changed: Dictionary = answer.get("alsoChanged", {})
	var told: Array = names + property_values.moved_by_engine.keys() + changed.keys()
	for key: Variant in told:
		asked[str(key)] = true
		asked[str(key).get_slice(":", 0)] = true
	var after: String = FileAccess.get_file_as_string(path)
	for change: Array in GdhHeadlessCheck.main_changes(bytes.get_string_from_utf8(), after, asked):
		var property: String = str(change[0])
		var was: Variant = change[2] if change[1] else null
		if GdhHeadlessCheck.reads_the_same(
			was,
			change[3],
			GdhHeadlessCheck.default_of(resource, property),
		):
			continue
		var entry: Dictionary = { "property": property }
		if change[1]:
			entry["was"] = change[2]
		if change[3] != null:
			entry["saved"] = change[3]
		noted.append(entry)
	return noted


func _note_put_back(answer: Dictionary, resource: Resource, path: String) -> void:
	var noted: Dictionary = answer.get("alsoChanged", {})
	var restored: Array = []
	for key: Variant in noted:
		var now: Variant = _values.serialize_value(property_values.read_at(resource, str(key)))
		var entry: Dictionary = noted[key]
		if JSON.stringify(now) != JSON.stringify(entry.get("now")):
			restored.append(key)
	GdhHeadlessCheck.move_script_set(answer, restored, path)


func _holding_itself(resource: Resource, path: String, names: Array) -> String:
	for key: Variant in names:
		var property: String = str(key)
		for held: Resource in GdhHeadlessCheck.resources_in(
			property_values.read_at(resource, property)
		):
			if held == resource or held.resource_path == path:
				return (
					(
						"%s.%s would hold %s itself, and a resource cannot hold the file it is "
						+ "saved as: Godot saves the reference as null. Nothing was written."
					)
					% [GdhPropertyPaths.class_called(resource), property, path]
				)
	return ""


func _held(resource: Resource, asked: Array) -> Dictionary:
	var held: Dictionary = {}
	for key: Variant in asked:
		held[str(key)] = _values.serialize_value(property_values.read_at(resource, str(key)))
	return held


func read_resource(args: Dictionary) -> Dictionary:
	var res_path: String = ensure_res_path(str(args.get("resourcePath", "")))
	if res_path == "res://":
		return { "ok": false, "error": "resourcePath is required" }
	var inner: String = str(args.get("subResource", ""))
	if not inner.is_empty():
		res_path += "::" + inner
	return GdhResourceReads.resource(res_path, GdhRead.as_bool(args.get("includeDefaults", false)))


func create_shader(args: Dictionary) -> Dictionary:
	var shader_path: String = ensure_res_path(str(args.get("resourcePath", "")))
	var shader_type: String = str(args.get("shaderType", "canvas_item"))
	if shader_path == "res://":
		return { "ok": false, "error": "resourcePath is required" }
	var taken: String = _taken(shader_path, "resource_edit op=create_shader", "Edit its text")
	if not taken.is_empty():
		return { "ok": false, "error": taken }

	var code: String = str(args.get("code", ""))
	if code == "":
		code = SHADER_EMPTY % [shader_type, SHADER_ENTRY.get(shader_type, "fragment")]

	var folder: String = GdhDiskPaths.make_folder_for(shader_path)
	if not folder.is_empty():
		return { "ok": false, "error": folder }
	var file: FileAccess = FileAccess.open(shader_path, FileAccess.WRITE)
	if file == null:
		return {
			"ok": false,
			"error":
			(
				"Could not open %s for writing: %s"
				% [shader_path, error_string(FileAccess.get_open_error())]
			),
		}
	var stored: bool = file.store_string(code)
	file.close()
	if not stored:
		return { "ok": false, "error": "Failed to write the shader file " + shader_path }

	note_written(shader_path)
	var answer: Dictionary = { "ok": true, "shaderPath": shader_path, "shaderType": shader_type }
	var errors: Array[Dictionary] = GdhShaderCheck.shader_errors(shader_path)
	answer["compiles"] = errors.is_empty()
	if not errors.is_empty():
		answer["compileErrors"] = errors
	return answer
