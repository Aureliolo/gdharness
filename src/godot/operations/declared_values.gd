@tool
extends RefCounted
## What a property declares beyond its type: its enum values and export range, for taking a value by
## name and flagging a value outside them.

const GdhRead = preload("reading.gd")
const LAYER_NAMES: Dictionary[int, String] = {
	PROPERTY_HINT_LAYERS_2D_PHYSICS: "2d_physics",
	PROPERTY_HINT_LAYERS_2D_RENDER: "2d_render",
	PROPERTY_HINT_LAYERS_2D_NAVIGATION: "2d_navigation",
	PROPERTY_HINT_LAYERS_3D_PHYSICS: "3d_physics",
	PROPERTY_HINT_LAYERS_3D_RENDER: "3d_render",
	PROPERTY_HINT_LAYERS_3D_NAVIGATION: "3d_navigation",
	PROPERTY_HINT_LAYERS_AVOIDANCE: "avoidance",
}
const MASK_LAYERS: int = 32


static func layers_in(hint: int, mask: int) -> Array[Dictionary]:
	var layers: Array[Dictionary] = []
	for layer: int in range(1, MASK_LAYERS + 1):
		if mask & (1 << (layer - 1)) == 0:
			continue
		var entry: Dictionary = { "layer": layer }
		var name: String = str(
			ProjectSettings.get_setting("layer_names/%s/layer_%d" % [LAYER_NAMES[hint], layer], "")
		)
		if not name.is_empty():
			entry["name"] = name
		layers.append(entry)
	return layers


## Takes "SWORD:0,SHIELD:1" or "Add,Subtract", where each bare name takes the number after the one
## before.
static func enum_values(hint_string: String) -> Dictionary:
	var values: Dictionary = {}
	var next: int = 0
	for entry: String in hint_string.split(",", false):
		var name: String = entry.get_slice(":", 0).strip_edges()
		var number: String = entry.get_slice(":", 1).strip_edges() if ":" in entry else ""
		var value: int = number.to_int() if number.is_valid_int() else next
		values[name] = value
		next = value + 1
	return values


## The engine's hint capitalises names ("Sword"), so the script's own spelling is used when it
## declares the enum.
static func enum_of(target: Object, declared: Dictionary) -> Dictionary:
	var hinted: Dictionary = enum_values(str(declared.get("hint_string", "")))
	var attached: Variant = target.get_script()
	if not attached is Script:
		return hinted
	var script: Script = attached
	for constant: Variant in script.get_script_constant_map().values():
		if not constant is Dictionary:
			continue
		var values: Dictionary = constant
		if values.size() != hinted.size():
			continue
		var spelt: Dictionary = {}
		for name: Variant in values:
			if hinted.get(str(name).capitalize()) == values[name]:
				spelt[str(name)] = values[name]
		if spelt.size() == hinted.size():
			return spelt
	return hinted


static func enum_named(choices: Dictionary, word: String) -> Variant:
	var wanted: String = word.strip_edges()
	if choices.has(wanted):
		return choices[wanted]
	for name: String in choices:
		if name.to_lower() == wanted.to_lower():
			return choices[name]
	return null


## The hint gives only the inspector's word (Add), the script spells BLEND_MODE_ADD. The enum comes
## from the setter's argument, as the property list gives an engine enum no class.
static func engine_constants(target: Object, property: String) -> Dictionary:
	var values: Dictionary = {}
	var engine_class: String = target.get_class()
	var setter: String = str(ClassDB.class_get_property_setter(engine_class, property))
	if setter.is_empty():
		return values
	var named: String = ""
	for method: Dictionary in ClassDB.class_get_method_list(engine_class):
		var arguments: Array = method.get("args", [])
		if str(method.get("name", "")) == setter and not arguments.is_empty():
			var value_argument: Dictionary = arguments[-1]
			named = str(value_argument.get("class_name", ""))
			break
	var holder: String = named.get_slice(".", 0)
	if named.count(".") != 1 or not ClassDB.class_exists(holder):
		return values
	for constant: String in ClassDB.class_get_enum_constants(holder, named.get_slice(".", 1)):
		values[constant] = ClassDB.class_get_integer_constant(holder, constant)
	return values


