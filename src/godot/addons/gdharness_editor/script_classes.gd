@tool
extends RefCounted

const GdhEditorFiles = preload("editor_files.gd")
const GdhFileWalk = preload("file_walk.gd")


static func script_at(script_path: String) -> Variant:
	if not ResourceLoader.exists(script_path):
		var missing: String = GdhFileWalk.new().with_nearest_files(
			"No script at %s" % script_path, script_path
		)
		return "%s script_edit create writes a new one there first." % missing
	var script: Script = load(script_path) as Script
	if script == null:
		return "No script loads from %s" % script_path
	return script


static func uncompiled(script: Script, script_path: String) -> String:
	if not str(script.get_instance_base_type()).is_empty():
		return ""
	if script_path.to_lower().ends_with(".cs"):
		return (
			(
				"%s has no built C# class the engine loaded, so it cannot be attached: the project "
				+ "was never built, does not build, or has no class named as the file is. "
				+ "script_diagnostics on it runs dotnet build. An editor open before the first "
				+ "build loads it once restarted."
			)
			% script_path
		)
	if not GdhEditorFiles.editor_serves():
		return (
			(
				"%s does not compile, so it cannot be attached. script_diagnostics on it gives the "
				+ "parser's errors."
			)
			% script_path
		)
	return (
		(
			"%s does not compile in the editor, so it cannot be attached. script_diagnostics on it "
			+ "gives the parser's errors. If they deny a member that another class's file "
			+ "declares, the editor's copy of that class is behind: editor_rescan with "
			+ "reloadScript on that class, then ask again."
		)
		% script_path
	)


static func script_class(type_name: String, kind: String) -> Dictionary:
	for entry: Dictionary in ProjectSettings.get_global_class_list():
		if str(entry.get("class", "")) != type_name:
			continue
		var declaring: String = str(entry.get("path", ""))
		if entry.get("is_abstract", false) == true:
			return {
				"error":
				(
					"%s, declared in %s, is abstract, so nothing can be made of it."
					% [type_name, declaring]
				),
			}
		var script: Script = load(declaring) as Script
		if script == null:
			return {
				"error": "%s is declared in %s, which does not load." % [type_name, declaring],
			}
		var failed: String = uncompiled(script, declaring)
		if not failed.is_empty():
			return { "error": failed }
		var base: String = str(script.get_instance_base_type())
		if not ClassDB.is_parent_class(base, kind):
			return {
				"error":
				(
					"%s, declared in %s, extends %s, which is not a %s."
					% [type_name, declaring, base, kind]
				),
			}
		return { "script": script, "path": declaring, "base": base }
	return {}


static func made_as(type_name: String, given: String, kind: String, argument: String) -> Dictionary:
	if ClassDB.class_exists(type_name):
		return { "type": type_name, "script": given }
	var declared: Dictionary = script_class(type_name, kind)
	if declared.has("error"):
		return declared
	if declared.is_empty():
		return { "type": type_name, "script": given }
	var declaring: String = str(declared["path"])
	if not given.is_empty() and given != declaring:
		return {
			"error":
			(
				"%s %s is the class %s declares, and script names %s: pass one of them."
				% [argument, type_name, declaring, given]
			),
		}
	return { "type": str(declared["base"]), "script": declaring }
