extends RefCounted

const STEP: float = 0.001


static func placed(node: Node) -> Dictionary:
	if node is Node3D:
		var spatial: Node3D = node
		var at: Transform3D = _global_3d(spatial)
		var turned: Vector3 = at.basis.get_euler()
		return {
			"position": _said(at.origin),
			"rotation_degrees": _said(turned * (180.0 / PI)),
			"scale": _said(at.basis.get_scale()),
		}
	if not (node is Node2D or node is Control):
		return {}
	var item: CanvasItem = node
	var flat: Transform2D = _global_2d(item)
	var answer: Dictionary = {
		"position": _said(flat.origin),
		"rotation_degrees": snappedf(rad_to_deg(flat.get_rotation()), STEP),
		"scale": _said(flat.get_scale()),
	}
	if node is Control:
		var control: Control = node
		answer["size"] = _said(_rect_in_parent(control).size)
	return answer


static func unarranged(node: Node) -> bool:
	if node.is_inside_tree():
		return false
	var above: Node = node.get_parent()
	while above != null and node is Control:
		if above is Container:
			return true
		above = above.get_parent()
	return false


static func bounds(node: Node) -> Dictionary:
	var within: Array[Node] = node.find_children("*", "", true, false)
	within.append(node)
	var boxes: Array[AABB] = []
	var rects: Array[Rect2] = []
	for one: Node in within:
		if one is GeometryInstance3D:
			var shown: GeometryInstance3D = one
			var box: AABB = shown.get_aabb()
			if box.size != Vector3.ZERO:
				boxes.append(_global_3d(shown) * box)
		elif one is CanvasItem:
			var item: CanvasItem = one
			var rect: Rect2 = _own_rect(item)
			if rect.has_area():
				rects.append(_global_2d(item) * rect)
	if not boxes.is_empty() and not node is CanvasItem:
		var whole: AABB = boxes[0]
		for box: AABB in boxes:
			whole = whole.merge(box)
		return _box_said(
			whole.position, whole.size, whole.get_center(), whole.end, boxes.size()
		)
	if not rects.is_empty() and not node is Node3D:
		var all: Rect2 = rects[0]
		for rect: Rect2 in rects:
			all = all.merge(rect)
		return _box_said(all.position, all.size, all.get_center(), all.end, rects.size())
	return {}


static func measure(from: Node, to: Node) -> Dictionary:
	if from is Node3D and to is Node3D:
		var start: Vector3 = _global_3d(from as Node3D).origin
		var end: Vector3 = _global_3d(to as Node3D).origin
		return _measured(start, end, end - start, start.distance_to(end))
	if not ((from is Node2D or from is Control) and (to is Node2D or to is Control)):
		return {}
	var first: Vector2 = _global_2d(from as CanvasItem).origin
	var second: Vector2 = _global_2d(to as CanvasItem).origin
	return _measured(first, second, second - first, first.distance_to(second))


static func _measured(start: Variant, end: Variant, offset: Variant, distance: float) -> Dictionary:
	return {
		"fromPosition": _said(start),
		"toPosition": _said(end),
		"offset": _said(offset),
		"distance": snappedf(distance, STEP),
	}


static func _box_said(
	position: Variant, size: Variant, center: Variant, end: Variant, count: int
) -> Dictionary:
	return {
		"position": _said(position),
		"size": _said(size),
		"center": _said(center),
		"end": _said(end),
		"nodesMeasured": count,
	}


static func _said(value: Variant) -> Variant:
	if value is Vector2:
		var flat: Vector2 = value
		return { "_type": "Vector2", "x": snappedf(flat.x, STEP), "y": snappedf(flat.y, STEP) }
	var spatial: Vector3 = value
	return {
		"_type": "Vector3",
		"x": snappedf(spatial.x, STEP),
		"y": snappedf(spatial.y, STEP),
		"z": snappedf(spatial.z, STEP),
	}


static func _global_3d(node: Node3D) -> Transform3D:
	if node.is_inside_tree():
		return node.global_transform
	var above: Node3D = node.get_parent() as Node3D
	if above == null or node.top_level:
		return node.transform
	return _global_3d(above) * node.transform


