extends RefCounted

const GdhPatterns = preload("patterns.gd")
const GdhRead = preload("reading.gd")
const GdhFileWalk = preload("file_walk.gd")
const GdhLog = preload("logger.gd")
const GdhResourceFiles = preload("resource_files.gd")
## "godot" is project.godot, "cfg" is plugin.cfg and export_presets.cfg, and "import" is the
## sidecars naming import
## scripts and external materials.
const PROJECT_FILE: String = "res://project.godot"
const DEFAULT_USAGE_KINDS: Array[String] = [
	"tscn", "tres", "gd", "gdshader", "gdshaderinc", "godot", "cfg", "import",
]
## Shader comments are // and /* */, as # starts a preprocessor directive.
const SHADER_KINDS: Array[String] = ["gdshader", "gdshaderinc"]
const STRING_LITERAL: String = "\"((?:[^\"\\\\]|\\\\.)*)\"|'((?:[^'\\\\]|\\\\.)*)'"
const REFERENCE_PATTERNS: Array[String] = [
	"res://[^\"'\\s\\]\\)]+",
	'preload\\("([^"]+)"\\)',
	'load\\("([^"]+)"\\)',
	'ext_resource.*path="([^"]+)"',
	# The shader preprocessor reads a relative include against the including file.
	'#include\\s+"([^"]+)"',
]

var _log: GdhLog
var _files: GdhFileWalk = GdhFileWalk.new()
## Read on first use and kept for the call: rereading every script per root made the answer
## quadratic.
var _classes_declared: Dictionary = {}
var _classes_read: bool = false
var _uids_declared: Dictionary = {}
var _uids_read: bool = false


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
		return _log.failure(_folder_refusal(full_path))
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
		# Through a typed local, as a project erroring on untyped Variant handoffs would not compile
		# this script.
		var walked: Array[Dictionary] = dependencies[key]
		references += _count_recursive(walked)
		_gather_paths(walked, key, distinct)
		_gather_missing(walked, key, missing)
	# Said in the summary too, which a caller reading only the summary would otherwise miss.
	var missing_files: Array[Dictionary] = []
	for path: String in missing:
		missing_files.append({ "path": path, "referenced_by": missing[path] })

	return {
		"dependencies": dependencies,
		"circular_references": circular_references,
		"summary":
		{
			"total_resources": 1,
			# Distinct files: the tree names a file again under everything that loads it.
			"total_dependencies": distinct.size(),
			"total_references": references,
			"circular_count": circular_references.size(),
			"missing": missing_files,
		},
	}


## Not any path a script names, as one may be asking whether the file exists. A load() of a file the
## script also asks exists() about is left out. Preloads are the compile's.
func missing_references() -> Array[Dictionary]:
	var missing: Dictionary = {}
	for file: String in _files.find_files("res://", ".gd"):
		for path: String in _loaded_and_missing(file):
			var naming: Array = missing.get_or_add(path, [])
			if not file in naming:
				naming.append(file)
	for file: String in _files.find_files_with_extensions(
		"res://", GdhResourceFiles.TEXT_RESOURCE_KINDS
	):
		var content: String = FileAccess.get_file_as_string(file)
		var moved: Dictionary = _moved_by_uid(content)
		for line: RegExMatch in GdhPatterns.compiled("\\[ext_resource[^\\]]*\\]").search_all(
			content
		):
			var at: RegExMatch = GdhPatterns.compiled('path="([^"]+)"').search(line.get_string())
			if at == null or moved.has(at.get_string(1)):
				continue
			var path: String = _resolved(at.get_string(1), file)
			if FileAccess.file_exists(path):
				continue
			var naming: Array = missing.get_or_add(path, [])
			if not file in naming:
				naming.append(file)
	for path: String in _named_by_settings():
		var naming: Array = missing.get_or_add(path, [])
		if not PROJECT_FILE in naming:
			naming.append(PROJECT_FILE)
	# Sorted, as the filesystem's listing order differs between platforms.
	var paths: Array = missing.keys()
	paths.sort()
	var found: Array[Dictionary] = []
	for path: String in paths:
		var naming: Array = missing[path]
		naming.sort()
		found.append({ "path": path, "referenced_by": naming })
	return found


