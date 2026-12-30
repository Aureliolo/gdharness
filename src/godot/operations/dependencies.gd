extends RefCounted

const GdhPatterns = preload("patterns.gd")
const GdhRead = preload("reading.gd")
const GdhFileWalk = preload("file_walk.gd")
const GdhLog = preload("logger.gd")
const GdhSourceText = preload("source_text.gd")
const GdhProjectNames = preload("project_names.gd")
const GdhMissingReferences = preload("missing_references.gd")
const GdhSceneConnections = preload("scene_connections.gd")
const CODE_KINDS: Array[String] = ["gd", "gdshader", "gdshaderinc"]
const DATA_KINDS: Array[String] = ["godot", "cfg", "gdextension", "json", "csv"]
const BROKEN_KINDS: Array[String] = ["include", "preload", "extends"]
const SCENE_CHANGE: String = "\\bchange_scene_to_file\\(\\s*[\"'](res://[^\"']+)[\"']"
const BUS_LAYOUT: String = "res://default_bus_layout.tres"
const RUN_FROM_OUTSIDE: String = (
	"(?m)^(?:class_name\\s+\\w+\\s+)?extends\\s+"
	+ "(?:GutTest|GdUnitTestSuite|EditorScript)\\b"
)
const QUOTED_UID: String = "\"\\*?(uid://[a-z0-9]+)\""
const REFERENCE_PATTERNS: Array[String] = [
	"res://[^\"'\\s\\]\\)]+",
	'preload\\("([^"]+)"\\)',
	'load\\("([^"]+)"\\)',
	'ext_resource.*path="([^"]+)"',
	'#include\\s+"([^"]+)"',
]

var _log: GdhLog
var _files: GdhFileWalk = GdhFileWalk.new()
var _names: GdhProjectNames = GdhProjectNames.new()


func _init(p_log: GdhLog) -> void:
	_log = p_log


func get_dependencies(params: Dictionary) -> Dictionary:
	var resource_path: String = str(params.get("resource_path", ""))
	var depth: int = GdhRead.as_int(params.get("depth", 0))
	var max_depth: int = depth if depth > 0 else 1000
	var include_built_in: bool = GdhRead.as_bool(params.get("include_builtin", false))

	if resource_path.is_empty():
		return _log.failure("resource_path is required")
	_log.info("Getting dependencies for: " + resource_path)

	var dependencies: Dictionary = {}
	var circular_references: Array = []
	var full_path: String = resource_path
	if not full_path.begins_with("res://"):
		full_path = "res://" + full_path
	if DirAccess.dir_exists_absolute(full_path):
		return _log.failure(folder_refusal(full_path))
	if not FileAccess.file_exists(full_path):
		return _log.failure(
			_files.with_nearest_files("Resource file does not exist: " + full_path, full_path)
		)
	var walk: GdhDependencyWalk = GdhDependencyWalk.new(
		max_depth, include_built_in, circular_references
	)
	dependencies[full_path] = _analyze_resource(full_path, 0, walk)

	var references: int = 0
	var distinct: Dictionary = {}
	var missing: Dictionary = {}
	for key: String in dependencies:
		var walked: Array[Dictionary] = dependencies[key]
		references += _count_recursive(walked)
		_gather_paths(walked, key, distinct)
		_gather_missing(walked, key, missing)
	var missing_files: Array[Dictionary] = []
	for path: String in missing:
		missing_files.append({ "path": path, "referenced_by": missing[path] })

	return {
		"dependencies": dependencies,
		"circular_references": circular_references,
		"summary":
		{
			"total_resources": 1,
			"total_dependencies": distinct.size(),
			"total_references": references,
			"circular_count": circular_references.size(),
			"missing": missing_files,
		},
	}


