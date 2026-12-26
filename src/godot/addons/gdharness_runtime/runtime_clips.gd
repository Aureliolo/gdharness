extends "runtime_capture.gd"

const GdhCapture = preload("runtime_capture.gd")
const GdhRecordings = preload("runtime_recordings.gd")
const MOST_CLIP_SECONDS: float = 6.0
const DEFAULT_FPS: int = 8
const MOST_FPS: int = 16
const LEAST_SHEET_WIDTH: int = 200

var _clip: GdhClip
var _next_clip: int = 1


func capture_clip(params: Dictionary) -> Dictionary:
	var on_next_call: bool = GdhRead.as_bool(params.get("onNextCall", false))
	if not on_next_call and str(params.get("output_path", "")).is_empty():
		return _refused("output_path required")
	if _recording():
		return _still_recording()
	var undrawn: Dictionary = _undrawn()
	if not undrawn.is_empty():
		return undrawn
	var asked: Variant = clip_asked(params)
	if asked is Dictionary:
		return asked
	var clip: GdhClip = asked
	while Engine.get_frames_drawn() == 0:
		await _host.get_tree().process_frame
	if _recording():
		return _still_recording()
	var watching: Error = RenderingServer.frame_pre_draw.connect(clip.remember) as Error
	if watching != OK:
		return _refused("Could not watch the game's frames being drawn: %d" % watching)
	var replaced: GdhClip = _clip
	if replaced != null and not replaced.begun:
		RenderingServer.frame_pre_draw.disconnect(replaced.remember)
	clip.id = _next_clip
	_next_clip += 1
	_clip = clip
	if not on_next_call:
		_begin(clip)
		return await collect_clip({ "clip": clip.id, "output_path": params["output_path"] })
	var answer: Dictionary = {
		"type": "clip_waiting",
		"clip": clip.id,
		"starts_with": "the next runtime_input or runtime_invoke set or call",
	}
	if replaced != null:
		answer["replaced"] = replaced.id
	return answer


func _recording() -> bool:
	return _clip != null and _clip.begun and not _clip.done


func _begin(clip: GdhClip) -> void:
	clip.begin(Time.get_ticks_msec())
	clip.remember()
	_take(clip)
	_record.call_deferred(clip)


func _still_recording() -> Dictionary:
	return _refused(
		(
			"Clip %d is still recording. Collect it with runtime_capture collect, then ask again"
			% _clip.id
		)
	)


func clip_asked(params: Dictionary) -> Variant:
	var seconds: float = GdhRead.as_float(params.get("seconds", 0.0))
	var fps: int = GdhRead.as_int(params.get("fps", DEFAULT_FPS), DEFAULT_FPS)
	var width: int = GdhRead.as_int(params.get("width", 0))
	if seconds <= 0.0 or seconds > MOST_CLIP_SECONDS:
		return _refused("A clip takes more than 0 and up to %d seconds" % int(MOST_CLIP_SECONDS))
	if fps < 1 or fps > MOST_FPS:
		return _refused("fps is from 1 to %d, and %d was asked for" % [MOST_FPS, fps])
	if width != 0 and width < LEAST_SHEET_WIDTH:
		return _refused("A clip's sheets are at least %d pixels wide" % LEAST_SHEET_WIDTH)
	var asked: Dictionary = _cut_asked(params, true)
	if asked.has("message"):
		return asked
	var clip: GdhClip = GdhClip.new(fps, maxi(1, roundi(seconds * fps)))
	var window: Vector2i = _host.get_tree().root.size
	if asked.has("node_path"):
		var node_path: String = asked["node_path"]
		var node: Node = GdhValues.node_at(_host.get_tree().root, node_path)["node"]
		var placed: Variant = drawn_rect_of(node)
		if placed is String:
			return _refused(str(placed))
		var drawn: Rect2 = placed
		clip.follow(node, node_path, drawn)
	elif asked.has("region"):
		var region: Rect2 = asked["region"]
		if not Rect2(Vector2.ZERO, window).intersects(region):
			return _refused(
				"The region %s is outside the window, which is %dx%d pixels"
				% [region, window.x, window.y]
			)
		clip.region = region
	var shape: Vector2 = clip.region.size if clip.region.has_area() else Vector2(window)
	if asked.has("node_path") and not clip.region.has_area():
		return _refused("%s has no area to record" % asked["node_path"])
	clip.lay_out(shape, width)
	return clip


