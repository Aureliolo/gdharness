extends RefCounted

const GdhCallErrors = preload("call_errors.gd")
const GdhRead = preload("reading.gd")
const GdhValues = preload("runtime_values.gd")
const READS_ONLY: String = (
	", and a path, which a wait reads every frame, only calls methods that read"
)


static func child_gone(object: Object, method: String, args: Array) -> String:
	if method != "get_child" or not object is Node or args.is_empty() or args.size() > 2:
		return ""
	if not args[0] is int or (args.size() == 2 and not args[1] is bool):
		return ""
	var node: Node = object
	var internal: bool = args.size() == 2 and args[1]
	var count: int = node.get_child_count(internal)
	var index: int = args[0]
	if index >= -count and index < count:
		return ""
	return "has %d %s" % [count, "child" if count == 1 else "children"]


static func _arity(object: Object, method: String) -> Dictionary:
	for entry: Dictionary in GdhValues.methods_of(object):
		if str(entry.get("name", "")) != method:
			continue
		var params: Array = entry.get("args", [])
		var defaults: Array = entry.get("default_args", [])
		var flags: int = entry.get("flags", 0)
		return {
			"least": params.size() - defaults.size(),
			"most": params.size(),
			"any_more": flags & METHOD_FLAG_VARARG != 0,
		}
	return {}


static func call_refused(
	object: Object, method: String, called_as: String, given: int = 0
) -> String:
	var arity: Dictionary = _arity(object, method)
	if arity.is_empty():
		return with_methods_offered("%s has no method %s" % [called_as, method], object, method)
	var least: int = arity["least"]
	var most: int = arity["most"]
	var any_more: bool = arity["any_more"]
	var scripted: Dictionary = _script_method(object, method)
	if not scripted.is_empty() and GdhCallErrors.reads_only():
		var held: String = "this server is read-only or paused, so a path does not call it"
		return "%s.%s is the game's own and nothing marks it as only reading, and %s" % [
			called_as, method, held,
		]
	if not scripted.is_empty() and (given > 0 or least > 0):
		var why: String = (
			"since nothing marks one as only reading%s. runtime_invoke call takes them" % READS_ONLY
		)
		return (
			"%s.%s is the game's own and a path gives a game's method no arguments, %s"
			% [called_as, method, why]
		)
	if given < least or (given > most and not any_more):
		var takes: String = "%d" % least
		if any_more:
			takes = "at least %d" % least
		elif most != least:
			takes = "%d to %d" % [least, most]
		return (
			'%s.%s takes %s argument%s and the path gives it %d, in the brackets as in %s("name")'
			% [called_as, method, takes, "" if takes == "1" else "s", given, method]
		)
	if not scripted.is_empty():
		var returned: Dictionary = scripted.get("return", {})
		var usage: int = returned.get("usage", 0)
		var type: int = returned.get("type", TYPE_NIL)
		if type == TYPE_NIL and usage & PROPERTY_USAGE_NIL_IS_VARIANT == 0:
			return (
				"%s.%s is declared -> void, so it does something rather than answering%s"
				% [called_as, method, READS_ONLY]
			)
		return ""
	if _native_flags(object, method) & METHOD_FLAG_CONST == 0:
		return (
			"%s.%s is not one the engine marks as only reading%s. runtime_invoke call calls it"
			% [called_as, method, READS_ONLY]
		)
	return ""


static func with_methods_offered(said: String, object: Object, method: String) -> String:
	var own: Array[String] = []
	var attached: Variant = object if object is Script else object.get_script()
	if attached is Script:
		var script: Script = attached
		for entry: Dictionary in script.get_script_method_list():
			var name: String = str(entry.get("name", ""))
			var flags: int = entry.get("flags", 0)
			var callable: bool = not object is Script or flags & METHOD_FLAG_STATIC
			if callable and not name.begins_with("@") and not name.is_empty() and not own.has(name):
				own.append(name)
	var every: Array[String] = own.duplicate()
	for entry: Dictionary in GdhValues.methods_of(object):
		var name: String = str(entry.get("name", ""))
		if not name.begins_with("@") and not every.has(name):
			every.append(name)
	var close: PackedStringArray = GdhRead.nearest(method, PackedStringArray(every))
	if not close.is_empty():
		return GdhRead.nearest_told(said, close)
	if own.is_empty():
		return said
	own.sort()
	var offered: String = "Its static functions are" if object is Script else "Its script declares"
	return "%s %s %s" % [GdhRead.ended(said), offered, ", ".join(PackedStringArray(own))]


static func _script_method(object: Object, method: String) -> Dictionary:
	var attached: Variant = object.get_script()
	if not attached is Script:
		return {}
	var script: Script = attached
	for entry: Dictionary in script.get_script_method_list():
		if str(entry.get("name", "")) == method:
			return entry
	return {}


static func _native_flags(object: Object, method: String) -> int:
	for entry: Dictionary in GdhValues.methods_of(object):
		if str(entry.get("name", "")) == method:
			var flags: int = entry.get("flags", 0)
			return flags
	return 0


static func has_property(holder: Object, named: String) -> bool:
	for entry: Dictionary in holder.get_property_list():
		if str(entry["name"]) == named:
			return true
	return false


static func constant_of(holder: Variant, named: String) -> Array:
	if not holder is Object:
		return []
	var object: Object = holder
	var attached: Variant = object.get_script()
	if not attached is Script:
		return []
	var script: Script = attached
	while script != null:
		var constants: Dictionary = script.get_script_constant_map()
		if constants.has(named):
			return [constants[named]]
		script = script.get_base_script()
	return []


static func is_constant(holder: Variant, named: String) -> bool:
	if not holder is Object:
		return false
	var object: Object = holder
	return not has_property(object, named) and not constant_of(object, named).is_empty()
