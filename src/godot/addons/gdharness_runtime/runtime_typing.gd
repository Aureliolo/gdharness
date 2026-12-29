extends RefCounted

const GdhMenus = preload("runtime_menus.gd")
const GdhReach = preload("runtime_reach.gd")
const GdhReplay = preload("runtime_replay.gd")
const GdhRead = preload("reading.gd")
const GdhValues = preload("runtime_values.gd")
const GdhWords = preload("runtime_words.gd")
const NEWLINE: int = 10
const TAB: int = 9

var _host: Node


func _init(host: Node) -> void:
	_host = host


func inject_text(params: Dictionary) -> Dictionary:
	var text: String = str(params.get("text", ""))
	var over: bool = GdhRead.as_bool(params.get("replace", false))
	if text.is_empty() and not over:
		return {
			"type": "error", "message": "text needs something to type, or replace to empty a field",
		}

	var viewport: Viewport = _host.get_tree().root
	var focused: Control = focus_owner(viewport)
	var shut: String = _shut_to_typing(focused)
	if not shut.is_empty():
		return { "type": "error", "message": shut }

	var into: Variant = null
	if focused != null:
		into = str(focused.get_path())

	var before: Dictionary = field_before(focused)
	var replaced: bool = over and _select_everything(focused)
	if replaced and text.is_empty():
		_press(viewport, _held_down(KEY_DELETE))
	for index: int in text.length():
		_press(viewport, _typed(text.unicode_at(index)))

	var holds: Variant = null
	if is_instance_valid(focused):
		holds = _what_it_holds(focused)
	var answer: Dictionary = {
		"type": "input_injected",
		"input_type": "text",
		"text": text,
		"characters": text.length(),
		"into": into,
		"replaced": replaced,
		"holds": holds,
	}
	if ended_editing(focused, before):
		answer["editing_ended"] = true
	if into != null and before.is_empty():
		answer["note"] = (
			(
				"%s has the focus and is no LineEdit or TextEdit, so each character reached it as "
				+ "a key press and went on to the game's input unless it kept it, and a focused "
				+ "button takes a space or Enter as a press of it. Click a field first to type "
				+ "into one."
			)
			% into
		)
	return answer


static func field_before(focused: Control) -> Dictionary:
	var field: LineEdit = focused as LineEdit
	if field != null:
		return { "text": field.text, "editing": field.is_editing() }
	var box: TextEdit = focused as TextEdit
	if box != null:
		return { "text": box.text, "editing": true }
	return {}


# focused is a Variant because a key can free it, and a Control-typed parameter refuses
# a freed object.
static func ended_editing(focused: Variant, before: Dictionary) -> bool:
	var was: bool = before.get("editing", false)
	if not was or not is_instance_valid(focused):
		return false
	var held: Object = focused
	var field: LineEdit = held as LineEdit
	return field != null and not field.is_editing()


static func field_noted(said: Dictionary, focused: Variant, before: Dictionary) -> Dictionary:
	if before.is_empty() or not is_instance_valid(focused):
		return said
	var held: Object = focused
	var control: Control = held as Control
	var field: LineEdit = control as LineEdit
	var now: String = field.text if field != null else (control as TextEdit).text
	if now != before["text"]:
		said["typed_into"] = str(control.get_path())
		said["holds"] = _what_it_holds(control)
	if ended_editing(control, before):
		said["editing_ended"] = true
	return said


static func focus_owner(viewport: Viewport) -> Control:
	var at: Viewport = viewport
	var deeper: bool = true
	while deeper:
		deeper = false
		for window: Window in at.get_embedded_subwindows():
			if window.has_focus():
				at = window
				deeper = true
				break
	return at.gui_get_focus_owner()


static func _select_everything(focused: Control) -> bool:
	var field: LineEdit = focused as LineEdit
	if field != null:
		field.select_all()
		return true
	var box: TextEdit = focused as TextEdit
	if box == null:
		return false
	box.select_all()
	return true


static func _what_it_holds(focused: Control) -> Variant:
	var field: LineEdit = focused as LineEdit
	if field != null:
		return GdhWords.masked(field) if field.secret else field.text
	var box: TextEdit = focused as TextEdit
	if box == null:
		return null
	return box.text


static func _shut_to_typing(focused: Control) -> String:
	var field: LineEdit = focused as LineEdit
	var box: TextEdit = focused as TextEdit
	if (field != null and not field.editable) or (box != null and not box.editable):
		return (
			"%s has the focus and is read-only, so nothing typed lands in it." % focused.get_path()
		)
	if field == null or field.is_editing():
		return ""
	return (
		"%s has the focus and is not being edited, so nothing typed lands in it. Click it first."
		% focused.get_path()
	)


static func _press(viewport: Viewport, down: InputEventKey) -> void:
	GdhReplay.pushed(viewport, down)
	viewport.push_input(down)
	var up: InputEventKey = down.duplicate()
	up.pressed = false
	GdhReplay.pushed(viewport, up)
	viewport.push_input(up)


static func _held_down(code: Key) -> InputEventKey:
	var event: InputEventKey = InputEventKey.new()
	event.pressed = true
	event.keycode = code
	event.physical_keycode = code
	event.key_label = code
	return event


static func _typed(glyph: int) -> InputEventKey:
	var event: InputEventKey = InputEventKey.new()
	event.pressed = true
	if glyph == NEWLINE:
		event.keycode = KEY_ENTER
	elif glyph == TAB:
		event.keycode = KEY_TAB
	else:
		var capital: int = String.chr(glyph).to_upper().unicode_at(0)
		event.keycode = capital as Key
		event.shift_pressed = capital != glyph
		event.unicode = glyph
	event.physical_keycode = event.keycode
	event.key_label = event.keycode
	return event


