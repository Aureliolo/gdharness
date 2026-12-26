extends "runtime_input/words.gd"

const GdhValues = preload("res://addons/gdharness_runtime/runtime_values.gd")

var _begun: bool = false


func _process(_delta: float) -> bool:
	if _begun:
		return false
	_begun = true
	_everything.call_deferred()
	return false


func _everything() -> void:
	var host: Node = Node.new()
	root.add_child(host)
	var input: GdhInputCommands = GdhInputCommands.new(host, GdhValues.new())
	typing = GdhTyping.new(host)

	await check_keys(input)
	await check_mouse(input)
	await check_a_wheel_step(input)
	await check_a_whole_click(input)
	await check_actions(input)
	check_typing(typing)
	await type_with_keys(input)
	check_what_the_keys_typed()
	await check_a_dialog(input)
	await check_a_click_by_words(input)
	await check_a_click_by_words_ranked(input)
	await check_a_click_opening_a_menu_over_itself(input)

	host.queue_free()
	if failures.is_empty():
		print(JSON.stringify({ "ok": true }))
		quit(0)
		return

	printerr("\n".join(failures))
	quit(1)
