extends RefCounted

# `int(value)` takes a Variant, which a project with `unsafe_call_argument` at error
# will not compile, so the type is first established on a typed local.

const NAMED_CHILDREN: int = 12
const INT_LIMIT: float = 9_223_372_036_854_775_808.0
const INT_MAX: int = 9_223_372_036_854_775_807
const INT_MIN: int = -9_223_372_036_854_775_807 - 1
const SHAPES_OF_REALS: Array[int] = [
	TYPE_VECTOR2,
	TYPE_VECTOR3,
	TYPE_VECTOR4,
	TYPE_RECT2,
	TYPE_PLANE,
	TYPE_QUATERNION,
	TYPE_AABB,
	TYPE_BASIS,
	TYPE_TRANSFORM2D,
	TYPE_TRANSFORM3D,
	TYPE_PROJECTION,
	TYPE_PACKED_VECTOR2_ARRAY,
	TYPE_PACKED_VECTOR3_ARRAY,
	TYPE_PACKED_VECTOR4_ARRAY,
]


static func as_int(value: Variant, fallback: int = 0) -> int:
	if value is int:
		var already: int = value
		return already
	if value is float:
		var real: float = value
		if not is_finite(real) or real >= INT_LIMIT or real < -INT_LIMIT:
			return fallback
		return int(real)
	if value is bool:
		var flag: bool = value
		return 1 if flag else 0
	if value is String:
		var text: String = value
		return _int_in(text.strip_edges(), fallback)
	return fallback


static func _int_in(text: String, fallback: int) -> int:
	if text.is_valid_int():
		var whole: int = text.to_int()
		if (whole == INT_MAX or whole == INT_MIN) and str(whole) != text.trim_prefix("+"):
			return fallback
		return whole
	if text.is_valid_float():
		return as_int(text.to_float(), fallback)
	return fallback


static func as_float(value: Variant, fallback: float = 0.0) -> float:
	if value is float:
		var already: float = value
		return already
	if value is int:
		var whole: int = value
		return float(whole)
	if value is bool:
		var flag: bool = value
		return 1.0 if flag else 0.0
	if value is String:
		var raw: String = value
		var text: String = raw.strip_edges()
		if text.is_valid_float():
			var read: float = text.to_float()
			return read if is_finite(read) else fallback
		return non_finite(text, fallback)
	if value is Dictionary:
		var tagged: Dictionary = value
		if str(tagged.get("_type", "")) == "float":
			var carried: Variant = tagged.get("value", "")
			if carried is float or carried is int:
				return as_float(carried)
			return non_finite(str(carried), fallback)
	return fallback


static func non_finite(word: String, fallback: float = 0.0) -> float:
	match word:
		"inf":
			return INF
		"-inf":
			return -INF
		"nan":
			return NAN
	return fallback


static func as_bool(value: Variant, fallback: bool = false) -> bool:
	if value is bool:
		var already: bool = value
		return already
	if value is int:
		var whole: int = value
		return whole != 0
	if value is float:
		var real: float = value
		return fallback if is_nan(real) else real != 0.0
	if value is String:
		var raw: String = value
		var text: String = raw.strip_edges().to_lower()
		if text.is_empty() or text == "false":
			return false
		if text == "true":
			return true
		if text.is_valid_float():
			return text.to_float() != 0.0
		return fallback
	return fallback


static func json_or_null(text: String) -> Variant:
	var json: JSON = JSON.new()
	if json.parse(text) != OK:
		return null
	return json.data


static func from_the_root(said: String, node_path: String, root_name: String) -> String:
	var first: String = node_path.get_slice("/", 0)
	if first != root_name:
		return said
	var rest: String = node_path.substr(first.length() + 1)
	var how: String = 'Paths go from the root, %s, whose own path is "."' % root_name
	if not rest.is_empty():
		how += ', so this one is "%s"' % rest
	return "%s%s %s." % [said, "" if said.ends_with(".") else ".", how]


static func missing_below(
	said: String,
	root_name: String,
	reached: PackedStringArray,
	missing: String,
	children: PackedStringArray
) -> String:
	var named: PackedStringArray = []
	for child: String in children.slice(0, NAMED_CHILDREN):
		var _named: bool = named.append(_spelt(child))
	var shown: String = ", ".join(named)
	if children.size() > NAMED_CHILDREN:
		shown += " and %d more" % (children.size() - NAMED_CHILDREN)
	var walked: PackedStringArray = []
	for part: String in reached:
		var _walked: bool = walked.append(_spelt(part))
	return (
		"%s %s has no %s. %s."
		% [
			ended(said),
			"The root, %s," % _spelt(root_name) if reached.is_empty() else "/".join(walked),
			_spelt(missing),
			"Its children are " + shown if not children.is_empty() else "It has no children",
		]
	)


static func _spelt(name: String) -> String:
	var plain: bool = (
		not name.is_empty()
		and name == name.strip_edges()
		and not name.contains(",")
		and not name.contains('"')
		and not name.begins_with(".")
		and not name.ends_with(".")
	)
	return name if plain else '"%s"' % name.replace('"', '\\"')


