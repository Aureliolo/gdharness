extends "mouse.gd"

const GdhTyping = preload("res://addons/gdharness_runtime/runtime_typing.gd")

var typing: GdhTyping = null
var _field: LineEdit = null


func check_typing(input: GdhTyping) -> void:
	var field: LineEdit = LineEdit.new()
	root.add_child(field)
	field.grab_focus()
	Input.flush_buffered_events()
	field.clear()
	_field = field

	var typed: Dictionary = input.inject_text({ "text": "Ash & Marek, 12!" })
	if typed.get("characters", 0) != 16:
		fail("typing should report what it typed: %s" % JSON.stringify(typed))
	if field.text != "Ash & Marek, 12!":
		fail("a field should hold what was typed into it: %s" % field.text)
	if str(typed.get("into", "")) != str(field.get_path()):
		fail("typing should say what it landed in: %s" % JSON.stringify(typed))

	if str(typed.get("holds", "")) != "Ash & Marek, 12!":
		fail("typing should say what the field holds: %s" % JSON.stringify(typed))
	if GdhRead.as_bool(typed.get("replaced", true), true):
		fail("and should not claim to have replaced anything: %s" % JSON.stringify(typed))

	var over: Dictionary = input.inject_text({ "text": "8", "replace": true })
	if field.text != "8":
		fail("replace should write over what the field said: %s" % field.text)
	if not GdhRead.as_bool(over.get("replaced", false)) or str(over.get("holds", "")) != "8":
		fail("and should say so: %s" % JSON.stringify(over))

	var appended: Dictionary = input.inject_text({ "text": "9" })
	if field.text != "89":
		fail("and without it typing still lands at the caret: %s" % field.text)
	if str(appended.get("holds", "")) != "89":
		fail("which the answer says: %s" % JSON.stringify(appended))
	_check_emptying_and_a_secret_field(input, field)


func _check_emptying_and_a_secret_field(input: GdhTyping, field: LineEdit) -> void:
	var cleared: Dictionary = input.inject_text({ "text": "", "replace": true })
	if field.text != "":
		fail("replace with nothing should empty the field: %s" % field.text)
	if not GdhRead.as_bool(cleared.get("replaced", false)) or str(cleared.get("holds", "x")) != "":
		fail("and should say so: %s" % JSON.stringify(cleared))

	var empty: Dictionary = input.inject_text({})
	if empty.get("type", "") != "error":
		fail("typing nothing over nothing should still be refused: %s" % JSON.stringify(empty))

	field.secret = true
	field.text = "hunter"
	field.caret_column = field.text.length()
	var hidden: Dictionary = input.inject_text({ "text": "2" })
	if field.text != "hunter2":
		fail("a secret field should take what is typed like any other: %s" % field.text)
	if str(hidden.get("holds", "")) != field.secret_character.repeat(7):
		fail("and say what it holds as its mask: %s" % JSON.stringify(hidden))
	if JSON.stringify(hidden).contains("hunter"):
		fail("and never the words behind it: %s" % JSON.stringify(hidden))
	field.secret = false


func type_with_keys(input: GdhInputCommands) -> void:
	_field.clear()
	var lower: Dictionary = await input.inject_key({ "keycode": "K" })
	await input.inject_key({ "keycode": "K", "shift": true })
	if lower.get("typed_into") != str(_field.get_path()) or lower.get("holds") != "k":
		fail(
			(
				"a key a field takes as typing names the field and what it holds: %s"
				% JSON.stringify(lower)
			)
		)


func check_what_the_keys_typed() -> void:
	if _field.text != "kK":
		fail("a key should carry the character it prints, shifted or not: %s" % _field.text)

	var submitted: Array[String] = []
	Checked.done(
		_field.text_submitted.connect(func(said: String) -> void: submitted.append(said)) as Error,
		"listening for the field being submitted"
	)
	var newline: Dictionary = typing.inject_text({ "text": "\n" })
	if newline.get("type") == "error":
		fail("typing a newline was refused: %s" % JSON.stringify(newline))
	if submitted != ["kK"]:
		fail("a newline should submit the field rather than land in it: %s" % str(submitted))
	if newline.get("editing_ended") != true:
		fail("and the answer says the field stopped being edited: %s" % JSON.stringify(newline))
	if _field.text != "kK":
		fail("and should leave the text alone: %s" % _field.text)

	var shut: Dictionary = typing.inject_text({ "text": "more" })
	if shut.get("type", "") != "error":
		fail("typing into a field that is not being edited is refused: %s" % JSON.stringify(shut))
	if not str(shut.get("message", "")).contains("not being edited"):
		fail("and the refusal says why: %s" % JSON.stringify(shut))
	if _field.text != "kK":
		fail("and nothing lands in it: %s" % _field.text)

	_field.queue_free()
