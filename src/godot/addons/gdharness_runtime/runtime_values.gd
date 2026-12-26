extends RefCounted

const GdhDeclared = preload("declared_values.gd")
const GdhRead = preload("reading.gd")
const GdhDeserialisation = preload("deserialisation.gd")
const GdhSerialisation = preload("serialisation.gd")
const GdhShapes = preload("value_shapes.gd")
const SINGLETONS: Array[String] = [
	"Engine",
	"Performance",
	"RenderingServer",
	"AudioServer",
	"PhysicsServer2D",
	"PhysicsServer3D",
	"NavigationServer2D",
	"NavigationServer3D",
	"Time",
	"TranslationServer",
	"InputMap",
]
const READ_ONLY_SINGLETON: String = "Input"
const READ_PREFIXES: Array[String] = ["is_", "get_", "has_"]
const MOST_HELD: int = 600

static var _named_keys: PackedStringArray = []
static var _down_since: Dictionary[String, Dictionary] = {}

var _shared: GdhSerialisation = GdhSerialisation.new()
var _deserialiser: GdhDeserialisation = GdhDeserialisation.new()


func serialize(value: Variant) -> Variant:
	return _shared.serialize_value(value)


func deserialize(value: Variant) -> Variant:
	return _deserialiser.deserialize_value(value)


static func node_at(root: Node, path: String) -> Dictionary:
	if path.is_empty():
		return { "type": "error", "message": "Node path required" }

	if path.contains(":"):
		var shape: String = (
			'"%s" names a node and colons reach past one: "%s" is the node,'
			+ ' and "%s" goes in the property or the method'
		)
		return {
			"type": "error",
			"message": shape % [path, path.get_slice(":", 0), path.substr(path.find(":") + 1)],
		}

	var node: Node = root.get_node_or_null(path)
	if node == null and path.begins_with("%") and root.is_inside_tree():
		var scene: Node = root.get_tree().current_scene
		if scene != null:
			node = scene.get_node_or_null(path)
	if node == null:
		return { "type": "error", "message": _not_found(root, path) }
	return { "node": node }


static func _not_found(root: Node, path: String) -> String:
	var said: String = "Node not found: " + path
	var scene: Node = root.get_tree().current_scene if root.is_inside_tree() else null
	if path.begins_with("%") and scene != null:
		var unique: PackedStringArray = []
		for found: Node in scene.find_children("*", "", true, false):
			if found.is_unique_name_in_owner() and found.owner == scene:
				var _named: bool = unique.append("%" + str(found.name))
		return (
			"%s. A unique name is looked up in the current scene, %s, %s."
			% [
				said,
				str(scene.get_path()),
				(
					"which has none"
					if unique.is_empty()
					else "whose unique names are " + ", ".join(unique)
				),
			]
		)
	if not path.begins_with("/") and scene != null:
		var meant: Node = scene.get_node_or_null(path)
		if meant != null:
			return (
				(
					"%s. Paths here go from the root, /root, not from the current scene, so this "
					+ "one is %s."
				)
				% [said, str(meant.get_path())]
			)
	var parts: PackedStringArray = path.split("/", false)
	var at: Node = root
	var step: int = 0
	if path.begins_with("/"):
		if parts.is_empty() or parts[0] != str(root.name):
			return said
		step = 1
	while step < parts.size():
		var below: Node = at.get_node_or_null(NodePath(parts[step]))
		if below == null:
			break
		at = below
		step += 1
	if step >= parts.size():
		return said
	var names: PackedStringArray = []
	for child: Node in at.get_children():
		var _named: bool = names.append(str(child.name))
	return GdhRead.missing_below(
		said, "", PackedStringArray([str(at.get_path())]), parts[step], names
	)


static func held_for(params: Dictionary) -> Variant:
	if not params.has("holdFrames"):
		return 1
	if params.has("pressed"):
		return (
			"holdFrames holds a whole press and then lets go, and pressed asks for one half of one:"
			+ " give one or the other."
		)
	var frames: int = GdhRead.as_int(params["holdFrames"], 0)
	if frames < 1 or frames > MOST_HELD:
		return "holdFrames is %d, and it takes 1 to %d." % [frames, MOST_HELD]
	return frames