## Only the bare load and ResourceLoader's count. A path the script also tests, writes or removes is
## its own. Read across lines, a `load(` in a string would run on.
func _loaded_and_missing(script: String) -> Array[String]:
	var loaded: Array[String] = []
	var named: Dictionary = {}
	for code: String in code_by_line(FileAccess.get_file_as_string(script)):
		if not code.contains("load("):
			for literal: String in _string_literals(code):
				named[_resolved(literal, script)] = true
			continue
		var calls: Dictionary = {}
		for loading: RegExMatch in (
			GdhPatterns
			.compiled("(?:(?<![\\w.])|ResourceLoader\\.)load\\(\\s*(?=[\"'])")
			.search_all(code)
		):
			calls[loading.get_end()] = true
		for literal: RegExMatch in GdhPatterns.compiled(STRING_LITERAL).search_all(code):
			var single: String = literal.get_string(2)
			var path: String = _resolved(
				literal.get_string(1) if single.is_empty() else single, script
			)
			if calls.has(literal.get_start()):
				loaded.append(path)
			else:
				named[path] = true
	var missing: Array[String] = []
	for path: String in loaded:
		# Left as written by the resolution: a uid the project does not know.
		if path.begins_with("uid://"):
			if not named.has(path) and not missing.has(path):
				missing.append(path)
			continue
		if (
			not path.begins_with("res://")
			or path.begins_with("res://.")
			or path.get_extension().is_empty()
		):
			continue
		if not named.has(path) and not FileAccess.file_exists(path) and not missing.has(path):
			missing.append(path)
	return missing


## Not the main scene, which has a check of its own.
static func _named_by_settings() -> Array[String]:
	var named: Array[String] = []
	for line: String in FileAccess.get_file_as_string(PROJECT_FILE).split("\n"):
		var held: String = line.strip_edges()
		if held.begins_with(";") or held.begins_with("run/main_scene="):
			continue
		for found: RegExMatch in GdhPatterns.compiled('"\\*?(res://[^"]+)"').search_all(held):
			var path: String = found.get_string(1)
			if FileAccess.file_exists(path) or DirAccess.dir_exists_absolute(path):
				continue
			named.append(path)
	return named


static func _folder_refusal(path: String) -> String:
	return (
		"%s is a folder, and project_dependencies follows one file: name a file in it."
		% path.trim_suffix("/")
	)


static func missing_line(entry: Dictionary) -> String:
	var referring: Array = entry.get("referenced_by", [])
	var naming: PackedStringArray = PackedStringArray(referring)
	return (
		"%s does not exist, and %s %s to it"
		% [
			str(entry.get("path", "")),
			", ".join(naming),
			"refers" if naming.size() == 1 else "refer",
		]
	)


func find_resource_usages(params: Dictionary) -> Dictionary:
	var resource_path: String = str(params.get("resource_path", ""))
	var file_types: Array = params.get("file_types", DEFAULT_USAGE_KINDS)

	if not resource_path.begins_with("res://"):
		resource_path = "res://" + resource_path
	if DirAccess.dir_exists_absolute(resource_path):
		return _log.failure(_folder_refusal(resource_path))
	# A gone file is searched all the same, since what still refers to it is the question. Refused
	# only when nothing does.
	var exists: bool = FileAccess.file_exists(resource_path)

	_log.info("Finding usages of: " + resource_path)

	var sought: GdhSought = _sought(resource_path, exists)
	var all_files: Array[String] = _usage_files(file_types)
	var usages: Array[Dictionary] = []
	var shares_uid: Array[String] = []
	for file_path: String in all_files:
		# Its own sidecar names it as its import source, which is no use.
		if file_path == resource_path or file_path == resource_path + ".import":
			continue
		var references: Array[Dictionary] = _references_in(file_path, sought, shares_uid)
		if not references.is_empty():
			usages.append({ "file": file_path, "references": references })

	if not exists and usages.is_empty():
		return _log.failure(
			_files.with_nearest_files(
				(
					"Resource file does not exist: %s, and nothing in the project refers to it"
					% resource_path
				),
				resource_path
			)
		)
	var declared: Variant = null
	if not sought.class_named.is_empty():
		declared = sought.class_named
	var answer: Dictionary = {
		"resource_path": resource_path,
		"exists": exists,
		"class_name": declared,
		"usages": usages,
		"summary": _usage_summary(all_files.size(), usages),
	}
	if not sought.autoload_named.is_empty():
		answer["autoload"] = sought.autoload_named
	if not shares_uid.is_empty():
		answer["shares_uid"] = shares_uid
	return answer


