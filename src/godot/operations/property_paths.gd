@tool
extends RefCounted

const GdhRead = preload("reading.gd")
const HEADINGS: int = PROPERTY_USAGE_CATEGORY | PROPERTY_USAGE_GROUP | PROPERTY_USAGE_SUBGROUP


static func declared_on(target: Object, property: String) -> Dictionary:
	for declared: Dictionary in target.get_property_list():
		if str(declared.get("name", "")) != property:
			continue
		if GdhRead.as_int(declared.get("usage", 0)) & HEADINGS:
			continue
		return declared
	return {}


static func holder_of(target: Object, key: String, home: String = "") -> Array:
	var through: Array[Resource] = []
	var holder: Object = target
	var name: String = key
	while declared_on(holder, name).is_empty():
		var reached: Resource = null
		var rest: int = -1
		var at: int = name.find("/")
		while at > 0:
			var stepped: Array = _stepped(holder, name, at)
			var held: Resource = stepped[0]
			if held != null and _built_into(held, home):
				reached = held
				rest = GdhRead.as_int(stepped[1])
				break
			at = name.find("/", at + 1)
		if reached == null:
			break
		through.append(reached)
		holder = reached
		name = name.substr(rest)
	return [holder, name, through]


static func _stepped(target: Object, name: String, at: int) -> Array:
	var head: String = name.left(at)
	var held: Resource = held_at(target, head)
	if held != null:
		return [held, at + 1]
	var end: int = name.find("/", at + 1)
	if end < 0 or declared_on(target, head).is_empty():
		return [null, -1]
	var index: String = name.substr(at + 1, end - at - 1)
	var listed: Variant = target.get(head)
	if not listed is Array or not index.is_valid_int():
		return [null, -1]
	var items: Array = listed
	var place: int = index.to_int()
	if place < 0 or place >= items.size() or not items[place] is Resource:
		return [null, -1]
	return [items[place], end + 1]


static func unlisted(target: Object, name: String) -> String:
	var at: int = name.find("/")
	while at > 0:
		var head: String = name.left(at)
		var listed: Variant = null if declared_on(target, head).is_empty() else target.get(head)
		if listed is Array:
			var items: Array = listed
			return _unlisted_in(items, "%s.%s" % [class_called(target), head], name, at)
		if listed is Dictionary:
			return (
				(
					"%s.%s is a dictionary, which a path does not reach into: give %s whole, with "
					+ "every entry it keeps."
				)
				% [class_called(target), head, head]
			)
		at = name.find("/", at + 1)
	return ""


static func _unlisted_in(items: Array, called: String, name: String, at: int) -> String:
	var head: String = name.left(at)
	var end: int = name.find("/", at + 1)
	var index: String = name.substr(at + 1) if end < 0 else name.substr(at + 1, end - at - 1)
	if items.is_empty():
		return (
			"%s holds no elements, so %s names none: give %s a whole list first."
			% [called, name, head]
		)
	var last: int = items.size() - 1
	if not index.is_valid_int():
		return (
			(
				"%s is a list, so the step after it is the index of one of its elements, from 0 to "
				+ "%d, not %s."
			)
			% [called, last, index]
		)
	var place: int = index.to_int()
	if place < 0 or place > last:
		var adding: String = (
			" To add an element, give %s whole with it at the end." % head
			if place == items.size()
			else ""
		)
		return (
			"%s holds %d element%s, so %s names none: an index goes from 0 to %d.%s"
			% [called, items.size(), "" if items.size() == 1 else "s", name, last, adding]
		)
	if not items[place] is Resource:
		return (
			"%s/%d holds %s, which has no properties to write: give %s a whole list instead."
			% [head, place, type_string(typeof(items[place])), head]
		)
	if end < 0:
		return (
			(
				"%s/%d is an element of %s, which a path does not replace alone: give %s a whole "
				+ "list, or write a property of the element, as %s/%d/<property>."
			)
			% [head, place, called, head, head, place]
		)
	return ""


static func _built_into(held: Resource, home: String) -> bool:
	if not held.is_built_in():
		return false
	var file: String = held.resource_path.get_slice("::", 0)
	return home.is_empty() or file.is_empty() or file == home


static func home_of(target: Object) -> String:
	if target is Node:
		var top: Node = target
		while top.owner != null:
			top = top.owner
		return top.scene_file_path
	if target is Resource:
		var resource: Resource = target
		return resource.resource_path.get_slice("::", 0)
	return ""


static func held_at(target: Object, property: String) -> Resource:
	if declared_on(target, property).is_empty():
		return null
	var held: Variant = target.get(property)
	return held if held is Resource else null