static func split_half(pressed: String, down: bool) -> Variant:
	if down:
		if not _down_since.has(pressed):
			_down_since[pressed] = {
				"usec": Time.get_ticks_usec(),
				"frame": Engine.get_process_frames(),
				"tick": Engine.get_physics_frames(),
			}
		return null
	if not _down_since.has(pressed):
		return null
	var began: Dictionary = _down_since[pressed]
	var _gone: bool = _down_since.erase(pressed)
	return {
		"frames": Engine.get_process_frames() - GdhRead.as_int(began["frame"]),
		"seconds":
		snappedf((Time.get_ticks_usec() - GdhRead.as_int(began["usec"])) / 1_000_000.0, 0.001),
		"physics_frames": Engine.get_physics_frames() - GdhRead.as_int(began["tick"]),
	}


static func held_answer(lasted: Variant) -> Variant:
	if not lasted is Dictionary:
		return null
	var held: Dictionary = lasted
	var frames: Variant = held.get("frames")
	var _taken: bool = held.erase("frames")
	return frames


static func hold(tree: SceneTree, frames: int) -> Dictionary:
	var began_usec: int = Time.get_ticks_usec()
	var began_tick: int = Engine.get_physics_frames()
	var held: int = 0
	# Held until a physics tick has run: a headless frame of a few milliseconds ended the press
	# before _physics_process saw it down.
	while held < frames or Engine.get_physics_frames() == began_tick:
		await tree.process_frame
		held += 1
	return {
		"frames": held,
		"seconds": snappedf((Time.get_ticks_usec() - began_usec) / 1_000_000.0, 0.001),
		"physics_frames": Engine.get_physics_frames() - began_tick,
	}


static func glyph_of(keycode: Key, shifted: bool) -> int:
	if keycode >= KEY_SPECIAL:
		return 0
	if keycode >= KEY_A and keycode <= KEY_Z and not shifted:
		return keycode + 32
	return keycode


static func unknown_key(name: String) -> String:
	var close: PackedStringArray = GdhRead.nearest(name, _key_names())
	var said: String = "No key is called %s." % name
	if close.size() == 1:
		said += " The nearest key name is %s." % close[0]
	elif not close.is_empty():
		said += " The nearest key names are %s." % ", ".join(close)
	return (
		said
		+ ' A key is named as Godot names it, such as "Space", "Enter", "Escape", "A" or "F1",'
		+ " or given by its keycode."
	)


static func _key_names() -> PackedStringArray:
	if not _named_keys.is_empty():
		return _named_keys
	var printing: bool = Engine.print_error_messages
	Engine.print_error_messages = false
	for code: int in range(32, 127) + range(KEY_SPECIAL + 1, KEY_SPECIAL + 0x100):
		var spelled: String = OS.get_keycode_string(code as Key)
		if not spelled.is_empty() and OS.find_keycode_from_string(spelled) == code:
			var _named: bool = _named_keys.append(spelled)
	Engine.print_error_messages = printing
	return _named_keys


static func no_action(action: String) -> String:
	var engine: PackedStringArray = []
	var own: PackedStringArray = []
	for named: StringName in InputMap.get_actions():
		if str(named).begins_with("ui_"):
			var _listed: bool = engine.append(str(named))
		else:
			var _owned: bool = own.append(str(named))
	own.sort()
	var said: String = "Action not found: %s" % action
	var close: PackedStringArray = GdhRead.nearest(
		action, engine if action.begins_with("ui_") else own
	)
	if not close.is_empty():
		return "%s. The nearest %s." % [said, GdhRead.are_named(close)]
	if own.is_empty():
		return (
			"%s. The project defines no actions of its own, and the engine's are the ui_ ones."
			% said
		)
	return (
		"%s. The project's own actions are %s, beside the engine's ui_ ones."
		% [said, ", ".join(own)]
	)


static func actions_of(event: InputEvent) -> Array[String]:
	var named: Array[String] = []
	var moved: bool = event is InputEventJoypadMotion
	var asked: InputEvent = event
	if not moved and not event.is_pressed() and "pressed" in event:
		asked = event.duplicate() as InputEvent
		asked.set("pressed", true)
	for action: StringName in InputMap.get_actions():
		if event.is_action_pressed(action) if moved else InputMap.event_is_action(asked, action):
			named.append(str(action))
	named.sort()
	return named


static func focus_path(host: Node) -> String:
	var holding: Control = host.get_viewport().gui_get_focus_owner()
	return "" if holding == null else str(holding.get_path())


static func focus_noted(said: Dictionary, focused: String, host: Node) -> Dictionary:
	if not focused.is_empty():
		said["focused"] = focused
	var now: String = focus_path(host)
	if now.is_empty() and not focused.is_empty():
		said["focused_after"] = null
	elif now != focused:
		said["focused_after"] = now
	return said


