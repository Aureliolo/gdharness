extends RefCounted

const GdhReach = preload("runtime_reach.gd")
const GdhScreen = preload("runtime_screen.gd")
const DEFAULT_LIMIT: int = 50

var _found: Array[Dictionary] = []
var _clickable: Array[Control] = []
var _checked: int = 0


func faults(root: Window, limit: int) -> Dictionary:
	_walk(root)
	_note_overlaps()
	return {
		"type": "layout",
		"faults": _found.slice(0, limit),
		"omitted": maxi(_found.size() - limit, 0),
		"checked": _checked,
	}


func _walk(node: Node) -> void:
	var control: Control = node as Control
	if control != null:
		if not control.is_visible_in_tree() or not _look_at(control):
			return
	elif node is CanvasItem and not (node as CanvasItem).visible:
		return
	elif node is CanvasLayer and not (node as CanvasLayer).visible:
		return
	elif node is Window and not (node as Window).visible:
		return
	for child: Node in node.get_children():
		_walk(child)


func _look_at(control: Control) -> bool:
	_checked += 1
	if control.size.x <= 0.0 or control.size.y <= 0.0:
		return true
	if GdhScreen.shown_part(control) == null:
		if not _held_by_a_scroll(control):
			_note(control, "outside_viewport")
		return false
	var holder: Control = _too_small_holder(control)
	if holder != null:
		_note(control, "bigger_than_container", { "container": str(holder.get_path()) })
	if _cuts_its_text(control):
		_note(control, "text_cut_off")
	if _clickable_one(control):
		_clickable.append(control)
	return true


func _note(control: Control, fault: String, more: Dictionary = {}) -> void:
	var entry: Dictionary = { "path": str(control.get_path()), "fault": fault }
	entry.merge(more)
	_found.append(entry)


static func _held_by_a_scroll(control: Control) -> bool:
	var walk: Node = control.get_parent()
	while walk != null and not (walk is Viewport):
		if walk is ScrollContainer:
			return true
		walk = walk.get_parent()
	return false


static func _too_small_holder(control: Control) -> Control:
	for axis: int in 2:
		var holder: Control = _clipping_on(control, axis)
		if holder == null:
			continue
		if _placed(control).size[axis] > _placed(holder).size[axis] + 0.5:
			return holder
	return null


static func _clipping_on(control: Control, axis: int) -> Control:
	var walk: Control = control
	while not walk.top_level and walk.get_parent() is Control:
		walk = walk.get_parent()
		var scroll: ScrollContainer = walk as ScrollContainer
		if scroll != null:
			var mode: int = (
				scroll.horizontal_scroll_mode if axis == 0 else scroll.vertical_scroll_mode
			)
			return scroll if mode == ScrollContainer.SCROLL_MODE_DISABLED else null
		if walk.clip_contents:
			return walk
	return null


static func _placed(control: Control) -> Rect2:
	return control.get_global_transform_with_canvas() * Rect2(Vector2.ZERO, control.size)


static func _cuts_its_text(control: Control) -> bool:
	if control is Label:
		return _label_cut(control as Label)
	if control is Button:
		return _button_cut(control as Button)
	var rich: RichTextLabel = control as RichTextLabel
	if rich == null or rich.fit_content or rich.scroll_active:
		return false
	return rich.get_content_height() > rich.size.y + 0.5


static func _label_cut(label: Label) -> bool:
	var chosen: bool = label.max_lines_visible >= 0 or label.lines_skipped > 0
	if not chosen and label.get_visible_line_count() < label.get_line_count():
		return true
	var trims: bool = (
		label.clip_text or label.text_overrun_behavior != TextServer.OVERRUN_NO_TRIMMING
	)
	if not trims or label.autowrap_mode != TextServer.AUTOWRAP_OFF:
		return false
	var font: Font = label.get_theme_font(&"font")
	var font_size: int = label.get_theme_font_size(&"font_size")
	var settings: LabelSettings = label.label_settings
	if settings != null:
		font = font if settings.font == null else settings.font
		font_size = settings.font_size
	var words: String = label.atr(label.text)
	if label.uppercase:
		words = words.to_upper()
	return _too_wide(label, words, font, font_size, 0.0)


static func _button_cut(button: Button) -> bool:
	if not button.clip_text and button.text_overrun_behavior == TextServer.OVERRUN_NO_TRIMMING:
		return false
	var beside: float = 0.0
	if button.icon != null and not button.expand_icon:
		beside = button.icon.get_width() + button.get_theme_constant(&"h_separation")
	var font: Font = button.get_theme_font(&"font")
	var font_size: int = button.get_theme_font_size(&"font_size")
	return _too_wide(button, button.atr(button.text), font, font_size, beside)


static func _too_wide(
	control: Control, words: String, font: Font, font_size: int, beside: float
) -> bool:
	var room: float = control.size.x - control.get_theme_stylebox(&"normal").get_minimum_size().x
	for line: String in words.split("\n"):
		var wide: float = font.get_string_size(line, HORIZONTAL_ALIGNMENT_LEFT, -1, font_size).x
		if wide + beside > room + 0.5:
			return true
	return false


static func _clickable_one(control: Control) -> bool:
	var filter: int = control.get_mouse_filter_with_override()
	if filter == Control.MOUSE_FILTER_IGNORE:
		return false
	return (
		control is BaseButton
		or (filter == Control.MOUSE_FILTER_STOP and control.focus_mode != Control.FOCUS_NONE)
	)


func _note_overlaps() -> void:
	for at: int in _clickable.size():
		var one: Control = _clickable[at]
		var its_part: Rect2 = GdhScreen.shown_part(one)
		for other: Control in _clickable.slice(at + 1):
			var other_part: Rect2 = GdhScreen.shown_part(other)
			var shared: Rect2 = its_part.intersection(other_part)
			if shared.size.x < 1.0 or shared.size.y < 1.0:
				continue
			var point: Vector2 = shared.get_center()
			if _covers(other, one, point) or _covers(one, other, point):
				_note(one, "overlapping", { "other": str(other.get_path()) })


static func _covers(upper: Control, lower: Control, point: Vector2) -> bool:
	if upper.get_canvas_layer_node() != lower.get_canvas_layer_node():
		return false
	var drawn: Array[Node] = [upper]
	var aim: Vector2 = lower.get_global_transform_with_canvas().affine_inverse() * point
	if GdhReach.cover_of(lower, drawn, GdhReach.areas_of(drawn), aim) == null:
		return false
	return not _on_its_own_panel(upper, lower, point)


# A panel that stops the pointer, such as a dialog, is meant to lie over what is under it.
static func _on_its_own_panel(upper: Control, lower: Control, point: Vector2) -> bool:
	var walk: Control = upper.get_parent() as Control
	while walk != null and walk != lower and not walk.is_ancestor_of(lower):
		if (
			walk.get_mouse_filter_with_override() == Control.MOUSE_FILTER_STOP
			and _placed(walk).has_point(point)
		):
			return true
		walk = walk.get_parent() as Control
	return false
