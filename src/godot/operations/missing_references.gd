extends RefCounted

const GdhPatterns = preload("patterns.gd")
const GdhFileWalk = preload("file_walk.gd")
const GdhResourceFiles = preload("resource_files.gd")
const GdhSourceText = preload("source_text.gd")
const GdhProjectNames = preload("project_names.gd")
const PROJECT_FILE: String = "res://project.godot"

var _files: GdhFileWalk = GdhFileWalk.new()
var _names: GdhProjectNames = GdhProjectNames.new()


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
		var moved: Dictionary = _names.moved_by_uid(content)
		for line: RegExMatch in GdhPatterns.compiled("\\[ext_resource[^\\]]*\\]").search_all(
			content
		):
			var at: RegExMatch = GdhPatterns.compiled('path="([^"]+)"').search(line.get_string())
			if at == null or moved.has(at.get_string(1)):
				continue
			var path: String = _names.resolved(at.get_string(1), file)
			if FileAccess.file_exists(path):
				continue
			var naming: Array = missing.get_or_add(path, [])
			if not file in naming:
				naming.append(file)
	for path: String in _named_by_settings():
		var naming: Array = missing.get_or_add(path, [])
		if not PROJECT_FILE in naming:
			naming.append(PROJECT_FILE)
	var paths: Array = missing.keys()
	paths.sort()
	var found: Array[Dictionary] = []
	for path: String in paths:
		var naming: Array = missing[path]
		naming.sort()
		found.append({ "path": path, "referenced_by": naming })
	return found


func _loaded_and_missing(script: String) -> Array[String]:
	var loaded: Array[String] = []
	var named: Dictionary = {}
	for code: String in GdhSourceText.code_by_line(FileAccess.get_file_as_string(script)):
		if not code.contains("load("):
			for literal: String in GdhSourceText.string_literals(code):
				named[_names.resolved(literal, script)] = true
			continue
		var calls: Dictionary = {}
		for loading: RegExMatch in (
			GdhPatterns
			.compiled("(?:(?<![\\w.])|ResourceLoader\\.)load\\(\\s*(?=[\"'])")
			.search_all(code)
		):
			calls[loading.get_end()] = true
		for literal: RegExMatch in (
			GdhPatterns.compiled(GdhSourceText.STRING_LITERAL).search_all(code)
		):
			var single: String = literal.get_string(2)
			var path: String = _names.resolved(
				literal.get_string(1) if single.is_empty() else single, script
			)
			if calls.has(literal.get_start()):
				loaded.append(path)
			else:
				named[path] = true
	var missing: Array[String] = []
	for path: String in loaded:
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
