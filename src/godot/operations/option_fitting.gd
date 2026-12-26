extends RefCounted

const GdhRead = preload("reading.gd")
const WRITABLE: Array[int] = [
	TYPE_BOOL, TYPE_INT, TYPE_FLOAT, TYPE_STRING, TYPE_PACKED_STRING_ARRAY,
]


static func is_refusal(answer: Variant) -> bool:
	if not answer is Dictionary:
		return false
	var held: Dictionary = answer
	return held.has("refused")


static func same(before: Variant, now: Variant) -> bool:
	return typeof(before) == typeof(now) and before == now


static func fitted(name: String, value: Variant, option: Dictionary) -> Variant:
	var type: int = GdhRead.as_int(option.get("type", TYPE_NIL))
	var hint: int = GdhRead.as_int(option.get("hint", PROPERTY_HINT_NONE))
	var choices: PackedStringArray = str(option.get("hintString", "")).split(",", false)
	var shown: String = _shown_of(value)
	if type not in WRITABLE:
		return {
			"refused":
			(
				"%s is a %s, which this tool does not write. The editor's Export dialog does."
				% [name, type_string(type)]
			),
		}
	if type == TYPE_BOOL:
		if value is bool:
			return value
		return { "refused": "%s is true or false, not %s." % [name, shown] }
	if type == TYPE_INT and hint == PROPERTY_HINT_ENUM:
		return _fitted_choice(name, value, choices, shown)
	if type == TYPE_INT:
		if value is int:
			return value
		if value is float:
			var whole: float = value
			if whole == floorf(whole):
				return int(whole)
		return { "refused": "%s is a whole number, not %s." % [name, shown] }
	if type == TYPE_FLOAT:
		if value is int or value is float:
			var amount: float = value
			return amount
		return { "refused": "%s is a number, not %s." % [name, shown] }
	if type == TYPE_STRING:
		if not value is String:
			return { "refused": "%s is text, not %s." % [name, shown] }
		if hint == PROPERTY_HINT_ENUM and not choices.is_empty() and str(value) not in choices:
			return { "refused": "%s is one of %s, not %s." % [name, ", ".join(choices), shown] }
		return value
	if not value is Array:
		return { "refused": "%s is a list of text, not %s." % [name, shown] }
	var items: Array = value
	return PackedStringArray(items)


static func _shown_of(value: Variant) -> String:
	if value is float:
		var number: float = value
		if is_finite(number) and number == floorf(number) and absf(number) < 1.0e15:
			return str(int(number))
	return JSON.stringify(value)


static func _fitted_choice(
	name: String, value: Variant, choices: PackedStringArray, shown: String
) -> Variant:
	var named: PackedStringArray = []
	for at: int in choices.size():
		var choice: String = choices[at].get_slice(":", 0)
		var number: int = int(choices[at].get_slice(":", 1)) if choices[at].contains(":") else at
		var _named: bool = named.append(choice)
		if str(value) == choice or ((value is int or value is float) and value == number):
			return number
	return { "refused": "%s is one of %s, not %s." % [name, ", ".join(named), shown] }
