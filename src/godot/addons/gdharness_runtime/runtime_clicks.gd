extends "runtime_pointer.gd"

const GdhValues = preload("runtime_values.gd")
const GdhPlaces = preload("runtime_places.gd")
const GdhRead = preload("reading.gd")
const GdhItems = preload("runtime_items.gd")
const GdhScreen = preload("runtime_screen.gd")
const GdhReach = preload("runtime_reach.gd")
const GdhTargets = preload("runtime_targets.gd")
const GdhMouse = preload("runtime_mouse.gd")
const GdhSays = preload("runtime_says.gd")

var _values: GdhValues


func _init(game_host: Node, values: GdhValues) -> void:
	super(game_host)
	_values = values


func click(params: Dictionary) -> Dictionary:
	var target: Dictionary = _click_target(params)
	if target.has("message"):
		return target
	var node_path: String = target["path"]
	var wanted: String = str(params.get("says", ""))
	var found: Variant = target["found"]
	var item: Variant = target["item"]

	var standing: Dictionary = GdhValues.node_at(host.get_tree().root, node_path)
	if standing.has("message"):
		return standing
	var node: Node = standing["node"]
	var named_point: Variant = GdhMouse.point_in(params, node, node_path, item != null)
	if named_point is String:
		return { "type": "error", "message": named_point }
	if node is Node3D:
		var spatial: Node3D = node
		return await _click_in_the_world(node_path, spatial, params)
	var refused: String = _click_refusal(node, node_path)
	if not refused.is_empty():
		return { "type": "error", "message": refused }
	var control: Control = node

	var aiming: Dictionary = await _click_aim(control, node_path, named_point, item, found, wanted)
	if aiming.has("message"):
		return aiming
	var aim: Vector2 = aiming["aim"]

	var own: Viewport = control.get_viewport()
	var item_scrolled: bool = aiming["scrolled"]
	var at_centre: bool = aiming["at_centre"]
	var scrolling: Dictionary = await _click_scrolled(control, node_path, aim, item_scrolled)
	if scrolling.has("message"):
		return scrolling
	var scrolled: bool = scrolling["scrolled"]
	var local: Vector2 = scrolling["local"]

	var on_part: bool = false
	var middle: Variant = _middle_of_shown_part(control, own, local, at_centre)
	if middle != null:
		local = middle
		on_part = true

	var reached: Dictionary = GdhScreen.reach(own, local)
	var viewport: Viewport = reached["viewport"]
	var centre: Vector2 = reached["point"]
	var position: Vector2 = viewport.get_final_transform() * centre
	var aimed: String = (
		"its centre" if named_point == null else "the point %s clicked" % [named_point]
	)
	var out_there: String = _out_of_reach(control, node_path, local, reached, scrolled, aimed)
	if not out_there.is_empty():
		return { "type": "error", "message": out_there }
	var button: int = GdhMouse.button_of(params.get("button", MOUSE_BUTTON_LEFT))
	if button < 0:
		return GdhMouse.no_such_button(params.get("button"))
	var double: bool = GdhRead.as_bool(params.get("double", false))

	var arrival: Dictionary = _click_arrival(control, node_path, viewport, position, centre)
	var gui: Viewport = control.get_viewport()
	var focus_before: String = focus_of(gui)
	var watch: GdhClickWatch = GdhClickWatch.new(control)
	var press: InputEventMouseButton = await _click_button(viewport, position, button, double)
	await host.get_tree().process_frame
	watch.stop()

	var afterwards: String = GdhValues.afterwards(control)

	var answer: Dictionary = {
		"type": "clicked",
		"path": node_path,
		"position": _values.serialize(position),
		"button": button,
		"double": double,
		"hovered": arrival["hovered_path"],
		"landed": arrival["landed"],
		"actions": GdhValues.actions_of(press),
		"control_afterwards": afterwards,
		"scrolled_into_view": scrolled,
	}
	var why_not_landed: String = arrival["why_not_landed"]
	_click_noted(answer, on_part, why_not_landed, found)
	watch.describe(answer)
	if not watch.links.is_empty():
		answer["link_meta"] = _values.serialize(watch.links.back())
	var supplied: bool = arrival["supplied"]
	return pointer_noted(hover_noted(focus_moved(answer, gui, focus_before), supplied))