func collect_clip(params: Dictionary) -> Dictionary:
	var id: int = GdhRead.as_int(params.get("clip", 0))
	var clip: GdhClip = _clip
	if clip == null or clip.id != id:
		return _refused(
			(
				"No clip %d is held in this game: it was collected already, a later one replaced "
				+ "it, or the game started again since"
			)
			% id
		)
	if not clip.begun:
		return _refused(
			(
				"Clip %d has not started: it starts with the next runtime_input or "
				+ "runtime_invoke set or call. Send that first, then collect"
			)
			% id
		)
	while not clip.done:
		await _host.get_tree().process_frame
	return _saved_clip(clip, str(params.get("output_path", "")))


func saw_call(command: String, params: Dictionary) -> void:
	if _clip == null or _clip.done:
		return
	var noted: Dictionary = GdhRecordings.noted_call(command, params)
	if noted.is_empty():
		return
	if not _clip.begun:
		_begin(_clip)
	_clip.saw(noted)


func _take(clip: GdhClip) -> void:
	var tree: SceneTree = _host.get_tree()
	var image: Image = tree.root.get_texture().get_image()
	if image == null:
		clip.ended = "the window gave no picture"
		return
	_lay_native_windows(image)
	if tree.paused:
		clip.note("the tree was paused, so what does not process while paused stood still")
	clip.look(image, tree.root.size)


func _record(clip: GdhClip) -> void:
	var given: float = _host.get_process_delta_time()
	while not clip.done:
		await _host.get_tree().process_frame
		clip.advance(given, Time.get_ticks_msec())
		given = _host.get_process_delta_time()
		if not _undrawn().is_empty():
			clip.ended = "the window was minimised"
		elif clip.due():
			_take(clip)
		clip.settle(Time.get_ticks_msec())
	RenderingServer.frame_pre_draw.disconnect(clip.remember)


func _saved_clip(clip: GdhClip, output_path: String) -> Dictionary:
	if output_path.is_empty():
		return _refused("output_path required")
	if not DirAccess.dir_exists_absolute(output_path.get_base_dir()):
		return _refused(
			(
				"The folder to save the clip in, %s, is gone: the server that asked for it stopped "
				+ "waiting"
			)
			% output_path.get_base_dir()
		)
	var sheets: Array[Dictionary] = []
	for sheet: Image in clip.sheets():
		var path: String = "%s-%d.png" % [output_path.get_basename(), sheets.size() + 1]
		var saved: Dictionary = GdhPictures.saved(sheet, path)
		if saved.has("message"):
			return saved
		sheets.append(saved)
	if sheets.is_empty():
		return _refused("The clip holds no frame: %s" % clip.ended)
	if _clip == clip:
		_clip = null
	return {
		"type": "clip_sheets",
		"clip": clip.id,
		"sheets": sheets,
		"fps": clip.fps,
		"times": clip.times,
		"calls": clip.calls,
		"notes": clip.notes(),
	}