## ClassDB lists no global enum and Expression reads no global constant, so a spelt word is compiled
## and taken only when it reads as the hint's value.
static func _global_constant(target: Object, declared: Dictionary, word: String) -> Variant:
	var engine_class: String = target.get_class()
	var setter: String = str(
		ClassDB.class_get_property_setter(engine_class, str(declared.get("name", "")))
	)
	var named: String = ""
	for method: Dictionary in ClassDB.class_get_method_list(engine_class):
		var arguments: Array = method.get("args", [])
		if str(method.get("name", "")) == setter and not arguments.is_empty():
			var value_argument: Dictionary = arguments[-1]
			named = str(value_argument.get("class_name", ""))
			break
	if named.is_empty() or "." in named:
		return null
	var wanted: String = word.strip_edges().to_upper()
	var hinted: Dictionary = enum_values(str(declared.get("hint_string", "")))
	for value_word: String in hinted:
		var constant: String = (
			named.to_snake_case().to_upper() + "_" + value_word.to_upper().replace(" ", "_")
		)
		if constant != wanted:
			continue
		# Typed, as a project making untyped declarations errors compiles this line too.
		var reader: GDScript = GDScript.new()
		reader.source_code = "extends RefCounted\nconst READ: int = %s\n" % constant
		if (reader.reload() == OK
				and reader.get_script_constant_map().get("READ") == hinted[value_word]):
			return hinted[value_word]
	return null


## Returns [true, number] or [false, why], [false, ""] for a numeric word. Tried as the script
## spells it, then as the hint does, then as the engine's constant.
static func enum_by_name(
	target: Object, declared: Dictionary, word: String, holder: String
) -> Array:
	var property: String = str(declared.get("name", ""))
	var choices: Dictionary = enum_of(target, declared)
	var chosen: Variant = enum_named(choices, word)
	if chosen == null:
		chosen = enum_named(enum_values(str(declared.get("hint_string", ""))), word)
	var constants: Dictionary = {}
	if chosen == null:
		constants = engine_constants(target, property)
		chosen = enum_named(constants, word)
	if chosen == null and constants.is_empty():
		chosen = _global_constant(target, declared, word)
	if chosen != null:
		return [true, chosen]
	if word.strip_edges().is_valid_int():
		return [false, ""]
	return [false, enum_refusal(holder, property, word, choices, constants)]


static func enum_refusal(
	holder: String, property: String, word: String, choices: Dictionary, constants: Dictionary = {}
) -> String:
	var ways: String = "by name or by number"
	if not constants.is_empty():
		ways = (
			"by name, by number or by the engine's constant, such as %s" % str(constants.keys()[0])
		)
	var said: String = (
		"%s.%s is an enum, and %s is none of its values: send %s %s"
		% [holder, property, word, _listed(choices), ways]
	)
	var named: PackedStringArray = PackedStringArray(choices.keys())
	named.append_array(PackedStringArray(constants.keys()))
	var close: PackedStringArray = GdhRead.nearest(word, named)
	if close.is_empty():
		return said + "."
	return said + ". The nearest %s." % GdhRead.are_named(close)


static func enum_argument_refusal(
	called: String, index: int, named: String, word: String, choices: Dictionary
) -> String:
	var said: String = (
		(
			"%s takes the enum %s as argument %d, and %s is none of its values: send %s by name or "
			+ "by number"
		)
		% [called, named, index + 1, word, _listed(choices)]
	)
	var close: PackedStringArray = GdhRead.nearest(word, PackedStringArray(choices.keys()))
	if close.is_empty():
		return said + "."
	return said + ". The nearest %s." % GdhRead.are_named(close)


## The engine passes any number on.
static func outside_enum_argument(
	index: int, named: String, value: Variant, choices: Dictionary
) -> String:
	if typeof(value) != TYPE_INT or choices.values().has(value):
		return ""
	return (
		"argument %d, %d, is none of the values %s declares: %s."
		% [index + 1, value, named, _listed(choices)]
	)