func _sought(resource_path: String, exists: bool) -> GdhSought:
	var sought: GdhSought = GdhSought.new()
	sought.target = {
		"path": resource_path,
		"uid": str(GdhResourceFiles.uid_of(resource_path).get("uid", "")) if exists else "",
	}
	sought.class_named = _declared_class_name(resource_path)
	if not sought.class_named.is_empty():
		sought.by_class = GdhPatterns.compiled(
			"\\b" + _regex_escaped(sought.class_named) + "\\b"
		)
	# The script of an autoload is used wherever code names the autoload.
	var autoloads: Dictionary = autoloads_declared()
	for name: String in autoloads:
		if str(autoloads[name]) == resource_path:
			sought.autoload_named = name
	if not sought.autoload_named.is_empty():
		sought.by_autoload = GdhPatterns.compiled(
			"\\b" + _regex_escaped(sought.autoload_named) + "\\b"
		)
	return sought


## A file declaring the target's uid as its own goes to [param shares_uid] instead.
func _references_in(
	file_path: String, sought: GdhSought, shares_uid: Array[String]
) -> Array[Dictionary]:
	var references: Array[Dictionary] = []
	var file: FileAccess = FileAccess.open(file_path, FileAccess.READ)
	if not file:
		return references
	var text: String = file.get_as_text()
	file.close()
	var lines: PackedStringArray = text.split("\n")
	# In a shader # opens a directive, so comments are read as // and /* */.
	var shader_lines: PackedStringArray = []
	if file_path.get_extension() in SHADER_KINDS:
		shader_lines = _shader_code(text).split("\n")
	var target_uid: String = sought.target["uid"]
	for i: int in range(lines.size()):
		var line: String = lines[i]
		# A copied resource claims the same uid in its header, which is no use by path.
		if not target_uid.is_empty() and _own_uid(line, i, file_path) == target_uid:
			shares_uid.append(file_path)
			continue
		var shader_line: Variant = null
		if not shader_lines.is_empty():
			shader_line = shader_lines[i]
		var found: Dictionary = _reference_on(line, file_path, shader_line, sought)
		if not found.is_empty():
			found["line"] = i + 1
			references.append(found)
	return references


## [param shader_line] is the line without a shader's comments, or null outside a shader.
func _reference_on(
	line: String, file_path: String, shader_line: Variant, sought: GdhSought
) -> Dictionary:
	# A class is used by name only in a script's code. In a scene or resource the word is a name or
	# caption.
	var code: bool = file_path.get_extension() == "gd"
	var by_its_path: bool = _names_target(line, file_path, sought.target)
	var by_its_name: bool = false
	var name_in_comment: bool = false
	if not by_its_path and code and sought.by_class != null:
		by_its_name = sought.by_class.search(_code_of(line)) != null
		name_in_comment = not by_its_name and sought.by_class.search(_comment_of(line)) != null
	var by_its_autoload: bool = false
	if not by_its_path and not by_its_name and code and sought.by_autoload != null:
		by_its_autoload = sought.by_autoload.search(_code_of(line)) != null
		if not by_its_autoload and not name_in_comment:
			name_in_comment = sought.by_autoload.search(_comment_of(line)) != null
	if not by_its_path and not by_its_name and not by_its_autoload and not name_in_comment:
		return {}
	var trimmed: String = line.strip_edges()
	var found: Dictionary = { "line": 0, "kind": "", "text": trimmed }
	# A mention in a comment is no use. `##` and `#` are kept apart because a rename breaks Godot's
	# generated documentation but leaves prose merely stale.
	if code and trimmed.begins_with("##"):
		found["kind"] = "doc"
	elif (code and trimmed.begins_with("#")) or name_in_comment:
		found["kind"] = "comment"
	elif shader_line != null and not _names_target(str(shader_line), file_path, sought.target):
		found["kind"] = "comment"
	elif by_its_path:
		_path_reference_into(found, line, file_path, sought.target)
	elif by_its_autoload:
		found["kind"] = "autoload"
	else:
		found["kind"] = (
			"extends"
			if GdhPatterns.without_annotations(line).begins_with("extends ")
			else "class_name"
		)
	return found