static func press_shortcuts(root: Node, action: String) -> Dictionary:
	var pressing: InputEventAction = InputEventAction.new()
	pressing.action = action
	pressing.pressed = true
	var buttons: Array[BaseButton] = []
	for node: Node in root.find_children("*", "BaseButton", true, false):
		var button: BaseButton = node
		if button.shortcut != null and button.shortcut.matches_event(pressing):
			buttons.append(button)
	var paths: Array[String] = []
	for button: BaseButton in buttons:
		paths.append(str(button.get_path()))
	buttons.reverse()
	var taken: Array[String] = []
	var heard: Array[Callable] = []
	for button: BaseButton in buttons:
		var path: String = str(button.get_path())
		var hearing: Callable = func() -> void: taken.append(path)
		heard.append(hearing)
		var _listening: int = button.pressed.connect(hearing)
	var sent: Dictionary = {}
	for button: BaseButton in buttons:
		if not taken.is_empty():
			break
		if sent.has(button.shortcut):
			continue
		sent[button.shortcut] = true
		var through: InputEventShortcut = InputEventShortcut.new()
		through.shortcut = button.shortcut
		Input.parse_input_event(through)
		await root.get_tree().process_frame
	for at: int in buttons.size():
		if is_instance_valid(buttons[at]):
			buttons[at].pressed.disconnect(heard[at])
	var pressed: Variant = null
	if not taken.is_empty():
		pressed = taken[0]
	return { "shortcuts": paths, "shortcut_pressed": pressed }


static func methods_of(object: Object) -> Array[Dictionary]:
	var listed: Array[Dictionary] = []
	if object is Script:
		var script: Script = object
		for entry: Dictionary in script.get_script_method_list():
			if GdhRead.as_int(entry.get("flags", 0)) & METHOD_FLAG_STATIC:
				listed.append(entry)
	listed.append_array(object.get_method_list())
	return listed


static func target_at(
	root: Node, path: String, reading: bool = false, calls: PackedStringArray = []
) -> Dictionary:
	if SINGLETONS.has(path):
		return { "object": Engine.get_singleton(path), "node": root }
	if path == READ_ONLY_SINGLETON:
		var acting: PackedStringArray = []
		for method: String in calls:
			var reads: bool = READ_PREFIXES.any(
				func(prefix: String) -> bool: return method.begins_with(prefix)
			)
			if not reads:
				var _added: bool = acting.push_back(method)
		if reading and acting.is_empty():
			return { "object": Input, "node": root }
		return {
			"type": "error",
			"message":
			(
				(
					"%s can only be read, through runtime_inspect property or a "
					+ "runtime_invoke call of a method starting %s, such as "
					+ "is_action_pressed(\"jump\") or get_action_strength(\"move_left\").%s The "
					+ "rest of it acts on the real pointer. runtime_input presses keys, buttons "
					+ "and actions in the game."
				)
				% [
					path,
					", ".join(READ_PREFIXES.slice(0, -1)) + " or " + READ_PREFIXES[-1],
					"" if acting.is_empty() else " %s is not one of those." % ", ".join(acting),
				]
			),
		}
	if not path.contains("/") and Engine.has_singleton(path):
		return {
			"type": "error",
			"message":
			(
				(
					"%s is an engine singleton. The ones that can be reached are %s, and %s "
					+ "for reads only. The rest act on the machine rather than the game: OS runs "
					+ "programs and DisplayServer switches the keyboard's layout."
				)
				% [path, ", ".join(SINGLETONS), READ_ONLY_SINGLETON]
			),
		}
	var standing: Dictionary = node_at(root, path)
	if standing.has("message"):
		return standing
	return { "object": standing["node"], "node": standing["node"] }


static func class_at(root: Node, path: String) -> Dictionary:
	var script_path: String = path
	if not path.begins_with("res://"):
		if not path.is_valid_ascii_identifier() or not node_at(root, path).has("message"):
			return {}
		script_path = ""
		for declared: Dictionary in ProjectSettings.get_global_class_list():
			if str(declared.get("class", "")) == path:
				script_path = str(declared.get("path", ""))
		if script_path.is_empty():
			return {}
	var loaded: Resource = load(script_path) if ResourceLoader.exists(script_path) else null
	if not loaded is Script:
		return {
			"type": "error",
			"message": "No script is at %s to call a static function of." % script_path,
		}
	# A script that did not compile loads with no methods, and an abstract one (4.8 on) cannot be
	# instantiated, so each is told apart from a misspelt method.
	var compiled: Script = loaded as Script
	if not (compiled.can_instantiate() or compiled.is_abstract()):
		return {
			"type": "error",
			"message":
			(
				"%s did not compile, so none of its functions can be called. script_diagnostics on "
				+ "it gives the error and its line."
			) % script_path,
		}
	return { "object": loaded, "node": root }