func _click_target(params: Dictionary) -> Dictionary:
	var node_path: String = str(params.get("path", ""))
	var wanted: String = str(params.get("says", ""))
	var found: Variant = null
	var item: Variant = null
	if not wanted.is_empty():
		var picked: Dictionary = GdhTargets.control_saying(
			host.get_tree().root,
			"/root" if node_path.is_empty() else node_path,
			wanted,
			params.get("index")
		)
		if picked.has("message"):
			return picked
		node_path = picked["path"]
		found = picked["found"]
		item = picked.get("item")
	if node_path.is_empty():
		return {
			"type": "error",
			"message": "click needs a path, or says to find the control by its words",
		}
	return { "path": node_path, "found": found, "item": item }


func _click_refusal(node: Node, node_path: String) -> String:
	if not node is Control:
		return "%s is a %s, not a Control or a Node3D" % [node_path, node.get_class()]
	var control: Control = node
	return GdhMouse.takes_no_click(control, node_path, host.get_tree().paused)


func _click_aim(
	control: Control,
	node_path: String,
	named_point: Variant,
	item: Variant,
	found: Variant,
	wanted: String
) -> Dictionary:
	var aim: Vector2 = control.size * 0.5
	var at_centre: bool = true
	var item_scrolled: bool = false
	if named_point != null:
		aim = named_point
		at_centre = false
	if item != null:
		var found_by_words: Dictionary = found
		var placed_item: Dictionary = await GdhItems.in_view(
			host.get_tree(), control, node_path, item, wanted, found_by_words
		)
		if placed_item.has("message"):
			return placed_item
		aim = placed_item["point"]
		at_centre = false
		item_scrolled = placed_item["scrolled"]
	var rich: RichTextLabel = control as RichTextLabel
	if found != null and rich != null and named_point == null:
		var placed: Dictionary = GdhSays.point_on_words(rich, wanted)
		var found_here: Dictionary = found
		if placed.has("point"):
			aim = placed["point"]
			at_centre = false
			found_here["pressedOn"] = "the words"
		elif placed.has("unplaced"):
			found_here["pressedOn"] = "the middle of the label"
			found_here["note"] = "%s, so the press went to the label's middle" % placed["unplaced"]
	return { "aim": aim, "at_centre": at_centre, "scrolled": item_scrolled }


func _click_scrolled(
	control: Control, node_path: String, aim: Vector2, item_scrolled: bool
) -> Dictionary:
	var own: Viewport = control.get_viewport()
	var local: Vector2 = control.get_global_transform_with_canvas() * aim

	var scrolled: bool = item_scrolled
	if not GdhScreen.in_sight(control, own, local):
		scrolled = await GdhScreen.scroll_into_view(control, host.get_tree()) or item_scrolled
		var left: String = GdhValues.afterwards(control)
		if left != "in_tree":
			return {
				"type": "error",
				"message":
				(
					"%s was %s while it was being scrolled into view, so nothing was clicked"
					% [node_path, "freed" if left == "freed" else "taken out of the tree"]
				),
			}
		local = control.get_global_transform_with_canvas() * aim
	return { "scrolled": scrolled, "local": local }


func _middle_of_shown_part(
	control: Control, own: Viewport, local: Vector2, at_centre: bool
) -> Variant:
	if not at_centre or GdhScreen.in_sight(control, own, local):
		return null
	var part: Variant = GdhScreen.shown_part(control)
	if not part is Rect2:
		return null
	var seen: Rect2 = part
	var middle: Vector2 = seen.get_center()
	var back: Vector2 = control.get_global_transform_with_canvas().affine_inverse() * middle
	if seen.has_area() and Rect2(Vector2.ZERO, control.size).has_point(back):
		return middle
	return null