static func grow(target: Object, name: String, called: String) -> String:
	var steps: PackedStringArray = name.split("/")
	for depth: int in steps.size() - 1:
		var step: String = steps[depth]
		var cut: int = step.rfind("_")
		if cut < 1 or not step.substr(cut + 1).is_valid_int():
			continue
		var index: int = step.substr(cut + 1).to_int()
		var above: String = "/".join(steps.slice(0, depth))
		var under: String = above + "/" if not above.is_empty() else ""
		var prefix: String = under + step.left(cut + 1)
		var element: String = step.left(cut)
		var counted: String = under + element + "s_count"
		var count: int = -1
		var adding: Callable
		if not declared_on(target, counted).is_empty():
			count = GdhRead.as_int(target.get(counted))
			adding = func() -> void: target.set(counted, count + 1)
		elif _listed_array(target, prefix):
			count = _elements(target, prefix)
			var method: String = "add_" + element
			var outer: Array = []
			for enclosing: String in steps.slice(0, depth):
				var at: int = enclosing.rfind("_")
				if at > 0 and enclosing.substr(at + 1).is_valid_int():
					outer.append(enclosing.substr(at + 1).to_int())
			if target.has_method(method):
				adding = func() -> void: target.callv(method, outer)
		if count < 0 or index < count:
			continue
		var held: String = (
			"%s has %d %s%s"
			% [
				above if not above.is_empty() else called,
				count,
				element.replace("_", " "),
				"" if count == 1 else "s",
			]
		)
		if index > count:
			return (
				(
					"%s, and a new one goes after the last, so %s%d cannot be written yet: write "
					+ "%s%d first."
				)
				% [held, prefix, index, prefix, count]
			)
		if not adding.is_valid():
			return "%s, and nothing makes another, so %s cannot be written." % [held, name]
		adding.call()
		return ""
	return ""


static func made_by_setting(target: Object, name: String) -> String:
	var steps: PackedStringArray = name.split("/")
	var numbered: Array[int] = []
	for depth: int in steps.size() - 1:
		if steps[depth].is_valid_int() and steps[depth].to_int() >= 0:
			numbered.append(depth)
	if numbered.is_empty() or not target is Resource:
		return ""
	var trial: Resource = (target as Resource).duplicate()
	var before: Dictionary[String, bool] = _listed(trial)
	trial.set(name, null)
	if declared_on(trial, name).is_empty():
		return ""
	var others: Array[String] = []
	for listed: String in _listed(trial):
		if before.has(listed):
			continue
		var parts: PackedStringArray = listed.split("/")
		for depth: int in numbered:
			if parts.size() <= depth or parts.slice(0, depth) != steps.slice(0, depth):
				break
			if parts[depth] != steps[depth]:
				var owner: String = "/".join(parts.slice(0, depth + 1))
				if owner not in others:
					others.append(owner)
				break
	if not others.is_empty():
		others.sort_custom(func(a: String, b: String) -> bool: return a.naturalnocasecmp_to(b) < 0)
		return (
			"Setting %s would also make %s, which nothing was given for: write %s first."
			% [name, ", ".join(others), others[0]]
		)
	target.set(name, null)
	return ""


static func _listed(target: Object) -> Dictionary[String, bool]:
	var names: Dictionary[String, bool] = {}
	for declared: Dictionary in target.get_property_list():
		names[str(declared.get("name", ""))] = true
	return names


static func _listed_array(target: Object, prefix: String) -> bool:
	for declared: Dictionary in target.get_property_list():
		var usage: int = GdhRead.as_int(declared.get("usage", 0))
		if usage & PROPERTY_USAGE_ARRAY and str(declared.get("class_name", "")) == prefix:
			return true
	return false


static func _elements(target: Object, prefix: String) -> int:
	var count: int = 0
	for declared: Dictionary in target.get_property_list():
		var name: String = str(declared.get("name", ""))
		if not name.begins_with(prefix):
			continue
		var index: String = name.substr(prefix.length()).get_slice("/", 0)
		if index.is_valid_int():
			count = maxi(count, index.to_int() + 1)
	return count


static func class_called(target: Object) -> String:
	var attached: Variant = target.get_script()
	if attached is Script:
		var script: Script = attached
		if not str(script.get_global_name()).is_empty():
			return str(script.get_global_name())
	return target.get_class()


static func held_elsewhere(target: Object, name: String, home: String) -> String:
	var at: int = name.find("/")
	while at > 0:
		var stepped: Array = _stepped(target, name, at)
		var held: Resource = stepped[0]
		var past: int = GdhRead.as_int(stepped[1])
		var head: String = "" if held == null else name.left(past - 1)
		var rest: String = "" if held == null else name.substr(past)
		var file: String = "" if held == null else held.resource_path.get_slice("::", 0)
		if held != null and not held.is_built_in():
			return (
				(
					"%s.%s is %s, a file of its own, so %s is written there, with resource_edit "
					+ "modify on %s."
				)
				% [class_called(target), head, file, rest, file]
			)
		if held != null and not file.is_empty() and not home.is_empty() and file != home:
			return _built_in_elsewhere(target, head, rest, held, file)
		at = name.find("/", at + 1)
	return ""


static func _built_in_elsewhere(
	target: Object, head: String, rest: String, held: Resource, file: String
) -> String:
	var node: String = ""
	if target is Node:
		var placed: Node = target
		var from: Node = placed
		while from != null and from.scene_file_path != file:
			from = from.owner
		if from != null:
			node = " on %s" % from.get_path_to(placed)
	var text: String = (
		(
			"%s.%s is built into %s, so %s is written there, with scene_node set%s in %s, which "
			+ "changes it wherever that scene is used. To change it here alone, give %s a %s of "
			+ 'its own: a value with "_type" set to its class and its properties beside it.'
		)
		% [class_called(target), head, file, rest, node, file, head, held.get_class()]
	)
	if target is GeometryInstance3D and (held is Material or rest.contains("material")):
		text += " A material for this instance alone goes in material_override."
	return text
