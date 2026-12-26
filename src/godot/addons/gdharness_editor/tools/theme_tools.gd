@tool
extends "resource_tools.gd"


func _load_theme(theme_path: String) -> Theme:
	if not ResourceLoader.exists(theme_path, "Theme"):
		return null
	var loaded: Resource = ResourceLoader.load(
		theme_path, "Theme", ResourceLoader.CACHE_MODE_IGNORE
	)
	if loaded is Theme:
		return loaded
	return null


func _save_theme(theme: Theme, theme_path: String, items: Array) -> String:
	var previous: PackedByteArray = FileAccess.get_file_as_bytes(theme_path)
	var carried: Dictionary = GdhHeadlessCheck.embedded_in(
		GdhHeadlessCheck.stored(theme).values(), {}
	)
	var saving: Error = GdhSceneUids.save_keeping_uid(theme, theme_path)
	if saving != OK:
		return "Failed to save %s: %s" % [theme_path, error_string(saving)]
	var unkept: String = unkept_headless(theme, theme_path, items, previous, carried)
	if not unkept.is_empty():
		return "Nothing was written: " + unkept + GdhHeadlessCheck.put_back(theme_path, previous)
	note_written(theme_path)
	return ""


func set_theme_color(args: Dictionary) -> Dictionary:
	var theme_path: String = ensure_res_path(str(args.get("resourcePath", "")))
	if theme_path == "res://":
		return { "ok": false, "error": "resourcePath is required" }

	var color_name: String = str(args.get("colorName", ""))
	var control_type: String = str(args.get("controlType", ""))
	if color_name.is_empty() or control_type.is_empty():
		return { "ok": false, "error": "colorName and controlType are required" }

	var theme: Theme = _load_theme(theme_path)
	if theme == null:
		return { "ok": false, "error": "No Theme at %s. Create one there first." % theme_path }

	var parsed: Array = property_values.colour_from(args.get("color", {}), "color")
	if not parsed[0]:
		return { "ok": false, "error": parsed[1] }
	var color: Color = parsed[1]
	theme.set_color(color_name, control_type, color)

	var unsaved: String = _save_theme(
		theme, theme_path, ["%s/colors/%s" % [control_type, color_name]]
	)
	if not unsaved.is_empty():
		return { "ok": false, "error": unsaved }

	var saved: Theme = _load_theme(theme_path)
	if saved == null or not saved.has_color(color_name, control_type):
		return {
			"ok": false,
			"error": "The theme saved without %s/%s" % [control_type, color_name],
		}

	var stored: Color = saved.get_color(color_name, control_type)
	return _noting_item(
		_noting_variation(
			{
				"ok": true,
				"resourcePath": theme_path,
				"controlType": control_type,
				"colorName": color_name,
				"color": { "r": stored.r, "g": stored.g, "b": stored.b, "a": stored.a },
			}
		),
		Theme.DATA_TYPE_COLOR,
		color_name
	)


func set_theme_font_size(args: Dictionary) -> Dictionary:
	var theme_path: String = ensure_res_path(str(args.get("resourcePath", "")))
	if theme_path == "res://":
		return { "ok": false, "error": "resourcePath is required" }

	var font_size_name: String = str(args.get("fontSizeName", ""))
	var control_type: String = str(args.get("controlType", ""))
	if font_size_name.is_empty() or control_type.is_empty():
		return { "ok": false, "error": "fontSizeName and controlType are required" }

	var theme: Theme = _load_theme(theme_path)
	if theme == null:
		return { "ok": false, "error": "No Theme at %s. Create one there first." % theme_path }

	# Godot reads a size of 0 or less as unset and answers the theme's default, so -3 would be read
	# back as 16.
	var pixels: float = GdhRead.as_float(args.get("size"), 0.0)
	if not is_finite(pixels) or pixels != floorf(pixels):
		return {
			"ok": false,
			"error": "size is a whole number of pixels, and %s is not one." % str(pixels),
		}
	if pixels < 1:
		return {
			"ok": false,
			"error":
			(
				(
					"size must be 1 or more, not %d: the theme would hold it, and Godot reads a "
					+ "size of 0 or less as unset and draws the default size instead."
				)
				% int(pixels)
			),
		}
	theme.set_font_size(font_size_name, control_type, int(pixels))

	var unsaved: String = _save_theme(
		theme, theme_path, ["%s/font_sizes/%s" % [control_type, font_size_name]]
	)
	if not unsaved.is_empty():
		return { "ok": false, "error": unsaved }

	var saved: Theme = _load_theme(theme_path)
	if saved == null or not saved.has_font_size(font_size_name, control_type):
		return {
			"ok": false, "error": "The theme saved without %s/%s" % [control_type, font_size_name],
		}

	return _noting_item(
		_noting_variation(
			{
				"ok": true,
				"resourcePath": theme_path,
				"controlType": control_type,
				"fontSizeName": font_size_name,
				"size": saved.get_font_size(font_size_name, control_type),
			}
		),
		Theme.DATA_TYPE_FONT_SIZE,
		font_size_name
	)


