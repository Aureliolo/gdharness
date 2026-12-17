extends RefCounted

const GdhRead = preload("reading.gd")
const GdhScreen = preload("runtime_screen.gd")
const GdhTargets = preload("runtime_targets.gd")
const GdhValues = preload("runtime_values.gd")


static func read_point(params: Dictionary, x_key: String, y_key: String) -> Variant:
	if not params.has(x_key) or not params.has(y_key):
		return "%s and %s are both needed." % [x_key, y_key]
	return Vector2(GdhRead.as_float(params[x_key]), GdhRead.as_float(params[y_key]))


static func point_in(params: Dictionary, node: Node, node_path: String, has_item: bool) -> Variant:
	if not params.has("x") and not params.has("y"):
		return null
	if node is Node3D:
		return (
			(
				"%s is a 3D node, clicked where it is drawn. x and y name a point in a Control's "
				+ "own space"
			)
			% node_path
		)
	if has_item:
		return (
			(
				"the words name an item %s draws, which is pressed where it is drawn, and x and y "
				+ "a point in it: give one of them"
			)
			% node_path
		)
	return read_point(params, "x", "y")


static func aim_of(params: Dictionary, root: Window) -> Variant:
	var path: String = str(params.get("nodePath", ""))
	if path.is_empty():
		return {}
	var standing: Dictionary = GdhValues.node_at(root, path)
	if standing.has("message"):
		return standing["message"]
	var node: Node = standing["node"]
	if node is CanvasItem or node is Viewport:
		return { "node": node, "path": path }
	return (
		"%s is a %s, and the points are in a Control's, a Node2D's or a Window's own space"
		% [path, node.get_class()]
	)


static func carried(aim: Dictionary, local: Vector2, root: Window) -> Dictionary:
	var node: Node = aim.get("node", root)
	var reached: Dictionary = {}
	if node is Viewport:
		var viewport: Viewport = node
		reached = GdhScreen.reach(viewport, viewport.get_final_transform().affine_inverse() * local)
	else:
		var item: CanvasItem = node
		reached = GdhScreen.reach(
			item.get_viewport(), item.get_global_transform_with_canvas() * local
		)
	var arriving: Viewport = reached["viewport"]
	var point: Vector2 = reached["point"]
	return { "viewport": arriving, "position": arriving.get_final_transform() * point }


static func where(aim: Dictionary, viewport: Viewport, points: Array[Vector2]) -> Dictionary:
	var said: Dictionary = outside_noted({}, viewport, points)
	if aim.has("path"):
		said["path"] = aim["path"]
	if viewport != viewport.get_tree().root:
		said["window"] = str(viewport.get_path())
	return said


static func stroke_of(params: Dictionary, op: String = "mouse_drag") -> Variant:
	for key: String in ["x", "y", "toX", "toY"]:
		if not params.has(key):
			return "%s needs x, y, toX and toY: %s is missing." % [op, key]
	var points: Array[Vector2] = [
		Vector2(GdhRead.as_float(params["x"]), GdhRead.as_float(params["y"])),
	]
	var via: Variant = params.get("via", [])
	if not via is Array:
		return "via must be a list of [x, y] points."
	var between: Array = via
	for point: Variant in between:
		var pair: Array = point if point is Array else []
		if pair.size() < 2:
			return "via must be a list of [x, y] points, and holds %s." % JSON.stringify(point)
		points.append(Vector2(GdhRead.as_float(pair[0]), GdhRead.as_float(pair[1])))
	points.append(Vector2(GdhRead.as_float(params["toX"]), GdhRead.as_float(params["toY"])))
	return points


static func lengths_of(points: Array[Vector2]) -> Array[float]:
	var lengths: Array[float] = [0.0]
	for at: int in range(1, points.size()):
		lengths.append(lengths[at - 1] + points[at - 1].distance_to(points[at]))
	return lengths


