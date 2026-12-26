extends GdUnitTestCIRunner

const GdhIndexedSession = preload("indexed_session.gd")
const GdhReached = preload("reached.gd")
const GdhShutdownWalk = preload("shutdown_walk.gd")
const LEFT_OUT: String = "gdharness left out"
const IGNORED_ROW: String = "gdharness ignored"
const ORPHANS_LEFT: String = "gdharness orphans:"
const ORPHANS_NAMED: int = 8
const TIMING: String = "gdharness timing:"
const TOOL: String = "GdUnitCmdTool.gd"
const KEPT_PART: String = "gdharness kept part"
const PART_EVERY_MS: int = 2000
const REUSED: String = "gdharness timing: reused engine, compiled together"
const FOUND_NOTHING: String = "gdharness reused engine found no cases in"

var own_path: String = ""
var given: PackedStringArray = []
var together: GDScript = null
var row_shares: Dictionary[String, GdhRowShare] = {}
var left_out: Dictionary[String, bool] = {}
var left_out_rows: Dictionary[String, bool] = {}
var cases_ended: int = 0
var walk_scripts: Array[GDScript] = []
var orphans_at_case: Dictionary[int, bool] = {}
var orphans_at_suite: Dictionary[int, bool] = {}
var orphans_named: Dictionary[int, bool] = {}
var orphans_from_before: Dictionary[int, bool] = {}
var case_began: bool = false
var suite_running: String = ""
var part_due: bool = false
var part_ms: int = 0
var minimise_pending: bool = true
var compiled_usec: int = 0
var hooks_usec: int = 0
var autoloads_usec: int = 0
var found_usec: int = 0
var child_usec: int = 0
var set_up_began_usec: int = 0
var set_up_ended_usec: int = 0
var suite_load_began: int = 0
var suite_began: int = 0
var on_share_end: Callable = Callable()
var reused: bool = false
var exits_the_engine: bool = false


func _notification(what: int) -> void:
	if what != NOTIFICATION_EXIT_TREE or not GdhShutdownWalk.guarded():
		return
	if on_share_end.is_valid() and not exits_the_engine:
		return
	var also: Array[GDScript] = walk_scripts.duplicate()
	also.append_array(GdhShutdownWalk.marker(GdhShutdownWalk.WALK_BEGAN))
	if together != null:
		also.append(together)
	var own: GDScript = ResourceLoader.get_cached_ref(own_path) as GDScript
	if own != null:
		also.append(own)
	GdhShutdownWalk.hold(also)


func _ready() -> void:
	super._ready()
	if _executor != null:
		var suite_stage: GdUnitTestSuiteExecutionStage = _executor._executeStage
		suite_stage._stage_test = GdhFreshFrame.new(suite_stage._stage_test)


func quit(code: int) -> void:
	if not on_share_end.is_valid():
		await super(code)
		return
	set_process(false)
	await GdUnitMemoryObserver.gc_on_guarded_instances()
	if not _is_editor_debug_run:
		GdUnitTools.dispose_all()
		await get_tree().process_frame
	await get_tree().process_frame
	await get_tree().physics_frame
	on_share_end.call_deferred(code)


func get_cmdline_args() -> PackedStringArray:
	if not given.is_empty():
		var options: PackedStringArray = [TOOL]
		options.append_array(given)
		return options
	return options_of(OS.get_cmdline_args(), own_path)


func init_runner() -> void:
	set_up_began_usec = Time.get_ticks_usec()
	await super()
	set_up_ended_usec = Time.get_ticks_usec()


func discover_tests() -> Array[GdUnitTestCase]:
	var finding: int = Time.get_ticks_usec()
	var added: Signal = GdUnitSignals.instance().gdunit_test_discover_added
	_test_cases = _runner_config.test_cases()
	var scanner: GdUnitTestSuiteScanner = GdUnitTestSuiteScanner.new()
	var found_in: Dictionary[String, int] = {}
	for path: String in _included_tests:
		var scripts: Array[Script] = scanner.scan(path)
		found_in[path] = scripts.size()
		for script: Script in scripts:
			var suite: String = script.resource_path
			var found: Callable = func(test: GdUnitTestCase) -> void:
				filed_under(test, suite)
				if not is_skipped(test):
					_test_cases.append(test)
					added.emit(test)
			GdUnitTestDiscoverer.discover_tests(script, found)
	if reused and _test_cases.is_empty():
		for path: String in _included_tests:
			print(
				(
					"%s %s: file there %s, suites found %d"
					% [FOUND_NOTHING, path, FileAccess.file_exists(path), found_in[path]]
				)
			)
	found_usec = Time.get_ticks_usec() - finding
	return _test_cases


