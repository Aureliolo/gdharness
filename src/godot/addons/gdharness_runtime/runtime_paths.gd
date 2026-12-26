extends RefCounted

const GdhCallErrors = preload("call_errors.gd")
const GdhContainers = preload("runtime_containers.gd")
const GdhMembers = preload("runtime_members.gd")
const GdhRefusals = preload("runtime_refusals.gd")
const GdhSerialisation = preload("serialisation.gd")
const GdhSteps = preload("runtime_path_steps.gd")
const READ_MARK: String = "path read"


static func walk_to(node: Object, node_path: String, reaching: String) -> Dictionary:
	var parts: PackedStringArray = GdhSteps.steps_of(reaching)
	var holder: Variant = node
	var called: String = node_path
	var chain: Array[Dictionary] = []
	for step: int in parts.size() - 1:
		var named: String = parts[step]
		if not can_read(holder, named):
			return { "type": "error", "message": GdhRefusals.nothing_there(holder, named, called) }
		chain.append({ "holder": holder, "named": named, "called": called })
		holder = read_under(holder, named)
		called = "%s:%s" % [called, named]
		if not GdhContainers.can_hold(holder):
			var wanted: String = parts[step + 1]
			return {
				"type": "error",
				"message":
				(
					"%s holds %s, which has nothing to read %s off"
					% [called, type_string(typeof(holder)), wanted]
				),
			}
	return { "holder": holder, "name": parts[parts.size() - 1], "called": called, "chain": chain }


static func nothing_under(holder: Variant, named: String, called: String) -> String:
	return "" if can_read(
		holder,
		named,
		false,
	) else GdhRefusals.nothing_there(holder, named, called)


static func can_read(holder: Variant, named: String, counting_children: bool = true) -> bool:
	var method: String = GdhSteps.method_of(named)
	var given: Dictionary = (
		GdhSteps.arguments_of(named) if not method.is_empty() else { "args": [] }
	)
	if given.has("message"):
		return false
	var args: Array = given["args"]
	if holder is Array:
		var items: Array = holder
		if not method.is_empty():
			return (
				args.is_empty()
				and method in GdhContainers.LIST_CALLS
				and not (items.is_empty() and method in GdhContainers.NEEDS_AN_ELEMENT)
			)
		return _index_in(named, items.size()) != -1
	if GdhContainers.packed(holder):
		if not method.is_empty():
			return args.is_empty() and method in GdhContainers.packed_calls(holder)
		return _index_in(named, len(holder)) != -1
	if GdhContainers.textual(holder):
		return args.is_empty() and method in GdhContainers.STRING_CALLS
	if holder is Dictionary:
		var map: Dictionary = holder
		if not method.is_empty():
			return args.is_empty() and method in GdhContainers.MAP_CALLS
		return not _key_in(map, named).is_empty()
	if GdhContainers.composite(holder):
		if not method.is_empty():
			return args.is_empty() and method in GdhContainers.value_calls(holder)
		return named in GdhSerialisation.components_of(holder)
	if holder is Object:
		var object: Object = holder
		if not method.is_empty():
			return (
				GdhMembers.call_refused(object, method, "", args.size()).is_empty()
				and (
					not counting_children
					or GdhMembers.child_gone(object, method, args).is_empty()
				)
			)
		return GdhMembers.has_property(
			object,
			named,
		) or not GdhMembers.constant_of(object, named).is_empty()
	return false


static func _key_in(map: Dictionary, named: String) -> Array:
	var word: String = GdhSteps.key_written(named)
	var spellings: Array = [word, StringName(word)]
	if word.is_valid_int():
		spellings.append(int(word))
	if word.is_valid_float():
		spellings.append(float(word))
	var typed: int = map.get_typed_key_builtin() if map.is_typed_key() else TYPE_NIL
	for key: Variant in spellings:
		if typed != TYPE_NIL and typeof(key) != typed:
			continue
		if map.has(key):
			return [key]
	return []


static func write(holder: Variant, named: String, value: Variant) -> Variant:
	if holder is Array:
		var items: Array = holder
		items[_index_in(named, items.size())] = value
		return holder
	if GdhContainers.packed(holder):
		var list: Variant = holder
		list[_index_in(named, len(holder))] = value
		return holder
	if holder is Dictionary:
		var map: Dictionary = holder
		map[_key_in(map, named)[0]] = value
		return holder
	if GdhContainers.composite(holder):
		var changed: Variant = holder
		changed[named] = value
		return changed
	var object: Object = holder
	object.set(named, value)
	return holder


static func unwritable_copy(chain: Array[Dictionary]) -> String:
	for index: int in range(chain.size() - 1, -1, -1):
		var link: Dictionary = chain[index]
		var named: String = link["named"]
		if not GdhSteps.method_of(named).is_empty():
			return (
				(
					"%s:%s is what a call answered, a copy the game keeps nowhere, so a part of it "
					+ "is not a place to write"
				)
				% [link["called"], named]
			)
		if not GdhContainers.composite(link["holder"]):
			return ""
	return ""


static func write_back(chain: Array[Dictionary], changed: Variant) -> void:
	var value: Variant = changed
	for index: int in range(chain.size() - 1, -1, -1):
		var link: Dictionary = chain[index]
		var holder: Variant = link["holder"]
		value = write(holder, str(link["named"]), value)
		if not GdhContainers.composite(holder):
			return


static func read_under(holder: Variant, named: String) -> Variant:
	if (
		(
			holder is Array
			or holder is Dictionary
			or GdhContainers.packed(holder)
			or GdhContainers.composite(holder)
			or GdhContainers.textual(holder)
		)
		and not GdhSteps.method_of(named).is_empty()
	):
		return Callable.create(holder, GdhSteps.method_of(named)).call()
	if holder is Array:
		var items: Array = holder
		return items[_index_in(named, items.size())]
	if GdhContainers.packed(holder):
		var list: Variant = holder
		return list[_index_in(named, len(holder))]
	if holder is Dictionary:
		var map: Dictionary = holder
		return map[_key_in(map, named)[0]]
	if GdhContainers.composite(holder):
		return holder[named]
	var object: Object = holder
	var method: String = GdhSteps.method_of(named)
	if not method.is_empty():
		var args: Array = GdhSteps.arguments_of(named)["args"]
		return _called_reading(object, method, args)
	if GdhMembers.is_constant(object, named):
		return GdhMembers.constant_of(object, named)[0]
	var caught: GdhCallErrors = GdhCallErrors.new()
	OS.add_logger(caught)
	var got: Variant = object.get(named)
	_keep_reports(caught)
	return got


static func _called_reading(object: Object, method: String, args: Array) -> Variant:
	if not GdhMembers.child_gone(object, method, args).is_empty():
		return null
	var caught: GdhCallErrors = GdhCallErrors.new()
	OS.add_logger(caught)
	var answer: Variant = object.callv(method, args)
	_keep_reports(caught)
	return answer


static func _keep_reports(caught: GdhCallErrors) -> void:
	OS.remove_logger(caught)
	var reported: Array[String] = caught.errors()
	if reported.is_empty():
		return
	caught.announce(READ_MARK)
	for text: String in reported:
		GdhCallErrors.note(text)


static func _index_in(named: String, size: int) -> int:
	if not named.is_valid_int():
		return -1
	var index: int = int(named)
	if index < 0:
		index += size
	return index if index >= 0 and index < size else -1