static func _global_2d(item: CanvasItem) -> Transform2D:
	if item.is_inside_tree():
		return item.get_global_transform()
	var own: Transform2D = _local_2d(item)
	var above: CanvasItem = item.get_parent() as CanvasItem
	if above == null or item.top_level:
		return own
	return _global_2d(above) * own


static func _local_2d(item: CanvasItem) -> Transform2D:
	if item is Node2D:
		var node: Node2D = item
		return node.transform
	var control: Control = item as Control
	if control == null:
		return Transform2D.IDENTITY
	var rect: Rect2 = _rect_in_parent(control)
	var pivot: Vector2 = control.pivot_offset
	var ratio: Variant = control.get("pivot_offset_ratio")
	if ratio is Vector2:
		var share: Vector2 = ratio
		pivot += share * rect.size
	var turned: Transform2D = Transform2D(
		control.rotation, control.scale, 0.0, rect.position + pivot
	)
	return turned * Transform2D(0.0, -pivot)


# Outside a tree the engine lays no Control out, so its rect is worked out from anchors and offsets.
static func _rect_in_parent(control: Control) -> Rect2:
	if control.is_inside_tree():
		return Rect2(control.position, control.size)
	var area: Vector2 = Vector2(
		float(str(ProjectSettings.get_setting("display/window/size/viewport_width", 1152))),
		float(str(ProjectSettings.get_setting("display/window/size/viewport_height", 648))),
	)
	var above: Control = control.get_parent() as Control
	if above != null:
		area = _rect_in_parent(above).size
	var start: Vector2 = (
		Vector2(control.anchor_left, control.anchor_top) * area
		+ Vector2(control.offset_left, control.offset_top)
	)
	var end: Vector2 = (
		Vector2(control.anchor_right, control.anchor_bottom) * area
		+ Vector2(control.offset_right, control.offset_bottom)
	)
	return Rect2(start, (end - start).max(control.custom_minimum_size))


static func _own_rect(item: CanvasItem) -> Rect2:
	if item is Control:
		var control: Control = item
		return Rect2(Vector2.ZERO, _rect_in_parent(control).size)
	if item is Sprite2D:
		var sprite: Sprite2D = item
		return sprite.get_rect() if sprite.texture != null else Rect2()
	if item is AnimatedSprite2D:
		return _frame_rect(item as AnimatedSprite2D)
	if item is Polygon2D:
		return _polygon_rect(item as Polygon2D)
	if item is CollisionShape2D:
		var collision: CollisionShape2D = item
		return collision.shape.get_rect() if collision.shape != null else Rect2()
	if item is TileMapLayer:
		return _painted_rect(item as TileMapLayer)
	return Rect2()


static func _frame_rect(sprite: AnimatedSprite2D) -> Rect2:
	var frames: SpriteFrames = sprite.sprite_frames
	if frames == null or not frames.has_animation(sprite.animation):
		return Rect2()
	var texture: Texture2D = frames.get_frame_texture(sprite.animation, sprite.frame)
	if texture == null:
		return Rect2()
	var size: Vector2 = texture.get_size()
	var corner: Vector2 = sprite.offset - (size / 2 if sprite.centered else Vector2.ZERO)
	return Rect2(corner, size)


static func _polygon_rect(shape: Polygon2D) -> Rect2:
	if shape.polygon.is_empty():
		return Rect2()
	var rect: Rect2 = Rect2(shape.polygon[0] + shape.offset, Vector2.ZERO)
	for point: Vector2 in shape.polygon:
		rect = rect.expand(point + shape.offset)
	return rect


static func _painted_rect(layer: TileMapLayer) -> Rect2:
	var used: Rect2i = layer.get_used_rect()
	if layer.tile_set == null or not used.has_area():
		return Rect2()
	var cell: Vector2 = Vector2(layer.tile_set.tile_size)
	return Rect2(Vector2(used.position) * cell, Vector2(used.size) * cell)
