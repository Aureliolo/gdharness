extends RefCounted

# The editor refreshes .godot/global_script_class_cache.cfg only on a filesystem scan, not always
# (godotengine/godot#42786), and the engine reads it headless too, so it is rebuilt from the
# scripts.

const GdhPatterns = preload("patterns.gd")
const GdhRead = preload("reading.gd")
const GdhFileWalk = preload("file_walk.gd")
const GdhLog = preload("logger.gd")
const CACHE_PATH: String = "res://.godot/global_script_class_cache.cfg"

var _log: GdhLog
var _files: GdhFileWalk = GdhFileWalk.new()


func _init(p_log: GdhLog) -> void:
	_log = p_log


func refresh_class_cache(_params: Dictionary) -> Dictionary:
	var unreadable: bool = list_unreadable()
	var cached: Array = ProjectSettings.get_global_class_list()
	var before: Dictionary = _entries_by_class(known_entries(cached))

	var skipped: Array[Dictionary] = []
	var declarers: Dictionary = {}
	for path: String in _files.find_files("res://", ".gd", true):
		var entry: Dictionary = _entry_for(path, skipped)
		if not entry.is_empty():
			_add_declarer(declarers, entry)
	# Another language's classes are kept while their files exist, since only GDScript is read here.
	for entry: Variant in cached:
		if not entry is Dictionary:
			continue
		var listed: Dictionary = entry
		if _is_carried(listed):
			_add_declarer(declarers, listed)
	var carried: Array[String] = []
	var twice_declared: Array[Dictionary] = []
	var entries: Array = _kept_entries(declarers, before, carried, twice_declared)
	# Sorted by text, as StringName orders by identity.
	entries.sort_custom(
		func(a: Dictionary, b: Dictionary) -> bool: return str(a["class"]) < str(b["class"])
	)

	var after: Dictionary = _entries_by_class(entries)
	var config: ConfigFile = ConfigFile.new()
	config.set_value("", "list", entries)
	var made: Error = DirAccess.make_dir_recursive_absolute(
		ProjectSettings.globalize_path(CACHE_PATH.get_base_dir())
	)
	if made != OK and made != ERR_ALREADY_EXISTS:
		return _log.failure(
			"Could not make " + CACHE_PATH.get_base_dir() + ": " + error_string(made)
		)
	var err: Error = config.save(CACHE_PATH)
	if err != OK:
		return _log.failure("Failed to write " + CACHE_PATH + ": " + error_string(err))

	var differences: Dictionary = _differences(before, after)
	var answer: Dictionary = {
		"path": CACHE_PATH,
		"classes": entries.size(),
		"added": differences["added"],
		"removed": differences["removed"],
		"changed": differences["changed"],
		"skipped": skipped,
	}
	if not carried.is_empty():
		answer["carried"] = carried
	if unreadable:
		answer["unreadableList"] = true
	# The engine refuses each of these but the one kept (modules/gdscript/gdscript_analyzer.cpp).
	if not twice_declared.is_empty():
		answer["twiceDeclared"] = twice_declared
	return answer


static func _differences(before: Dictionary, after: Dictionary) -> Dictionary:
	var added: Array[String] = []
	var removed: Array[String] = []
	var changed: Array[String] = []
	for name: String in after:
		if not before.has(name):
			added.append(name)
		elif before[name] != after[name]:
			changed.append(name)
	for name: String in before:
		if not after.has(name):
			removed.append(name)
	return { "added": added, "removed": removed, "changed": changed }


static func _add_declarer(declarers: Dictionary, entry: Dictionary) -> void:
	var name: String = str(entry.get("class", ""))
	if not declarers.has(name):
		declarers[name] = []
	var all: Array = declarers[name]
	all.append(entry)


static func _is_gdscript(entry: Dictionary) -> bool:
	return str(entry.get("language", "GDScript")) == "GDScript"


# A C# entry is carried only at a .cs file. A GDExtension language's extension is unknown, so any
# file counts.
static func _is_carried(entry: Dictionary) -> bool:
	var path: String = str(entry.get("path", ""))
	var language: String = str(entry.get("language", "GDScript"))
	if language == "GDScript" or (language == "C#" and path.get_extension() != "cs"):
		return false
	return FileAccess.file_exists(path)


static func _kept_entries(
	declarers: Dictionary,
	before: Dictionary,
	carried: Array[String],
	twice_declared: Array[Dictionary]
) -> Array:
	var entries: Array = []
	for name: String in declarers:
		var all: Array = declarers[name]
		all.sort_custom(_scans_before)
		var cached: Dictionary = before.get(name, {})
		var kept: Dictionary = _kept_of(all, str(cached.get("path", "")))
		entries.append(kept)
		if not _is_gdscript(kept):
			carried.append(name)
		if all.size() > 1:
			twice_declared.append(_twice_declared(name, all, str(kept["path"])))
	return entries