static func filed_under(test: GdUnitTestCase, suite: String) -> void:
	if test.suite_resource_path == suite and test.source_file == suite:
		return
	test.suite_resource_path = suite
	test.source_file = suite
	test.suite_name = suite.get_file().get_basename()
	test._build_fully_qualified_name(suite)


func is_skipped(test: GdUnitTestCase) -> bool:
	if left_out.has("%s:%s" % [test.suite_resource_path, test.test_name]) or super(test):
		return true
	var row: String = (
		"%s:%s:%d" % [test.suite_resource_path, test.test_name, test.attribute_index]
	)
	if test.attribute_index >= 0 and left_out_rows.has(row):
		print(
			(
				"%s %s > %s:%d"
				% [IGNORED_ROW, test.suite_resource_path, test.test_name, test.attribute_index]
			)
		)
		return true
	var share: GdhRowShare = row_shares.get(
		"%s:%s" % [test.suite_resource_path, test.test_name], null
	)
	if share == null or not share.leaves_out(test.attribute_index):
		return false
	print(
		(
			"%s %s > %s:%d"
			% [LEFT_OUT, test.suite_resource_path, test.test_name, test.attribute_index]
		)
	)
	return true


func runner_made_usec() -> int:
	return child_usec - autoloads_usec - compiled_usec - hooks_usec


func _on_gdunit_event(event: GdUnitEvent) -> void:
	var now: int = Time.get_ticks_usec()
	match event.type():
		GdUnitEvent.SESSION_START:
			suite_load_began = now
			if reused:
				print("%s %d ms" % [REUSED, milliseconds(compiled_usec)])
			else:
				print(
					(
						(
							"%s started %d ms, compiled together %d ms, autoloads up %d ms, "
							+ "tests found %d ms, session hooks %d ms, runner made %d ms, "
							+ "first frame %d ms, runner set up %d ms, session began %d ms"
						)
						% [
							TIMING,
							milliseconds(now),
							milliseconds(compiled_usec),
							milliseconds(autoloads_usec),
							milliseconds(found_usec),
							milliseconds(hooks_usec),
							milliseconds(runner_made_usec()),
							milliseconds(set_up_began_usec - child_usec),
							milliseconds(set_up_ended_usec - set_up_began_usec - found_usec),
							milliseconds(now - set_up_ended_usec),
						]
					)
				)
			if not GdhIndexedSession.indexes_itself(_test_session):
				_test_session = GdhIndexedSession.of(_test_session)
			var tree: SceneTree = get_tree()
			if not tree.process_frame.is_connected(drawn_window):
				var _watched: int = tree.process_frame.connect(drawn_window)
			if not tree.process_frame.is_connected(keep_part):
				var _parted: int = tree.process_frame.connect(keep_part)
		GdUnitEvent.TESTSUITE_BEFORE:
			suite_began = now
			drawn_window()
			if GdhReached.current != null:
				GdhReached.current.began(event.resource_path())
			suite_running = event.resource_path()
			part_due = false
			part_ms = Time.get_ticks_msec()
			orphans_at_suite = orphan_ids()
			orphans_named.clear()
			orphans_from_before.clear()
			case_began = false
		GdUnitEvent.TESTCASE_BEFORE:
			orphans_at_case = orphan_ids()
			if not case_began:
				case_began = true
				say_set_up(now)
				for id: int in new_orphans(orphans_at_suite):
					orphans_from_before[id] = true
		GdUnitEvent.TESTCASE_AFTER:
			cases_ended += 1
			part_due = true
	super(event)
	if event.type() == GdUnitEvent.TESTSUITE_AFTER:
		part_due = false
		suite_load_began = Time.get_ticks_usec()
		minimise_pending = true
		if GdhReached.current != null:
			GdhReached.current.ended(event.resource_path())
	if event.orphan_nodes() == 0:
		return
	if event.type() == GdUnitEvent.TESTCASE_AFTER:
		say_left(event.test_name(), new_orphans(orphans_at_case))
	elif event.type() == GdUnitEvent.TESTSUITE_AFTER:
		var left: Array[int] = new_orphans(orphans_at_suite)
		if not case_began:
			say_left("before or after", left)
			return
		say_left(
			"before", left.filter(func(id: int) -> bool: return orphans_from_before.has(id))
		)
		say_left(
			"after", left.filter(func(id: int) -> bool: return not orphans_from_before.has(id))
		)


