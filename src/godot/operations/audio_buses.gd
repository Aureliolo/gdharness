extends RefCounted

const GdhRead = preload("reading.gd")
const GdhLog = preload("logger.gd")
const GdhPatterns = preload("patterns.gd")
const GdhFileWalk = preload("file_walk.gd")
const GdhSourceText = preload("source_text.gd")
const SAVED_BUS: String = "(?m)^(?:audio_|reverb_)?bus(?:_name)? = &?\"([^\"]+)\""
const CODE_BUS: String = "(?:\\.bus\\s*=|\\bget_bus_index\\()\\s*&?\"([^\"]+)\""
const ADDED_BUS: String = "\\bset_bus_name\\([^,\\n]+,\\s*&?\"([^\"]+)\""

var _log: GdhLog


func _init(p_log: GdhLog) -> void:
	_log = p_log


## Each bus a scene, resource or script names that the project's layout does not have.
static func unknown_named() -> Array[Dictionary]:
	var files: GdhFileWalk = GdhFileWalk.new()
	var named: Dictionary = {}
	var added: Dictionary = {}
	for file: String in files.find_files_with_extensions("res://", ["tscn", "tres", "gd"]):
		if file.begins_with("res://addons/"):
			continue
		var content: String = FileAccess.get_file_as_string(file)
		var pattern: String = SAVED_BUS
		if file.get_extension() == "gd":
			content = GdhSourceText.code_lines(content)
			pattern = CODE_BUS
			for found: RegExMatch in GdhPatterns.compiled(ADDED_BUS).search_all(content):
				added[found.get_string(1)] = true
		for found: RegExMatch in GdhPatterns.compiled(pattern).search_all(content):
			var naming: Array = named.get_or_add(found.get_string(1), [])
			if not file in naming:
				naming.append(file)
	var unknown: Array[Dictionary] = []
	for bus: String in named:
		if AudioServer.get_bus_index(bus) < 0 and not added.has(bus):
			unknown.append({ "bus": bus, "named_by": named[bus] })
	return unknown


func create_audio_bus(params: Dictionary) -> Dictionary:
	var bus_name: String = str(params.get("bus_name", ""))
	if bus_name.is_empty():
		return _log.failure("bus_name is required")
	var parent_idx: int = GdhRead.as_int(params.get("parent_bus_index", 0))
	if parent_idx < 0 or parent_idx >= AudioServer.bus_count:
		return _log.failure(_no_index(parent_idx))
	var existing: int = AudioServer.get_bus_index(bus_name)
	if existing != -1:
		return _log.failure(
			"A bus named " + bus_name + " already exists, at index " + str(existing)
		)

	var new_idx: int = parent_idx + 1
	AudioServer.add_bus(new_idx)
	AudioServer.set_bus_name(new_idx, bus_name)
	AudioServer.set_bus_send(new_idx, AudioServer.get_bus_name(parent_idx))

	var layout: String = _save_layout()
	if layout.is_empty():
		return {}
	var buses: Array[Dictionary] = []
	for i: int in range(AudioServer.bus_count):
		buses.append(_bus(i))
	return { "bus": _bus(new_idx), "buses": buses, "layout": layout }


func remove_audio_bus(params: Dictionary) -> Dictionary:
	var bus_name: String = str(params.get("bus_name", ""))
	if bus_name.is_empty():
		return _log.failure("bus_name is required")
	var index: int = AudioServer.get_bus_index(bus_name)
	if index == -1:
		return _log.failure("No bus named %s. The buses are %s." % [bus_name, ", ".join(_names())])
	if index == 0:
		return _log.failure(
			"%s is the bus every other ends in, so it cannot be removed." % bus_name
		)

	var onward: String = AudioServer.get_bus_send(index)
	var resent: Array[String] = []
	for i: int in range(AudioServer.bus_count):
		if i != index and AudioServer.get_bus_send(i) == bus_name:
			AudioServer.set_bus_send(i, onward)
			resent.append(AudioServer.get_bus_name(i))
	AudioServer.remove_bus(index)

	var layout: String = _save_layout()
	if layout.is_empty():
		return {}
	var buses: Array[Dictionary] = []
	for i: int in range(AudioServer.bus_count):
		buses.append(_bus(i))
	var answer: Dictionary = { "removed": bus_name, "buses": buses, "layout": layout }
	if not resent.is_empty():
		answer["resent"] = { "buses": resent, "to": onward }
	return answer


