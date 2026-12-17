extends RefCounted

var _supplied: Dictionary[int, Array] = {}
var _listened: Dictionary[int, bool] = {}
var _inside: Dictionary[int, bool] = {}
var _told: Dictionary[int, bool] = {}
var _telling: bool = false
var _shapes: Dictionary[Script, bool] = {}


func cannot_hover(window: Window) -> bool:
	if window.is_embedded() or window.get_tree().root.gui_embed_subwindows:
		return false
	_listen(window)
	return not _inside.get(window.get_instance_id(), false)


func follow(viewport: Viewport, point: Vector2) -> bool:
	var window: Window = viewport as Window
	if window == null:
		return false
	if not cannot_hover(window) or window.gui_get_hovered_control() != null:
		_drop(window, 0)
		return false
	_tell_entered(window)
	_hover(window, point)
	return _supplied.has(window.get_instance_id())


func _tell_entered(window: Window) -> void:
	var id: int = window.get_instance_id()
	if _told.get(id, false):
		return
	_told[id] = true
	_telling = true
	window.notify_mouse_entered()
	_telling = false


func hovered_in(viewport: Viewport) -> Control:
	var own: Control = viewport.gui_get_hovered_control()
	if own != null:
		return own
	var held: Array = _supplied.get(viewport.get_instance_id(), [])
	if held.is_empty():
		return null
	var top_id: int = held.back()
	var top: Control = instance_from_id(top_id) as Control
	return top if top != null and top.is_inside_tree() else null


func _listen(window: Window) -> void:
	var id: int = window.get_instance_id()
	if _listened.has(id):
		return
	_listened[id] = true
	var _entering: int = window.mouse_entered.connect(_entered.bind(window))
	var _leaving: int = window.mouse_exited.connect(_left.bind(window))


func _entered(window: Window) -> void:
	if _telling:
		return
	_inside[window.get_instance_id()] = true
	_drop(window, 0)


func _left(window: Window) -> void:
	_inside[window.get_instance_id()] = false
	_told[window.get_instance_id()] = false


func _hover(viewport: Viewport, point: Vector2) -> void:
	var over: Control = control_at(viewport, point)
	var id: int = viewport.get_instance_id()
	var held: Array = _supplied.get(id, [])
	var was: int = 0
	if not held.is_empty():
		was = held.back()
	var now: int = 0
	if over != null:
		now = over.get_instance_id()
	if now != was:
		var entering: Array[int] = []
		_drop(viewport, _first_held(over, held, entering))
		if over != null:
			_enter(id, over, entering)
	var container: SubViewportContainer = over as SubViewportContainer
	if container != null:
		_hover_shown(container, point)


func _first_held(over: Control, held: Array, entering: Array[int]) -> int:
	var walk: CanvasItem = over
	while walk != null:
		var control: Control = walk as Control
		if control != null:
			var filter: Control.MouseFilter = control.get_mouse_filter_with_override()
			if filter != Control.MOUSE_FILTER_IGNORE:
				if held.has(control.get_instance_id()):
					return control.get_instance_id()
				entering.append(control.get_instance_id())
			if filter == Control.MOUSE_FILTER_STOP:
				return 0
		if walk.top_level:
			return 0
		walk = _parent_item(walk)
	return 0


func _enter(id: int, over: Control, entering: Array[int]) -> void:
	var kept: Array = _supplied.get(id, [])
	for index: int in range(entering.size() - 1, -1, -1):
		var control: Control = instance_from_id(entering[index]) as Control
		if control != null:
			kept.append(entering[index])
			control.notification(Control.NOTIFICATION_MOUSE_ENTER)
			control.mouse_entered.emit()
	_supplied[id] = kept
	over.notification(Control.NOTIFICATION_MOUSE_ENTER_SELF)


func _hover_shown(container: SubViewportContainer, point: Vector2) -> void:
	var inside: Vector2 = container.get_global_transform_with_canvas().affine_inverse() * point
	if container.stretch:
		inside /= container.stretch_shrink
	for child: Node in container.get_children(true):
		var shown: SubViewport = child as SubViewport
		if shown != null and not shown.gui_disable_input:
			_hover(shown, shown.get_final_transform().affine_inverse() * inside)


func _drop(viewport: Viewport, until: int) -> void:
	var id: int = viewport.get_instance_id()
	var held: Array = _supplied.get(id, [])
	if held.is_empty():
		var _had: bool = _supplied.erase(id)
		return
	var top: int = held.back()
	var over: Control = instance_from_id(top) as Control
	var container: SubViewportContainer = over as SubViewportContainer
	if container != null:
		for child: Node in container.get_children(true):
			var shown: SubViewport = child as SubViewport
			if shown != null:
				_drop(shown, 0)
	if over != null and over.is_inside_tree():
		over.notification(Control.NOTIFICATION_MOUSE_EXIT_SELF)
	var stop: int = held.find(until) + 1 if until != 0 else 0
	for index: int in range(held.size() - 1, stop - 1, -1):
		var leaving: int = held[index]
		var control: Control = instance_from_id(leaving) as Control
		if control != null and control.is_inside_tree():
			control.notification(Control.NOTIFICATION_MOUSE_EXIT)
			control.mouse_exited.emit()
	var _sized: int = held.resize(stop)
	if held.is_empty():
		var _had: bool = _supplied.erase(id)
	else:
		_supplied[id] = held