func _path_reference_into(
	found: Dictionary, line: String, file_path: String, target: Dictionary
) -> void:
	var entry: bool = line.strip_edges().begins_with("[ext_resource")
	var loaded: String = _loaded_by_uid(line) if entry else ""
	if not loaded.is_empty() and loaded != target["path"]:
		found["kind"] = "stale_path"
		found["loads"] = loaded
		return
	found["kind"] = _path_reference_kind(line, file_path)
	var written: RegExMatch = GdhPatterns.compiled('path="([^"]+)"').search(line)
	var written_path: String = (
		"" if written == null else _resolved(written.get_string(1), file_path)
	)
	if not loaded.is_empty() and written_path != loaded:
		found["stale_path"] = written_path
	var unknown_uid: String = _unknown_uid_of(line) if entry else ""
	if not unknown_uid.is_empty():
		found["unknown_uid"] = unknown_uid


static func _usage_summary(files_searched: int, usages: Array[Dictionary]) -> Dictionary:
	var by_kind: Dictionary = {}
	var total: int = 0
	var in_code: int = 0
	for usage: Dictionary in usages:
		var references: Array[Dictionary] = usage["references"]
		total += references.size()
		for found: Dictionary in references:
			var kind: String = found["kind"]
			by_kind[kind] = GdhRead.as_int(by_kind.get(kind, 0)) + 1
			if not kind in ["doc", "comment", "stale_path"]:
				in_code += 1
	return {
		"files_searched": files_searched,
		"files_with_usages": usages.size(),
		"total": total,
		# Counted here, as the caller asking whether a class is dead reads one number.
		"in_code": in_code,
		"by_kind": by_kind,
	}


# Empty for any line that is no header or import uid.
static func _own_uid(line: String, index: int, file_path: String) -> String:
	var trimmed: String = line.strip_edges()
	var declares: bool = (
		(
			index == 0
			and file_path.get_extension() in ["tscn", "tres"]
			and (trimmed.begins_with("[gd_scene") or trimmed.begins_with("[gd_resource"))
		)
		or (file_path.get_extension() == "import" and trimmed.begins_with('uid="'))
	)
	if not declares:
		return ""
	var found: RegExMatch = GdhPatterns.compiled('uid="(uid://[^"]+)"').search(trimmed)
	return "" if found == null else found.get_string(1)


func _declared_class_name(path: String) -> String:
	if not path.ends_with(".gd"):
		return ""
	var file: FileAccess = FileAccess.open(path, FileAccess.READ)
	if not file:
		return ""
	while not file.eof_reached():
		# Annotations first, as `@abstract class_name X` is one line.
		var found: RegExMatch = GdhPatterns.declared_class(
			GdhPatterns.without_annotations(file.get_line())
		)
		if found != null:
			file.close()
			return found.get_string(1)
	file.close()
	return ""


# The settings files are kinds of their own: an autoload, main scene or plugin script is named only
# there,
# and leaving them out would call a used file unused.
func _usage_files(kinds: Array) -> Array[String]:
	var found: Array[String] = []
	for kind: Variant in kinds:
		# Read as project_search reads an extension: ".tscn" would search no file.
		var named: String = str(kind).trim_prefix(".").to_lower()
		match named:
			"godot":
				found.append("res://project.godot")
			"cfg":
				found.append_array(_files.find_files("res://", "plugin.cfg"))
				if FileAccess.file_exists("res://export_presets.cfg"):
					found.append("res://export_presets.cfg")
			_:
				found.append_array(_files.find_files("res://", "." + named))
	return found


# Every string on the line is read as a path as the engine reads it: res:// as is, uid:// by what
# it names, anything else relative to the file, as `preload("sibling.gd")` and `script=` do.
func _names_target(line: String, file_path: String, target: Dictionary) -> bool:
	var path: String = target["path"]
	var uid: String = target["uid"]
	for quoted: String in _string_literals(line):
		var literal: String = quoted.trim_prefix("*")
		if not uid.is_empty() and literal == uid:
			return true
		if literal.get_extension() != path.get_extension():
			continue
		var resolved: String = literal
		if not literal.begins_with("res://"):
			resolved = file_path.get_base_dir().path_join(literal).simplify_path()
		if resolved == path:
			return true
	return false