static func ended(said: String) -> String:
	return said if said.ends_with(".") else said + "."


static func not_of_kind(
	said: String, node_path: String, found: String, kind: String, holders: PackedStringArray
) -> String:
	var told: String = said + ("" if said.ends_with(".") else ".")
	if not found.is_empty():
		told += (
			' The node at "%s" is %s, not %s.'
			% [node_path, with_article(found), with_article(kind)]
		)
	if holders.is_empty():
		return (
			told
			+ (
				" The scene holds no %s. scene_node add with nodeType %s puts one in it."
				% [kind, kind]
			)
		)
	var quoted: PackedStringArray = []
	for holder: String in holders.slice(0, NAMED_CHILDREN):
		var _quoted: bool = quoted.append('"%s"' % holder)
	var shown: String = ", ".join(quoted)
	if holders.size() > NAMED_CHILDREN:
		shown += " and %d more" % (holders.size() - NAMED_CHILDREN)
	if holders.size() == 1:
		return told + " The scene's %s is at %s." % [kind, shown]
	return told + " The scene's %ss are at %s." % [kind, shown]


static func nearest(word: String, names: PackedStringArray) -> PackedStringArray:
	var wanted: String = word.to_lower()
	var close: Array[String] = []
	var scores: Array[float] = []
	for name: String in names:
		var score: float = name.to_lower().similarity(wanted)
		if score >= 0.5:
			close.append(name)
			scores.append(score)
	var order: Array[int] = []
	for at: int in close.size():
		order.append(at)
	order.sort_custom(
		func(
			a: int,
			b: int,
		) -> bool: return scores[a] > scores[b] or (scores[a] == scores[b] and a < b)
	)
	var named: PackedStringArray = []
	for at: int in order:
		if (
			named.size() < 3
			or (named.size() < NAMED_CHILDREN and close[at].to_lower().begins_with(wanted))
		):
			var _added: bool = named.append(close[at])
	return named


static func are_named(close: PackedStringArray) -> String:
	return "%s %s" % ["is" if close.size() == 1 else "are", ", ".join(close)]


static func nearest_told(said: String, close: PackedStringArray) -> String:
	return "%s The nearest it has %s" % [ended(said), are_named(close)]


static func offered(said: String, word: String, names: Array) -> String:
	var every: PackedStringArray = PackedStringArray(names)
	var close: PackedStringArray = nearest(word, every)
	if every.is_empty():
		return "%s It has none" % ended(said)
	if close.is_empty():
		return "%s It has %s" % [ended(said), ", ".join(every)]
	return nearest_told(said, close)


static func near_property(said: String, target: Object, property: String) -> String:
	var headings: int = PROPERTY_USAGE_CATEGORY | PROPERTY_USAGE_GROUP | PROPERTY_USAGE_SUBGROUP
	var names: Array[String] = []
	var scripted: Array[String] = []
	for declared: Dictionary in target.get_property_list():
		var usage: int = as_int(declared.get("usage", 0))
		if usage & PROPERTY_USAGE_ARRAY:
			var listed: String = _list_called(target, declared, property)
			if not listed.is_empty():
				return "%s %s" % [ended(said), listed]
		if not usage & headings:
			names.append(str(declared.get("name", "")))
		if usage & PROPERTY_USAGE_SCRIPT_VARIABLE and not usage & headings:
			scripted.append(str(declared.get("name", "")))
	var wanted: String = property.to_lower()
	for name: String in names:
		if name != property and name.to_lower() == wanted:
			return nearest_told(said, PackedStringArray([name]))
	var below: String = _declared_below(target.get_class(), property)
	if not below.is_empty():
		return "%s %s" % [ended(said), below]
	var close: PackedStringArray = nearest(property, PackedStringArray(names))
	if not close.is_empty():
		return nearest_told(said, close)
	if scripted.is_empty() and target.get_script() != null:
		return said
	if scripted.is_empty():
		return (
			(
				"%s editor_classes info with className %s and includeInherited true lists the "
				+ "ones it has"
			)
			% [ended(said), target.get_class()]
		)
	scripted.sort()
	return "%s Its script declares %s" % [ended(said), ", ".join(PackedStringArray(scripted))]


static func _declared_below(type: String, property: String) -> String:
	var declaring: Array[String] = []
	for inheriting: String in ClassDB.get_inheriters_from_class(type):
		if inheriting.begins_with("Editor"):
			continue
		for declared: Dictionary in ClassDB.class_get_property_list(inheriting, true):
			if str(declared.get("name", "")) == property:
				declaring.append(inheriting)
				break
	var highest: Array[String] = []
	for one: String in declaring:
		var above: String = ClassDB.get_parent_class(one)
		while above != type and not declaring.has(above):
			above = ClassDB.get_parent_class(above)
		if above == type:
			highest.append(one)
	highest.sort()
	if highest.size() > 1:
		var named: String = ", ".join(PackedStringArray(highest.slice(0, 3)))
		if highest.size() > 3:
			named += " and %d more" % (highest.size() - 3)
		return "%s declare it" % named
	if highest.is_empty():
		return ""
	var declarer: String = highest[0]
	var made: Array[String] = []
	for child: String in ClassDB.get_inheriters_from_class(declarer):
		if ClassDB.get_parent_class(child) == declarer and ClassDB.can_instantiate(child):
			made.append(child)
	made.sort()
	if made.is_empty():
		return "%s declares it, and the classes under it have it too" % declarer
	return (
		"%s declares it, and the classes under it have it too, such as %s"
		% [declarer, " or ".join(PackedStringArray(made.slice(0, 2)))]
	)


