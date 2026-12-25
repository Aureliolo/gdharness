extends SceneTree

const ClipCommands = preload("res://addons/gdharness_runtime/runtime_clips.gd")
const GdhValues = preload("res://addons/gdharness_runtime/runtime_values.gd")
const Checked = preload("checked.gd")

var failures: Array[String] = []
var host: Node = Node.new()


func _init() -> void:
	root.add_child(host)
	Checked.done(
		process_frame.connect(_run, CONNECT_ONE_SHOT) as Error, "waiting for the next frame"
	)


func _run() -> void:
	var clips: ClipCommands = ClipCommands.new(host, GdhValues.new())
	await _check_commands(clips)
	_check_spacing()
	_check_layout()
	_check_the_drawn_time()
	_check_following()
	_check_stalling()
	_check_an_edge()
	await _check_starting_with_a_call(clips)

	if failures.is_empty():
		print(JSON.stringify({ "ok": true }))
		quit(0)
		return

	printerr("\n".join(failures))
	quit(1)


func _fail(message: String) -> void:
	failures.append(message)


func _refused(answer: Dictionary, why: String) -> void:
	if answer.get("type", "") != "error" or not str(answer.get("message", "")).contains(why):
		_fail("expected a refusal saying %s: %s" % [why, JSON.stringify(answer)])


func _check_commands(clips: ClipCommands) -> void:
	_refused(await clips.capture_clip({ "seconds": 1 }), "output_path")
	_refused(
		await clips.capture_clip({ "seconds": 1, "onNextCall": true }), "runs headless"
	)
	_refused(await clips.collect_clip({ "clip": 3, "output_path": "x.png" }), "No clip 3 is held")
	var cases: Array[Array] = [
		[{ "seconds": 0 }, "up to 6 seconds"],
		[{ "seconds": 7 }, "up to 6 seconds"],
		[{ "seconds": 1, "fps": 17 }, "from 1 to 16"],
		[{ "seconds": 1, "width": 100 }, "at least 200"],
		[{ "seconds": 1, "nodePath": "/root/Nowhere" }, "Node not found"],
		[{ "seconds": 1, "region": { "x": 9000, "y": 0, "width": 4, "height": 4 } }, "outside"],
	]
	for case: Array in cases:
		var asked: Dictionary = case[0]
		var answer: Variant = clips.clip_asked(asked)
		var why: String = case[1]
		if answer is Dictionary:
			var refusal: Dictionary = answer
			_refused(refusal, why)
		else:
			_fail("%s should be refused" % asked)
	var made: Variant = clips.clip_asked({ "seconds": 2 })
	if made is Dictionary:
		_fail("two seconds of the window should be taken: %s" % made)
		return
	var clip: ClipCommands.GdhClip = made
	if clip.count != 16 or clip.fps != 8:
		_fail("two seconds at the default rate are 16 frames, not %d" % clip.count)


func _clip(frames: int, shape: Vector2, width: int = 0) -> ClipCommands.GdhClip:
	var clip: ClipCommands.GdhClip = ClipCommands.GdhClip.new(8, frames)
	clip.region = Rect2(Vector2.ZERO, shape)
	clip.lay_out(shape, width)
	clip.begin(0)
	return clip


func _picture(size: Vector2i, colour: Color) -> Image:
	var image: Image = Image.create(size.x, size.y, false, Image.FORMAT_RGB8)
	image.fill(colour)
	return image


func _run_frames(clip: ClipCommands.GdhClip, given: float, most: int) -> void:
	var image: Image = _picture(Vector2i(64, 36), Color.RED)
	for passed: int in most:
		if passed > 0:
			clip.advance(given, passed)
		if clip.due():
			clip.look(image, Vector2i(64, 36))
		clip.settle(passed)
		if clip.done:
			return


func _check_spacing() -> void:
	var even: ClipCommands.GdhClip = _clip(8, Vector2(64, 36))
	_run_frames(even, 1.0 / 60.0, 600)
	var wanted: Array[float] = [0.0, 0.13, 0.25, 0.38, 0.5, 0.63, 0.75, 0.88]
	if even.times != wanted or not even.done or not even.notes().is_empty():
		_fail("frames at 60 a second should be an eighth apart: %s %s" % [even.times, even.notes()])

	var slow: ClipCommands.GdhClip = _clip(8, Vector2(64, 36))
	_run_frames(slow, 0.3, 600)
	var marked: Array[float] = [0.0, 0.3, 0.6, 0.9]
	if slow.times != marked:
		_fail("a slow game's frames keep their own times: %s" % [slow.times])
	if not "\n".join(slow.notes()).contains("too few frames for 8 a second: 4 of 8"):
		_fail("and the answer says frames are missing: %s" % [slow.notes()])


