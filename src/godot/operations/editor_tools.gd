@tool
extends RefCounted
## The editor addon's scene and resource tools, run by a headless engine for a project no editor
## serves.
##
## They are the editor's own scripts, loaded from beside these operations in the package, so a write
## made here passes the same checks and answers in the same shape. What the engine does that an
## editor does not, running every script, is put back in scene_file.gd and headless_check.gd.
## A write the scene's own scripts changed as it was instanced is answered with
## scriptsChangedAtInstance, and the server runs it once more on an engine started with --editor,
## which leaves a script that is not a tool as a placeholder as an editor does. The tool scripts are
## tools themselves because that engine instances nothing else.

const GdhAnimationStates = preload("../addons/gdharness_editor/tools/animation_states.gd")
const GdhAnimationTools = preload("../addons/gdharness_editor/tools/animation_tools.gd")
const GdhAnimationTracks = preload("../addons/gdharness_editor/tools/animation_tracks.gd")
const GdhResourceTools = preload("../addons/gdharness_editor/tools/resource_tools.gd")
const GdhSceneTools = preload("../addons/gdharness_editor/tools/scene_tools.gd")
const GdhSignalTools = preload("../addons/gdharness_editor/tools/signal_tools.gd")
const GdhTilesetTools = preload("../addons/gdharness_editor/tools/tileset_tools.gd")
const GdhSceneFile = preload("../addons/gdharness_editor/scene_file.gd")
const GdhSceneUids = preload("../addons/gdharness_editor/scene_uids.gd")
const SCENE_COMMANDS: Array[String] = [
	"create_scene",
	"save_scene",
	"add_node",
	"get_node_properties",
	"set_node_properties",
	"duplicate_node",
	"reparent_node",
	"save_branch",
	"delete_node",
	"change_node_type",
	"bake_navigation",
]
const SIGNAL_COMMANDS: Array[String] = ["connect_signal", "disconnect_signal", "list_connections"]
const RESOURCE_COMMANDS: Array[String] = [
	"create_resource",
	"modify_resource",
	"create_shader",
	"set_theme_color",
	"set_theme_font_size",
	"remove_theme_item",
]
const TILESET_COMMANDS: Array[String] = ["create_tileset", "set_tilemap_cells"]
const ANIMATION_COMMANDS: Array[String] = [
	"create_animation",
	"set_animation",
	"rename_animation",
	"remove_animation",
]
const ANIMATION_TRACK_COMMANDS: Array[String] = ["add_animation_track", "remove_animation_track"]
const ANIMATION_STATE_COMMANDS: Array[String] = [
	"add_animation_state",
	"connect_animation_states",
	"remove_animation_state",
	"disconnect_animation_states",
]


## Runs the tool [code]command[/code] names with [code]arguments[/code], answering what it answers.
static func run(params: Dictionary) -> Dictionary:
	var command: String = str(params.get("command", ""))
	var given: Variant = params.get("arguments", {})
	if not given is Dictionary:
		return { "ok": false, "error": "arguments must be an object." }
	var arguments: Dictionary = given
	GdhSceneFile.operating = true
	var tools: Node = null
	if command in SCENE_COMMANDS:
		tools = GdhSceneTools.new()
	elif command in SIGNAL_COMMANDS:
		tools = GdhSignalTools.new()
	elif command in RESOURCE_COMMANDS:
		tools = GdhResourceTools.new()
	elif command in TILESET_COMMANDS:
		tools = GdhTilesetTools.new()
	elif command in ANIMATION_COMMANDS:
		tools = GdhAnimationTools.new()
	elif command in ANIMATION_TRACK_COMMANDS:
		tools = GdhAnimationTracks.new()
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


## [param answered] with what the call's saves and refusals leave to say.
static func _with_notes(answered: Dictionary) -> Dictionary:
	if GdhSceneFile.scripts_changed and not answered.get("ok", false):
		answered["scriptsChangedAtInstance"] = true
	if not GdhSceneFile.also_saved.is_empty():
		answered["alsoSaved"] = GdhSceneFile.also_saved.duplicate(true)
	if not GdhSceneFile.unmade_note.is_empty():
		answered["unmadeConnections"] = GdhSceneFile.unmade_note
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
