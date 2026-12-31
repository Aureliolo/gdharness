extends RefCounted

const GdhLayout = preload("runtime_layout.gd")
const GdhRead = preload("reading.gd")
const GdhReach = preload("runtime_reach.gd")
const GdhScreen = preload("runtime_screen.gd")
const GdhValues = preload("runtime_values.gd")

var _host: Node
var _values: GdhValues


func _init(host: Node, values: GdhValues) -> void:
	_host = host
	_values = values


func get_rect(params: Dictionary) -> Dictionary:
	var node_path: String = str(params.get("path", ""))
	if node_path.is_empty():
		var limit: int = GdhRead.as_int(
			params.get("limit", GdhLayout.DEFAULT_LIMIT), GdhLayout.DEFAULT_LIMIT
		)
		return GdhLayout.new().faults(_host.get_tree().root, limit)

	var standing: Dictionary = GdhValues.node_at(_host.get_tree().root, node_path)
	if standing.has("message"):
		return standing
	var node: Node = standing["node"]

	if node is Control:
		var control: Control = node
		var canvas_rect: Rect2 = control.get_global_rect()
		var answer: Dictionary = {
			"type": "rect",
			"path": node_path,
			"visible": control.is_visible_in_tree(),
			"in_view": GdhScreen.in_view(control),
			"canvas": _values.serialize(canvas_rect),
			"window":
			_values.serialize(
				GdhScreen.rect_in_window(
					control.get_viewport(),
					control.get_global_transform_with_canvas() * Rect2(Vector2.ZERO, control.size)
				)
			),
		}
		if answer["visible"] and answer["in_view"]:
			var cover: Node = GdhReach.drawn_over(control)
			if cover != null:
				answer["drawn_over"] = str(cover.get_path())
		return answer
	if node is Node2D:
		var item: Node2D = node
		var canvas_position: Vector2 = item.get_global_transform_with_canvas().origin
		var window_position: Vector2 = GdhScreen.in_window(item.get_viewport(), canvas_position)
		var at: Dictionary = {
			"type": "point",
			"path": node_path,
			"visible": item.is_visible_in_tree(),
			"canvas": _values.serialize(canvas_position),
			"window": _values.serialize(window_position),
		}
		for local: Rect2 in _drawn_rect(item):
			var covered: Rect2 = item.get_global_transform_with_canvas() * local
			at["covers"] = {
				"canvas": _values.serialize(covered),
				"window": _values.serialize(GdhScreen.rect_in_window(item.get_viewport(), covered)),
			}
		return at
	if node is Node3D:
		var spatial: Node3D = node
		return _in_the_frame(node_path, spatial)
	return {
		"type": "error",
		"message": "%s is a %s, which has no place on screen" % [node_path, node.get_class()],
	}


static func _drawn_rect(item: Node2D) -> Array[Rect2]:
	var drawn: Array[Rect2] = []
	var sprite: Sprite2D = item as Sprite2D
	if sprite != null:
		if sprite.texture != null:
			drawn.append(sprite.get_rect())
		return drawn
	var shaped: CollisionShape2D = item as CollisionShape2D
	if shaped != null:
		if shaped.shape != null:
			drawn.append(shaped.shape.get_rect())
		return drawn
	var points: PackedVector2Array = []
	var offset: Vector2 = Vector2.ZERO
	if item is Polygon2D:
		var polygon: Polygon2D = item
		points = polygon.polygon
		offset = polygon.offset
	elif item is CollisionPolygon2D:
		var outline: CollisionPolygon2D = item
		points = outline.polygon
	elif item is Line2D:
		var line: Line2D = item
		points = line.points
	if points.is_empty():
		return drawn
	var bounds: Rect2 = Rect2(points[0] + offset, Vector2.ZERO)
	for point: Vector2 in points:
		bounds = bounds.expand(point + offset)
	drawn.append(bounds)
	return drawn


func _in_the_frame(node_path: String, item: Node3D) -> Dictionary:
	var found: Dictionary = in_frame(item)
	if found.is_empty():
		return {
			"type": "error",
			"message":
			"%s is not in a viewport with a current Camera3D, so nothing is drawing it" % node_path,
		}

	var drawn_in: Viewport = item.get_viewport()
	var answer: Dictionary = {
		"type": "point",
		"path": node_path,
		"visible": item.is_visible_in_tree(),
		"camera": found["camera"],
		"behind_camera": found["behind"],
	}
	if found.has("aim"):
		var aim: Vector2 = found["aim"]
		answer["canvas"] = _values.serialize(aim)
		answer["window"] = _values.serialize(GdhScreen.in_window(drawn_in, aim))
	if found.has("rect"):
		var covered: Rect2 = found["rect"]
		answer["covers"] = {
			"canvas": _values.serialize(covered),
			"window": _values.serialize(GdhScreen.rect_in_window(drawn_in, covered)),
		}
	return answer


static func in_frame(item: Node3D) -> Dictionary:
	var viewport: Viewport = item.get_viewport()
	if viewport == null:
		return {}
	var camera: Camera3D = viewport.get_camera_3d()
	if camera == null:
		return {}

	var origin: Vector3 = item.global_transform.origin
	var found: Dictionary = {
		"camera": str(camera.get_path()), "behind": camera.is_position_behind(origin),
	}
	var box: AABB = drawn_box(item)
	var draws: bool = box.size != Vector3.ZERO
	var middle: Vector3 = box.get_center() if draws else origin
	if not camera.is_position_behind(middle):
		found["aim"] = camera.unproject_position(middle)
	if draws:
		found.merge(_around(box, camera))
	return found


static func _around(box: AABB, camera: Camera3D) -> Dictionary:
	var seen: Rect2 = Rect2()
	for index: int in 8:
		var corner: Vector3 = box.get_endpoint(index)
		if camera.is_position_behind(corner):
			return {}
		var point: Vector2 = camera.unproject_position(corner)
		seen = Rect2(point, Vector2.ZERO) if index == 0 else seen.expand(point)
	return { "rect": seen }


static func drawn_box(item: Node3D) -> AABB:
	var merged: AABB = AABB()
	var found: bool = false
	var pending: Array[Node] = [item]
	while not pending.is_empty():
		var node: Node = pending.pop_back()
		var visual: VisualInstance3D = node as VisualInstance3D
		if visual != null and visual.is_visible_in_tree():
			var box: AABB = visual.global_transform * visual.get_aabb()
			merged = box if not found else merged.merge(box)
			found = true
		for child: Node in node.get_children(true):
			pending.push_back(child)
	return merged
