extends RefCounted

const GdhScreen = preload("runtime_screen.gd")
const PROCESS_MODES: Dictionary[int, String] = {
	Node.PROCESS_MODE_INHERIT: "INHERIT",
	Node.PROCESS_MODE_PAUSABLE: "PAUSABLE",
	Node.PROCESS_MODE_WHEN_PAUSED: "WHEN_PAUSED",
	Node.PROCESS_MODE_ALWAYS: "ALWAYS",
	Node.PROCESS_MODE_DISABLED: "DISABLED",
}
const HEADLESS_VIEWPORT: Vector2 = Vector2(64, 64)


static func pointer_turned_off_by(control: Control) -> Control:
	if (
		control.mouse_filter == Control.MOUSE_FILTER_IGNORE
		or control.get_mouse_filter_with_override() != Control.MOUSE_FILTER_IGNORE
	):
		return null
	var deciding: Control = control
	while (
		deciding.mouse_behavior_recursive == Control.MOUSE_BEHAVIOR_INHERITED
		and deciding.get_parent() is Control
	):
		deciding = deciding.get_parent()
	return deciding


static func why_it_does_not_process(control: Control, node_path: String) -> String:
	var deciding: Node = control
	while deciding.process_mode == Node.PROCESS_MODE_INHERIT and deciding.get_parent() != null:
		deciding = deciding.get_parent()
	var value: int = deciding.process_mode
	if value == Node.PROCESS_MODE_INHERIT:
		value = Node.PROCESS_MODE_PAUSABLE
	var mode: String = PROCESS_MODES.get(value, str(value))
	if deciding == control:
		return "its process_mode is %s" % mode
	return "%s inherits process_mode %s from %s" % [node_path, mode, deciding.get_path()]


static func why_hidden(node: Node) -> String:
	var hiding: Array[Node] = _hiding(node)
	if hiding.is_empty():
		return ""
	var named: Array[String] = []
	for one: Node in hiding:
		if one == node:
			named.append("its own visible is false")
		else:
			named.append("%s is hidden%s" % [one.get_path(), "" if named.is_empty() else " too"])
	var control: Control = node as Control
	var instead: Node = null if control == null else drawn_at(control)
	if instead != null:
		return (
			" (%s, and a click where it would be reaches %s)"
			% [", and ".join(named), instead.get_path()]
		)
	var outermost: Node = hiding.back()
	var beside: Array[String] = []
	var parent: Node = outermost.get_parent()
	if parent != null:
		for sibling: Node in parent.get_children():
			if sibling != outermost and _shown(sibling):
				beside.append(str(sibling.get_path()))
	return " (%s%s)" % [", and ".join(named), _shown_beside(beside, outermost)]


static func drawn_over(target: Control) -> Node:
	var drawn: Array[Node] = pointer_takers(target.get_tree().root)
	return cover_of(target, drawn, areas_of(drawn), target.size * 0.5)


static func drawn_at(target: Control) -> Node:
	var drawn: Array[Node] = pointer_takers(target.get_tree().root)
	var point: Vector2 = _centre_of(target)
	var none: Dictionary[ScrollContainer, Vector2] = {}
	var viewport: Viewport = target.get_viewport()
	var best: Control = null
	for each: Node in drawn:
		var window: Window = each as Window
		if window != null:
			if _window_over(target, point, window):
				return window
			continue
		var control: Control = each
		if control.is_ancestor_of(target) or target.is_ancestor_of(control):
			continue
		if control.get_viewport() != viewport or not _holds(control, point):
			continue
		if _clipped_away(control, point, none):
			continue
		if best == null or _drawn_above(control, best):
			best = control
	return best


static func _drawn_above(control: Control, other: Control) -> bool:
	var layer: int = _layer_of(control)
	var other_layer: int = _layer_of(other)
	return layer > other_layer or (layer == other_layer and control.is_greater_than(other))


static func _shown_beside(beside: Array[String], hidden: Node) -> String:
	if beside.is_empty():
		return ""
	var at: String = str(hidden.get_path())
	if beside.size() == 1:
		return ", and %s is shown beside %s" % [beside[0], at]
	var listed: Array[String] = beside.slice(0, 3)
	var rest: int = beside.size() - listed.size()
	if rest > 0:
		return ", and %s and %d more are shown beside %s" % [", ".join(listed), rest, at]
	var last: String = listed.pop_back()
	return ", and %s and %s are shown beside %s" % [", ".join(listed), last, at]


