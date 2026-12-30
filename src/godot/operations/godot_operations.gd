#!/usr/bin/env -S godot --headless --script
extends SceneTree

const GdhAnimationReads = preload("animation_reads.gd")
const GdhAudioBuses = preload("audio_buses.gd")
const GdhClassCache = preload("class_cache.gd")
const GdhClassDbQueries = preload("classdb_queries.gd")
const GdhDependencies = preload("dependencies.gd")
const GdhProjectNames = preload("project_names.gd")
const GdhResourceUsages = preload("resource_usages.gd")
const GdhExportPresets = preload("export_presets.gd")
const GdhExportOptions = preload("export_options.gd")
const GdhPresetEdits = preload("preset_edits.gd")
const GdhResourceReads = preload("resource_reads.gd")
const GdhSceneFileReads = preload("scene_file_reads.gd")
const GdhGdscriptAnalysis = preload("gdscript_analysis.gd")
const GdhGdscriptCreation = preload("gdscript_creation.gd")
const GdhGdscriptModification = preload("gdscript_modification.gd")
const GdhImportOptions = preload("import_options.gd")
const GdhImportStatus = preload("import_status.gd")
const GdhProjectValidation = preload("project_validation.gd")
const GdhInputActions = preload("input_actions.gd")
const GdhLog = preload("logger.gd")
const GdhPlugins = preload("plugins.gd")
const GdhProjectConfig = preload("project_config.gd")
const GdhProjectDiagnostics = preload("project_diagnostics.gd")
const GdhRead = preload("reading.gd")
const GdhRenameChecks = preload("rename_checks.gd")
const GdhResourceFiles = preload("resource_files.gd")
const GdhScriptCheck = preload("script_check.gd")
const ANSWERED: String = "[gdharness] answered"
const WAITING: String = "[gdharness] waiting for the autoloads"
const BEGUN: String = "[gdharness] begun"
const UNREADABLE_CLASS_LIST: String = "[gdharness] the class list could not be read"
const AFTER_THE_AUTOLOADS: Array[String] = [
	"check_scripts",
	"check_warnings",
	"create_script",
	# An exporter made in _init, before an editor's main loop has started, crashes the engine.
	"export_options",
	"modify_script",
	"read_animation_states",
	"read_animations",
	"read_resource",
	"read_scene_tree",
	"run_editor_tool",
]

var _log: GdhLog


func _init() -> void:
	var args: PackedStringArray = OS.get_cmdline_args()
	_log = GdhLog.new("--debug-godot" in args)

	var script_index: int = args.find("--script")
	if script_index == -1:
		_log.error("Could not find --script argument")
		quit(1)
		return

	var params_index: int = script_index + 3
	var answer_index: int = script_index + 4
	if args.size() <= answer_index:
		_log.error("Usage: godot_operations.gd <operation> @file:<params.json> <answer.json>")
		_log.error("Not enough command-line arguments provided.")
		quit(1)
		return

	_log.debug("All arguments: " + str(args))

	var operation: String = args[script_index + 2]
	var read: Variant = _read_params(args[params_index])
	if not read is Dictionary:
		quit(1)
		return
	# Through a typed local: a Variant handed to a Dictionary parameter fails to compile under a
	# project's unsafe_call_argument as error.
	var params: Dictionary = read

	_log.info("Executing operation: " + operation)
	if operation == "check_warnings":
		GdhScriptCheck.raise_warnings()

	var answer_path: String = args[answer_index]
	if operation in AFTER_THE_AUTOLOADS:
		printerr(WAITING)
		var waiting: int = process_frame.connect(
			_answer_after_the_autoloads.bind(operation, params, answer_path), CONNECT_ONE_SHOT
		)
		if waiting != OK:
			_log.error("Could not wait for the project's autoloads: " + error_string(waiting))
			quit(1)
		return
	_answer(operation, params, answer_path)


func _answer_after_the_autoloads(
	operation: String, params: Dictionary, answer_path: String
) -> void:
	printerr(BEGUN)
	_answer(operation, params, answer_path)