func get_audio_buses(_params: Dictionary) -> Dictionary:
	var buses: Array[Dictionary] = []
	for i: int in range(AudioServer.bus_count):
		buses.append(_bus(i))
	var layout: String = _layout_path()
	var answer: Dictionary = {
		"bus_count": AudioServer.bus_count,
		"buses": buses,
		"layout": layout,
	}
	if not FileAccess.file_exists(layout):
		answer["layout_on_disk"] = false
		answer["note"] = (
			(
				"Nothing is at %s, so these are the engine's default buses. The first change to a "
				+ "bus writes the layout there."
			)
			% layout
		)
	return answer


func set_audio_bus_effect(params: Dictionary) -> Dictionary:
	var bus_idx: int = GdhRead.as_int(params.get("bus_index", 0))
	var effect_idx: int = GdhRead.as_int(params.get("effect_index", 0))
	var effect_type: String = str(params.get("effect_type", ""))
	var enabled: bool = GdhRead.as_bool(params.get("enabled", true), true)
	if bus_idx < 0 or bus_idx >= AudioServer.bus_count:
		return _log.failure(_no_index(bus_idx))

	var effect: AudioEffect = _effect_named(effect_type)
	if effect == null:
		return _log.failure("Unknown effect type: " + effect_type)

	var count: int = AudioServer.get_bus_effect_count(bus_idx)
	if effect_idx < 0 or effect_idx > count:
		return _log.failure(
			(
				"Bus "
				+ str(bus_idx)
				+ " has "
				+ str(count)
				+ (" effect" if count == 1 else " effects")
				+ ", so effect_index can be 0 to "
				+ str(count)
				+ ", where "
				+ str(count)
				+ " adds one after the last"
			)
		)
	var replaced: String = ""
	var kept: bool = false
	if effect_idx < count:
		var held: AudioEffect = AudioServer.get_bus_effect(bus_idx, effect_idx)
		kept = held.get_class() == effect.get_class()
		if not kept:
			replaced = held.get_class()
			AudioServer.remove_bus_effect(bus_idx, effect_idx)
	if not kept:
		AudioServer.add_bus_effect(bus_idx, effect, effect_idx)
	AudioServer.set_bus_effect_enabled(bus_idx, effect_idx, enabled)

	var layout: String = _save_layout()
	if layout.is_empty():
		return {}
	var answer: Dictionary = {
		"bus": _bus(bus_idx),
		"effect_index": effect_idx,
		"effect_type": effect.get_class(),
		"layout": layout,
	}
	if not replaced.is_empty():
		answer["replaced"] = replaced
	if kept:
		answer["kept"] = true
	return answer


func set_audio_bus_volume(params: Dictionary) -> Dictionary:
	var bus_idx: int = GdhRead.as_int(params.get("bus_index", 0))
	if bus_idx < 0 or bus_idx >= AudioServer.bus_count:
		return _log.failure(_no_index(bus_idx))
	var given: Array[String] = []
	for key: String in ["volume_db", "mute", "solo", "bypass_effects"]:
		if params.has(key) and params[key] != null:
			given.append(key)
	if given.is_empty():
		return _log.failure("Give volumeDb, mute, solo or bypassEffects: nothing to set was given.")

	if given.has("volume_db"):
		AudioServer.set_bus_volume_db(bus_idx, GdhRead.as_float(params["volume_db"]))
	if given.has("mute"):
		AudioServer.set_bus_mute(bus_idx, GdhRead.as_bool(params["mute"]))
	if given.has("solo"):
		AudioServer.set_bus_solo(bus_idx, GdhRead.as_bool(params["solo"]))
	if given.has("bypass_effects"):
		AudioServer.set_bus_bypass_effects(bus_idx, GdhRead.as_bool(params["bypass_effects"]))

	var layout: String = _save_layout()
	if layout.is_empty():
		return {}
	return { "bus": _bus(bus_idx), "layout": layout }