static func comparable(one: Variant, other: Variant) -> bool:
	return GdhDeserialisation.comparable(one, other)


static func acceptable(value: Variant, type: int) -> bool:
	return GdhDeserialisation.acceptable(value, type)


static func cuts(given: Variant, type: int) -> bool:
	if type != TYPE_INT and type != TYPE_BOOL:
		return false
	var number: Variant = given
	if given is String:
		var text: String = given
		number = GdhRead.json_or_null(text)
	if typeof(number) != TYPE_FLOAT and typeof(number) != TYPE_INT:
		return false
	var value: float = GdhRead.as_float(number)
	var whole: bool = value == floorf(value)
	if type == TYPE_INT:
		return not whole
	return not (whole and (value == 0.0 or value == 1.0))


static func cut_by(type: int) -> String:
	return "an int" if type == TYPE_INT else "a bool"


static func inexact(given: Variant, type: int) -> String:
	return GdhDeserialisation.inexact(given, type)


static func remedy(value: Variant, type: int) -> String:
	return GdhShapes.remedy(value, type)


func parameter_type(object: Object, method: String, index: int) -> int:
	for entry: Dictionary in methods_of(object):
		if entry.get("name", "") != method:
			continue
		var params: Array = entry.get("args", [])
		if index < 0 or index >= params.size():
			return TYPE_NIL
		var parameter: Dictionary = params[index]
		return GdhRead.as_int(parameter.get("type", TYPE_NIL), TYPE_NIL)
	return TYPE_NIL


func parameter_enum(object: Object, method: String, index: int) -> Dictionary:
	for entry: Dictionary in methods_of(object):
		if entry.get("name", "") != method:
			continue
		var params: Array = entry.get("args", [])
		if index < 0 or index >= params.size():
			return {}
		var parameter: Dictionary = params[index]
		if GdhRead.as_int(parameter.get("usage", 0)) & PROPERTY_USAGE_CLASS_IS_ENUM == 0:
			return {}
		var qualified: String = str(parameter.get("class_name", ""))
		var enum_name: String = qualified.get_slice(".", qualified.get_slice_count(".") - 1)
		var values: Dictionary = GdhDeclared.enum_declared_as(qualified)
		if values.is_empty():
			values = _enum_along(object if object is Script else object.get_script(), enum_name)
		if values.is_empty():
			return {}
		return { "enum": enum_name, "values": values }
	return {}


func returned_enum_name(object: Object, method: String, value: Variant) -> String:
	if not value is int:
		return ""
	var number: int = value
	for entry: Dictionary in methods_of(object):
		if entry.get("name", "") != method:
			continue
		var returned: Dictionary = entry.get("return", {})
		if GdhRead.as_int(returned.get("usage", 0)) & PROPERTY_USAGE_CLASS_IS_ENUM == 0:
			return ""
		var qualified: String = str(returned.get("class_name", ""))
		if qualified == "Error":
			return error_string(number)
		var values: Dictionary = GdhDeclared.enum_declared_as(qualified)
		if values.is_empty():
			values = _enum_along(
				object if object is Script else object.get_script(),
				qualified.get_slice(".", qualified.get_slice_count(".") - 1)
			)
		for named: Variant in values:
			if values[named] == number:
				return str(named)
		return ""
	return ""


static func _enum_along(script: Variant, named: String) -> Dictionary:
	if not script is Script:
		return {}
	var current: Script = script
	while current != null:
		var found: Variant = current.get_script_constant_map().get(named)
		if found is Dictionary:
			var values: Dictionary = found
			return values
		current = current.get_base_script()
	return {}


static func packed_template(type: int) -> Variant:
	if not GdhDeserialisation.LIST_TYPES.has(type):
		return null
	var element: int = GdhShapes.PACKED_ELEMENTS[type]
	return Array([], element, &"", null)


