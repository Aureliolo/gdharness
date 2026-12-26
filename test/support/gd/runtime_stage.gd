extends SceneTree

const Checked = preload("checked.gd")
const Runtime = preload("res://addons/gdharness_runtime/runtime_autoload.gd")

var failures: Array[String] = []
var node: Runtime
var button: Button
var frames_seen: int = 0
var presses: int = 0


func _init() -> void:
	OS.set_environment(
		"GDHARNESS_RUNTIME_DIR",
		OS.get_temp_dir().path_join("gdharness-wait-%d" % OS.get_process_id())
	)
	node = Runtime.new()
	root.add_child(node)

	var panel: Panel = Panel.new()
	panel.name = "Panel"
	panel.position = Vector2(10, 20)
	panel.size = Vector2(300, 200)
	root.add_child(panel)

	button = Button.new()
	button.name = "Go"
	button.position = Vector2(30, 40)
	button.size = Vector2(80, 30)
	Checked.done(button.pressed.connect(func() -> void: presses += 1) as Error, "counting presses")
	panel.add_child(button)

	Checked.done(
		process_frame.connect(func() -> void: frames_seen += 1) as Error, "counting frames"
	)
	Checked.done(
		process_frame.connect(_run, CONNECT_ONE_SHOT) as Error, "waiting for the next frame"
	)


func fail(message: String) -> void:
	failures.append(message)


func _run() -> void:
	# A headless script run's window is 64 by 64 and the GUI delivers nothing outside it. The new
	# size is in force from the next frame.
	root.size = Vector2i(640, 480)
	await process_frame

	await checks()

	node._cleanup()
	var _removed: Error = DirAccess.remove_absolute(OS.get_environment("GDHARNESS_RUNTIME_DIR"))
	if failures.is_empty():
		print(JSON.stringify({ "ok": true }))
		quit(0)
		return

	printerr("\n".join(failures))
	quit(1)


func checks() -> void:
	await process_frame