func _click_arrival(
	control: Control, node_path: String, viewport: Viewport, position: Vector2, centre: Vector2
) -> Dictionary:
	# Pushed into the viewport rather than through Input, which flushes at the next frame.
	var arrival: InputEventMouseMotion = motion(position, arrive(position))
	GdhReplay.pushed(viewport, arrival)
	viewport.push_input(arrival)
	var supplied: bool = hover.follow(viewport, centre)
	var hovered: Control = hover.hovered_in(control.get_viewport())
	var hovered_path: Variant = null
	if hovered != null:
		hovered_path = str(hovered.get_path())
	var landed: bool = hovered == control or (hovered != null and control.is_ancestor_of(hovered))
	var why_not_landed: String = ""
	if not landed and control.mouse_filter == Control.MOUSE_FILTER_IGNORE:
		why_not_landed = (
			"%s's mouse_filter is ignore, so the pointer passes through it to what is under it"
			% node_path
		)
	elif not landed:
		var cover: Node = GdhReach.drawn_over(control)
		if cover != null:
			why_not_landed = "%s is drawn over it at the point clicked" % cover.get_path()
	return {
		"supplied": supplied,
		"hovered_path": hovered_path,
		"landed": landed,
		"why_not_landed": why_not_landed,
	}


func _click_noted(
	answer: Dictionary,
	on_part: bool,
	why_not_landed: String,
	found: Variant,
) -> void:
	if on_part:
		answer["pressed_on"] = (
			"the middle of the part on screen, since no scroll brings its centre into view"
		)
	if not why_not_landed.is_empty():
		answer["why_not_landed"] = why_not_landed
	if found != null:
		answer["found"] = found


func _out_of_reach(
	control: Control,
	node_path: String,
	local: Vector2,
	reached: Dictionary,
	scrolled: bool,
	aimed: String
) -> String:
	var after: String = (
		". It was scrolled as far as what holds it goes and is still out there" if scrolled else ""
	)
	for place: Array in [[control.get_viewport(), local], [reached["viewport"], reached["point"]]]:
		var viewport: Viewport = place[0]
		var point: Vector2 = place[1]
		if viewport.get_visible_rect().has_point(point):
			continue
		var which: String = (
			"" if viewport == host.get_tree().root else " of %s" % viewport.get_path()
		)
		return (
			"%s has %s at %s, outside the viewport%s %s, so nothing can click it%s%s"
			% [
				node_path,
				aimed,
				point,
				which,
				viewport.get_visible_rect(),
				after,
				_no_window_note(viewport),
			]
		)
	var holder: ScrollContainer = GdhScreen.clipped_by(control, local)
	if holder == null:
		return ""
	return (
		"%s has %s at %s, outside the part of %s that shows it, so nothing can click it%s"
		% [
			node_path,
			aimed,
			local,
			holder.get_path(),
			after if scrolled else ". It could not be scrolled into view",
		]
	)


func _no_window_note(viewport: Viewport) -> String:
	return GdhReach.no_window_note(viewport, host.get_tree().root)


func _click_button(
	viewport: Viewport, position: Vector2, button: int, double: bool
) -> InputEventMouseButton:
	if double:
		_press_button(viewport, GdhMouse.button_event(position, button, true, false))
		await host.get_tree().process_frame
		_press_button(viewport, GdhMouse.button_event(position, button, false, false))
		await host.get_tree().process_frame
	var press: InputEventMouseButton = GdhMouse.button_event(position, button, true, double)
	_press_button(viewport, press)
	await host.get_tree().process_frame
	_press_button(viewport, GdhMouse.button_event(position, button, false, false))
	return press


func _press_button(viewport: Variant, event: InputEventMouseButton) -> void:
	if not is_instance_valid(viewport):
		return
	if viewport == host.get_tree().root:
		Input.parse_input_event(event)
		Input.flush_buffered_events()
	else:
		var held: Object = viewport
		GdhReplay.pushed(held as Viewport, event)
		(held as Viewport).push_input(event)