# An error in the project, not a list to repair. Which declarer the engine holds can change per
# editor start (editor_file_system.cpp, _process_file_system).
static func _twice_declared(name: String, all: Array, kept: String) -> Dictionary:
	var scripts: Array[String] = []
	for one: Dictionary in all:
		scripts.append(str(one["path"]))
	var listed: String = ", ".join(scripts.slice(0, -1)) + " and " + str(scripts.back())
	var note: String = (
		(
			'%s is declared by %s. Godot fails all but one of them with "Class "%s" hides a global'
			+ ' script class". The list keeps %s, and the editor may keep another at its next'
			+ " start. Rename the class in all but one script."
		)
		% [name, listed, name, kept]
	)
	return { "class": name, "scripts": scripts, "kept": kept, "note": note }


# Keep the declarer already held while it still declares the name, else the last, as a first scan
# registers each in turn (_first_scan_process_scripts).
static func _kept_of(all: Array, held: String) -> Dictionary:
	for one: Dictionary in all:
		if str(one["path"]) == held:
			return one
	var last: Dictionary = all.back()
	return last


# Subfolders come before a folder's own files, each sorted with the engine's FileNoCaseComparator
# (editor_file_system.cpp, _scan_new_dir), unlike find_files' code point order.
static func _scans_before(a: Dictionary, b: Dictionary) -> bool:
	var left: PackedStringArray = str(a["path"]).trim_prefix("res://").split("/")
	var right: PackedStringArray = str(b["path"]).trim_prefix("res://").split("/")
	var at: int = 0
	while at < left.size() - 1 and at < right.size() - 1 and left[at] == right[at]:
		at += 1
	var left_is_folder: bool = at < left.size() - 1
	if left_is_folder != (at < right.size() - 1):
		return left_is_folder
	return left[at].filenocasecmp_to(right[at]) < 0


# Read from source, not by loading: loading a script extending a class_name resolves it through the
# list being rebuilt.
func _entry_for(path: String, skipped: Array[Dictionary]) -> Dictionary:
	var header: Dictionary = _header_of(path)
	var declared: String = str(header.get("class_name", ""))
	if declared.is_empty():
		return {}

	var base: Variant = _base_of(path, header, skipped)
	if base == null:
		return {}

	# Field order is the editor's, so a rebuilt file reads as the editor's.
	return {
		"base": StringName(str(base)),
		"class": StringName(declared),
		"icon": str(header.get("icon", "")),
		"is_abstract": GdhRead.as_bool(header.get("abstract", false)),
		"is_tool": GdhRead.as_bool(header.get("tool", false)),
		"language": StringName("GDScript"),
		"path": path,
	}


# Matches what `--import` writes, so a rebuild over a current list changes nothing.
# A path resolves to what that script records after walking its inner classes. The engine opens a
# relative path from the script that names it from 4.8, from the project root before. Nothing
# extended is RefCounted, a dotted name nothing.
func _base_of(path: String, header: Dictionary, skipped: Array[Dictionary]) -> Variant:
	var visited: Array[String] = [path + ":"]
	var holder: String = path
	var extends_what: Variant = header.get("extends", null)
	while true:
		if extends_what == null:
			return "RefCounted"
		var parts: Dictionary = _extends_parts(str(extends_what))
		var parent_path: String = parts["path"]
		var names: Array[String] = parts["names"]
		if parent_path.is_empty():
			return names[0] if names.size() == 1 else ""
		var opened: String = _as_the_engine_opens(parent_path, holder)
		if not FileAccess.file_exists(opened):
			return ""
		var reached: String = opened + ":" + ".".join(PackedStringArray(names))
		if reached in visited:
			skipped.append({ "path": path, "reason": "extends itself through " + parent_path })
			return null
		visited.append(reached)
		holder = opened
		var lines: PackedStringArray = FileAccess.get_file_as_string(opened).split("\n")
		if names.is_empty():
			extends_what = _header_in(lines).get("extends", null)
			continue
		var inner: Dictionary = _inner_class(lines, names)
		if inner.is_empty():
			return ""
		extends_what = inner.get("extends", null)
	return ""


static func _extends_parts(text: String) -> Dictionary:
	var rest: String = text.strip_edges()
	var path: String = ""
	if rest.begins_with('"') or rest.begins_with("'"):
		var closing: int = rest.find(rest[0], 1)
		if closing == -1:
			return { "path": "", "names": [] as Array[String] }
		path = rest.substr(1, closing - 1)
		rest = rest.substr(closing + 1)
	var names: Array[String] = []
	var name_at: RegEx = GdhPatterns.compiled("^([A-Za-z_][A-Za-z0-9_]*)")
	var dotted: bool = not path.is_empty()
	while true:
		if dotted:
			if not rest.begins_with("."):
				break
			rest = rest.substr(1)
		dotted = true
		var found: RegExMatch = name_at.search(rest)
		if found == null:
			break
		names.append(found.get_string(1))
		rest = rest.substr(found.get_end())
	return { "path": path, "names": names }