static func _string_literals(line: String) -> Array[String]:
	var literals: Array[String] = []
	for m: RegExMatch in GdhPatterns.compiled(STRING_LITERAL).search_all(line):
		literals.append(m.get_string(1) if not m.get_string(1).is_empty() else m.get_string(2))
	return literals


static func _code_of(line: String) -> String:
	var bare: String = GdhPatterns.compiled(STRING_LITERAL).sub(line, '""', true)
	var mark: int = bare.find("#")
	return bare if mark == -1 else bare.substr(0, mark)


static func _code_lines(content: String) -> String:
	return "\n".join(code_by_line(content))


## A test suite template's example `load("res://folder/my_class.gd")` would read as a missing file.
static func code_by_line(content: String) -> Array[String]:
	var lines: Array[String] = []
	var in_string: bool = false
	for line: String in content.split("\n"):
		if in_string:
			if GdhPatterns.triple_quotes(line) % 2 == 1:
				in_string = false
			lines.append("")
			continue
		var code: String = GdhPatterns.without_comment(line)
		if GdhPatterns.triple_quotes(code) % 2 == 1:
			in_string = true
			var opened: int = code.find('"""')
			var apostrophes: int = code.find("'''")
			if opened < 0 or (apostrophes >= 0 and apostrophes < opened):
				opened = apostrophes
			code = code.substr(0, opened)
		lines.append(code)
	return lines


static func _comment_of(line: String) -> String:
	var bare: String = GdhPatterns.compiled(STRING_LITERAL).sub(line, '""', true)
	var mark: int = bare.find("#")
	return "" if mark == -1 else bare.substr(mark)


func _path_reference_kind(line: String, file_path: String) -> String:
	var placed: String = _placed_kind(line, file_path)
	if not placed.is_empty():
		return placed
	var trimmed: String = GdhPatterns.without_annotations(line)
	if "preload(" in trimmed:
		return "preload"
	if "load(" in trimmed:
		return "load"
	return "path"


static func _placed_kind(line: String, file_path: String) -> String:
	match file_path.get_file():
		"project.godot":
			return "setting"
		"plugin.cfg":
			return "plugin"
		"export_presets.cfg":
			return "export_preset"
	if file_path.ends_with(".import"):
		return "import"
	var trimmed: String = GdhPatterns.without_annotations(line)
	if trimmed.begins_with("extends "):
		return "extends"
	if trimmed.begins_with("[ext_resource"):
		return "ext_resource"
	if trimmed.begins_with("#include"):
		return "include"
	return ""


# By the call its path is handed to, not the line, which can name a second file another way.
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
	var placed: String = _placed_kind(line, path)
	return "path" if placed.is_empty() else placed


func _regex_escaped(text: String) -> String:
	var escaped: String = ""
	for character: String in text:
		if character in "\\^$.|?*+()[]{}/":
			escaped += "\\"
		escaped += character
	return escaped


# [param root] is left out: a cycle leads back to it.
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


# Dependencies are listed at the first entry and every later one says they are above it, as listing
# in full grew the tree about sixfold a level. A list the depth cut short is listed again where more
# depth is left.
func _depend(dep_info: Dictionary, current_depth: int, walk: GdhDependencyWalk) -> bool:
	var dep_path: String = dep_info["path"]
	# Marked where the reference closing the cycle is, not inside the file reached again.
	if dep_path in walk.path_stack:
		var cycle: Array[String] = walk.path_stack.slice(walk.path_stack.find(dep_path))
		# Keyed the same wherever the walk entered the cycle, so one met from two files lists once.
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
		# A file the depth stopped at must not read as one naming nothing.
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
		# A script's comments name example paths, which are not dependencies.
		if path.get_extension() == "gd":
			content = _code_lines(content)
		elif path.get_extension() in SHADER_KINDS:
			content = _shader_code(content)
		var moved: Dictionary = _moved_by_uid(content)
		var unknown: Dictionary = _unknown_uids(content, path)

		for pattern: String in REFERENCE_PATTERNS:
			var regex: RegEx = GdhPatterns.compiled(pattern)
			for m: RegExMatch in regex.search_all(content):
				var written: String = _resolved(_referenced_path(m.get_string()), path)
				var dep_path: String = str(moved.get(written, written))
				var kind: String = _forward_kind(content, m, path)

				# A uid the project does not know names no file, and the game prints "Unrecognized
				# UID" for it.
				if dep_path.begins_with("uid://"):
					_name(deps, path, dep_path, { "kind": kind })
					continue
				if not dep_path.begins_with("res://"):
					continue
				# A directory or a run-time path start ("res://levels/" + name) names no file.
				if dep_path.get_extension().is_empty():
					continue

				# `addons/` is ordinary, often shipping, content, so it is not built-in.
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


