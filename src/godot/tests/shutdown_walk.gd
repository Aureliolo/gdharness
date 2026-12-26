extends RefCounted

const WALK_BEGAN: String = "gdharness: the engine's shutdown began clearing scripts"
const WALK_ENDED: String = "gdharness: the engine's shutdown cleared every script"
const WALK_HOLD: StringName = &"gdharness_scripts_held_past_the_shutdown_walk"


static func guarded(version: Dictionary = Engine.get_version_info()) -> bool:
	var major: int = version.get("major", 0)
	var minor: int = version.get("minor", 0)
	return major == 4 and minor < 8


static func marker(said: String) -> Array[GDScript]:
	var printing: GDScript = GDScript.new()
	printing.source_code = (
		'extends RefCounted\n\nvar said: String = ""\n\n\nfunc _notification(what: int) -> '
		+ "void:\n\tif what == NOTIFICATION_PREDELETE:\n\t\tprint(said)\n"
	)
	var marking: GDScript = GDScript.new()
	marking.source_code = (
		"extends RefCounted\n\nstatic var kept: RefCounted = null\n"
		+ "static var printing: RefCounted = null\n"
	)
	if printing.reload() != OK or marking.reload() != OK:
		push_error("gdharness test could not make the marker of the engine's shutdown: " + said)
		return []
	var instance: Object = printing.new()
	instance.set("said", said)
	marking.set("kept", marking.new())
	marking.set("printing", instance)
	return [printing, marking]


static func hold(also: Array[GDScript]) -> void:
	var held: Array[GDScript] = also.duplicate()
	var own: Script = preload("shutdown_walk.gd")
	var pending: PackedStringArray = ["res://", own.resource_path.get_base_dir()]
	while not pending.is_empty():
		var directory: String = pending[pending.size() - 1]
		pending.remove_at(pending.size() - 1)
		var at: DirAccess = DirAccess.open(directory)
		if at == null:
			continue
		for file: String in at.get_files():
			var path: String = directory.path_join(file)
			if file.ends_with(".gd") and ResourceLoader.has_cached(path):
				var script: GDScript = ResourceLoader.get_cached_ref(path) as GDScript
				if script != null:
					held.append(script)
		for inner: String in at.get_directories():
			if not inner.begins_with("."):
				var _inner: bool = pending.append(directory.path_join(inner))
	ThemeDB.set_meta(WALK_HOLD, held)
