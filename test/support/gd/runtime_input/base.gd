extends SceneTree

const GdhInputCommands = preload("res://addons/gdharness_runtime/runtime_input.gd")
const Checked = preload("../checked.gd")
const GdhRead = preload("res://addons/gdharness_runtime/reading.gd")

var failures: Array[String] = []


func fail(message: String) -> void:
	failures.append(message)


func small_button(parent: Node, words: String, at: Vector2) -> Button:
	var button: Button = Button.new()
	button.text = words
	button.clip_text = true
	button.position = at
	button.size = Vector2(26, 12)
	button.set_meta("presses", 0)
	var count: Callable = func() -> void:
		button.set_meta("presses", GdhRead.as_int(button.get_meta("presses"), 0) + 1)
	Checked.done(button.pressed.connect(count), "counting presses on %s" % words)
	parent.add_child(button)
	return button


func presses(button: Button) -> int:
	return GdhRead.as_int(button.get_meta("presses"), 0)


func small_label(parent: Node, words: String, at: Vector2) -> Label:
	var label: Label = Label.new()
	label.text = words
	label.clip_text = true
	label.position = at
	label.size = Vector2(26, 12)
	parent.add_child(label)
	return label