func project_graph(_params: Dictionary) -> Dictionary:
	var graph: GdhProjectGraph = GdhProjectGraph.new()
	var walk: GdhDependencyWalk = GdhDependencyWalk.new(1, false, [])
	var candidates: Array[String] = []
	var kinds: Array = CODE_KINDS + ["tscn", "tres", "escn", "scn", "res"]
	for file: String in _files.find_files("res://", ""):
		if file.get_file().begins_with(".") or file.get_extension() in ["uid", "import"]:
			continue
		graph.files.append(file)
		var imported: bool = FileAccess.file_exists(file + ".import")
		var data: bool = file.get_extension() in DATA_KINDS
		if not (data or imported or file.get_extension() in kinds):
			continue
		_add_edges(graph, file, imported, walk)
		if data or file.begins_with("res://addons/") or file == BUS_LAYOUT or _is_run(file):
			graph.roots.append(file)
		else:
			candidates.append(file)
	return {
		"files": graph.files,
		"candidates": candidates,
		"roots": graph.roots,
		"edges": graph.edges,
		"stale": graph.stale,
		"missing": _all_missing(graph),
		"connections": GdhSceneConnections.new().wired(),
		"autoloads": _names.autoloads_declared(),
		"classes": _names.classes_declared(),
	}


func _add_edges(
	graph: GdhProjectGraph, file: String, imported: bool, walk: GdhDependencyWalk
) -> void:
	var targets: Array[String] = []
	if imported or file.get_extension() in ["scn", "res"]:
		for named: String in ResourceLoader.get_dependencies(file):
			var parts: PackedStringArray = named.split("::")
			targets.append(_names.resolved(parts[parts.size() - 1], file))
	else:
		for dep: Dictionary in _references(file, walk):
			var path: String = str(dep["path"])
			targets.append(path)
			if dep.has("stale_path"):
				graph.stale[str(dep["stale_path"])] = path
			elif not dep["exists"] and str(dep.get("kind", "")) in BROKEN_KINDS:
				graph.add_missing(path, file)
		var content: String = FileAccess.get_file_as_string(file)
		for found: RegExMatch in GdhPatterns.compiled(QUOTED_UID).search_all(content):
			targets.append(_names.resolved(found.get_string(1), file))
		if file.get_extension() == "gd":
			_add_changed_scenes(graph, file, content)
	graph.edges[file] = targets


func _add_changed_scenes(graph: GdhProjectGraph, file: String, content: String) -> void:
	var code: String = GdhSourceText.code_lines(content)
	for found: RegExMatch in GdhPatterns.compiled(SCENE_CHANGE).search_all(code):
		if not FileAccess.file_exists(found.get_string(1)):
			graph.add_missing(found.get_string(1), file)


func _all_missing(graph: GdhProjectGraph) -> Array[Dictionary]:
	for entry: Dictionary in GdhMissingReferences.new().missing_references():
		var naming: Array = entry["referenced_by"]
		for file: String in naming:
			graph.add_missing(str(entry["path"]), file)
	var main: String = str(ProjectSettings.get_setting("application/run/main_scene", ""))
	if main.begins_with("res://") and not FileAccess.file_exists(main):
		graph.add_missing(main, "res://project.godot")
	var found: Array[Dictionary] = []
	for path: String in graph.missing:
		found.append({ "path": path, "referenced_by": graph.missing[path] })
	return found


static func _is_run(file: String) -> bool:
	if file.get_extension() != "gd":
		return false
	var source: String = FileAccess.get_file_as_string(file)
	return GdhPatterns.compiled(RUN_FROM_OUTSIDE).search(source) != null


static func folder_refusal(path: String) -> String:
	return (
		"%s is a folder, and project_dependencies follows one file: name a file in it."
		% path.trim_suffix("/")
	)