func _check_layout() -> void:
	for shape: Vector2 in [Vector2(1152, 648), Vector2(3840, 2160), Vector2(40, 200)]:
		var clip: ClipCommands.GdhClip = _clip(17, shape)
		_run_frames(clip, 0.125, 100)
		var sheets: Array[Image] = clip.sheets()
		if sheets.size() != 2:
			_fail("17 frames are two sheets, not %d" % sheets.size())
			continue
		var long: int = maxi(sheets[0].get_width(), sheets[0].get_height())
		if long > 1600 or long < 1560:
			_fail("a sheet of %s should be about 1600 on its long side, not %d" % [shape, long])
		if sheets[1].get_width() != sheets[0].get_width():
			_fail("every sheet has the same width")
		if sheets[1].get_height() * 4 != sheets[0].get_height() + 12:
			_fail("the last sheet keeps only the row it fills: %s" % sheets[1].get_size())
	var narrow: ClipCommands.GdhClip = _clip(1, Vector2(64, 36), 800)
	_run_frames(narrow, 0.125, 10)
	var width: int = narrow.sheets()[0].get_width()
	if width > 800 or width < 790:
		_fail("width is each sheet's width, and 800 gave %d" % width)


func _check_the_drawn_time() -> void:
	var clip: ClipCommands.GdhClip = _clip(2, Vector2(64, 36))
	_run_frames(clip, 0.125, 10)
	var sheet: Image = clip.sheets()[0]
	var cell_width: int = floori((sheet.get_width() - 20) / 4.0)
	var dot: int = 4
	for index: int in 2:
		var at: Vector2i = Vector2i(4 + index * (cell_width + 4), 6)
		if not sheet.get_pixelv(at).is_equal_approx(Color.WHITE):
			_fail("frame %d should have its time written above it" % index)
	# The second digit of 0.00 and of 0.13 differ where "0" and "1" do: the top left dot.
	var second: Vector2i = Vector2i(4 + 8 * dot, 6)
	var first_digit: Color = sheet.get_pixelv(second)
	var next_digit: Color = sheet.get_pixelv(second + Vector2i(cell_width + 4, 0))
	if not first_digit.is_equal_approx(Color.WHITE) or next_digit.is_equal_approx(Color.WHITE):
		_fail("the times written should be each frame's own: %s %s" % [first_digit, next_digit])
	var middle: Color = sheet.get_pixel(4 + floori(cell_width / 2.0), 150)
	if not middle.is_equal_approx(Color.RED):
		_fail("the frame is below its time: %s" % middle)


func _centre_of_cell(
	clip: ClipCommands.GdhClip, index: int, aside: Vector2i = Vector2i.ZERO
) -> Color:
	var sheet: Image = clip.sheets()[0]
	var cell_width: int = floori((sheet.get_width() - 20) / 4.0)
	var cell_height: int = clip.frame.y + 24
	var at: Vector2i = Vector2i(index % 4, floori(index / 4.0))
	var band: int = cell_height - clip.frame.y
	return sheet.get_pixelv(
		at * Vector2i(cell_width + 4, cell_height + 4)
		+ Vector2i(4 + floori(cell_width / 2.0), 4 + band + floori(clip.frame.y / 2.0))
		+ aside
	)


func _check_following() -> void:
	var panel: Control = Control.new()
	panel.name = "Walker"
	panel.size = Vector2(20, 20)
	host.add_child(panel)
	var clip: ClipCommands.GdhClip = ClipCommands.GdhClip.new(8, 5)
	clip.follow(panel, "/root/Walker", Rect2(0, 0, 20, 20))
	clip.lay_out(clip.region.size, 0)
	clip.begin(0)
	var window: Vector2i = Vector2i(200, 100)
	var places: Array[Vector2] = [Vector2(10, 10), Vector2(100, 40), Vector2(500, 40)]
	for place: Vector2 in places:
		var image: Image = _picture(window, Color.BLUE)
		image.fill_rect(Rect2i(Vector2i(place), Vector2i(20, 20)), Color.RED)
		panel.position = place
		clip.remember()
		clip.look(image, window)
		clip.advance(0.125, 1)
	panel.hide()
	clip.remember()
	clip.look(_picture(window, Color.BLUE), window)
	clip.advance(0.125, 2)
	panel.free()
	clip.remember()
	clip.look(_picture(window, Color.BLUE), window)

	for index: int in 2:
		if not _centre_of_cell(clip, index).is_equal_approx(Color.RED):
			_fail("frame %d should follow the node to where it moved" % index)
		var beside: Vector2i = Vector2i(floori(clip.frame.x * 0.45), 0)
		if not _centre_of_cell(clip, index, -beside).is_equal_approx(Color.BLUE):
			_fail("frame %d should show what is around the node" % index)
	var plain: Color = _centre_of_cell(clip, 2)
	for index: int in [3, 4]:
		if not _centre_of_cell(clip, index).is_equal_approx(plain):
			_fail("frame %d of a node that cannot be seen should be plain" % index)
	if plain.is_equal_approx(Color.BLUE) or plain.is_equal_approx(Color.RED):
		_fail("a node outside the window leaves a plain cell: %s" % plain)
	var said: String = "\n".join(clip.notes())
	for why: String in [
		"At 0.25 s: /root/Walker was outside the window",
		"At 0.38 s: /root/Walker was hidden",
		"At 0.50 s: /root/Walker was freed",
	]:
		if not said.contains(why):
			_fail("the answer should say '%s': %s" % [why, said])