func _answer(operation: String, params: Dictionary, answer_path: String) -> void:
	if operation != "refresh_class_cache" and GdhClassCache.list_unreadable():
		printerr(UNREADABLE_CLASS_LIST)
	var payload: Dictionary = _run(operation, params)
	if payload.is_empty():
		quit(1)
		return

	var answer: FileAccess = FileAccess.open(answer_path, FileAccess.WRITE)
	if answer == null:
		_log.error(
			(
				"Could not write the answer to "
				+ answer_path
				+ ": "
				+ error_string(FileAccess.get_open_error())
			)
		)
		quit(1)
		return
	var written: bool = answer.store_string(JSON.stringify(payload, "", false, true))
	answer.close()
	if not written:
		_log.error("Could not write the answer to " + answer_path)
		quit(1)
		return
	printerr(ANSWERED)
	quit()


# Parameters arrive as a JSON file path, as a blob on argv runs into Windows parsing of \t, \r and
# \" whatever the quoting.
func _read_params(argument: String) -> Variant:
	var params_json: String = argument

	if params_json.begins_with("@file:"):
		var params_file_path: String = params_json.substr(6)
		var params_file: FileAccess = FileAccess.open(params_file_path, FileAccess.READ)
		if params_file == null:
			_log.error("Failed to open params file: " + params_file_path)
			return null
		params_json = params_file.get_as_text()
		params_file.close()

	_log.debug("Params JSON: " + params_json)

	var json: JSON = JSON.new()
	if json.parse(params_json) != OK:
		_log.error("Failed to parse JSON parameters: " + params_json)
		_log.error(
			"JSON Error: " + json.get_error_message() + " at line " + str(json.get_error_line())
		)
		return null

	var params: Variant = json.get_data()
	if not params is Dictionary:
		_log.error("Parameters must be a JSON object: " + params_json)
		return null
	return params