static func enum_declared_as(qualified: String) -> Dictionary:
	var cut: int = qualified.rfind(".")
	if cut <= 0:
		return {}
	var owner: String = qualified.substr(0, cut)
	var named: String = qualified.substr(cut + 1)
	if ClassDB.class_exists(owner):
		var constants: Dictionary = {}
		for constant: String in ClassDB.class_get_enum_constants(owner, named):
			constants[constant] = ClassDB.class_get_integer_constant(owner, constant)
		return constants
	var script: Script = _script_named_as(owner)
	if script == null:
		return {}
	var found: Variant = script.get_script_constant_map().get(named)
	if not found is Dictionary:
		return {}
	var values: Dictionary = found
	return values


static func _script_named_as(owner: String) -> Script:
	var by_name: Script = script_class(owner)
	if by_name != null:
		return by_name
	if owner.begins_with("res://") and ResourceLoader.exists(owner):
		return load(owner) as Script
	var cut: int = owner.rfind(".")
	if cut <= 0:
		return null
	var outer: Script = _script_named_as(owner.substr(0, cut))
	if outer == null:
		return null
	var inner: Variant = outer.get_script_constant_map().get(owner.substr(cut + 1))
	if not inner is Script:
		return null
	var inner_script: Script = inner
	return inner_script


## A range marked or_greater or or_less is open on that side.
static func outside(target: Object, declared: Dictionary, value: Variant, shown: String) -> String:
	var hint: int = GdhRead.as_int(declared.get("hint", PROPERTY_HINT_NONE))
	var hint_string: String = str(declared.get("hint_string", ""))
	var property: String = str(declared.get("name", ""))
	if (
		hint == PROPERTY_HINT_ENUM
		and (typeof(value) == TYPE_STRING or typeof(value) == TYPE_STRING_NAME)
	):
		return _outside_names(hint_string, property, value, shown)
	if hint == PROPERTY_HINT_FILE and typeof(value) == TYPE_STRING:
		return _outside_files(hint_string, property, value, shown)
	if hint == PROPERTY_HINT_COLOR_NO_ALPHA and value is Color:
		return _outside_alpha(property, value)
	if typeof(value) != TYPE_INT and typeof(value) != TYPE_FLOAT:
		return ""
	if hint == PROPERTY_HINT_ENUM and typeof(value) == TYPE_INT:
		return _outside_values(target, declared, property, value)
	if hint == PROPERTY_HINT_FLAGS and typeof(value) == TYPE_INT:
		return _outside_flags(hint_string, property, value)
	if hint != PROPERTY_HINT_RANGE:
		return ""
	return _outside_range(hint_string, property, value, shown)


static func _outside_names(
	hint_string: String, property: String, value: Variant, shown: String
) -> String:
	var names: PackedStringArray = PackedStringArray(enum_values(hint_string).keys())
	if names.is_empty() or names.has(str(value)):
		return ""
	return (
		(
			"%s is none of the names %s lists: %s, which the inspector holds it to. The engine "
			+ "stores it as given."
		)
		% [shown, property, ", ".join(names)]
	)


static func _outside_files(
	hint_string: String, property: String, value: Variant, shown: String
) -> String:
	var filters: PackedStringArray = []
	for filter: String in hint_string.split(",", false):
		var _added: bool = filters.append(filter.get_slice(";", 0).strip_edges())
	var file: String = str(value).get_file()
	if file.is_empty() or filters.is_empty():
		return ""
	for filter: String in filters:
		if file.matchn(filter):
			return ""
	return (
		(
			"%s is none of the files %s takes, %s, which the inspector's file dialog holds it "
			+ "to. The engine stores it as given."
		)
		% [shown, property, ", ".join(filters)]
	)


static func _outside_alpha(property: String, value: Variant) -> String:
	var colour: Color = value
	if is_equal_approx(colour.a, 1.0):
		return ""
	return (
		(
			"%s is declared with no alpha, so the inspector neither shows nor sets one, and "
			+ "the colour given has alpha %s. The engine stores it as given."
		)
		% [property, _bound(snappedf(colour.a, 0.001))]
	)


static func _outside_values(
	target: Object, declared: Dictionary, property: String, value: Variant
) -> String:
	var choices: Dictionary = enum_of(target, declared)
	if choices.is_empty() or choices.values().has(value):
		return ""
	return "%d is none of the values %s declares: %s." % [value, property, _listed(choices)]


