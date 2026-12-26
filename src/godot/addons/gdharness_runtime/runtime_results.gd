extends RefCounted

const GdhContainers = preload("runtime_containers.gd")
const GdhPaths = preload("runtime_paths.gd")
const GdhRefusals = preload("runtime_refusals.gd")
const GdhSteps = preload("runtime_path_steps.gd")
const GdhValues = preload("runtime_values.gd")

var _values: GdhValues


func _init(values: GdhValues) -> void:
	_values = values


static func reads_the_result(asked: Variant) -> bool:
	return asked is Array or (asked is bool and asked)


func read_off_result(result: Variant, asked: Variant) -> Dictionary:
	var missing: Array[String] = []
	if result is Array:
		var list: Array = result
		var read_each: Array = []
		for index: int in list.size():
			read_each.append(_read_off_element(list[index], "[%d]" % index, asked, missing))
		return _read_off_many(read_each, list, "Array", missing)
	if result is Dictionary:
		var map: Dictionary = result
		var texts: bool = map.keys().all(
			func(key: Variant) -> bool: return key is String or key is StringName
		)
		var read_by_key: Dictionary = {}
		var entries: Array = []
		for key: Variant in map:
			var shown: Variant = _values.serialize(key)
			var named: String = "[%s]" % (str(key) if texts else JSON.stringify(shown, "", false))
			var got: Variant = _read_off_element(map[key], named, asked, missing)
			if texts:
				read_by_key[str(key)] = got
			else:
				entries.append([shown, got])
		var shaped: Variant = read_by_key if texts else {
			"_type": "Dictionary",
			"entries": entries,
		}
		return _read_off_many(shaped, map.values(), "Dictionary", missing)
	if result is Object and not is_instance_valid(result):
		return {
			"properties_note":
			"the call answered an object that has since been freed, so nothing was read",
		}
	if not result is Object:
		return {
			"properties_note":
			"the call answered %s, which has no properties to read" % type_string(typeof(result)),
		}
	var object: Object = result
	var one: Dictionary = _read_off_object(object, asked)
	missing = one["missing"]
	var answered: Dictionary = { "result_properties": one["read"] }
	if not missing.is_empty():
		answered["result_properties_missing"] = missing
	return answered


func _read_off_element(
	element: Variant, named: String, asked: Variant, missing: Array[String]
) -> Variant:
	if not element is Object:
		return null
	if not is_instance_valid(element):
		missing.append("%s is an object that has since been freed" % named)
		return null
	var object: Object = element
	var one: Dictionary = _read_off_object(object, asked)
	var whys: Array[String] = one["missing"]
	for why: String in whys:
		missing.append("%s %s" % [named, why])
	return one["read"]


static func _read_off_many(
	read: Variant, elements: Array, shape: String, missing: Array[String]
) -> Dictionary:
	if not elements.any(func(element: Variant) -> bool: return element is Object):
		return {
			"properties_note":
			"the call answered %s with no object in it, so there are no properties to read" % shape,
		}
	var answered: Dictionary = { "result_properties": read }
	if not missing.is_empty():
		answered["result_properties_missing"] = missing
	return answered


func _read_off_object(object: Object, asked: Variant) -> Dictionary:
	var wanted: Array[String] = []
	if asked is Array:
		for name: Variant in asked:
			wanted.append(str(name))
	else:
		wanted = _script_variables(object)
	var read: Dictionary = {}
	var missing: Array[String] = []
	for path: String in wanted:
		var walked: Dictionary = _walk_from(object, path)
		if walked.has("message"):
			missing.append(str(walked["message"]))
		else:
			read[path] = _values.serialize(walked["value"])
	return { "read": read, "missing": missing }


static func _script_variables(object: Object) -> Array[String]:
	var names: Array[String] = []
	for entry: Dictionary in object.get_property_list():
		var usage: int = entry.get("usage", 0)
		if usage & PROPERTY_USAGE_SCRIPT_VARIABLE != 0:
			names.append(str(entry.get("name", "")))
	return names


static func _walk_from(object: Object, path: String) -> Dictionary:
	var holder: Variant = object
	var called: String = "the result"
	for named: String in GdhSteps.steps_of(path):
		if not GdhContainers.can_hold(holder):
			return {
				"message":
				(
					"%s holds %s, which has nothing to read %s off"
					% [called, type_string(typeof(holder)), named]
				),
			}
		if not GdhPaths.can_read(holder, named):
			return { "message": GdhRefusals.nothing_there(holder, named, called) }
		holder = GdhPaths.read_under(holder, named)
		called = "%s:%s" % [called, named]
	return { "value": holder }