class GdhClip:
	extends RefCounted

	const SHEET_SIDE: int = 1600
	const PER_ROW: int = 4
	const PER_SHEET: int = 16
	const GAP: int = 4
	const STILL_MSEC: int = 3000
	const MOST_MSEC: int = 30000
	const MOST_CALLS: int = 200
	const EARLY: float = 0.001
	const AROUND_A_NODE: float = 0.25
	const GROUND: Color = Color(0.08, 0.08, 0.08)
	const PLAIN: Color = Color(0.35, 0.35, 0.35)
	const GLYPHS: Dictionary[String, String] = {
		"0": "111101101101111",
		"1": "010110010010111",
		"2": "111001111100111",
		"3": "111001111001111",
		"4": "101101111001001",
		"5": "111100111001111",
		"6": "111100111101111",
		"7": "111001001001001",
		"8": "111101111101111",
		"9": "111101111001111",
		".": "000000000000010",
	}

	var id: int = 0
	var fps: int
	var count: int
	var region: Rect2
	var placed_at: Rect2
	var frame: Vector2i
	var game_time: float = 0.0
	var times: Array[float] = []
	var calls: Array[Dictionary] = []
	var ended: String = ""
	var begun: bool = false
	var done: bool = false
	var _calls_dropped: int = 0
	var _cells: Array[Image] = []
	var _noted: Dictionary[String, Array] = {}
	var _next_slot: int = 0
	var _started_msec: int = 0
	var _advanced_msec: int = 0
	var _cell_width: int = 0
	var _dot: int = 1
	var _target: WeakRef
	var _path: String = "the region"
	var _gone: String = ""

	func _init(rate: int, frames: int) -> void:
		fps = rate
		count = frames

	func follow(node: Node, node_path: String, placed: Rect2) -> void:
		_target = weakref(node)
		_path = node_path
		placed_at = placed
		region = placed.grow(maxf(placed.size.x, placed.size.y) * AROUND_A_NODE)
		if not placed.has_area():
			region = placed

	func begin(now_msec: int) -> void:
		begun = true
		_started_msec = now_msec
		_advanced_msec = now_msec

	func lay_out(shape: Vector2, width: int) -> void:
		var across: float = width if width > 0 else SHEET_SIDE
		var room: float = (across - (PER_ROW + 1) * GAP) / PER_ROW
		_dot = clampi(roundi(room / 100.0), 1, 4)
		var factor: float = room / shape.x
		if width <= 0:
			factor = minf(factor, (room - _band()) / shape.y)
		frame = Vector2i(maxi(1, floori(shape.x * factor)), maxi(1, floori(shape.y * factor)))
		_cell_width = maxi(frame.x, 20 * _dot)

	func remember() -> void:
		if _target == null:
			return
		var held: Object = _target.get_ref()
		var node: Node = held as Node
		_gone = ""
		if node == null:
			_gone = "%s was freed" % _path
		elif not node.is_inside_tree():
			_gone = "%s had left the tree" % _path
		elif not GdhQueries.shown(node):
			_gone = "%s was hidden" % _path
		else:
			var placed: Variant = GdhCapture.drawn_rect_of(node)
			if placed is Rect2:
				placed_at = placed
				region.position = placed_at.get_center() - region.size * 0.5
			else:
				_gone = "%s was drawn by no current camera" % _path

	func advance(given: float, now_msec: int) -> void:
		game_time += given
		if given > 0.0:
			_advanced_msec = now_msec

	func due() -> bool:
		return _next_slot < count and game_time >= float(_next_slot) / fps - EARLY

	func look(image: Image, window: Vector2i) -> void:
		var cell: Image = Image.create(frame.x, frame.y, false, Image.FORMAT_RGB8)
		cell.fill(PLAIN)
		var screen: Rect2 = Rect2(Vector2.ZERO, window)
		var whole: Rect2 = region if region.has_area() else screen
		var rect: Rect2i = GdhCapture.widened(whole, window, image.get_size())
		var seen: Rect2i = rect.intersection(Rect2i(Vector2i.ZERO, image.get_size()))
		if not _gone.is_empty():
			note(_gone)
		elif not seen.has_area() or (_target != null and not screen.intersects(placed_at)):
			note("%s was outside the window" % _path)
		else:
			_lay(cell, image, rect, seen)
		_cells.append(cell)
		times.append(snappedf(game_time, 0.01))
		_next_slot = maxi(_next_slot + 1, floori((game_time + EARLY) * fps) + 1)

	func note(reason: String) -> void:
		var at: Array = _noted.get_or_add(reason, [])
		at.append(_cells.size())

	func saw(noted: Dictionary) -> void:
		if calls.size() >= MOST_CALLS:
			_calls_dropped += 1
			return
		noted["at"] = snappedf(game_time, 0.01)
		calls.append(noted)

	func settle(now_msec: int) -> void:
		if ended.is_empty() and _next_slot < count:
			if now_msec - _advanced_msec >= STILL_MSEC:
				ended = (
					"the game's own time stood still for %d real seconds, as at Engine.time_scale 0"
					% floori(STILL_MSEC / 1000.0)
				)
			elif now_msec - _started_msec >= MOST_MSEC:
				ended = (
					"recording lasts at most %d real seconds, and the game's own time was slow"
					% floori(MOST_MSEC / 1000.0)
				)
		done = _next_slot >= count or not ended.is_empty()

	func notes() -> Array[String]:
		var said: Array[String] = []
		for reason: String in _noted:
			var cells: Array = _noted[reason]
			said.append("At %s: %s" % [_spans(cells), reason])
		var passed: int = mini(_next_slot, count)
		if _cells.size() < passed:
			said.append(
				(
					(
						"The game drew too few frames for %d a second: %d of %d were taken, each "
						+ "marked with its own time"
					)
					% [fps, _cells.size(), passed]
				)
			)
		if _calls_dropped > 0:
			said.append("%d more calls were sent than are listed" % _calls_dropped)
		if not ended.is_empty():
			said.append("Recording ended early at %.2f s: %s" % [game_time, ended])
		return said

	func sheets() -> Array[Image]:
		var made: Array[Image] = []
		var cell: Vector2i = Vector2i(_cell_width, _band() + frame.y)
		var step: Vector2i = cell + Vector2i(GAP, GAP)
		for index: int in _cells.size():
			var slot: int = index % PER_SHEET
			if slot == 0:
				var rows: int = ceili(mini(PER_SHEET, _cells.size() - index) / float(PER_ROW))
				var size: Vector2i = step * Vector2i(PER_ROW, rows) + Vector2i(GAP, GAP)
				var blank: Image = Image.create(size.x, size.y, false, Image.FORMAT_RGB8)
				blank.fill(GROUND)
				made.append(blank)
			var sheet: Image = made.back()
			var place: Vector2i = Vector2i(slot % PER_ROW, floori(slot / float(PER_ROW)))
			var at: Vector2i = place * step + Vector2i(GAP, GAP)
			var inset: Vector2i = Vector2i(floori((cell.x - frame.x) / 2.0), _band())
			sheet.blit_rect(_cells[index], Rect2i(Vector2i.ZERO, frame), at + inset)
			_write(sheet, "%.2f" % times[index], at + Vector2i(0, 2))
		return made

	func _band() -> int:
		return 5 * _dot + 4

	func _lay(cell: Image, image: Image, rect: Rect2i, seen: Rect2i) -> void:
		var factor: float = minf(float(frame.x) / rect.size.x, float(frame.y) / rect.size.y)
		var part: Image = image.get_region(seen)
		var across: int = maxi(1, roundi(seen.size.x * factor))
		var down: int = maxi(1, roundi(seen.size.y * factor))
		while part.get_width() >= across * 2 and part.get_height() >= down * 2:
			part.shrink_x2()
		part.resize(
			across,
			down,
			Image.INTERPOLATE_NEAREST if factor > 1.0 else Image.INTERPOLATE_BILINEAR
		)
		part.convert(Image.FORMAT_RGB8)
		var margin: Vector2 = (Vector2(frame) - Vector2(rect.size) * factor) * 0.5
		var at: Vector2 = margin + Vector2(seen.position - rect.position) * factor
		cell.blit_rect(part, Rect2i(Vector2i.ZERO, part.get_size()), Vector2i(at.round()))

	func _write(sheet: Image, text: String, at: Vector2i) -> void:
		for index: int in text.length():
			var glyph: String = GLYPHS.get(text[index], "")
			for bit: int in glyph.length():
				if glyph[bit] == "1":
					var dot: Vector2i = Vector2i(index * 4 + bit % 3, floori(bit / 3.0))
					sheet.fill_rect(Rect2i(at + dot * _dot, Vector2i(_dot, _dot)), Color.WHITE)

	func _spans(cells: Array) -> String:
		var spans: PackedStringArray = []
		var first: int = 0
		for place: int in cells.size():
			var here: int = cells[place]
			var next: int = cells[place + 1] if place + 1 < cells.size() else -1
			if next == here + 1:
				continue
			var from: int = cells[first]
			var began: float = times[mini(from, times.size() - 1)]
			var closed: float = times[mini(here, times.size() - 1)]
			var one: String = "%.2f s" % began
			var _kept: bool = spans.append(one if from == here else "%s to %.2f s" % [one, closed])
			first = place + 1
		return ", ".join(spans)