static func _hiding(node: Node) -> Array[Node]:
	var hiding: Array[Node] = []
	var at: Node = node
	while at != null:
		var item: CanvasItem = at as CanvasItem
		var spatial: Node3D = at as Node3D
		if item != null:
			if not item.visible:
				hiding.append(item)
			var above: CanvasItem = item.get_parent() as CanvasItem
			if above != null:
				at = above
				continue
			var layer: CanvasLayer = item.get_canvas_layer_node()
			if layer != null and not layer.visible:
				hiding.append(layer)
			at = item.get_viewport()
		elif spatial != null:
			if not spatial.visible:
				hiding.append(spatial)
			at = spatial.get_parent_node_3d()
			if at == null:
				at = spatial.get_viewport()
		else:
			var window: Window = at as Window
			if window != null and not window.visible:
				hiding.append(window)
			at = null
	return hiding


static func _shown(node: Node) -> bool:
	var item: CanvasItem = node as CanvasItem
	if item != null:
		return item.is_visible_in_tree()
	var spatial: Node3D = node as Node3D
	if spatial != null:
		return spatial.is_visible_in_tree()
	var layer: CanvasLayer = node as CanvasLayer
	if layer != null:
		return layer.visible
	return false


static func no_window_note(viewport: Viewport, root: Window) -> String:
	if viewport != root or root.can_draw():
		return ""
	var size: Vector2 = viewport.get_visible_rect().size
	if size == HEADLESS_VIEWPORT:
		return (
			". This game has no window, and a game with no window has a 64 by 64 viewport whatever "
			+ "the project settings say: run it with a window to reach this control"
		)
	return (
		". This game has no window, and its viewport is %d by %d" % [roundi(size.x), roundi(size.y)]
	)


static func pointer_takers(root: Node) -> Array[Node]:
	var found: Array[Node] = []
	var pending: Array[Node] = [root]
	while not pending.is_empty():
		var node: Node = pending.pop_back()
		var control: Control = node as Control
		var window: Window = node as Window
		if control != null:
			if not control.is_visible_in_tree():
				continue
			if control.get_mouse_filter_with_override() != Control.MOUSE_FILTER_IGNORE:
				found.append(control)
		elif window != null and window != root:
			if not window.visible:
				continue
			if window.is_embedded():
				found.append(window)
		pending.append_array(node.get_children(true))
	return found


static func areas_of(drawn: Array[Node]) -> Array[Rect2]:
	var areas: Array[Rect2] = []
	for each: Node in drawn:
		var window: Window = each as Window
		if window != null:
			areas.append(Rect2(window.position, window.size))
		else:
			var control: Control = each
			areas.append(
				control.get_global_transform_with_canvas() * Rect2(Vector2.ZERO, control.size)
			)
	return areas


static func cover_of(
	target: Control, drawn: Array[Node], areas: Array[Rect2], aim: Vector2
) -> Node:
	var viewport: Viewport = target.get_viewport()
	var moves: Dictionary[ScrollContainer, Vector2] = _scrolls_for(target)
	var point: Vector2 = target.get_global_transform_with_canvas() * aim + _moved_by(target, moves)
	var layer: int = _layer_of(target)
	for at: int in drawn.size():
		var other: Node = drawn[at]
		var window: Window = other as Window
		if window != null:
			if _window_over(target, point, window):
				return window
			continue
		var control: Control = other
		var before: Vector2 = point - _moved_by(control, moves)
		if not areas[at].has_point(before):
			continue
		if control == target or control.is_ancestor_of(target) or target.is_ancestor_of(control):
			continue
		if control.get_viewport() != viewport:
			continue
		var its_layer: int = _layer_of(control)
		if its_layer < layer or (its_layer == layer and not control.is_greater_than(target)):
			continue
		if _holds(control, before) and not _clipped_away(control, point, moves):
			return control
	return null