static func _outside_flags(hint_string: String, property: String, value: Variant) -> String:
	var flags: Dictionary = flags_of(hint_string)
	var known: int = 0
	for bit: int in flags.values():
		known |= bit
	var whole: int = value
	var stray: int = whole & ~known
	if flags.is_empty() or stray == 0:
		return ""
	return (
		"%d holds bits no flag of %s has (%d): its flags are %s. The engine stores it as given."
		% [whole, property, stray, _listed(flags)]
	)


static func _outside_range(
	hint_string: String, property: String, value: Variant, shown: String
) -> String:
	var number: float = GdhRead.as_float(value)
	var parts: PackedStringArray = []
	for part: String in hint_string.split(","):
		var _added: bool = parts.append(part.strip_edges())
	if parts.size() < 2 or not parts[0].is_valid_float() or not parts[1].is_valid_float():
		return ""
	var low: float = parts[0].to_float()
	var high: float = parts[1].to_float()
	if (number <= high or parts.has("or_greater")) and (number >= low or parts.has("or_less")):
		var stepped: bool = parts.size() > 2 and parts[2].is_valid_float()
		var step: float = parts[2].to_float() if stepped else 0.0
		if step <= 0.0 or is_equal_approx(snappedf(number - low, step) + low, number):
			return ""
		return (
			(
				"%s is not a step of %s from %s, as %s declares, which the inspector rounds it to. "
				+ "The engine stores it as given."
			)
			% [shown, _bound(step), _bound(low), property]
		)
	return (
		(
			"%s is outside the range %s declares, %s to %s, which the inspector holds it to. The "
			+ "engine stores it as given."
		)
		% [shown, property, _bound(low), _bound(high)]
	)


## A name with no number takes the bit of its place, as @export_flags("A", "B") does.
static func flags_of(hint_string: String) -> Dictionary:
	var flags: Dictionary = {}
	var parts: PackedStringArray = hint_string.split(",", false)
	for index: int in parts.size():
		var part: String = parts[index].strip_edges()
		if ":" in part:
			flags[part.get_slice(":", 0)] = part.get_slice(":", 1).to_int()
		else:
			flags[part] = 1 << index
	return flags


static func _listed(choices: Dictionary) -> String:
	var listed: PackedStringArray = []
	for name: String in choices:
		var _added: bool = listed.append("%s (%d)" % [name, choices[name]])
	return ", ".join(listed)


## The engine's hint gives @export_range(0, 10) as 0.0 and 10.0, so the script's spelling is
## restored.
static func _bound(end: float) -> String:
	return str(int(end)) if end == floorf(end) and absf(end) < 1e15 else str(end)


## Attaching a script runs its _init, which the editor skips for a non-tool script, so what _init
## set is put back to defaults.
## A property whose default the engine cannot report is left as made.
static func unmade(built: Resource, wanted: Dictionary) -> void:
	var attached: Variant = built.get_script()
	if Engine.is_editor_hint() or not attached is Script:
		return
	var script: Script = attached
	var asked: Dictionary = {}
	for key: Variant in wanted:
		asked[str(key).get_slice(":", 0)] = true
	for entry: Dictionary in built.get_property_list():
		var name: String = str(entry["name"])
		var usage: int = GdhRead.as_int(entry["usage"])
		if usage & PROPERTY_USAGE_STORAGE == 0 or name == "script" or asked.has(name):
			continue
		var declared: Variant = ClassDB.class_get_property_default_value(built.get_class(), name)
		if usage & PROPERTY_USAGE_SCRIPT_VARIABLE:
			declared = script.get_property_default_value(name)
		var held: Variant = built.get(name)
		if declared != null and not (typeof(held) == typeof(declared) and held == declared):
			built.set(name, declared)