func _check_stalling() -> void:
	var still: ClipCommands.GdhClip = _clip(8, Vector2(64, 36))
	still.look(_picture(Vector2i(64, 36), Color.RED), Vector2i(64, 36))
	still.advance(0.0, 2000)
	still.settle(2999)
	if still.done:
		_fail("a clock still for under three seconds is waited on")
	still.advance(0.0, 3000)
	still.settle(3000)
	if not still.done or not "\n".join(still.notes()).contains("stood still for 3 real seconds"):
		_fail("a stalled clock should end the clip and say so: %s" % [still.notes()])
	if still.sheets().size() != 1:
		_fail("and keep the frames already taken")

	var crawling: ClipCommands.GdhClip = _clip(8, Vector2(64, 36))
	crawling.advance(0.0001, 30000)
	crawling.settle(30000)
	if not crawling.done or not "\n".join(crawling.notes()).contains("at most 30 real seconds"):
		_fail("a clock too slow should end the clip in bounded time: %s" % [crawling.notes()])

	var called: ClipCommands.GdhClip = _clip(8, Vector2(64, 36))
	called.advance(0.5, 1)
	called.saw({ "call": "runtime_input key", "keycode": "Space" })
	if called.calls != [{ "call": "runtime_input key", "keycode": "Space", "at": 0.5 }]:
		_fail("a call is noted with its time in the clip: %s" % [called.calls])
	for _more: int in 201:
		called.saw({ "call": "runtime_input key" })
	if not "\n".join(called.notes()).contains("2 more calls were sent than are listed"):
		_fail("calls past the most listed are counted: %s" % [called.notes()])


func _check_starting_with_a_call(clips: ClipCommands) -> void:
	var made: Variant = clips.clip_asked({ "seconds": 1 })
	if made is Dictionary:
		_fail("a second should be taken: %s" % made)
		return
	var clip: ClipCommands.GdhClip = made
	clip.id = 7
	clips.set(&"_clip", clip)
	clips.saw_call("get_node", { "path": "/root" })
	_refused(
		await clips.collect_clip({ "clip": 7, "output_path": "x.png" }), "Clip 7 has not started"
	)
	Checked.done(
		RenderingServer.frame_pre_draw.connect(clip.remember) as Error, "watching the drawing"
	)
	clips.saw_call("inject_key", { "keycode": "Space" })
	if not clip.begun or clip.calls != [
		{ "call": "runtime_input key", "keycode": "Space", "at": 0.0 },
	]:
		_fail("the call the clip waited for is its first: %s" % [clip.calls])
	var answer: Dictionary = await clips.collect_clip({ "clip": 7, "output_path": "x.png" })
	_refused(answer, "The clip holds no frame")


func _check_an_edge() -> void:
	var panel: Control = Control.new()
	panel.name = "Walker"
	panel.size = Vector2(20, 20)
	panel.position = Vector2(190, 40)
	host.add_child(panel)
	var clip: ClipCommands.GdhClip = ClipCommands.GdhClip.new(8, 1)
	clip.follow(panel, "/root/Walker", Rect2(190, 40, 20, 20))
	clip.lay_out(clip.region.size, 0)
	clip.begin(0)
	clip.remember()
	clip.look(_picture(Vector2i(200, 100), Color.RED), Vector2i(200, 100))
	var quarter: Vector2i = Vector2i(floori(clip.frame.x / 4.0), 0)
	if not _centre_of_cell(clip, 0, -quarter).is_equal_approx(Color.RED):
		_fail("the part of a node still in the window keeps its place")
	if _centre_of_cell(clip, 0, quarter).is_equal_approx(Color.RED):
		_fail("and the part outside it is plain")
	panel.free()