func _analyze_resource(
	path: String, current_depth: int, walk: GdhDependencyWalk
) -> Array[Dictionary]:
	var deps: Array[Dictionary] = []
	if current_depth >= walk.max_depth:
		return deps

	walk.path_stack.append(path)
	var cut: bool = false
	for named: Dictionary in _references(path, walk):
		var dep_info: Dictionary = named.duplicate()
		cut = _depend(dep_info, current_depth, walk) or cut
		deps.append(dep_info)
	walk.path_stack.pop_back()

	var remaining: int = walk.max_depth - current_depth
	var shown: Dictionary = walk.shown.get(path, {})
	if shown.is_empty() or remaining > GdhRead.as_int(shown["remaining"]):
		walk.shown[path] = { "remaining": remaining, "cut": cut }
	return deps


func _depend(dep_info: Dictionary, current_depth: int, walk: GdhDependencyWalk) -> bool:
	var dep_path: String = dep_info["path"]
	if dep_path in walk.path_stack:
		var cycle: Array[String] = walk.path_stack.slice(walk.path_stack.find(dep_path))
		var key: String = _cycle_key(cycle)
		if not walk.cycles_seen.has(key):
			walk.cycles_seen[key] = true
			cycle.append(dep_path)
			walk.circular_references.append(cycle)
		dep_info["circular"] = true
		return false
	if not dep_info["exists"]:
		return false
	var named: int = _references(dep_path, walk).size()
	if named == 0:
		return false
	if current_depth + 1 >= walk.max_depth:
		dep_info["beyond_depth"] = named
		return true
	var shown: Dictionary = walk.shown.get(dep_path, {})
	if not shown.is_empty():
		var shown_cut: bool = shown["cut"]
		var remaining: int = walk.max_depth - current_depth - 1
		if not shown_cut or remaining <= GdhRead.as_int(shown["remaining"]):
			dep_info["dependencies_listed_above"] = true
			return shown_cut
	dep_info["dependencies"] = _analyze_resource(dep_path, current_depth + 1, walk)
	var walked: Dictionary = walk.shown[dep_path]
	return walked["cut"]


static func _cycle_key(cycle: Array[String]) -> String:
	var first: int = 0
	for at: int in cycle.size():
		if cycle[at] < cycle[first]:
			first = at
	return "\n".join(PackedStringArray(cycle.slice(first) + cycle.slice(0, first)))


func _references(path: String, walk: GdhDependencyWalk) -> Array[Dictionary]:
	if walk.references.has(path):
		var known: Array[Dictionary] = walk.references[path]
		return known
	var deps: Array[Dictionary] = []
	walk.references[path] = deps

	var file: FileAccess = FileAccess.open(path, FileAccess.READ)
	if file:
		var content: String = file.get_as_text()
		file.close()
		if path.get_extension() == "gd":
			content = GdhSourceText.code_lines(content)
		elif path.get_extension() in GdhSourceText.SHADER_KINDS:
			content = GdhSourceText.shader_code(content)
		var moved: Dictionary = _names.moved_by_uid(content)
		var unknown: Dictionary = _names.unknown_uids(content, path)

		for pattern: String in REFERENCE_PATTERNS:
			var regex: RegEx = GdhPatterns.compiled(pattern)
			for m: RegExMatch in regex.search_all(content):
				var written: String = _names.resolved(_referenced_path(m.get_string()), path)
				var dep_path: String = str(moved.get(written, written))
				var kind: String = _forward_kind(content, m, path)

				if dep_path.begins_with("uid://"):
					_name(deps, path, dep_path, { "kind": kind })
					continue
				if not dep_path.begins_with("res://"):
					continue
				if dep_path.get_extension().is_empty():
					continue

				if not walk.include_built_in and dep_path.begins_with("res://."):
					continue

				var named_by: Dictionary = { "kind": kind }
				if dep_path != written:
					named_by["stale_path"] = written
				if unknown.has(dep_path):
					named_by["unknown_uid"] = unknown[dep_path]
				_name(deps, path, dep_path, named_by)

		if path.get_extension() == "gd":
			_name_globals(deps, path, content)
	return deps


