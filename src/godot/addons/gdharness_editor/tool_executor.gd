@tool
extends Node

const GdhUnmadeConnections = preload("unmade_connections.gd")
const GdhSceneFile = preload("scene_file.gd")
const GdhShownScene = preload("shown_scene.gd")
const GdhSceneCreateSave = preload("tools/scene_create_save.gd")
const GdhSceneReads = preload("tools/scene_reads.gd")
const GdhSceneAdditions = preload("tools/scene_additions.gd")
const GdhSceneMoves = preload("tools/scene_moves.gd")
const GdhSceneRetype = preload("tools/scene_retype.gd")
const GdhScenePropertyWrites = preload("tools/scene_property_writes.gd")
const GdhSceneBranches = preload("tools/scene_branches.gd")
const GdhSceneBatch = preload("tools/scene_batch.gd")
const GdhSignalTools = preload("tools/signal_tools.gd")
const GdhResourceTools = preload("tools/resource_tools.gd")
const GdhTilesetTools = preload("tools/tileset_tools.gd")
const GdhThemeTools = preload("tools/theme_tools.gd")
const GdhAnimationBlends = preload("tools/animation_blends.gd")
const GdhGridmapTools = preload("tools/gridmap_tools.gd")
const GdhMeshTools = preload("tools/mesh_tools.gd")
const GdhAnimationStates = preload("tools/animation_states.gd")
const GdhAnimationTools = preload("tools/animation_tools.gd")
const GdhAnimationTracks = preload("tools/animation_tracks.gd")
const GdhPlayTools = preload("tools/play_tools.gd")
const GdhClassTools = preload("tools/class_tools.gd")
const GdhSettingsTools = preload("tools/settings_tools.gd")
const GdhFilesystemTools = preload("tools/filesystem_tools.gd")
const GdhProfileTools = preload("tools/profile_tools.gd")
const GdhViewTools = preload("tools/view_tools.gd")
const GdhWorkspaceTools = preload("tools/workspace_tools.gd")
const GdhScriptRun = preload("tools/script_run.gd")
const GdhUndoTools = preload("tools/undo_tools.gd")

var _editor_plugin: EditorPlugin = null
var _scene_create_save: GdhSceneCreateSave = null
var _scene_reads: GdhSceneReads = null
var _scene_additions: GdhSceneAdditions = null
var _scene_moves: GdhSceneMoves = null
var _scene_retype: GdhSceneRetype = null
var _scene_property_writes: GdhScenePropertyWrites = null
var _scene_branches: GdhSceneBranches = null
var _scene_batch: GdhSceneBatch = null
var _signal_tools: GdhSignalTools = null
var _resource_tools: GdhResourceTools = null
var _tileset_tools: GdhTilesetTools = null
var _theme_tools: GdhThemeTools = null
var _animation_blends: GdhAnimationBlends = null
var _gridmap_tools: GdhGridmapTools = null
var _mesh_tools: GdhMeshTools = null
var _animation_states: GdhAnimationStates = null
var _animation_tools: GdhAnimationTools = null
var _animation_tracks: GdhAnimationTracks = null
var _play_tools: GdhPlayTools = null
var _class_tools: GdhClassTools = null
var _settings_tools: GdhSettingsTools = null
var _filesystem_tools: GdhFilesystemTools = null
var _profile_tools: GdhProfileTools = null
var _view_tools: GdhViewTools = null
var _workspace_tools: GdhWorkspaceTools = null
var _script_run: GdhScriptRun = null
var _undo_tools: GdhUndoTools = null
var _tool_map: Dictionary = {}
var _initialized: bool = false


func set_editor_plugin(plugin: EditorPlugin) -> void:
	_editor_plugin = plugin
	_init_tools()
	_resource_tools.set_editor_plugin(plugin)
	_tileset_tools.set_editor_plugin(plugin)
	_theme_tools.set_editor_plugin(plugin)
	_gridmap_tools.set_editor_plugin(plugin)
	_animation_tools.set_editor_plugin(plugin)
	_animation_states.set_editor_plugin(plugin)
	_animation_blends.set_editor_plugin(plugin)
	_animation_tracks.set_editor_plugin(plugin)
	_play_tools.set_editor_plugin(plugin)
	_class_tools.set_editor_plugin(plugin)
	_filesystem_tools.set_editor_plugin(plugin)
	_profile_tools.set_editor_plugin(plugin)
	_view_tools.set_editor_plugin(plugin)
	_undo_tools.set_editor_plugin(plugin, _settings_tools)