# 4.8 opens a relative `extends` path from its script, 4.7 from the project root.
static func _as_the_engine_opens(path: String, holder: String) -> String:
	if path.is_absolute_path():
		return path
	var from_holder: bool = GdhRead.as_int(Engine.get_version_info().get("hex"), 0) >= 0x040800
	var start: String = holder.get_base_dir() if from_holder else "res://"
	var absolute: String = ProjectSettings.globalize_path(start).path_join(path).simplify_path()
	return ProjectSettings.localize_path(absolute)


func _inner_class(lines: PackedStringArray, names: Array[String]) -> Dictionary:
	var class_line: RegEx = GdhPatterns.compiled("^class\\s+([A-Za-z_][A-Za-z0-9_]*)\\s*(.*)$")
	var inline_extends: RegEx = GdhPatterns.compiled("^extends\\s+(.*)$")
	var start: int = 0
	var end: int = lines.size()
	var depth: int = 0
	var found: Dictionary = {}
	for name: String in names:
		var at: int = -1
		found = { "found": true }
		for index: int in range(start, end):
			var text: String = lines[index].strip_edges()
			if text.is_empty() or text.begins_with("#") or _indent(lines[index]) != depth:
				continue
			var declared: RegExMatch = class_line.search(text)
			if declared == null or declared.get_string(1) != name:
				continue
			at = index
			var inline: RegExMatch = inline_extends.search(declared.get_string(2).strip_edges())
			if inline != null:
				found["extends"] = inline.get_string(1)
			break
		if at == -1:
			return {}
		start = at + 1
		var body_end: int = start
		var body_depth: int = -1
		for index: int in range(start, end):
			var text: String = lines[index].strip_edges()
			if not text.is_empty() and not text.begins_with("#"):
				var width: int = _indent(lines[index])
				if width <= depth:
					break
				if body_depth == -1:
					body_depth = width
			body_end = index + 1
		end = body_end
		depth = body_depth
		if not found.has("extends"):
			var body: Dictionary = _header_in(lines.slice(start, end))
			if body.has("extends"):
				found["extends"] = body["extends"]
	return found


static func _indent(line: String) -> int:
	return line.length() - line.lstrip(" \t").length()


func _header_of(path: String) -> Dictionary:
	if not FileAccess.file_exists(path):
		return {}
	return _header_in(FileAccess.get_file_as_string(path).split("\n"))


# Reading stops at the first statement that is not a header declaration.
func _header_in(lines: PackedStringArray) -> Dictionary:
	var header: Dictionary = {}
	var annotation: RegEx = GdhPatterns.compiled(
		'^@([a-z_]+)(?:\\(\\s*(?:"([^"]*)")?[^)]*\\))?\\s*'
	)
	var extends_line: RegEx = GdhPatterns.compiled("^extends\\s+(.*)$")
	var same_line: RegEx = GdhPatterns.compiled("^\\s+extends\\s+(.*)$")
	for line: String in lines:
		var rest: String = line.strip_edges()
		var annotated: RegExMatch = annotation.search(rest)
		while annotated != null:
			var name: String = annotated.get_string(1)
			if name == "tool":
				header["tool"] = true
			elif name == "abstract":
				header["abstract"] = true
			elif name == "icon":
				header["icon"] = annotated.get_string(2)
			rest = rest.substr(annotated.get_end())
			annotated = annotation.search(rest)
		if rest.is_empty() or rest.begins_with("#"):
			continue
		if rest.begins_with("class_name"):
			var declared: RegExMatch = GdhPatterns.declared_class(rest)
			if declared != null:
				header["class_name"] = declared.get_string(1)
				var after: RegExMatch = same_line.search(rest.substr(declared.get_end(1)))
				if after != null:
					header["extends"] = after.get_string(1)
		elif rest.begins_with("extends"):
			var parent: RegExMatch = extends_line.search(rest)
			if parent != null:
				header["extends"] = parent.get_string(1)
		else:
			break
	return header


# The engine knows none from a cut-short or hand-edited file, a hidden `list` key, or a list written
# before 4.4.
static func list_unreadable() -> bool:
	if not FileAccess.file_exists(CACHE_PATH):
		return false
	var named: int = FileAccess.get_file_as_string(CACHE_PATH).count('"class":')
	return known_entries(ProjectSettings.get_global_class_list()).size() < named


# ScriptServer::init_languages skips an entry lacking any of these keys
# (script_language.cpp:293-299),
# as lists before 4.4 lack is_abstract and is_tool.
static func known_entries(loaded: Array) -> Array:
	var known: Array = []
	for entry: Variant in loaded:
		if entry is Dictionary:
			var listed: Dictionary = entry
			if listed.has_all(["class", "language", "path", "base", "is_abstract", "is_tool"]):
				known.append(listed)
	return known


func _entries_by_class(entries: Array) -> Dictionary:
	var by_class: Dictionary = {}
	for entry: Variant in entries:
		if entry is Dictionary:
			var fields: Dictionary = entry
			by_class[str(fields.get("class", ""))] = fields
	return by_class