func parameter_class(object: Object, method: String, index: int) -> String:
	for entry: Dictionary in methods_of(object):
		if entry.get("name", "") != method:
			continue
		var params: Array = entry.get("args", [])
		if index < 0 or index >= params.size():
			return ""
		var parameter: Dictionary = params[index]
		return str(parameter.get("class_name", ""))
	return ""


static func slot_declared(holder: Variant, named: String) -> Dictionary:
	if named in GdhSerialisation.components_of(holder):
		var component: Variant = holder[named]
		return { "type": typeof(component), "class": "", "script": null, "declared": {} }
	if holder is Array:
		var items: Array = holder
		if items.is_typed():
			return {
				"type": items.get_typed_builtin(),
				"class": _typed_class(items.get_typed_script(), items.get_typed_class_name()),
				"script": _script_or_null(items.get_typed_script()),
				"declared": {},
			}
	elif holder is Dictionary:
		var map: Dictionary = holder
		if map.is_typed_value():
			return {
				"type": map.get_typed_value_builtin(),
				"class":
				_typed_class(map.get_typed_value_script(), map.get_typed_value_class_name()),
				"script": _script_or_null(map.get_typed_value_script()),
				"declared": {},
			}
	elif holder is Object:
		var object: Object = holder
		for entry: Dictionary in object.get_property_list():
			if str(entry.get("name", "")) == named:
				return {
					"type": GdhRead.as_int(entry.get("type", TYPE_NIL), TYPE_NIL),
					"class": str(entry.get("class_name", "")),
					"script": null,
					"declared": entry,
				}
	return { "type": TYPE_NIL, "class": "", "script": null, "declared": {} }


static func _script_or_null(typed: Variant) -> Script:
	return typed if typed is Script else null


static func _typed_class(script: Variant, engine_class: StringName) -> String:
	if script is Script:
		var typed: Script = script
		if not typed.get_global_name().is_empty():
			return str(typed.get_global_name())
	return str(engine_class)


static func is_a(object: Object, declared: String, declared_script: Script = null) -> bool:
	if declared_script != null:
		var own: Variant = object.get_script()
		while own is Script:
			if own == declared_script:
				return true
			var along: Script = own
			own = along.get_base_script()
		return false
	if object.is_class(declared):
		return true
	var script: Variant = object.get_script()
	while script is Script:
		var current: Script = script
		if current.get_global_name() == StringName(declared):
			return true
		script = current.get_base_script()
	return false


static func afterwards(node: Variant) -> String:
	if not is_instance_valid(node):
		return "freed"
	if not node is Node:
		return "removed"
	var placed: Node = node
	return "in_tree" if placed.is_inside_tree() else "removed"


static func class_of(object: Object) -> String:
	var script: Variant = object.get_script()
	if script is Script:
		var current: Script = script
		if not current.get_global_name().is_empty():
			return str(current.get_global_name())
		return "%s with the script %s" % [object.get_class(), script_named(current)]
	return object.get_class()


static func script_named(script: Script) -> String:
	if not script.get_global_name().is_empty():
		return str(script.get_global_name())
	if not script.resource_path.is_empty():
		return script.resource_path
	return "an inner class"


func fitted(value: Variant, type: int) -> Variant:
	return _deserialiser.fitted(value, type)


func parameter_container(object: Object, method: String, index: int) -> Variant:
	for entry: Dictionary in methods_of(object):
		if entry.get("name", "") != method:
			continue
		var params: Array = entry.get("args", [])
		if index < 0 or index >= params.size():
			return null
		var parameter: Dictionary = params[index]
		var hint: int = GdhRead.as_int(parameter.get("hint", 0), 0)
		var named: String = str(parameter.get("hint_string", ""))
		if hint == PROPERTY_HINT_ARRAY_TYPE:
			var element: Dictionary = _element_type(named)
			if element.is_empty():
				return null
			var builtin: int = element["builtin"]
			var engine_class: StringName = element["class"]
			return Array([], builtin, engine_class, element["script"])
		if hint == PROPERTY_HINT_DICTIONARY_TYPE and named.contains(";"):
			var key: Dictionary = _element_type(named.get_slice(";", 0))
			var entry_type: Dictionary = _element_type(named.get_slice(";", 1))
			if key.is_empty() or entry_type.is_empty():
				return null
			var key_builtin: int = key["builtin"]
			var key_class: StringName = key["class"]
			var value_builtin: int = entry_type["builtin"]
			var value_class: StringName = entry_type["class"]
			return Dictionary(
				{},
				key_builtin,
				key_class,
				key["script"],
				value_builtin,
				value_class,
				entry_type["script"]
			)
		return null
	return null