func _click_in_the_world(node_path: String, item: Node3D, params: Dictionary) -> Dictionary:
	if not item.is_visible_in_tree():
		return {
			"type": "error",
			"message":
			(
				"%s is not visible%s, so nothing can click it"
				% [node_path, GdhReach.why_hidden(item)]
			),
		}

	var found: Dictionary = GdhPlaces.in_frame(item)
	if found.is_empty():
		return {
			"type": "error",
			"message":
			(
				"%s is not in a viewport with a current Camera3D, so there is nowhere to click it"
				% node_path
			),
		}
	if not found.has("aim"):
		return {
			"type": "error",
			"message":
			"%s is behind the camera drawing it, so it is not on screen to click" % node_path,
		}

	var viewport: Viewport = item.get_viewport()
	var aim: Vector2 = found["aim"]
	if not viewport.get_visible_rect().has_point(aim):
		return {
			"type": "error",
			"message":
			(
				"%s is drawn at %s, outside the viewport %s, so nothing can click it%s"
				% [node_path, aim, viewport.get_visible_rect(), _no_window_note(viewport)]
			),
		}

	var out: Array[Dictionary] = GdhScreen.steps_out(viewport, aim)
	var arriving: Viewport = out.back()["viewport"]
	var reached_point: Vector2 = out.back()["point"]
	if arriving != viewport and not arriving.get_visible_rect().has_point(reached_point):
		return {
			"type": "error",
			"message":
			(
				(
					"%s is drawn at %s, which is %s on the screen, outside the viewport %s, so "
					+ "nothing can click it%s"
				)
				% [
					node_path,
					aim,
					reached_point,
					arriving.get_visible_rect(),
					_no_window_note(arriving),
				]
			),
		}
	var position: Vector2 = arriving.get_final_transform() * reached_point
	var button: int = GdhMouse.button_of(params.get("button", MOUSE_BUTTON_LEFT))
	if button < 0:
		return GdhMouse.no_such_button(params.get("button"))
	var double: bool = GdhRead.as_bool(params.get("double", false))

	var arrival: InputEventMouseMotion = motion(position, arrive(position))
	GdhReplay.pushed(arriving, arrival)
	arriving.push_input(arrival)
	var supplied: bool = hover.follow(arriving, reached_point)
	var through: Dictionary = GdhScreen.through_the_interface(out, hover)
	var hovered_path: Variant = through["hovered"]

	var _press: InputEventMouseButton = await _click_button(arriving, position, button, double)
	await host.get_tree().process_frame

	return pointer_noted(
		hover_noted(
			{
				"type": "clicked",
				"path": node_path,
				"position": _values.serialize(position),
				"button": button,
				"double": double,
				"hovered": hovered_path,
				"landed": through["landed"],
				"camera": found["camera"],
			},
			supplied
		)
	)


class GdhClickWatch:
	extends RefCounted

	var links: Array = []
	var _rich: RichTextLabel
	var _toggle: BaseButton
	var _was_pressed: Variant = null
	var _fired: bool = false
	var _on_rich_text: bool = false

	func _init(control: Control) -> void:
		_rich = control as RichTextLabel
		_on_rich_text = _rich != null
		if _on_rich_text:
			var _listening: int = _rich.meta_clicked.connect(_heard_link)
		_toggle = control as BaseButton
		if _toggle != null and _toggle.toggle_mode:
			_was_pressed = _toggle.button_pressed
		if _toggle != null:
			var _hearing: int = _toggle.pressed.connect(_heard_press)

	func _heard_link(meta: Variant) -> void:
		links.append(meta)

	func _heard_press() -> void:
		_fired = true

	func stop() -> void:
		if (_rich != null
				and is_instance_valid(_rich)
				and _rich.meta_clicked.is_connected(_heard_link)):
			_rich.meta_clicked.disconnect(_heard_link)
		if (
			_toggle != null
			and is_instance_valid(_toggle)
			and _toggle.pressed.is_connected(_heard_press)
		):
			_toggle.pressed.disconnect(_heard_press)

	func describe(answer: Dictionary) -> void:
		if _was_pressed != null:
			var now_pressed: Variant = null
			if is_instance_valid(_toggle):
				now_pressed = _toggle.button_pressed
			answer["pressed"] = { "before": _was_pressed, "after": now_pressed }
		if _toggle != null:
			answer["pressed_signal"] = _fired
		if _on_rich_text:
			answer["link_pressed"] = not links.is_empty()