func keep_part() -> void:
	var now: int = Time.get_ticks_msec()
	if not part_due or GdhReached.current == null or now - part_ms < PART_EVERY_MS:
		return
	GdhReached.current.part(suite_running)
	print("%s %s" % [KEPT_PART, suite_running])
	part_due = false
	part_ms = now


func drawn_window() -> void:
	if not minimise_pending or DisplayServer.get_name() == "headless":
		return
	if Engine.is_embedded_in_editor():
		return
	var mode: DisplayServer.WindowMode = DisplayServer.window_get_mode()
	if mode == DisplayServer.WINDOW_MODE_MAXIMIZED and not DisplayServer.window_can_draw():
		# On macOS a window filling the usable screen reads as maximised, so a mode change
		# unzooms it and a minimised one stayed so. A point off the screen reads as what it is.
		var at: Vector2i = DisplayServer.window_get_position()
		DisplayServer.window_set_position(
			at + Vector2i(ceili(DisplayServer.screen_get_max_scale()), 0)
		)
		mode = DisplayServer.window_get_mode()
		if mode == DisplayServer.WINDOW_MODE_MINIMIZED:
			DisplayServer.window_set_mode(DisplayServer.WINDOW_MODE_WINDOWED)
			minimise_pending = false
		DisplayServer.window_set_position(at)
		return
	if mode == DisplayServer.WINDOW_MODE_MINIMIZED:
		DisplayServer.window_set_mode(DisplayServer.WINDOW_MODE_WINDOWED)
		minimise_pending = false


func say_set_up(first_case: int) -> void:
	print(
		(
			"%s %s loaded %d ms, before %d ms"
			% [
				TIMING,
				suite_running,
				milliseconds(suite_began - suite_load_began),
				milliseconds(first_case - suite_began),
			]
		)
	)


static func milliseconds(usec: int) -> int:
	return roundi(usec / 1000.0)


func new_orphans(before: Dictionary[int, bool]) -> Array[int]:
	var found: Array[int] = []
	for id: int in orphan_ids():
		if not before.has(id) and not orphans_named.has(id):
			found.append(id)
	found.sort()
	return found


func say_left(during: String, ids: Array[int]) -> void:
	if ids.is_empty():
		return
	var named: PackedStringArray = []
	for id: int in ids:
		orphans_named[id] = true
		if named.size() < ORPHANS_NAMED:
			var _named: bool = named.append(described(instance_from_id(id) as Node))
	var more: String = (
		"" if ids.size() <= named.size() else ", and %d more" % (ids.size() - named.size())
	)
	print(
		(
			"%s %s > %s left %d: %s%s"
			% [ORPHANS_LEFT, suite_running, during, ids.size(), ", ".join(named), more]
		)
	)


static func orphan_ids() -> Dictionary[int, bool]:
	var ids: Dictionary[int, bool] = {}
	for id: int in Node.get_orphan_node_ids():
		var node: Node = instance_from_id(id) as Node
		if node != null and not node.is_queued_for_deletion():
			ids[id] = true
	return ids


static func described(node: Node) -> String:
	var said: String = node.get_class()
	if not node.name.is_empty():
		said += ' "%s"' % node.name
	var attached: Variant = node.get_script()
	if attached is Script:
		var script: Script = attached
		if not script.resource_path.is_empty():
			said += " of " + script.resource_path
	return said


static func options_of(args: PackedStringArray, own: String) -> PackedStringArray:
	var wanted: String = spelt(own)
	var at: int = -1
	for index: int in args.size():
		if spelt(args[index]) == wanted:
			at = index
			break
	if at < 0:
		return args
	var options: PackedStringArray = [TOOL]
	options.append_array(args.slice(at + 1))
	return options


static func spelt(path: String) -> String:
	var forward: String = path.replace("\\", "/")
	return forward.to_lower() if OS.get_name() == "Windows" else forward


class GdhFreshFrame:
	extends IGdUnitExecutionStage

	var _case_stage: IGdUnitExecutionStage

	func _init(case_stage: IGdUnitExecutionStage) -> void:
		_case_stage = case_stage

	func _execute(context: GdUnitExecutionContext) -> void:
		await (Engine.get_main_loop() as SceneTree).process_frame
		await _case_stage.execute(context)

	func set_debug_mode(debug_mode: bool) -> void:
		super.set_debug_mode(debug_mode)
		_case_stage.set_debug_mode(debug_mode)


class GdhRowShare:
	extends RefCounted

	var only: bool = true
	var rows: PackedInt32Array = []

	func leaves_out(row: int) -> bool:
		return rows.has(row) != only