static func _forward_kind(content: String, found: RegExMatch, path: String) -> String:
	var matched: String = found.get_string()
	if matched.begins_with("preload("):
		return "preload"
	if matched.begins_with("load("):
		return "load"
	var start: int = found.get_start()
	var line_start: int = content.rfind("\n", start) + 1
	var line_end: int = content.find("\n", start)
	var line: String = content.substr(
		line_start, (content.length() if line_end == -1 else line_end) - line_start
	)
	var before: String = content.substr(line_start, start - line_start).rstrip("\"'")
	if before.ends_with("preload("):
		return "preload"
	if before.ends_with("load("):
		return "load"
	var placed: String = GdhSourceText.placed_kind(line, path)
	return "path" if placed.is_empty() else placed


func _referenced_path(matched: String) -> String:
	var expression: String = ""
	if matched.begins_with("ext_resource"):
		expression = 'path="([^"]+)"'
	elif "load" in matched or matched.begins_with("#include"):
		expression = '"([^"]+)"'
	else:
		return matched
	var inner: RegEx = GdhPatterns.compiled(expression)
	var inner_match: RegExMatch = inner.search(matched)
	return inner_match.get_string(1) if inner_match else matched


func _name_globals(deps: Array[Dictionary], path: String, content: String) -> void:
	var classes: Dictionary = _names.classes_declared()
	for used: String in GdhSourceText.classes_used_in(content, classes):
		_name(deps, path, str(classes[used]), { "by_class": used })
	var autoloads: Dictionary = _names.autoloads_declared()
	for used: String in GdhSourceText.classes_used_in(content, autoloads):
		_name(deps, path, str(autoloads[used]), { "by_autoload": used })


func _name(deps: Array[Dictionary], path: String, dep_path: String, named_by: Dictionary) -> void:
	if dep_path == path:
		return
	for existing: Dictionary in deps:
		if existing.get("path", "") == dep_path:
			return
	var dep_info: Dictionary = {
		"path": dep_path,
		"exists": not dep_path.begins_with("uid://") and FileAccess.file_exists(dep_path),
	}
	dep_info.merge(named_by)
	deps.append(dep_info)


func _gather_paths(deps: Array[Dictionary], root: String, into: Dictionary) -> void:
	for dep: Dictionary in deps:
		var path: String = str(dep.get("path", ""))
		if path != root:
			into[path] = true
		if dep.has("dependencies"):
			var deeper: Array[Dictionary] = dep["dependencies"]
			_gather_paths(deeper, root, into)


func _gather_missing(deps: Array[Dictionary], parent: String, into: Dictionary) -> void:
	for dep: Dictionary in deps:
		var path: String = str(dep.get("path", ""))
		if not dep.get("exists", true):
			var naming: Array = into.get_or_add(path, [])
			if not parent in naming:
				naming.append(parent)
		if dep.has("dependencies"):
			var deeper: Array[Dictionary] = dep["dependencies"]
			_gather_missing(deeper, path, into)


func _count_recursive(deps: Array[Dictionary]) -> int:
	var count: int = 0
	for dep: Dictionary in deps:
		count += 1
		if dep.has("dependencies"):
			var deeper: Array[Dictionary] = dep["dependencies"]
			count += _count_recursive(deeper)
	return count


class GdhDependencyWalk:
	var max_depth: int

	var include_built_in: bool

	var references: Dictionary = {}

	var shown: Dictionary = {}

	var path_stack: Array[String] = []

	var circular_references: Array

	var cycles_seen: Dictionary[String, bool] = {}

	func _init(p_max_depth: int, p_include_built_in: bool, p_circular_references: Array) -> void:
		max_depth = p_max_depth
		include_built_in = p_include_built_in
		circular_references = p_circular_references


class GdhProjectGraph:
	var files: Array[String] = []

	var roots: Array[String] = []

	var edges: Dictionary = {}

	var stale: Dictionary = {}

	var missing: Dictionary = {}

	func add_missing(path: String, file: String) -> void:
		var naming: Array = missing.get_or_add(path, [])
		if not file in naming:
			naming.append(file)
