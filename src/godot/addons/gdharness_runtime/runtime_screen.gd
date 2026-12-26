extends RefCounted

const GdhHover = preload("runtime_hover.gd")


static func reach(viewport: Viewport, point: Vector2) -> Dictionary:
	var out: Array[Dictionary] = steps_out(viewport, point)
	return out.back()


static func steps_out(viewport: Viewport, point: Vector2) -> Array[Dictionary]:
	var out: Array[Dictionary] = [{ "viewport": viewport, "point": point, "through": null }]
	while true:
		var window: Window = viewport as Window
		var host: Viewport = (
			embedder_of(window) if window != null and window.is_embedded() else null
		)
		if host != null:
			# A window's canvas is drawn through its own final transform, where a content scale
			# goes: a scale of 4 drew a button at four times the point.
			point = Vector2(window.position) + window.get_final_transform() * point
			viewport = host
			out.append({ "viewport": viewport, "point": point, "through": window })
			continue
		var shown_by: SubViewportContainer = viewport.get_parent() as SubViewportContainer
		if viewport is SubViewport and shown_by != null:
			var scaled: Vector2 = (
				point * float(shown_by.stretch_shrink) if shown_by.stretch else point
			)
			point = shown_by.get_global_transform_with_canvas() * scaled
			viewport = shown_by.get_viewport()
			out.append({ "viewport": viewport, "point": point, "through": shown_by })
			continue
		break
	return out


static func embedder_of(window: Window) -> Viewport:
	var above: Node = window.get_parent()
	var viewport: Viewport = above.get_viewport() if above != null else null
	while viewport != null and not viewport.is_embedding_subwindows():
		above = viewport.get_parent()
		viewport = above.get_viewport() if above != null else null
	return viewport


static func in_window(viewport: Viewport, point: Vector2) -> Vector2:
	var reached: Dictionary = reach(viewport, point)
	var outermost: Viewport = reached["viewport"]
	var there: Vector2 = reached["point"]
	return outermost.get_final_transform() * there


static func rect_in_window(viewport: Viewport, rect: Rect2) -> Rect2:
	var start: Vector2 = in_window(viewport, rect.position)
	var end: Vector2 = in_window(viewport, rect.end)
	return Rect2(start.min(end), (end - start).abs())


static func in_view(node: Node) -> bool:
	var control: Control = node as Control
	return control == null or shown_part(control) != null


static func shown(node: Node) -> bool:
	var item: CanvasItem = node as CanvasItem
	if item != null:
		return item.is_visible_in_tree() and _on_a_shown_canvas(item)
	var spatial: Node3D = node as Node3D
	if spatial != null:
		return spatial.is_visible_in_tree() and _in_shown_windows(spatial)
	var layer: CanvasLayer = node as CanvasLayer
	if layer != null:
		return layer.visible and _in_shown_windows(layer)
	var window: Window = node as Window
	if window != null:
		return window.visible and _in_shown_windows(window.get_parent())
	var parent: Node = node.get_parent()
	return parent == null or shown(parent)


static func readable(node: Node) -> bool:
	return shown(node) and in_view(node)


static func _on_a_shown_canvas(item: CanvasItem) -> bool:
	var walk: Node = item.get_parent()
	while walk != null:
		var layer: CanvasLayer = walk as CanvasLayer
		if layer != null:
			return layer.visible and _in_shown_windows(layer)
		if walk is Viewport:
			return _in_shown_windows(walk)
		walk = walk.get_parent()
	return true


static func _in_shown_windows(node: Node) -> bool:
	var walk: Node = node
	while walk != null:
		var window: Window = walk as Window
		if window != null and not window.visible:
			return false
		walk = walk.get_parent()
	return true


static func shown_part(control: Control) -> Variant:
	var part: Rect2 = control.get_global_transform_with_canvas() * Rect2(Vector2.ZERO, control.size)
	var clips: Array[Rect2] = [control.get_viewport().get_visible_rect()]
	var walking: Node = control.get_parent()
	while walking != null and not (walking is Viewport):
		var holder: ScrollContainer = walking as ScrollContainer
		if holder != null:
			clips.append(
				holder.get_global_transform_with_canvas() * Rect2(Vector2.ZERO, holder.size)
			)
		walking = walking.get_parent()
	for clip: Rect2 in clips:
		if not part.intersects(clip, true):
			return null
		part = part.intersection(clip)
	return part


static func in_sight(control: Control, viewport: Viewport, centre: Vector2) -> bool:
	return viewport.get_visible_rect().has_point(centre) and clipped_by(control, centre) == null


static func clipped_by(control: Control, centre: Vector2) -> ScrollContainer:
	var walking: Node = control.get_parent()
	while walking != null and not (walking is Viewport):
		var holder: ScrollContainer = walking as ScrollContainer
		if holder != null:
			var seen: Rect2 = (
				holder.get_global_transform_with_canvas() * Rect2(Vector2.ZERO, holder.size)
			)
			if not seen.has_point(centre):
				return holder
		walking = walking.get_parent()
	return null


static func scroll_into_view(control: Control, tree: SceneTree) -> bool:
	var moved: bool = false
	var walking: Variant = control.get_parent()
	while walking != null and not (walking is Viewport):
		var step: Node = walking
		var holder: ScrollContainer = step as ScrollContainer
		if holder != null:
			var before: Vector2i = Vector2i(holder.scroll_horizontal, holder.scroll_vertical)
			holder.ensure_control_visible(control)
			if Vector2i(holder.scroll_horizontal, holder.scroll_vertical) != before:
				moved = true
				await tree.process_frame
				if not is_instance_valid(control) or not is_instance_valid(holder):
					return moved
		walking = step.get_parent()
	return moved


static func through_the_interface(out: Array[Dictionary], hover: GdhHover) -> Dictionary:
	var first_under: Variant = null
	for step: Dictionary in out:
		var viewport: Viewport = step["viewport"]
		var through: Variant = step["through"]
		var hovered: Control = hover.hovered_in(viewport)
		if through is Window:
			var window: Window = through
			var point: Vector2 = step["point"]
			if not Rect2(window.position, window.size).has_point(point):
				return { "landed": false, "hovered": _path_or_null(hovered) }
			continue
		if through is SubViewportContainer:
			if hovered != through:
				return { "landed": false, "hovered": _path_or_null(hovered) }
			continue
		if hovered != null and not _passes_on(hovered):
			return { "landed": false, "hovered": str(hovered.get_path()) }
		if hovered != null and first_under == null:
			first_under = str(hovered.get_path())
	return { "landed": true, "hovered": first_under }


static func _passes_on(control: Control) -> bool:
	var walk: Node = control
	while walk is Control:
		var at: Control = walk
		if at.get_mouse_filter_with_override() == Control.MOUSE_FILTER_STOP:
			return false
		if at.top_level:
			break
		walk = at.get_parent()
	return true


static func _path_or_null(node: Node) -> Variant:
	if node == null:
		return null
	return str(node.get_path())
