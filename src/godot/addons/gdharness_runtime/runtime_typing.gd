extends RefCounted
## What reaches the running game the way a keyboard reaches it: text typed into the field that has
## the focus, and an item chosen out of a menu the way a keyboard chooses one.

const GdhMenus = preload("runtime_menus.gd")
const GdhRead = preload("reading.gd")
const GdhTargets = preload("runtime_targets.gd")
const GdhValues = preload("runtime_values.gd")
const GdhWords = preload("runtime_words.gd")
## The two characters a field reads as keys rather than as text.
const NEWLINE: int = 10
const TAB: int = 9

var _host: Node


func _init(host: Node) -> void:
	_host = host


## Types [param text] wherever the focus is, one key event per character. A newline and a tab go
## as keys, which is how a field reads them. [code]replace[/code] selects all first. The answer
## reads the field back.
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

	# Read before the keys: a field that swaps its panel out on Enter has left the tree by the end,
	# and a node out of the tree has no path. Null is a game reading keys with nothing focused.
	var into: Variant = null
	if focused != null:
		into = str(focused.get_path())

	var before: Dictionary = field_before(focused)
	var replaced: bool = over and _select_everything(focused)
	# Emptying a field types no characters. The selection is standing, so the key a player presses
	# over one clears it.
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
	# A control drawing its own field takes characters in its gui_input, so typing at one is not
	# refused, but a focused button answered that the text went into it.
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


## What [param focused] says and whether it is being edited, read before keys go in. A [TextEdit]
## has no editing state and counts as always edited.
static func field_before(focused: Control) -> Dictionary:
	var field: LineEdit = focused as LineEdit
	if field != null:
		return { "text": field.text, "editing": field.is_editing() }
	var box: TextEdit = focused as TextEdit
	if box != null:
		return { "text": box.text, "editing": true }
	return {}


## Whether [param focused], read as [param before], stopped being edited, as a [LineEdit] does on
## submit: it keeps the focus and drops every later key. [param focused] is a Variant because a key
## can free it, and a Control-typed parameter refuses a freed object.
static func ended_editing(focused: Variant, before: Dictionary) -> bool:
	var was: bool = before.get("editing", false)
	if not was or not is_instance_valid(focused):
		return false
	var held: Object = focused
	var field: LineEdit = held as LineEdit
	return field != null and not field.is_editing()


## [param said] with what a key did to [param focused], read before as [param before]: typed_into
## and holds where its text changed, editing_ended where it stopped being edited. A Variant for the
## reason [method ended_editing] gives.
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


## The control keys pushed into [param viewport] go to: its focus, or that of the embedded window
## holding the focus, followed down. The game's viewport keeps the control it had focused when a
## dialog took the focus, and keys pushed at it go on to the dialog.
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


## Selects everything in [param focused] so the next character writes over it. Done through the
## control rather than Ctrl+A, which is Cmd+A on macOS and an [InputMap] action a project can
## unbind.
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


## What the field says now, or null where the focus is no field. A spin box rewrites its text from
## the number it parsed, so this says whether what was typed became what the field means. A secret
## field answers with its mask.
static func _what_it_holds(focused: Control) -> Variant:
	var field: LineEdit = focused as LineEdit
	if field != null:
		return GdhWords.masked(field) if field.secret else field.text
	var box: TextEdit = focused as TextEdit
	if box == null:
		return null
	return box.text


## Why nothing typed would reach [param focused], or "". A read-only field takes no characters.
## A focused [LineEdit] can also be shut until a click opens it, and drops every key. [TextEdit]
## has no such state.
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
	viewport.push_input(down)
	var up: InputEventKey = down.duplicate()
	up.pressed = false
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


## Chooses an item out of a menu by what it says or its index. Its items are drawn, so a click
## cannot reach one: the item takes the focus and `ui_accept` presses it, which needs no geometry.
## [param path] may be the menu or the button in front of it, since the menu's name is generated.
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

	# A button a player cannot use is refused, as a click refuses one: the engine opens the menu of
	# a
	# disabled or hidden OptionButton when asked to.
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
				% [node_path, GdhTargets.why_hidden(holder)]
			),
		}

	# Opened before the item is looked up, since a game fills a menu as it opens (about_to_popup).
	# An OptionButton opens its own and a bare PopupMenu is popped where it sits.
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

	# Read before the press, which can take the menu away: a game rebuilding its settings screen on
	# item_selected frees the button and its menu inside the pick.
	var answer: Dictionary = {
		"type": "chosen",
		"path": node_path,
		"index": index,
		"text": GdhWords.item_says(menu, index),
		"id": menu.get_item_id(index),
		"opened": opened,
		"menu": str(menu.get_path()),
	}
	# Heard rather than assumed: an item pressed is the only evidence the menu took it.
	var fired: Array[int] = []
	var hear: Callable = func(at: int) -> void: fired.append(at)
	var _listening: int = menu.index_pressed.connect(hear)
	menu.scroll_to_item(index)
	menu.set_focused_item(index)
	# Through Input, as a keyboard reaches an open menu: a popup is a Window that takes the focus,
	# and
	# an event pushed straight at the menu did nothing.
	Input.parse_input_event(_accept(true))
	await _host.get_tree().process_frame
	Input.parse_input_event(_accept(false))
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
	# What the button in front of the menu reads now. A button the pick took away has nothing to
	# read,
	# and that it went is the answer.
	if answer["control_afterwards"] == "in_tree" and node is OptionButton:
		var chooser: OptionButton = node
		answer["selected"] = chooser.get_selected()
		answer["shows"] = GdhWords.said_by(chooser)
	return answer


## Shuts a menu this call opened and lets the frame pass in which the engine finishes shutting it.
## A choice asked for in the frame a refusal shut the menu found it half shut. [param menu] is a
## Variant because the press can free it.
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


## The press or release of `ui_accept`, which [PopupMenu] takes its focused item on. The action
## rather than Enter, which a project can unbind.
static func _accept(pressed: bool) -> InputEventAction:
	var event: InputEventAction = InputEventAction.new()
	event.action = "ui_accept"
	event.pressed = pressed
	return event