static func along(points: Array[Vector2], lengths: Array[float], share: float) -> Vector2:
	var total: float = lengths[lengths.size() - 1]
	if total == 0.0:
		return points[0]
	var wanted: float = total * share
	for at: int in range(1, points.size()):
		if lengths[at] >= wanted:
			var span: float = lengths[at] - lengths[at - 1]
			var part: float = 0.0 if span == 0.0 else (wanted - lengths[at - 1]) / span
			return points[at - 1].lerp(points[at], part)
	return points[points.size() - 1]


static func mask_of(button: int) -> int:
	if button >= MOUSE_BUTTON_WHEEL_UP and button <= MOUSE_BUTTON_WHEEL_RIGHT:
		return 0
	return 1 << (button - 1)


static func button_event(
	position: Vector2, button: int, pressed: bool, double: bool, held: int = -1
) -> InputEventMouseButton:
	var event: InputEventMouseButton = InputEventMouseButton.new()
	event.position = position
	event.global_position = position
	event.button_index = button as MouseButton
	event.pressed = pressed
	event.double_click = double
	if held < 0:
		held = Input.get_mouse_button_mask()
	var own: int = mask_of(button)
	event.button_mask = (held | own) if pressed else (held & ~own)
	return event


static func outside_noted(
	answer: Dictionary, viewport: Viewport, points: Array[Vector2]
) -> Dictionary:
	var shown: Rect2 = viewport.get_final_transform() * viewport.get_visible_rect()
	var which: String = (
		"the window's" if viewport == viewport.get_tree().root else "%s's" % viewport.get_path()
	)
	for point: Vector2 in points:
		if not shown.has_point(point):
			answer["outside_viewport"] = (
				(
					"%s is outside %s viewport, %s in window pixels, so no control there receives"
					% [point, which, shown]
				)
				+ " it. The game's _input and _unhandled_input still do."
			)
			break
	return answer


static func no_such_button(named: Variant) -> Dictionary:
	return {
		"type": "error",
		"message":
		(
			(
				"%s is not a mouse button. It takes: left, right, middle, wheel_up, wheel_down, or "
				+ "the number of one."
			)
			% JSON.stringify(named)
		),
	}


static func button_of(raw: Variant) -> int:
	if raw is String:
		var named: String = raw
		match named.to_lower():
			"left":
				return MOUSE_BUTTON_LEFT
			"right":
				return MOUSE_BUTTON_RIGHT
			"middle":
				return MOUSE_BUTTON_MIDDLE
			"wheel_up", "wheelup":
				return MOUSE_BUTTON_WHEEL_UP
			"wheel_down", "wheeldown":
				return MOUSE_BUTTON_WHEEL_DOWN
			_:
				return -1
	var number: int = GdhRead.as_int(raw, -1)
	return number if number >= MOUSE_BUTTON_LEFT and number <= MOUSE_BUTTON_XBUTTON2 else -1


static func takes_no_click(control: Control, node_path: String, paused: bool) -> String:
	if not control.is_visible_in_tree():
		return (
			"%s is not visible%s, so nothing can click it"
			% [node_path, GdhTargets.why_hidden(control)]
		)
	var button: BaseButton = control as BaseButton
	if button != null and button.disabled:
		return "%s is disabled, so clicking it presses nothing" % node_path
	var turned_off: Control = GdhTargets.pointer_turned_off_by(control)
	if turned_off != null:
		var on: String = "itself" if turned_off == control else str(turned_off.get_path())
		return (
			(
				"%s takes no pointer input, since mouse_behavior_recursive is disabled on %s,"
				+ " so clicking it presses nothing"
			)
			% [node_path, on]
		)
	if not control.can_process():
		var why: String = GdhTargets.why_it_does_not_process(control, node_path)
		var over: Node = GdhTargets.drawn_over(control)
		var cover: String = "" if over == null else ", and %s is drawn over it" % over.get_path()
		if paused:
			return (
				(
					"the game is paused and %s does not process while it is (%s), so clicking it "
					+ "does nothing%s"
				)
				% [node_path, why, cover]
			)
		return "%s does not process (%s), so clicking it does nothing%s" % [node_path, why, cover]
	return ""