## Read from the declaration because the value cannot say: on 4.7.2 the editor's placeholder for an
## exported Array[int] stores [1.5, 2.0] as given, which the game then fails to load.
static func elements_of(declared: Dictionary) -> Array:
	var type: int = GdhRead.as_int(declared.get("type", TYPE_NIL), TYPE_NIL)
	var hint: int = GdhRead.as_int(declared.get("hint", PROPERTY_HINT_NONE))
	var wanted: String = str(declared.get("hint_string", ""))
	if wanted.is_empty():
		return []
	if hint == PROPERTY_HINT_TYPE_STRING:
		var parts: PackedStringArray = wanted.split(";")
		if type == TYPE_ARRAY and parts.size() == 1:
			return [_type_in_hint(parts[0])]
		if type == TYPE_DICTIONARY and parts.size() == 2:
			return [_type_in_hint(parts[0]), _type_in_hint(parts[1])]
		return []
	if hint == PROPERTY_HINT_ARRAY_TYPE and type == TYPE_ARRAY:
		return [_type_named(wanted)]
	if hint == PROPERTY_HINT_DICTIONARY_TYPE and type == TYPE_DICTIONARY:
		var parts: PackedStringArray = wanted.split(";")
		if parts.size() == 2:
			return [_type_named(parts[0]), _type_named(parts[1])]
	return []


static func _type_in_hint(entry: String) -> int:
	var number: String = entry.get_slice(":", 0).get_slice("/", 0)
	return number.to_int() if number.is_valid_int() else TYPE_NIL


static func _type_named(name: String) -> int:
	var named: String = name.get_slice(":", 0).strip_edges()
	for type: int in TYPE_MAX:
		if type_string(type) == named:
			return type
	return TYPE_OBJECT if not named.is_empty() else TYPE_NIL


static func object_kind(declared: Dictionary, at: int) -> Array:
	var entry: String = str(declared.get("hint_string", "")).get_slice(";", at)
	if GdhRead.as_int(declared.get("hint", PROPERTY_HINT_NONE)) != PROPERTY_HINT_TYPE_STRING:
		return [entry.strip_edges(), false]
	var nodes: bool = entry.get_slice(":", 0).get_slice("/", 1) == str(PROPERTY_HINT_NODE_TYPE)
	return [entry.get_slice(":", 1), nodes]


static func object_typing(wanted: String) -> Array:
	if ClassDB.class_exists(wanted):
		return [StringName(wanted), null]
	var script: Script = script_class(wanted)
	return [] if script == null else [script.get_instance_base_type(), script]


static func script_class(name: String) -> Script:
	for entry: Dictionary in ProjectSettings.get_global_class_list():
		if str(entry.get("class", "")) == name:
			return load(str(entry.get("path", ""))) as Script
	return null


static func is_a(value: Object, name: String) -> bool:
	if value.is_class(name):
		return true
	var script: Script = value.get_script()
	while script != null:
		if str(script.get_global_name()) == name:
			return true
		script = script.get_base_script()
	return false


static func runs_script_code(target: Object, name: String) -> bool:
	var script: Script = target.get_script()
	if name == "script":
		return true
	if script == null:
		return false
	for method: Dictionary in script.get_script_method_list():
		if str(method.get("name", "")) == "_set":
			return true
	for declared: Dictionary in script.get_script_property_list():
		if str(declared.get("name", "")) == name:
			return true
	return false