func choose(params: Dictionary) -> Dictionary:
	var node_path: String = str(params.get("path", ""))
	if node_path.is_empty():
		return { "type": "error", "message": "Node path required" }
	var standing: Dictionary = GdhValues.node_at(_host.get_tree().root, node_path)
	if standing.has("message"):
		return standing
	var node: Node = standing["node"]

	var menu: PopupMenu = GdhMenus.menu_of(node)
	if menu == null:
		return {
			"type": "error",
			"message":
			(
				"%s is a %s, which is neither a PopupMenu nor something holding one"
				% [node_path, node.get_class()]
			),
		}

	if not params.has("index") and str(params.get("text", "")).is_empty():
		return {
			"type": "error",
			"message":
			(
				"%s needs the item named, by text or index. It holds: %s"
				% [node_path, ", ".join(GdhMenus.items_of(menu))]
			),
		}

	# The engine opens the menu of a disabled or hidden OptionButton when asked to.
	var holder: BaseButton = node as BaseButton
	if holder != null and holder.disabled:
		return {
			"type": "error", "message": "%s is disabled, so its menu cannot be opened" % node_path,
		}
	if holder != null and not holder.is_visible_in_tree():
		return {
			"type": "error",
			"message":
			(
				"%s is not visible%s, so its menu cannot be opened"
				% [node_path, GdhReach.why_hidden(holder)]
			),
		}

	var opened: bool = GdhMenus.open_the_menu(node, menu)
	await _host.get_tree().process_frame

	var found: Array[int] = GdhMenus.wanted_items(menu, params)
	if found.size() > 1:
		await _shut(menu, opened)
		var tied: Array[String] = []
		for at: int in found:
			tied.append("%d: %s" % [at, GdhWords.item_says(menu, at)])
		return {
			"type": "error",
			"message":
			(
				(
					"%s has %d items that say %s, so nothing was chosen: %s. Name one by its whole "
					+ "text or by index"
				)
				% [
					node_path,
					found.size(),
					JSON.stringify(str(params.get("text", ""))),
					", ".join(tied),
				]
			),
		}
	var index: int = found[0] if found.size() == 1 else -1
	var refused: String = _not_a_choice(node_path, menu, index)
	if not refused.is_empty():
		await _shut(menu, opened)
		return { "type": "error", "message": refused }

	var answer: Dictionary = {
		"type": "chosen",
		"path": node_path,
		"index": index,
		"text": GdhWords.item_says(menu, index),
		"id": menu.get_item_id(index),
		"opened": opened,
		"menu": str(menu.get_path()),
	}
	var fired: Array[int] = []
	var hear: Callable = func(at: int) -> void: fired.append(at)
	var _listening: int = menu.index_pressed.connect(hear)
	menu.scroll_to_item(index)
	menu.set_focused_item(index)
	# Through Input, since pushing straight at the menu did nothing. A key can name the menu's
	# window, and an action event cannot, so that one reaches every native window.
	var window: int = menu.get_window_id()
	Input.parse_input_event(_accept(true, window))
	await _host.get_tree().process_frame
	Input.parse_input_event(_accept(false, window))
	await _host.get_tree().process_frame
	if is_instance_valid(menu) and menu.index_pressed.is_connected(hear):
		menu.index_pressed.disconnect(hear)

	if not fired.has(index):
		await _shut(menu, opened)
		return {
			"type": "error",
			"message":
			(
				(
					"%s item %d, %s, had the focus and ui_accept was pressed, and the menu did not "
					+ "take it, so nothing was chosen"
				)
				% [node_path, index, answer["text"]]
			),
		}

	answer["control_afterwards"] = GdhValues.afterwards(node)
	if answer["control_afterwards"] == "in_tree" and node is OptionButton:
		var chooser: OptionButton = node
		answer["selected"] = chooser.get_selected()
		answer["shows"] = GdhWords.said_by(chooser)
	return answer


# menu is a Variant because the press can free it.
func _shut(menu: Variant, opened: bool) -> void:
	if not opened or not is_instance_valid(menu):
		return
	var held: Object = menu
	var popup: PopupMenu = held as PopupMenu
	if popup.visible:
		popup.hide()
		await _host.get_tree().process_frame


static func _not_a_choice(node_path: String, menu: PopupMenu, index: int) -> String:
	if index < 0:
		return "%s has no such item. It holds: %s" % [node_path, ", ".join(GdhMenus.items_of(menu))]
	if menu.is_item_separator(index):
		var heading: String = GdhWords.item_says(menu, index).strip_edges()
		if heading.is_empty():
			return "%s item %d is a separator, not a choice" % [node_path, index]
		return (
			"%s item %d, %s, is a separator heading the items below it, not a choice"
			% [node_path, index, heading]
		)
	if menu.is_item_disabled(index):
		return "%s item %d, %s, is disabled" % [node_path, index, GdhWords.item_says(menu, index)]
	return ""


static func _accept(pressed: bool, window: int) -> InputEvent:
	var bound: InputEventKey = _accept_key()
	if bound == null:
		var action: InputEventAction = InputEventAction.new()
		action.action = "ui_accept"
		action.pressed = pressed
		return action
	var key: InputEventKey = bound.duplicate()
	key.pressed = pressed
	key.window_id = window
	return key


static func _accept_key() -> InputEventKey:
	var first: InputEventKey = null
	for held: InputEvent in InputMap.action_get_events("ui_accept"):
		var key: InputEventKey = held as InputEventKey
		if key == null:
			continue
		if key.keycode == KEY_ENTER or key.physical_keycode == KEY_ENTER:
			return key
		if first == null:
			first = key
	return first