## A script uses another by class_name as surely as by preload. An autoload's global name is the
## same kind of use.
func _name_globals(deps: Array[Dictionary], path: String, content: String) -> void:
	var classes: Dictionary = classes_declared()
	for used: String in classes_used_in(content, classes):
		_name(deps, path, str(classes[used]), { "by_class": used })
	var autoloads: Dictionary = autoloads_declared()
	for used: String in classes_used_in(content, autoloads):
		_name(deps, path, str(autoloads[used]), { "by_autoload": used })


# [param named_by] is the class or autoload name, or for a path its kind, with stale_path when the
# engine loads another.
func _name(deps: Array[Dictionary], path: String, dep_path: String, named_by: Dictionary) -> void:
	if dep_path == path:
		return
	for existing: Dictionary in deps:
		if existing.get("path", "") == dep_path:
			return
	# A uid still written as one is unknown to the project, and the engine prints an error for it.
	var dep_info: Dictionary = {
		"path": dep_path,
		"exists": not dep_path.begins_with("uid://") and FileAccess.file_exists(dep_path),
	}
	dep_info.merge(named_by)
	deps.append(dep_info)


## One that is not global is no name code can use.
func autoloads_declared() -> Dictionary:
	var autoloads: Dictionary = {}
	for property: Dictionary in ProjectSettings.get_property_list():
		var setting: String = str(property.get("name", ""))
		if not setting.begins_with("autoload/"):
			continue
		var value: String = str(ProjectSettings.get_setting(setting))
		if value.begins_with("*"):
			autoloads[setting.trim_prefix("autoload/")] = _resolved(
				value.trim_prefix("*"), "res://project.godot"
			)
	return autoloads


func classes_declared() -> Dictionary:
	if _classes_read:
		return _classes_declared
	_classes_read = true
	for script: String in _files.find_files("res://", ".gd"):
		var declared: String = _declared_class_name(script)
		if not declared.is_empty():
			_classes_declared[declared] = script
	return _classes_declared


## Read from the files, as the class cache is rewritten only by a scan.
func list_script_classes(_params: Dictionary) -> Dictionary:
	var declared: Dictionary = classes_declared()
	var names: Array = declared.keys()
	names.sort()
	var classes: Array[Dictionary] = []
	for name: Variant in names:
		classes.append({ "name": str(name), "path": str(declared[name]) })
	return { "classes": classes, "count": classes.size() }


static func classes_used_in(content: String, classes: Dictionary) -> Array[String]:
	var used: Array[String] = []
	if classes.is_empty():
		return used
	var word: RegEx = GdhPatterns.compiled("[A-Za-z_][A-Za-z0-9_]*")
	for line: String in content.split("\n"):
		for m: RegExMatch in word.search_all(_code_of(line)):
			var name: String = m.get_string()
			if classes.has(name) and not name in used:
				used.append(name)
	return used


func _resolved(written: String, from: String) -> String:
	if written.begins_with("res://"):
		return written
	if written.begins_with("uid://"):
		var found: String = _uid_path(written)
		return written if found.is_empty() else found
	if written.contains("://"):
		return written
	return from.get_base_dir().path_join(written).simplify_path()


# Only an import writes the cache, so on a fresh clone the files' declared uids are the fallback. A
# cached
# path with no file gives way to a file declaring the uid, and is the answer when none does.
func _uid_path(text: String) -> String:
	var id: int = ResourceUID.text_to_id(text)
	if id == ResourceUID.INVALID_ID:
		return ""
	var cached: String = ResourceUID.get_id_path(id) if ResourceUID.has_id(id) else ""
	if FileAccess.file_exists(cached):
		return cached
	return str(_files_by_uid().get(id, cached))