func remove_theme_item(args: Dictionary) -> Dictionary:
	var theme_path: String = ensure_res_path(str(args.get("resourcePath", "")))
	var control_type: String = str(args.get("controlType", ""))
	var theme: Theme = _load_theme(theme_path)
	if theme == null:
		return { "ok": false, "error": "No Theme at %s." % theme_path }
	if not theme.get_type_list().has(control_type):
		var types: PackedStringArray = theme.get_type_list()
		var said: String = "%s holds no type %s" % [theme_path, control_type]
		return { "ok": false, "error": GdhRead.offered(said, control_type, Array(types)) }
	var kinds: Array[String] = ["colors", "constants", "fonts", "font_sizes", "icons", "styles"]
	var item: String = str(args.get("item", ""))
	var removed: Array[String] = []
	var held: Array[String] = []
	for kind: int in kinds.size():
		for called: String in theme.get_theme_item_list(kind as Theme.DataType, control_type):
			var entry: String = "%s/%s" % [kinds[kind], called]
			held.append(entry)
			if item.is_empty() or item == entry:
				removed.append("%s/%s" % [control_type, entry])
				theme.clear_theme_item(kind as Theme.DataType, called, control_type)
	var base: String = theme.get_type_variation_base(control_type)
	if item.is_empty():
		if not base.is_empty():
			removed.append("%s/base_type" % control_type)
		theme.remove_type(control_type)
	elif removed.is_empty() and held.is_empty():
		var only: String = (
			"%s holds no items, only the type it varies, %s. "
			+ "Without item, remove_theme_item takes it out."
		)
		return { "ok": false, "error": only % [control_type, base] }
	elif removed.is_empty():
		return {
			"ok": false,
			"error": GdhRead.offered("%s has no item %s" % [control_type, item], item, held),
		}
	var unsaved: String = _save_theme(theme, theme_path, removed)
	if not unsaved.is_empty():
		return { "ok": false, "error": unsaved }
	return {
		"ok": true,
		"resourcePath": theme_path,
		"controlType": control_type,
		"removed": removed,
	}


func _noting_item(answer: Dictionary, kind: Theme.DataType, item: String) -> Dictionary:
	var type: String = str(answer.get("controlType", ""))
	var engine_theme: Theme = ThemeDB.get_default_theme()
	if answer.has("note") or not engine_theme.get_type_list().has(type):
		return answer
	var items: PackedStringArray = engine_theme.get_theme_item_list(kind, type)
	if items.is_empty() or items.has(item):
		return answer
	var words: Dictionary[Theme.DataType, Array] = {
		Theme.DATA_TYPE_COLOR: ["colour", "colors"],
		Theme.DATA_TYPE_FONT_SIZE: ["font size", "font_sizes"],
	}
	var said: Array = words[kind]
	var lacking: String = (
		"The engine's theme gives %s no %s %s, so only a script asking for it by name reads it."
		% [type, said[0], item]
	)
	answer["note"] = (
		"%s. remove_theme_item with item %s/%s takes it out."
		% [GdhRead.offered(lacking, item, Array(items)), said[1], item]
	)
	return answer


func _noting_variation(answer: Dictionary) -> Dictionary:
	var type: String = str(answer.get("controlType", ""))
	if (
		ClassDB.class_exists(type)
		and (ClassDB.is_parent_class(type, "Control") or ClassDB.is_parent_class(type, "Window"))
	):
		return answer
	answer["note"] = (
		(
			"%s is not a Control or Window class, so this is a type variation: it styles only a "
			+ "control whose theme_type_variation is %s."
		)
		% [type, type]
	)
	var themed: PackedStringArray = []
	for known: String in ClassDB.get_class_list():
		if ClassDB.is_parent_class(known, "Control") or ClassDB.is_parent_class(known, "Window"):
			var _added: bool = themed.append(known)
	var close: PackedStringArray = GdhRead.nearest(type, themed)
	if not close.is_empty():
		answer["note"] += (
			(
				" If a class was meant, the nearest %s, and remove_theme_item with controlType "
				+ "%s takes this out."
			)
			% [GdhRead.are_named(close), type]
		)
	return answer