func _run(operation: String, params: Dictionary) -> Dictionary:
	var payload: Dictionary = {}

	match operation:
		"get_uid":
			payload = GdhResourceFiles.new(_log).get_uid(params)
		"refresh_class_cache":
			payload = GdhClassCache.new(_log).refresh_class_cache(params)
		"read_scene_tree":
			payload = _read(_scene_tree(params))
		"read_resource":
			payload = _read(
				GdhResourceReads.resource(
					str(params.get("resource_path", "")),
					GdhRead.as_bool(params.get("include_defaults", false))
				)
			)
		"read_animations":
			payload = _read(
				GdhAnimationReads.scene_animations(
					str(params.get("scene_path", "")),
					str(params.get("player_node_path", ".")),
					str(params.get("animation_name", ""))
				)
			)
		"read_animation_states":
			payload = _read(
				GdhAnimationReads.scene_states(
					str(params.get("scene_path", "")),
					str(params.get("anim_tree_path", "")),
					str(params.get("state_machine_path", ""))
				)
			)

		"run_editor_tool":
			payload = _read(_editor_tool(params))

		"get_import_status":
			payload = GdhImportStatus.new(_log).get_import_status(params)
		"get_import_options":
			payload = GdhImportOptions.new(_log).get_import_options(params)
		"set_import_options":
			payload = GdhImportOptions.new(_log).set_import_options(params)
		"list_export_presets":
			payload = GdhExportPresets.new(_log).list_export_presets(params)
		"add_export_preset":
			payload = GdhExportPresets.new(_log).add_export_preset(params)
		"set_export_preset":
			payload = GdhPresetEdits.new(_log).set_export_preset(params)
		"remove_export_preset":
			payload = GdhExportPresets.new(_log).remove_export_preset(params)
		"export_options":
			payload = GdhExportOptions.new(_log).export_options(params)
		"validate_project":
			payload = GdhProjectValidation.new(_log).validate_project(params)

		"get_dependencies":
			payload = GdhDependencies.new(_log).get_dependencies(params)
		"project_graph":
			payload = GdhDependencies.new(_log).project_graph(params)
		"stamp_uids":
			payload = GdhResourceFiles.new(_log).stamp_uids(params)
		"find_resource_usages":
			payload = GdhResourceUsages.new(_log).find_resource_usages(params)
		"list_script_classes":
			payload = GdhProjectNames.new().list_script_classes(params)
		"get_project_health":
			payload = GdhProjectDiagnostics.new(_log).get_project_health(params)

		"get_project_setting":
			payload = GdhProjectConfig.new(_log).get_project_setting(params)
		"set_project_setting":
			payload = GdhProjectConfig.new(_log).set_project_setting(params)
		"unset_project_setting":
			payload = GdhProjectConfig.new(_log).unset_project_setting(params)
		"add_autoload":
			payload = GdhProjectConfig.new(_log).add_autoload(params)
		"remove_autoload":
			payload = GdhProjectConfig.new(_log).remove_autoload(params)
		"list_autoloads":
			payload = GdhProjectConfig.new(_log).list_autoloads(params)
		"set_main_scene":
			payload = GdhProjectConfig.new(_log).set_main_scene(params)

		"create_script":
			payload = GdhGdscriptCreation.new(_log).create_gdscript(params)
		"modify_script":
			payload = GdhGdscriptModification.new(_log).modify_gdscript(params)
		"get_script_info":
			payload = GdhGdscriptAnalysis.new(_log).get_gdscript_info(params)
		"names_taken":
			payload = GdhRenameChecks.new().names_taken(params)
		"check_scripts":
			payload = GdhScriptCheck.new().check_scripts(params)
		"check_warnings":
			payload = GdhScriptCheck.new().check_warnings(params)

		"list_plugins":
			payload = GdhPlugins.new(_log).list_plugins(params)
		"enable_plugin":
			payload = GdhPlugins.new(_log).enable_plugin(params)
		"disable_plugin":
			payload = GdhPlugins.new(_log).disable_plugin(params)
		"add_input_action":
			payload = GdhInputActions.new(_log).add_input_action(params)
		"remove_input_action":
			payload = GdhInputActions.new(_log).remove_input_action(params)
		"list_input_actions":
			payload = GdhInputActions.new(_log).list_input_actions(params)

		"create_audio_bus":
			payload = GdhAudioBuses.new(_log).create_audio_bus(params)
		"remove_audio_bus":
			payload = GdhAudioBuses.new(_log).remove_audio_bus(params)
		"get_audio_buses":
			payload = GdhAudioBuses.new(_log).get_audio_buses(params)
		"set_audio_bus_effect":
			payload = GdhAudioBuses.new(_log).set_audio_bus_effect(params)
		"set_audio_bus_volume":
			payload = GdhAudioBuses.new(_log).set_audio_bus_volume(params)
		"rename_audio_bus":
			payload = GdhAudioBuses.new(_log).rename_audio_bus(params)
		"set_audio_bus_send":
			payload = GdhAudioBuses.new(_log).set_audio_bus_send(params)

		"query_classes":
			payload = GdhClassDbQueries.new(_log).query_classes(params)
		"query_class_info":
			payload = GdhClassDbQueries.new(_log).query_class_info(params)
		"inspect_inheritance":
			payload = GdhClassDbQueries.new(_log).inspect_inheritance(params)

		_:
			_log.error("Unknown operation: " + operation)

	return payload


func _editor_tool(params: Dictionary) -> Dictionary:
	var own: Script = get_script()
	var path: String = own.resource_path.get_base_dir().path_join("editor_tools.gd")
	var tools: Script = ResourceLoader.load(path, "Script")
	if tools == null or not tools.can_instantiate():
		return { "ok": false, "error": "The editor tools did not load from %s." % path }
	var answer: Dictionary = tools.call("run", params)
	return answer


func _scene_tree(params: Dictionary) -> Dictionary:
	if str(params.get("from", "")) == "editor":
		return { "ok": false, "error": GdhSceneFileReads.NEEDS_EDITOR }
	var read: Dictionary = GdhSceneFileReads.scene_tree(
		str(params.get("scene_path", "")),
		GdhRead.as_int(params.get("depth", -1), -1),
		GdhRead.as_bool(params.get("include_properties", false)),
		GdhRead.as_bool(params.get("include_defaults", false)),
		{
			"className": params.get("class_name", ""),
			"namePattern": params.get("name_pattern", ""),
			"group": params.get("group", ""),
		}
	)
	if read.get("ok", false):
		read["readFrom"] = "file"
	return read


func _read(read: Dictionary) -> Dictionary:
	if not read.get("ok", false):
		var failed: Dictionary = _log.failure(str(read.get("error", "the read failed")))
		if read.get("scriptsChangedAtInstance", false):
			failed["scriptsChangedAtInstance"] = true
		return failed
	var _answered: bool = read.erase("ok")
	return read