func control_at(viewport: Viewport, point: Vector2) -> Control:
	var roots: Array[Control] = []
	_gather_roots(viewport, roots)
	roots.sort_custom(_drawn_before)
	for index: int in range(roots.size() - 1, -1, -1):
		var root: Control = roots[index]
		if not root.is_visible_in_tree():
			continue
		var holder: CanvasItem = _parent_item(root)
		var transform: Transform2D = (
			holder.get_global_transform_with_canvas()
			if holder != null
			else root.get_canvas_transform()
		)
		var found: Control = _at(root, point, transform)
		if found != null:
			return found
	return null


func press_of(aim: Dictionary, viewport: Viewport, position: Vector2) -> Dictionary:
	var took: Node = _pressed_at(
		viewport, viewport.get_final_transform().affine_inverse() * position
	)
	var said: Dictionary = { "press_went_to": null }
	if took != null:
		said["press_went_to"] = str(took.get_path())
	var named: Object = aim.get("node")
	var aimed: Control = named as Control
	if aimed != null:
		said["landed"] = took != null and (took == aimed or aimed.is_ancestor_of(took))
	return said


func _pressed_at(viewport: Viewport, point: Vector2) -> Node:
	var windows: Array[Window] = viewport.get_embedded_subwindows()
	for index: int in range(windows.size() - 1, -1, -1):
		var window: Window = windows[index]
		if Rect2(window.position, window.size).has_point(point):
			var inward: Transform2D = window.get_final_transform().affine_inverse()
			var within: Node = _pressed_at(window, inward * (point - Vector2(window.position)))
			if within == null:
				return window
			return within
	var over: Control = control_at(viewport, point)
	var container: SubViewportContainer = over as SubViewportContainer
	if container == null:
		return over
	var inside: Vector2 = container.get_global_transform_with_canvas().affine_inverse() * point
	if container.stretch:
		inside /= container.stretch_shrink
	for child: Node in container.get_children(true):
		var shown: SubViewport = child as SubViewport
		if shown != null and not shown.gui_disable_input:
			var within: Node = _pressed_at(
				shown, shown.get_final_transform().affine_inverse() * inside
			)
			if within != null:
				return within
	return container


static func _gather_roots(node: Node, roots: Array[Control]) -> void:
	for child: Node in node.get_children(true):
		if child is Viewport:
			continue
		var control: Control = child as Control
		if control != null and _is_root(control):
			roots.append(control)
		_gather_roots(child, roots)


static func _is_root(control: Control) -> bool:
	var walk: CanvasItem = control
	while not walk.top_level:
		var parent: CanvasItem = walk.get_parent() as CanvasItem
		if parent == null:
			return true
		if parent is Control:
			return false
		walk = parent
	return true


static func _drawn_before(first: Control, second: Control) -> bool:
	var first_layer: int = _layer_of(first)
	var second_layer: int = _layer_of(second)
	if first_layer == second_layer:
		return second.is_greater_than(first)
	return first_layer < second_layer


static func _layer_of(item: CanvasItem) -> int:
	var layer: CanvasLayer = item.get_canvas_layer_node()
	return layer.layer if layer != null else 0


static func _parent_item(item: CanvasItem) -> CanvasItem:
	if item.top_level:
		return null
	return item.get_parent() as CanvasItem


func _at(item: CanvasItem, point: Vector2, holder: Transform2D) -> Control:
	if not item.visible:
		return null
	var matrix: Transform2D = holder * item.get_transform()
	if matrix.determinant() == 0.0:
		return null
	var control: Control = item as Control
	var local: Vector2 = matrix.affine_inverse() * point
	if control == null or not control.is_clipping_contents() or _has_point(control, local):
		for index: int in range(item.get_child_count(true) - 1, -1, -1):
			var child: CanvasItem = item.get_child(index, true) as CanvasItem
			if child == null or child.top_level:
				continue
			var found: Control = _at(child, point, matrix)
			if found != null:
				return found
	if control == null or control.get_mouse_filter_with_override() == Control.MOUSE_FILTER_IGNORE:
		return null
	if not _has_point(control, local):
		return null
	return control


func _has_point(control: Control, local: Vector2) -> bool:
	var attached: Variant = control.get_script()
	if attached is Script:
		var script: Script = attached
		if not _shapes.has(script):
			_shapes[script] = script.get_script_method_list().any(
				func(method: Dictionary) -> bool: return method["name"] == "_has_point"
			)
		if _shapes[script]:
			var inside: bool = control.call("_has_point", local)
			return inside
	return Rect2(Vector2.ZERO, control.size).has_point(local)
