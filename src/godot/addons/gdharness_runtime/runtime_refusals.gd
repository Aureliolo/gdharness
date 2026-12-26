extends RefCounted

const GdhContainers = preload("runtime_containers.gd")
const GdhMembers = preload("runtime_members.gd")
const GdhRead = preload("reading.gd")
const GdhSerialisation = preload("serialisation.gd")
const GdhSteps = preload("runtime_path_steps.gd")


static func nothing_there(holder: Variant, named: String, called_as: String) -> String:
	var container_call: String = GdhSteps.method_of(named)
	var given: Dictionary = (
		GdhSteps.arguments_of(named) if not container_call.is_empty() else { "args": [] }
	)
	if given.has("message"):
		return "%s:%s" % [called_as, given["message"]]
	var given_args: Array = given["args"]
	var given_count: int = given_args.size()
	if holder is Array:
		var items: Array = holder
		if container_call in GdhContainers.NEEDS_AN_ELEMENT and items.is_empty():
			return "%s is an empty list, so it has no %s" % [called_as, named]
		if not container_call.is_empty():
			return container_calls_refused(called_as, "a list", container_call, given_count)
		return "%s is a list of %d, so there is no %s in it" % [called_as, items.size(), named]
	if GdhContainers.packed(holder):
		if not container_call.is_empty():
			return container_calls_refused(
				called_as,
				"a packed list",
				container_call,
				given_count,
				GdhContainers.packed_calls(holder)
			)
		return (
			"%s is a packed list of %d, so there is no %s in it" % [called_as, len(holder), named]
		)
	if GdhContainers.textual(holder):
		if container_call.is_empty():
			return (
				(
					"%s is a string, so a path makes only calls on it, which read it and take no "
					+ "arguments: %s"
				)
				% [called_as, "(), ".join(GdhContainers.STRING_CALLS) + "()"]
			)
		return container_calls_refused(
			called_as, "a string", container_call, given_count, GdhContainers.STRING_CALLS
		)
	if holder is Dictionary:
		if not container_call.is_empty():
			return container_calls_refused(called_as, "a map", container_call, given_count)
		var map: Dictionary = holder
		return _no_key(map, named, called_as)
	if GdhContainers.composite(holder):
		return _nothing_in_value(holder, named, called_as, container_call, given_count)
	if not holder is Object:
		return (
			"%s is %s, which has nothing to read %s off"
			% [called_as, type_string(typeof(holder)), named]
		)
	var object: Object = holder
	var method: String = GdhSteps.method_of(named)
	if not method.is_empty():
		return _method_step_refused(object, named, called_as, given_args)
	return _no_property(object, named, called_as)


static func _method_step_refused(
	object: Object, named: String, called_as: String, given_args: Array
) -> String:
	var method: String = GdhSteps.method_of(named)
	var refused: String = GdhMembers.call_refused(object, method, called_as, given_args.size())
	if not refused.is_empty():
		return refused
	var gone: String = GdhMembers.child_gone(object, method, given_args)
	return "" if gone.is_empty() else "%s %s, so it has no %s" % [called_as, gone, named]


static func _no_property(object: Object, named: String, called_as: String) -> String:
	if object.has_method(named):
		return (
			"%s has no property %s. It has a method of that name, which a path calls as %s()"
			% [called_as, named, named]
		)
	for getter: String in ["get_" + named, "is_" + named]:
		if object.has_method(getter) and object.get_method_argument_count(getter) == 0:
			return (
				"%s has no property %s. It has the method %s, which a path calls as %s() to read it"
				% [called_as, named, getter, getter]
			)
	return GdhRead.near_property("%s has no property %s" % [called_as, named], object, named)


static func _no_key(map: Dictionary, named: String, called_as: String) -> String:
	var keys: Array = map.keys()
	var word: String = GdhSteps.key_written(named)
	for key: Variant in keys:
		if str(key) == word:
			return (
				"%s has a key that reads %s, but it is %s, which a path step cannot name"
				% [called_as, named, type_string(typeof(key))]
			)
	var some: Array[String] = []
	for key: Variant in keys.slice(0, 8):
		some.append(GdhSteps.step_naming(key))
	var rest: String = ""
	if keys.size() > 8:
		rest = " and %d more" % [keys.size() - 8]
	return "%s has no key %s. It is keyed by %s%s" % [called_as, named, ", ".join(some), rest]


static func _nothing_in_value(
	holder: Variant, named: String, called_as: String, container_call: String, given_count: int
) -> String:
	var kind: String = type_string(typeof(holder))
	var sort: String = GdhRead.with_article(kind)
	var has: String = ", ".join(GdhSerialisation.components_of(holder))
	if container_call.is_empty():
		return "%s is %s, so it has no %s. It has %s" % [called_as, sort, named, has]
	var calls: Array = GdhContainers.value_calls(holder)
	if given_count > 0 and container_call in calls:
		return (
			"%s is %s, and a path calls %s() on one with no arguments"
			% [called_as, sort, container_call]
		)
	var spelled: Array[String] = []
	for each: Variant in calls:
		spelled.append(str(each) + "()")
	return (
		(
			"%s is %s, and %s() is not one of the calls a path makes on one, which read it"
			+ " and take no arguments: %s. Its components are %s"
		)
		% [called_as, sort, container_call, ", ".join(spelled), has]
	)


static func container_calls_refused(
	called_as: String, sort: String, method: String, given: int = 0, made: Array[String] = []
) -> String:
	var calls: Array[String] = GdhContainers.MAP_CALLS
	if not made.is_empty():
		calls = made
	elif sort == "a list":
		calls = GdhContainers.LIST_CALLS
	if given > 0 and method in calls:
		return (
			"%s is %s, and a path calls %s() on one with no arguments" % [called_as, sort, method]
		)
	var spelled: Array[String] = []
	for each: String in calls:
		spelled.append(each + "()")
	return (
		(
			"%s is %s, and %s() is not one of the calls a path makes on one, which read it and "
			+ "take no arguments: %s"
		)
		% [called_as, sort, method, ", ".join(spelled)]
	)
