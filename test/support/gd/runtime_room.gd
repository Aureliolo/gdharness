extends "runtime_stage.gd"

const ROOM_METRES: float = 10.0


func checks() -> void:
	await _check_the_room()


func _check_the_room() -> void:
	var eye: Camera3D = Camera3D.new()
	eye.name = "Eye"
	eye.projection = Camera3D.PROJECTION_ORTHOGONAL
	eye.size = ROOM_METRES
	eye.position = Vector3(0.0, 0.0, 10.0)
	root.add_child(eye)
	eye.make_current()

	var body: Node3D = Node3D.new()
	body.name = "Body"
	body.position = Vector3(2.5, -3.0, 0.0)
	root.add_child(body)
	var shape: MeshInstance3D = MeshInstance3D.new()
	shape.mesh = BoxMesh.new()
	shape.position = Vector3(0.0, 1.0, 0.0)
	body.add_child(shape)
	await process_frame

	await _check_the_body_is_placed()
	await _check_the_body_can_be_clicked()
	await _check_a_panel_over_the_room()
	await _check_a_body_behind_the_camera(body)

	body.free()
	eye.free()
	await _check_a_room_in_a_subviewport()


func _check_a_room_in_a_subviewport() -> void:
	var frame: SubViewportContainer = SubViewportContainer.new()
	frame.name = "Frame"
	frame.stretch = true
	frame.stretch_shrink = 2
	frame.position = Vector2(100, 50)
	frame.size = Vector2(200, 200)
	root.add_child(frame)
	var room: SubViewport = SubViewport.new()
	frame.add_child(room)
	var eye: Camera3D = Camera3D.new()
	eye.projection = Camera3D.PROJECTION_ORTHOGONAL
	eye.size = ROOM_METRES
	eye.position = Vector3(0.0, 0.0, 10.0)
	room.add_child(eye)
	eye.make_current()
	var body: Node3D = Node3D.new()
	room.add_child(body)
	var shape: MeshInstance3D = MeshInstance3D.new()
	shape.mesh = BoxMesh.new()
	shape.position = Vector3(0.0, 1.0, 0.0)
	body.add_child(shape)
	await process_frame
	await process_frame

	var label: Label = Label.new()
	label.text = "Here"
	label.position = Vector2(10, 10)
	room.add_child(label)
	await process_frame
	var screen: Transform2D = root.get_final_transform()
	var placed: Dictionary = await node._execute_command(
		"get_rect",
		{ "path": str(body.get_path()) },
	)
	var in_window: Dictionary = placed.get("window", {})
	var body_at: Vector2 = screen * Vector2(200, 130)
	if in_window.get("x") != body_at.x or in_window.get("y") != body_at.y:
		fail("get_rect gives a body in a SubViewport its place in the window: %s" % str(placed))
	var framed: Dictionary = await node._execute_command(
		"get_rect", { "path": str(label.get_path()) }
	)
	var framed_window: Dictionary = framed.get("window", {})
	var framed_at: Dictionary = framed_window.get("position", {})
	var label_at: Vector2 = screen * Vector2(120, 70)
	if framed_at.get("x") != label_at.x or framed_at.get("y") != label_at.y:
		fail("and a control in one its place in the window, scaled: %s" % str(framed))

	var clicked: Dictionary = await node._execute_command("click", { "path": str(body.get_path()) })
	var at: Dictionary = clicked.get("position", {})
	if at.get("x") != 200.0 or at.get("y") != 130.0:
		fail(
			"a body in a SubViewport is clicked where it is drawn on the screen: %s" % str(clicked)
		)
	if room.get_mouse_position() != Vector2(50, 40):
		fail(
			(
				"and the SubViewport reads the pointer at the body: %s, clicked %s"
				% [room.get_mouse_position(), str(clicked)]
			)
		)
	frame.free()

	var dialog: Window = Window.new()
	dialog.position = Vector2i(30, 40)
	dialog.size = Vector2i(120, 80)
	root.add_child(dialog)
	var inside: Label = Label.new()
	inside.text = "Inside"
	inside.position = Vector2(5, 5)
	dialog.add_child(inside)
	await process_frame
	var boxed: Dictionary = await node._execute_command(
		"get_rect", { "path": str(inside.get_path()) }
	)
	var boxed_window: Dictionary = boxed.get("window", {})
	var boxed_at: Dictionary = boxed_window.get("position", {})
	var inside_at: Vector2 = screen * Vector2(35, 45)
	if (
		not dialog.is_embedded()
		or boxed_at.get("x") != inside_at.x
		or boxed_at.get("y") != inside_at.y
	):
		fail(
			(
				"get_rect gives a control in an embedded dialog its place in the window: %s"
				% str(boxed)
			)
		)
	dialog.free()


func _check_the_body_is_placed() -> void:
	var placed: Dictionary = await node._execute_command("get_rect", { "path": "/root/Body" })
	if placed.get("type") != "point":
		fail("a 3D node should have a place on screen: %s" % str(placed))
		return
	var canvas: Dictionary = placed.get("canvas", {})
	if canvas.get("x") != 440.0 or canvas.get("y") != 336.0:
		fail("a 3D node is placed where its mesh is drawn: %s" % str(placed))
	if placed.get("behind_camera") != false or placed.get("camera") != "/root/Eye":
		fail("and says which camera drew it and that it is in front of it: %s" % str(placed))
	var covered: Dictionary = placed.get("covers", {})
	var covers: Dictionary = covered.get("canvas", {})
	var corner: Dictionary = covers.get("position", {})
	var across: Dictionary = covers.get("size", {})
	if corner.get("x") != 416.0 or corner.get("y") != 312.0:
		fail("and the rectangle it covers starts at the corner of its box: %s" % str(placed))
	if across.get("x") != 48.0 or across.get("y") != 48.0:
		fail("and is as wide as the box is: %s" % str(placed))


func _check_the_body_can_be_clicked() -> void:
	var clicked: Dictionary = await node._execute_command("click", { "path": "/root/Body" })
	if clicked.get("type") != "clicked":
		fail("a 3D node should be clickable: %s" % str(clicked))
		return
	var at: Dictionary = clicked.get("position", {})
	if at.get("x") != 440.0 or at.get("y") != 336.0:
		fail("and the click goes where the rect said it is: %s" % str(clicked))
	if clicked.get("landed") != true or clicked.get("hovered") != null:
		fail("and lands when no panel is over it: %s" % str(clicked))


func _check_a_panel_over_the_room() -> void:
	var over: Panel = Panel.new()
	over.name = "Over"
	over.position = Vector2(400, 300)
	over.size = Vector2(100, 100)
	root.add_child(over)
	await process_frame

	var swallowed: Dictionary = await node._execute_command("click", { "path": "/root/Body" })
	if swallowed.get("landed") != false or swallowed.get("hovered") != "/root/Over":
		fail("a panel over the room should be named as what took the click: %s" % str(swallowed))
	over.free()


func _check_a_body_behind_the_camera(body: Node3D) -> void:
	body.position = Vector3(2.5, -3.0, 20.0)
	await process_frame

	var placed: Dictionary = await node._execute_command("get_rect", { "path": "/root/Body" })
	if placed.get("behind_camera") != true or placed.has("canvas"):
		fail("a node behind the camera has no place on screen and says so: %s" % str(placed))

	var refused: Dictionary = await node._execute_command("click", { "path": "/root/Body" })
	if (
		refused.get("type") != "error"
		or not str(refused.get("message", "")).contains("behind the camera")
	):
		fail("and cannot be clicked: %s" % str(refused))
	body.position = Vector3(2.5, -3.0, 0.0)