func _init_tools() -> void:
	if _initialized:
		return
	_initialized = true

	_scene_create_save = GdhSceneCreateSave.new()
	_scene_create_save.name = "SceneCreateSave"
	add_child(_scene_create_save)

	_scene_reads = GdhSceneReads.new()
	_scene_reads.name = "SceneReads"
	add_child(_scene_reads)

	_scene_additions = GdhSceneAdditions.new()
	_scene_additions.name = "SceneAdditions"
	add_child(_scene_additions)

	_scene_moves = GdhSceneMoves.new()
	_scene_moves.name = "SceneMoves"
	add_child(_scene_moves)

	_scene_retype = GdhSceneRetype.new()
	_scene_retype.name = "SceneRetype"
	add_child(_scene_retype)

	_scene_property_writes = GdhScenePropertyWrites.new()
	_scene_property_writes.name = "ScenePropertyWrites"
	add_child(_scene_property_writes)

	_scene_branches = GdhSceneBranches.new()
	_scene_branches.name = "SceneBranches"
	add_child(_scene_branches)

	_scene_batch = GdhSceneBatch.new()
	_scene_batch.name = "SceneBatch"
	add_child(_scene_batch)

	_signal_tools = GdhSignalTools.new()
	_signal_tools.name = "SignalTools"
	add_child(_signal_tools)

	_resource_tools = GdhResourceTools.new()
	_resource_tools.name = "ResourceTools"
	add_child(_resource_tools)

	_tileset_tools = GdhTilesetTools.new()
	_tileset_tools.name = "TilesetTools"
	add_child(_tileset_tools)

	_theme_tools = GdhThemeTools.new()
	_theme_tools.name = "ThemeTools"
	add_child(_theme_tools)

	_gridmap_tools = GdhGridmapTools.new()
	_gridmap_tools.name = "GridmapTools"
	add_child(_gridmap_tools)

	_mesh_tools = GdhMeshTools.new()
	_mesh_tools.name = "MeshTools"
	add_child(_mesh_tools)

	_animation_tools = GdhAnimationTools.new()
	_animation_tools.name = "AnimationTools"
	add_child(_animation_tools)

	_animation_blends = GdhAnimationBlends.new()
	_animation_blends.name = "AnimationBlends"
	add_child(_animation_blends)

	_animation_states = GdhAnimationStates.new()
	_animation_states.name = "AnimationStates"
	add_child(_animation_states)

	_animation_tracks = GdhAnimationTracks.new()
	_animation_tracks.name = "AnimationTracks"
	add_child(_animation_tracks)

	_play_tools = GdhPlayTools.new()
	_play_tools.name = "PlayTools"
	add_child(_play_tools)

	_class_tools = GdhClassTools.new()
	_class_tools.name = "ClassTools"
	add_child(_class_tools)

	_settings_tools = GdhSettingsTools.new()
	_settings_tools.name = "SettingsTools"
	add_child(_settings_tools)

	_filesystem_tools = GdhFilesystemTools.new()
	_filesystem_tools.name = "FilesystemTools"
	add_child(_filesystem_tools)

	_profile_tools = GdhProfileTools.new()
	_profile_tools.name = "ProfileTools"
	add_child(_profile_tools)

	_view_tools = GdhViewTools.new()
	_view_tools.name = "ViewTools"
	add_child(_view_tools)

	_workspace_tools = GdhWorkspaceTools.new()
	_workspace_tools.name = "WorkspaceTools"
	add_child(_workspace_tools)
	_script_run = GdhScriptRun.new()
	_script_run.name = "ScriptRun"
	add_child(_script_run)
	_undo_tools = GdhUndoTools.new()
	_undo_tools.name = "UndoTools"
	add_child(_undo_tools)

	_tool_map = {
		"create_scene": [_scene_create_save, "create_scene"],
		"run_scene_script": [_script_run, "run_scene_script"],
		"list_scene_nodes": [_scene_reads, "list_scene_nodes"],
		"add_node": [_scene_additions, "add_node"],
		"delete_node": [_scene_moves, "delete_node"],
		"change_node_type": [_scene_retype, "change_node_type"],
		"duplicate_node": [_scene_additions, "duplicate_node"],
		"reparent_node": [_scene_moves, "reparent_node"],
		"save_branch": [_scene_branches, "save_branch"],
		"batch_nodes": [_scene_batch, "batch_nodes"],
		"set_node_properties": [_scene_property_writes, "set_node_properties"],
		"get_node_properties": [_scene_reads, "get_node_properties"],
		"measure_nodes": [_scene_reads, "measure_nodes"],
		"bake_navigation": [_scene_property_writes, "bake_navigation"],
		"save_scene": [_scene_create_save, "save_scene"],
		"connect_signal": [_signal_tools, "connect_signal"],
		"disconnect_signal": [_signal_tools, "disconnect_signal"],
		"list_connections": [_signal_tools, "list_connections"],
		"rescan_filesystem": [_filesystem_tools, "rescan_filesystem"],
		"scan_status": [_filesystem_tools, "scan_status"],
		"reimport_files": [_filesystem_tools, "reimport_files"],
		"files_moved": [_filesystem_tools, "files_moved"],
		"global_classes": [_class_tools, "global_classes"],
		"reload_script": [_class_tools, "reload_script"],
		"scripts_behind": [_class_tools, "scripts_behind"],
		"get_project_setting": [_settings_tools, "get_project_setting"],
		"get_editor_setting": [_settings_tools, "get_editor_setting"],
		"set_editor_setting": [_settings_tools, "set_editor_setting"],
		"adopt_project_settings": [_settings_tools, "adopt_project_settings"],
		"adopt_audio_bus_layout": [_settings_tools, "adopt_audio_bus_layout"],
		"create_resource": [_resource_tools, "create_resource"],
		"modify_resource": [_resource_tools, "modify_resource"],
		"read_resource": [_resource_tools, "read_resource"],
		"create_shader": [_resource_tools, "create_shader"],
		"create_tileset": [_tileset_tools, "create_tileset"],
		"set_tilemap_cells": [_tileset_tools, "set_tilemap_cells"],
		"set_gridmap_cells": [_gridmap_tools, "set_gridmap_cells"],
		"create_mesh_library": [_gridmap_tools, "create_mesh_library"],
		"add_collision": [_mesh_tools, "add_collision"],
		"bake_csg": [_mesh_tools, "bake_csg"],
		"set_multimesh": [_mesh_tools, "set_multimesh"],
		"set_theme_color": [_theme_tools, "set_theme_color"],
		"set_theme_font_size": [_theme_tools, "set_theme_font_size"],
		"remove_theme_item": [_theme_tools, "remove_theme_item"],
		"play_scene": [_play_tools, "play_scene"],
		"restart_editor": [_play_tools, "restart_editor"],
		"quit_editor": [_play_tools, "quit_editor"],
		"editor_servers": [_play_tools, "editor_servers"],
		"stop_playing": [_play_tools, "stop_playing"],
		"playing_status": [_play_tools, "playing_status"],
		"profile_start": [_profile_tools, "profile_start"],
		"profile_read": [_profile_tools, "profile_read"],
		"error_breaks": [_profile_tools, "error_breaks"],
		"capture_editor_view": [_view_tools, "capture_editor_view"],
		"read_selection": [_workspace_tools, "read_selection"],
		"select_nodes": [_workspace_tools, "select_nodes"],
		"list_open_scenes": [_workspace_tools, "list_open_scenes"],
		"open_scene": [_workspace_tools, "open_scene"],
		"close_scene": [_workspace_tools, "close_scene"],
		"read_open_script": [_workspace_tools, "read_open_script"],
		"open_script": [_workspace_tools, "open_script"],
		"show_message": [_workspace_tools, "show_message"],
		"show_main_screen": [_workspace_tools, "show_main_screen"],
		"record_undo": [_undo_tools, "record_undo"],
		"read_animations": [_animation_tools, "read_animations"],
		"read_animation_states": [_animation_tools, "read_animation_states"],
		"create_animation": [_animation_tools, "create_animation"],
		"add_animation_track": [_animation_tracks, "add_animation_track"],
		"remove_animation_track": [_animation_tracks, "remove_animation_track"],
		"set_animation": [_animation_tools, "set_animation"],
		"rename_animation": [_animation_tools, "rename_animation"],
		"remove_animation": [_animation_tools, "remove_animation"],
		"add_blend_node": [_animation_blends, "add_blend_node"],
		"add_blend_point": [_animation_blends, "add_blend_point"],
		"connect_blend": [_animation_blends, "connect_blend"],
		"add_animation_state": [_animation_states, "add_animation_state"],
		"connect_animation_states": [_animation_states, "connect_animation_states"],
		"remove_animation_state": [_animation_states, "remove_animation_state"],
		"disconnect_animation_states": [_animation_states, "disconnect_animation_states"],
	}


func showing() -> String:
	return GdhShownScene.doing()


func execute_tool(tool_name: String, args: Dictionary) -> Dictionary:
	if not _tool_map.has(tool_name):
		return { "ok": false, "error": "Unknown tool: " + tool_name }

	var handler: Array = _tool_map[tool_name]
	var node: Node = handler[0]
	var method: String = handler[1]

	if not node.has_method(method):
		return { "ok": false, "error": "Tool method not found: %s.%s" % [node.name, method] }

	GdhSceneFile.clear_call_notes()
	var result: Variant = await node.call(method, args)
	if result is Dictionary:
		var answered: Dictionary = result
		if not GdhSceneFile.also_saved.is_empty():
			answered["alsoSaved"] = GdhSceneFile.also_saved.duplicate(true)
			GdhSceneFile.also_saved.clear()
		var unmade: String = GdhUnmadeConnections.take_unmade_note()
		if not unmade.is_empty():
			answered["unmadeConnections"] = unmade
		return answered

	return { "ok": false, "error": "Invalid tool result from: " + tool_name }