func rename_audio_bus(params: Dictionary) -> Dictionary:
	var bus_name: String = str(params.get("bus_name", ""))
	var new_name: String = str(params.get("new_bus_name", ""))
	if bus_name.is_empty() or new_name.is_empty():
		return _log.failure("bus_name and new_bus_name are required")
	var index: int = AudioServer.get_bus_index(bus_name)
	if index == -1:
		return _log.failure("No bus named %s. The buses are %s." % [bus_name, ", ".join(_names())])
	if index == 0:
		return _log.failure(
			"%s is the bus every other ends in, which the editor keeps under its name." % bus_name
		)
	var existing: int = AudioServer.get_bus_index(new_name)
	if existing != -1:
		return _log.failure(
			"A bus named " + new_name + " already exists, at index " + str(existing)
		)
	AudioServer.set_bus_name(index, new_name)
	var resent: Array[String] = []
	for i: int in range(AudioServer.bus_count):
		if AudioServer.get_bus_send(i) == bus_name:
			AudioServer.set_bus_send(i, new_name)
			resent.append(AudioServer.get_bus_name(i))

	var layout: String = _save_layout()
	if layout.is_empty():
		return {}
	var answer: Dictionary = {
		"renamed": { "from": bus_name, "to": new_name }, "bus": _bus(index), "layout": layout,
	}
	if not resent.is_empty():
		answer["resent"] = resent
	return answer


func set_audio_bus_send(params: Dictionary) -> Dictionary:
	var bus_idx: int = GdhRead.as_int(params.get("bus_index", 0))
	var send: String = str(params.get("send_to", ""))
	if bus_idx < 0 or bus_idx >= AudioServer.bus_count:
		return _log.failure(_no_index(bus_idx))
	var bus_name: String = AudioServer.get_bus_name(bus_idx)
	if bus_idx == 0:
		return _log.failure("%s sends nowhere: it is the bus every other ends in." % bus_name)
	var target: int = AudioServer.get_bus_index(send)
	if target == -1:
		return _log.failure("No bus named %s. The buses are %s." % [send, ", ".join(_names())])
	if target == bus_idx:
		return _log.failure(
			(
				"%s cannot send to itself. It can send to %s."
				% [bus_name, ", ".join(_names().slice(0, bus_idx))]
			)
		)
	if target > bus_idx:
		return (
			_log
			.failure(
				(
					(
						"%s is bus %d and %s is bus %d: a bus sends only to one before it, which "
						+ "keeps sound from going round in a loop, so %s can send to %s."
					)
					% [
						bus_name,
						bus_idx,
						send,
						target,
						bus_name,
						", ".join(_names().slice(0, bus_idx)),
					]
				)
			)
		)
	AudioServer.set_bus_send(bus_idx, send)

	var layout: String = _save_layout()
	if layout.is_empty():
		return {}
	return { "bus": _bus(bus_idx), "layout": layout }


func _names() -> Array[String]:
	var names: Array[String] = []
	for i: int in range(AudioServer.bus_count):
		names.append(AudioServer.get_bus_name(i))
	return names


func _no_index(index: int) -> String:
	var held: PackedStringArray = []
	for i: int in range(AudioServer.bus_count):
		var _added: bool = held.append("%d %s" % [i, AudioServer.get_bus_name(i)])
	return "No bus at index %d. The buses are %s." % [index, ", ".join(held)]


func _bus(index: int) -> Dictionary:
	var effects: Array[Dictionary] = []
	for e: int in range(AudioServer.get_bus_effect_count(index)):
		var effect: Dictionary = {
			"index": e,
			"type": AudioServer.get_bus_effect(index, e).get_class(),
			"enabled": AudioServer.is_bus_effect_enabled(index, e),
		}
		effects.append(effect)
	return {
		"index": index,
		"name": AudioServer.get_bus_name(index),
		"volume_db": AudioServer.get_bus_volume_db(index),
		"mute": AudioServer.is_bus_mute(index),
		"solo": AudioServer.is_bus_solo(index),
		"bypass_effects": AudioServer.is_bus_bypassing_effects(index),
		"send": AudioServer.get_bus_send(index),
		"effects": effects,
	}


func _layout_path() -> String:
	return str(
		ProjectSettings.get_setting(
			"audio/buses/default_bus_layout", "res://default_bus_layout.tres"
		)
	)


func _save_layout() -> String:
	var path: String = _layout_path()
	var err: Error = ResourceSaver.save(AudioServer.generate_bus_layout(), path)
	if err != OK:
		_log.error("Failed to save the bus layout to " + path + ": " + error_string(err))
		return ""
	return path


func _effect_named(effect_type: String) -> AudioEffect:
	var cls: String = (
		effect_type if effect_type.begins_with("AudioEffect") else "AudioEffect" + effect_type
	)
	if not ClassDB.class_exists(cls) or not ClassDB.is_parent_class(cls, "AudioEffect"):
		return null
	if not ClassDB.can_instantiate(cls):
		return null
	var instance: Variant = ClassDB.instantiate(cls)
	if instance is AudioEffect:
		return instance
	return null