static func _element_type(named: String) -> Dictionary:
	for type: int in TYPE_MAX:
		if type != TYPE_OBJECT and type_string(type) == named:
			return { "builtin": type, "class": &"", "script": null }
	if ClassDB.class_exists(named):
		return { "builtin": TYPE_OBJECT, "class": StringName(named), "script": null }
	for global: Dictionary in ProjectSettings.get_global_class_list():
		if str(global.get("class", "")) == named:
			var script: Script = load(str(global.get("path", "")))
			if script == null:
				return {}
			return {
				"builtin": TYPE_OBJECT, "class": script.get_instance_base_type(), "script": script,
			}
	return {}


func typed_like(given: Variant, like: Variant, resolve: Callable) -> Dictionary:
	if like is Array and given is Array:
		var template: Array = like
		if not template.is_typed():
			return { "value": given }
		var items: Array = given
		var built: Array = []
		for index: int in items.size():
			var element: Dictionary = _element(
				items[index],
				template.get_typed_builtin(),
				_typed_class(template.get_typed_script(), template.get_typed_class_name()),
				_script_or_null(template.get_typed_script()),
				resolve
			)
			if element.has("message"):
				return { "message": "element %d %s" % [index, element["message"]] }
			built.append(element["value"])
		var typed: Array = Array(
			built,
			template.get_typed_builtin(),
			template.get_typed_class_name(),
			template.get_typed_script()
		)
		if typed.size() != built.size():
			return { "message": "the engine would not take its elements as what the list holds." }
		return { "value": typed }
	if like is Dictionary and given is Dictionary:
		var map_like: Dictionary = like
		if not map_like.is_typed():
			return { "value": given }
		var entries: Dictionary = given
		var rebuilt: Dictionary = {}
		for key: Variant in entries:
			var key_fitted: Dictionary = _element(
				key,
				map_like.get_typed_key_builtin(),
				_typed_class(map_like.get_typed_key_script(), map_like.get_typed_key_class_name()),
				_script_or_null(map_like.get_typed_key_script()),
				resolve
			)
			if key_fitted.has("message"):
				return { "message": "key %s %s" % [str(key), key_fitted["message"]] }
			var value_fitted: Dictionary = _element(
				entries[key],
				map_like.get_typed_value_builtin(),
				_typed_class(
					map_like.get_typed_value_script(), map_like.get_typed_value_class_name()
				),
				_script_or_null(map_like.get_typed_value_script()),
				resolve
			)
			if value_fitted.has("message"):
				return { "message": "the value under %s %s" % [str(key), value_fitted["message"]] }
			rebuilt[key_fitted["value"]] = value_fitted["value"]
		var typed_map: Dictionary = Dictionary(
			rebuilt,
			map_like.get_typed_key_builtin(),
			map_like.get_typed_key_class_name(),
			map_like.get_typed_key_script(),
			map_like.get_typed_value_builtin(),
			map_like.get_typed_value_class_name(),
			map_like.get_typed_value_script()
		)
		if typed_map.size() != rebuilt.size():
			return { "message": "the engine would not take its entries as what the map holds." }
		return { "value": typed_map }
	return { "value": given }


func _element(
	item: Variant, builtin: int, declared: String, script: Script, resolve: Callable
) -> Dictionary:
	if builtin == TYPE_NIL:
		return { "value": item }
	if builtin == TYPE_OBJECT and (item is String or item is Dictionary):
		var named: Dictionary = resolve.call(item, declared, script)
		if named.has("message"):
			return { "message": str(named["message"]) + "." }
		return { "value": named["object"] }
	if cuts(item, builtin):
		return {
			"message":
			(
				"is %s, which %s cannot hold without changing it."
				% [JSON.stringify(serialize(item), "", false), cut_by(builtin)]
			),
		}
	var rounded: String = inexact(item, builtin)
	if not rounded.is_empty():
		return { "message": "is too large to be sure of: %s." % rounded }
	var fitted_item: Variant = fitted(item, builtin)
	if not acceptable(fitted_item, builtin):
		var wanted: String = type_string(builtin)
		if builtin == TYPE_OBJECT:
			wanted = declared if script == null else script_named(script)
		var sent: String = JSON.stringify(serialize(item), "", false)
		return {
			"message": "is %s, which cannot become %s.%s" % [sent, wanted, remedy(item, builtin)],
		}
	return { "value": fitted_item }