func _files_by_uid() -> Dictionary:
	if _uids_read:
		return _uids_declared
	_uids_read = true
	var declaring: Dictionary = {}
	for file: String in _files.find_files_with_extensions(
		"res://", ["uid", "import"] + GdhResourceFiles.TEXT_RESOURCE_KINDS
	):
		var sidecar: bool = file.get_extension() in ["uid", "import"]
		declaring[file.get_basename() if sidecar else file] = true
	for file: String in declaring:
		if not FileAccess.file_exists(file):
			continue
		var id: int = ResourceUID.text_to_id(str(GdhResourceFiles.uid_of(file).get("uid", "")))
		if id != ResourceUID.INVALID_ID:
			_uids_declared[id] = file
	return _uids_declared


# The engine loads an ext_resource by its uid whenever known, whatever the path says. Every pattern
# reads
# the old path, so paths are mapped before any runs.
func _moved_by_uid(content: String) -> Dictionary:
	var moved: Dictionary = {}
	for line: RegExMatch in GdhPatterns.compiled("\\[ext_resource[^\\]]*\\]").search_all(content):
		var found: String = _loaded_by_uid(line.get_string())
		var at: RegExMatch = GdhPatterns.compiled('path="([^"]+)"').search(line.get_string())
		if at != null and not found.is_empty() and found != at.get_string(1):
			moved[at.get_string(1)] = found
	return moved


# The engine warns the uid is invalid and loads the path, so the walk must say so too.
func _unknown_uids(content: String, from: String) -> Dictionary:
	var unknown: Dictionary = {}
	for line: RegExMatch in GdhPatterns.compiled("\\[ext_resource[^\\]]*\\]").search_all(content):
		var uid: String = _unknown_uid_of(line.get_string())
		var at: RegExMatch = GdhPatterns.compiled('path="([^"]+)"').search(line.get_string())
		if at != null and not uid.is_empty():
			unknown[_resolved(at.get_string(1), from)] = uid
	return unknown


func _unknown_uid_of(entry: String) -> String:
	var uid: RegExMatch = GdhPatterns.compiled('uid="(uid://[^"]+)"').search(entry)
	return "" if uid == null or not _loaded_by_uid(entry).is_empty() else uid.get_string(1)


func _loaded_by_uid(entry: String) -> String:
	var uid: RegExMatch = GdhPatterns.compiled('uid="(uid://[^"]+)"').search(entry)
	if uid == null:
		return ""
	var found: String = _uid_path(uid.get_string(1))
	return found if FileAccess.file_exists(found) else ""


static func _shader_code(content: String) -> String:
	var kept: Array[String] = []
	var length: int = content.length()
	var copied: int = 0
	var at: int = 0
	while at < length:
		var pair: String = content.substr(at, 2)
		if content[at] == '"':
			# Stepped over whole, since an include's res:// holds the // that opens a comment.
			var close: int = content.find('"', at + 1)
			var line_end: int = content.find("\n", at + 1)
			var ends: int = close + 1 if close != -1 else length
			at = line_end if line_end != -1 and line_end < ends else ends
		elif pair == "//" or pair == "/*":
			kept.append(content.substr(copied, at - copied))
			var block: bool = pair == "/*"
			var close: int = content.find("*/" if block else "\n", at + 2)
			var resumes: int = length if close == -1 else (close + 2 if block else close)
			if block:
				kept.append("\n".repeat(content.substr(at, resumes - at).count("\n")))
			at = resumes
			copied = at
		else:
			at += 1
	kept.append(content.substr(copied))
	return "".join(PackedStringArray(kept))


# An ext_resource is read first, since its type or path can hold the word load.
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


# Carries one object through the recursion rather than six positional arguments.
class GdhDependencyWalk:
	var max_depth: int

	var include_built_in: bool

	var references: Dictionary = {}

	## The depth left where each list is shown, and whether the depth cut it short.
	var shown: Dictionary = {}

	var path_stack: Array[String] = []

	var circular_references: Array

	var cycles_seen: Dictionary[String, bool] = {}

	func _init(p_max_depth: int, p_include_built_in: bool, p_circular_references: Array) -> void:
		max_depth = p_max_depth
		include_built_in = p_include_built_in
		circular_references = p_circular_references


class GdhSought:
	var target: Dictionary = {}
	var class_named: String = ""
	var by_class: RegEx = null
	var autoload_named: String = ""
	var by_autoload: RegEx = null
