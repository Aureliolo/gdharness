@tool
extends RefCounted

const GdhAnimationBlends = preload("../addons/gdharness_editor/tools/animation_blends.gd")
const GdhAnimationStates = preload("../addons/gdharness_editor/tools/animation_states.gd")
const GdhAnimationTools = preload("../addons/gdharness_editor/tools/animation_tools.gd")
const GdhAnimationTracks = preload("../addons/gdharness_editor/tools/animation_tracks.gd")
const GdhResourceTools = preload("../addons/gdharness_editor/tools/resource_tools.gd")
const GdhSceneCreateSave = preload("../addons/gdharness_editor/tools/scene_create_save.gd")
const GdhSceneReads = preload("../addons/gdharness_editor/tools/scene_reads.gd")
const GdhSceneAdditions = preload("../addons/gdharness_editor/tools/scene_additions.gd")
const GdhSceneMoves = preload("../addons/gdharness_editor/tools/scene_moves.gd")
const GdhSceneRetype = preload("../addons/gdharness_editor/tools/scene_retype.gd")
const GdhScriptRun = preload("../addons/gdharness_editor/tools/script_run.gd")
const GdhScenePropertyWrites = preload("../addons/gdharness_editor/tools/scene_property_writes.gd")
const GdhSceneBranches = preload("../addons/gdharness_editor/tools/scene_branches.gd")
const GdhSceneBatch = preload("../addons/gdharness_editor/tools/scene_batch.gd")
const GdhSignalTools = preload("../addons/gdharness_editor/tools/signal_tools.gd")
const GdhTilesetTools = preload("../addons/gdharness_editor/tools/tileset_tools.gd")
const GdhThemeTools = preload("../addons/gdharness_editor/tools/theme_tools.gd")
const GdhGridmapTools = preload("../addons/gdharness_editor/tools/gridmap_tools.gd")
const GdhMeshTools = preload("../addons/gdharness_editor/tools/mesh_tools.gd")
const GdhEditorFiles = preload("../addons/gdharness_editor/editor_files.gd")
const GdhUnmadeConnections = preload("../addons/gdharness_editor/unmade_connections.gd")
const GdhSceneFile = preload("../addons/gdharness_editor/scene_file.gd")
const GdhSceneUids = preload("../addons/gdharness_editor/scene_uids.gd")
const SCENE_COMMANDS: Dictionary[String, GDScript] = {
	"create_scene": GdhSceneCreateSave,
	"save_scene": GdhSceneCreateSave,
	"add_node": GdhSceneAdditions,
	"get_node_properties": GdhSceneReads,
	"measure_nodes": GdhSceneReads,
	"set_node_properties": GdhScenePropertyWrites,
	"duplicate_node": GdhSceneAdditions,
	"reparent_node": GdhSceneMoves,
	"save_branch": GdhSceneBranches,
	"delete_node": GdhSceneMoves,
	"change_node_type": GdhSceneRetype,
	"bake_navigation": GdhScenePropertyWrites,
	"run_scene_script": GdhScriptRun,
	"batch_nodes": GdhSceneBatch,
}
const SIGNAL_COMMANDS: Array[String] = ["connect_signal", "disconnect_signal", "list_connections"]
const RESOURCE_COMMANDS: Array[String] = [
	"create_resource",
	"modify_resource",
	"create_shader",
]
const THEME_COMMANDS: Array[String] = [
	"set_theme_color",
	"set_theme_font_size",
	"remove_theme_item",
]
const TILESET_COMMANDS: Array[String] = ["create_tileset", "set_tilemap_cells"]
const GRIDMAP_COMMANDS: Array[String] = ["set_gridmap_cells", "create_mesh_library"]
const MESH_COMMANDS: Array[String] = ["add_collision", "bake_csg", "set_multimesh"]
const ANIMATION_COMMANDS: Array[String] = [
	"create_animation",
	"set_animation",
	"rename_animation",
	"remove_animation",
]
const ANIMATION_TRACK_COMMANDS: Array[String] = ["add_animation_track", "remove_animation_track"]
const ANIMATION_BLEND_COMMANDS: Array[String] = [
	"add_blend_node", "add_blend_point", "connect_blend",
]
const ANIMATION_STATE_COMMANDS: Array[String] = [
	"add_animation_state",
	"connect_animation_states",
	"remove_animation_state",
	"disconnect_animation_states",
]


static func run(params: Dictionary) -> Dictionary:
	var command: String = str(params.get("command", ""))
	var given: Variant = params.get("arguments", {})
	if not given is Dictionary:
		return { "ok": false, "error": "arguments must be an object." }
	var arguments: Dictionary = given
	GdhEditorFiles.operating = true
	var tools: Node = null
	if command in SCENE_COMMANDS:
		tools = SCENE_COMMANDS[command].new()
	elif command in SIGNAL_COMMANDS:
		tools = GdhSignalTools.new()
	elif command in RESOURCE_COMMANDS:
		tools = GdhResourceTools.new()
	elif command in THEME_COMMANDS:
		tools = GdhThemeTools.new()
	elif command in TILESET_COMMANDS:
		tools = GdhTilesetTools.new()
	elif command in GRIDMAP_COMMANDS:
		tools = GdhGridmapTools.new()
	elif command in MESH_COMMANDS:
		tools = GdhMeshTools.new()
	elif command in ANIMATION_COMMANDS:
		tools = GdhAnimationTools.new()
	elif command in ANIMATION_TRACK_COMMANDS:
		tools = GdhAnimationTracks.new()
	elif command in ANIMATION_BLEND_COMMANDS:
		tools = GdhAnimationBlends.new()
	elif command in ANIMATION_STATE_COMMANDS:
		tools = GdhAnimationStates.new()
	else:
		return { "ok": false, "error": "No editor tool runs headless as " + command }
	var answer: Variant = tools.call(command, arguments)
	tools.free()
	if answer is Dictionary:
		var answered: Dictionary = answer
		return _with_notes(answered)
	return {
		"ok": false,
		"error": "%s answered %s rather than an object." % [command, type_string(typeof(answer))],
	}


static func _with_notes(answered: Dictionary) -> Dictionary:
	if GdhSceneFile.scripts_changed and not answered.get("ok", false):
		answered["scriptsChangedAtInstance"] = true
	if not GdhSceneFile.also_saved.is_empty():
		answered["alsoSaved"] = GdhSceneFile.also_saved.duplicate(true)
	if not GdhUnmadeConnections.unmade_note.is_empty():
		answered["unmadeConnections"] = GdhUnmadeConnections.unmade_note
	if not GdhSceneUids.by_path.is_empty():
		var one: bool = GdhSceneUids.by_path.size() == 1
		answered["namedByPath"] = (
			(
				"This saved %s by path, because the project's uid cache does not hold %s "
				+ "until the project is scanned. A path loads the same. project_import "
				+ "refresh_uids scans the project, so later writes name %s by uid."
			)
			% [
				", ".join(GdhSceneUids.by_path),
				"its uid" if one else "their uids",
				"it" if one else "them",
			]
		)
	return answered