static func off_screen(target: Control, aim: Vector2) -> bool:
	var moves: Dictionary[ScrollContainer, Vector2] = _scrolls_for(target)
	var point: Vector2 = target.get_global_transform_with_canvas() * aim + _moved_by(target, moves)
	if (
		_clipped_away(target, point, moves)
		or not target.get_viewport().get_visible_rect().has_point(point)
	):
		return true
	var reached: Dictionary = GdhScreen.reach(target.get_viewport(), point)
	var viewport: Viewport = reached["viewport"]
	var there: Vector2 = reached["point"]
	return not viewport.get_visible_rect().has_point(there)


static func _centre_of(target: Control) -> Vector2:
	return target.get_global_transform_with_canvas() * (target.size * 0.5)


static func _scrolls_for(target: Control) -> Dictionary[ScrollContainer, Vector2]:
	var none: Dictionary[ScrollContainer, Vector2] = {}
	var centre: Vector2 = _centre_of(target)
	if not _clipped_away(target, centre, none):
		return none
	return _where_it_lands(target, centre)


static func _moved_by(node: Node, moves: Dictionary[ScrollContainer, Vector2]) -> Vector2:
	var moved: Vector2 = Vector2.ZERO
	for holder: ScrollContainer in moves:
		if holder.is_ancestor_of(node):
			moved += moves[holder]
	return moved


static func _window_over(target: Control, point: Vector2, window: Window) -> bool:
	if window.get_parent() == null:
		return false
	var host: Viewport = GdhScreen.embedder_of(window)
	for step: Dictionary in GdhScreen.steps_out(target.get_viewport(), point):
		if step["viewport"] != host:
			continue
		var there: Vector2 = step["point"]
		if not Rect2(window.position, window.size).has_point(there):
			return false
		var through: Variant = step["through"]
		if not through is Window:
			return true
		var own: Window = through
		var stacked: Array[Window] = host.get_embedded_subwindows()
		return stacked.find(window) > stacked.find(own)
	return false


static func _holds(control: Control, point: Vector2) -> bool:
	var placed: Transform2D = control.get_global_transform_with_canvas()
	# A control scaled to nothing holds no point, and inverting its transform is an engine error.
	if is_zero_approx(placed.determinant()):
		return false
	# The engine does not offer a script's `_has_point` override, so the rectangle is used.
	return Rect2(Vector2.ZERO, control.size).has_point(placed.affine_inverse() * point)


static func _where_it_lands(
	target: Control, point: Vector2
) -> Dictionary[ScrollContainer, Vector2]:
	var drawn: Transform2D = target.get_global_transform_with_canvas()
	var half: Vector2 = (drawn * Rect2(Vector2.ZERO, target.size)).size * 0.5
	var moves: Dictionary[ScrollContainer, Vector2] = {}
	var landed: Vector2 = point
	var walk: CanvasItem = _drawn_inside(target)
	while walk != null:
		var holder: ScrollContainer = walk as ScrollContainer
		if holder != null:
			var shown: Rect2 = (
				holder.get_global_transform_with_canvas() * Rect2(Vector2.ZERO, holder.size)
			)
			var low: Vector2 = shown.position + half
			var high: Vector2 = shown.end - half
			var next: Vector2 = Vector2(
				shown.get_center().x if low.x > high.x else clampf(landed.x, low.x, high.x),
				shown.get_center().y if low.y > high.y else clampf(landed.y, low.y, high.y)
			)
			if next != landed:
				moves[holder] = next - landed
			landed = next
		walk = _drawn_inside(walk)
	return moves


static func _clipped_away(
	control: Control, point: Vector2, moves: Dictionary[ScrollContainer, Vector2]
) -> bool:
	var walk: CanvasItem = _drawn_inside(control)
	while walk != null:
		var holder: Control = walk as Control
		if (
			holder != null
			and holder.clip_contents
			and not _holds(holder, point - _moved_by(holder, moves))
		):
			return true
		walk = _drawn_inside(walk)
	return false


static func _drawn_inside(item: CanvasItem) -> CanvasItem:
	if item.top_level:
		return null
	return item.get_parent() as CanvasItem


static func _layer_of(control: Control) -> int:
	var layer: CanvasLayer = control.get_canvas_layer_node()
	return 0 if layer == null else layer.layer