## A text property with a list of names holds only one of them. A player's bus list is filled only
## in the inspector, so the buses are read from the AudioServer.
static func not_held(
	holder: String,
	engine_class: String,
	property: String,
	declared: Dictionary,
	given: Array,
	held: String
) -> String:
	var value: Variant = given[0]
	var said: String = (
		"%s.%s was given %s and holds %s after it was set" % [holder, property, given[1], held]
	)
	var type: int = GdhRead.as_int(declared.get("type", TYPE_NIL))
	var hint: int = GdhRead.as_int(declared.get("hint", PROPERTY_HINT_NONE))
	if hint in LAYER_NAMES and typeof(value) == TYPE_INT:
		return (
			(
				"%s: it is a mask of the %s layers, one bit each from layer 1 (1) to layer %d "
				+ "(%d), so it takes 0 to %d and the engine keeps only those bits. Nothing was "
				+ "written."
			)
			% [
				said,
				LAYER_NAMES[hint],
				MASK_LAYERS,
				1 << (MASK_LAYERS - 1),
				(1 << MASK_LAYERS) - 1,
			]
		)
	var names: PackedStringArray = []
	if hint == PROPERTY_HINT_ENUM and (type == TYPE_STRING or type == TYPE_STRING_NAME):
		names = PackedStringArray(enum_values(str(declared.get("hint_string", ""))).keys())
	var bus: bool = property == "bus" and engine_class.begins_with("AudioStreamPlayer")
	if bus:
		names = []
		for index: int in AudioServer.bus_count:
			var _added: bool = names.append(AudioServer.get_bus_name(index))
	if names.is_empty() or names.has(str(value)):
		return said + ": the engine changed or refused the value, so nothing was written."
	var close: PackedStringArray = GdhRead.nearest(str(value), names)
	var nearest: String = GdhRead.are_named(close) if not close.is_empty() else ""
	if bus:
		# The getter answers the first bus for any name the layout lacks, and nothing was kept.
		return (
			(
				"%s.bus takes the name of one of the project's audio buses, and %s is none of "
				+ "them, so it would play on %s. %s. project_info include audio_buses lists them, "
				+ "and project_settings add_audio_bus adds one. Nothing was written."
			)
			% [
				holder,
				given[1],
				AudioServer.get_bus_name(0),
				(
					"The buses are " + ", ".join(names)
					if nearest.is_empty()
					else "The nearest " + nearest
				),
			]
		)
	return (
		"%s: it takes one of the names it lists, and %s is none of them. %s. Nothing was written."
		% [
			said,
			given[1],
			(
				"It lists " + ", ".join(names)
				if nearest.is_empty()
				else "The nearest it lists " + nearest
			),
		]
	)


## A property of a helper node set on its body, as navigation_layers on a CharacterBody2D, is named
## here.
static func held_by_children(node: Node, property: String) -> String:
	var root: Node = node.owner if node.owner != null else node
	var holders: PackedStringArray = []
	for child: Node in node.get_children():
		if property in child:
			var _added: bool = holders.append(
				"%s (a %s)" % [root.get_path_to(child), child.get_class()]
			)
	if holders.is_empty():
		return ""
	if holders.size() == 1:
		return " The node at %s has it." % holders[0]
	var last: String = holders[holders.size() - 1]
	return " The nodes at %s and %s have it." % [", ".join(holders.slice(0, -1)), last]


## A path is written whatever it names, as the inspector does, since the node may be added next.
static func naming_nothing(node: Node, given: Dictionary) -> Dictionary:
	var said: Dictionary = {}
	for property: String in given:
		if "/" in property or ":" in property:
			continue
		# A path given as text is held as text until the engine stores it.
		var path: Variant = node.get(property)
		if not path is NodePath:
			continue
		var named: NodePath = path
		if named.is_empty() or node.get_node_or_null(named) != null:
			continue
		said[property] = (
			(
				"%s names no node from %s. It is written, as the editor writes one, since that "
				+ "node may be added next. Until it is, %s finds nothing."
			)
			% [str(named), node.name, property]
		)
	return said


## A ShaderMaterial's parameters are its shader's uniforms, so the shader lacks it, not the
## material.
static func no_uniform(material: ShaderMaterial, property: String) -> String:
	var uniform: String = property.trim_prefix("shader_parameter/")
	if material.shader == null:
		return (
			"The ShaderMaterial has no shader, so it has no parameter %s yet. Set shader first."
			% uniform
		)
	var shader: String = material.shader.resource_path
	var named: String = shader if not shader.is_empty() else "Its shader"
	var uniforms: Array = []
	for entry: Dictionary in material.shader.get_shader_uniform_list():
		uniforms.append(str(entry["name"]))
	var said: String = "%s declares no uniform %s, which %s would set" % [named, uniform, property]
	if uniforms.is_empty():
		return said + ". It declares no uniforms."
	return GdhRead.offered(said, uniform, uniforms) + "."


## The class's property list holds no shader parameter.
static func bare_uniform(material: ShaderMaterial, property: String) -> String:
	if material.shader == null or "/" in property:
		return ""
	for entry: Dictionary in material.shader.get_shader_uniform_list():
		if str(entry["name"]) == property:
			return (
				(
					"ShaderMaterial has no property %s. Its shader declares the uniform %s, which "
					+ "shader_parameter/%s sets."
				)
				% [property, property, property]
			)
	return ""
