extends "base.gd"


func _bind(action: String, physical: Key, label: Key) -> void:
	InputMap.add_action(action)
	var event: InputEventKey = InputEventKey.new()
	event.physical_keycode = physical
	event.key_label = label
	InputMap.action_add_event(action, event)


func _pressed(action: String) -> bool:
	Input.flush_buffered_events()
	return Input.is_action_pressed(action)


func check_keys(input: GdhInputCommands) -> void:
	var by_string: Dictionary = await input.inject_key({ "keycode": "A" })
	if by_string.get("type", "") != "input_injected":
		fail("string keycode: %s" % JSON.stringify(by_string))
	elif by_string.get("keycode", 0) != KEY_A or by_string.get("physical_keycode", 0) != KEY_A:
		fail(
			(
				"string keycode should carry keycode and physical_keycode: %s"
				% JSON.stringify(by_string)
			)
		)

	var by_number: Dictionary = await input.inject_key({ "keycode": KEY_B })
	if by_number.get("keycode", 0) != KEY_B:
		fail("numeric keycode: %s" % JSON.stringify(by_number))

	var bad_name: Dictionary = await input.inject_key({ "keycode": "Escpe" })
	if not str(bad_name.get("message", "")).begins_with(
		"No key is called Escpe. The nearest key name"
	):
		fail(
			"an unknown key name should be refused with the nearest: %s" % JSON.stringify(bad_name)
		)
	elif not str(bad_name.get("message", "")).contains("Escape"):
		fail("and the nearest should hold the key meant: %s" % JSON.stringify(bad_name))

	var nothing: Dictionary = await input.inject_key({})
	if nothing.get("type", "") != "error":
		fail("a key event needs a key: %s" % JSON.stringify(nothing))

	var modified: Dictionary = await input.inject_key(
		{ "keycode": "Escape", "shift": true, "ctrl": true, "alt": true }
	)
	if not (
		modified.get("shift", false) and modified.get("ctrl", false) and modified.get("alt", false)
	):
		fail("modifiers should reach the event: %s" % JSON.stringify(modified))

	_bind("fixture_physical", KEY_C, KEY_NONE)
	await input.inject_key({ "keycode": "C", "pressed": true })
	if not _pressed("fixture_physical"):
		fail("a key injected by label should press an action bound by physical key")
	await input.inject_key({ "keycode": "C", "pressed": false })
	if _pressed("fixture_physical"):
		fail("releasing the key should release the action")

	var whole: Dictionary = await input.inject_key({ "keycode": "C" })
	if not GdhRead.as_bool(whole.get("whole", false)):
		fail("a key with no `pressed` should be the whole press: %s" % JSON.stringify(whole))
	if _pressed("fixture_physical"):
		fail("the whole press should leave the action released")

	_bind("fixture_label", KEY_NONE, KEY_D)
	await input.inject_key({ "keycode": KEY_D, "pressed": true })
	if not _pressed("fixture_label"):
		fail("a key injected by keycode should press an action bound by label")
	await input.inject_key({ "keycode": KEY_D, "pressed": false })


func check_actions(input: GdhInputCommands) -> void:
	var missing: Dictionary = await input.inject_action({ "action": "fixture_missing" })
	if missing.get("type", "") != "error":
		fail("an unknown action should be refused: %s" % JSON.stringify(missing))

	await input.inject_action({ "action": "fixture_physical", "pressed": true })
	if not _pressed("fixture_physical"):
		fail("an injected action should read as pressed")
	await input.inject_action({ "action": "fixture_physical", "pressed": false })
	if _pressed("fixture_physical"):
		fail("an injected release should read as released")

	var watcher: Watcher = Watcher.new()
	watcher.action = "fixture_physical"
	root.add_child(watcher)

	var whole: Dictionary = await input.inject_action({ "action": "fixture_physical" })

	if not GdhRead.as_bool(whole.get("whole", false)):
		fail("an action with no `pressed` should be the whole press: %s" % JSON.stringify(whole))
	if _pressed("fixture_physical"):
		fail("the whole press should leave the action released")
	if watcher.downs != 1 or watcher.ups != 1:
		fail(
			(
				"the whole press should be one press and one release: %d down, %d up"
				% [watcher.downs, watcher.ups]
			)
		)
	watcher.queue_free()


func check_a_dialog(input: GdhInputCommands) -> void:
	var asking: AcceptDialog = AcceptDialog.new()
	root.add_child(asking)
	asking.popup_centered()
	await root.get_tree().process_frame

	await input.inject_action({ "action": "ui_cancel" })
	await root.get_tree().process_frame
	if not asking.visible:
		fail("ui_cancel closing a dialog would be news: Godot's own reads the key instead")

	await input.inject_key({ "keycode": "Escape" })
	await root.get_tree().process_frame
	if asking.visible:
		fail("the Escape key should close a dialog, which is how a player answers one")
	asking.queue_free()


class Watcher:
	extends Node

	var action: String = ""

	var downs: int = 0

	var ups: int = 0

	func _unhandled_input(event: InputEvent) -> void:
		if action.is_empty() or not event.is_action(action):
			return
		if event.is_action_pressed(action):
			downs += 1
		elif event.is_action_released(action):
			ups += 1