static func _list_called(target: Object, count: Dictionary, property: String) -> String:
	var parts: PackedStringArray = str(count.get("class_name", "")).split(",")
	if parts.size() != 2 or _bare(parts[0]) != _bare(property):
		return ""
	var counted: String = str(count.get("name", ""))
	var first: String = parts[1] + "0/"
	var fields: PackedStringArray = _fields_at(target, first)
	if fields.is_empty() and ClassDB.can_instantiate(target.get_class()):
		var fresh: Object = ClassDB.instantiate(target.get_class())
		fresh.set(counted, 1)
		fields = _fields_at(fresh, first)
		if not fresh is RefCounted:
			fresh.free()
	var each: String = (
		"each one's fields" if fields.is_empty() else "each one's %s" % ", ".join(fields)
	)
	return (
		(
			"It keeps its %s as %s, how many there are, and %s under %s for the first, %s for the "
			+ "second and so on: give %s before the fields of the entries it makes"
		)
		% [parts[0].to_lower(), counted, each, first, parts[1] + "1/", counted]
	)


static func _fields_at(target: Object, prefix: String) -> PackedStringArray:
	var fields: PackedStringArray = PackedStringArray()
	for declared: Dictionary in target.get_property_list():
		var name: String = str(declared.get("name", ""))
		if name.begins_with(prefix):
			var _added: bool = fields.append(name.trim_prefix(prefix))
	return fields


static func _bare(word: String) -> String:
	return word.to_lower().replace("_", "").replace(" ", "")


static func signals_of(object: Object) -> Array:
	var declared: Array = []
	var script: Script = object.get_script()
	if script != null:
		for entry: Dictionary in script.get_script_signal_list():
			var name: String = str(entry["name"])
			if not name in declared:
				declared.append(name)
	var names: Array = []
	for entry: Dictionary in object.get_signal_list():
		var name: String = str(entry["name"])
		if not name.begins_with("_") and not name in declared:
			names.push_front(name)
	return declared + names


static func with_article(word: String) -> String:
	return ("an " if word.left(1).to_upper() in ["A", "E", "I", "O", "U"] else "a ") + word


static func single(value: float) -> float:
	if not is_finite(value) or value == 0.0:
		return value
	var held: float = PackedFloat32Array([value])[0]
	var magnitude: int = floori(log(absf(held)) / log(10.0))
	for digits: int in range(1, 9):
		var tried: float = _rounded_to(held, magnitude, digits)
		if PackedFloat32Array([tried])[0] == held:
			return tried
	return _rounded_to(held, magnitude, 9)


static func _rounded_to(value: float, magnitude: int, digits: int) -> float:
	var shift: int = digits - 1 - magnitude
	var scale: float = pow(10.0, absi(shift))
	return _decimal(roundf(value * scale if shift >= 0 else value / scale), -shift)


static func _decimal(whole: float, power: int) -> float:
	var ten: PackedFloat64Array = _ten_to(absi(power))
	var high: float = ten[0]
	var low: float = ten[1]
	if power >= 0:
		var product: PackedFloat64Array = _product(whole, high)
		return product[0] + (product[1] + whole * low)
	var quotient: float = whole / high
	var back: PackedFloat64Array = _product(quotient, high)
	return quotient + (((whole - back[0]) - back[1]) - quotient * low) / high


static func _ten_to(power: int) -> PackedFloat64Array:
	var high: float = 1.0
	var low: float = 0.0
	for _step: int in power:
		var product: PackedFloat64Array = _product(high, 10.0)
		var tail: float = product[1] + low * 10.0
		var sum: float = product[0] + tail
		low = tail - (sum - product[0])
		high = sum
	return PackedFloat64Array([high, low])


static func _product(a: float, b: float) -> PackedFloat64Array:
	var product: float = a * b
	var split_a: float = 134_217_729.0 * a
	var a_high: float = split_a - (split_a - a)
	var split_b: float = 134_217_729.0 * b
	var b_high: float = split_b - (split_b - b)
	var a_low: float = a - a_high
	var b_low: float = b - b_high
	var error: float = (
		((a_high * b_high - product) + a_high * b_low + a_low * b_high) + a_low * b_low
	)
	return PackedFloat64Array([product, error])


static func holds_singles(type: int) -> bool:
	if type in [TYPE_COLOR, TYPE_PACKED_COLOR_ARRAY, TYPE_PACKED_FLOAT32_ARRAY]:
		return true
	return not OS.has_feature("double") and type in SHAPES_OF_REALS
