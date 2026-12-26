extends SceneTree

const GdhReached = preload("reached.gd")
const GdhRunner = preload("runner.gd")
const GdhSessionCheck = preload("session_check.gd")
const GdhShutdownWalk = preload("shutdown_walk.gd")
const GdhTreeAsk = preload("tree_ask.gd")
const LISTED: String = "--suites-in"
const SKIPPING: String = "--skipping-in"
const ROWS: String = "--rows-in"
const REPORTS_OFF: Dictionary[String, String] = {
	"--html-report-off": "res://addons/gdUnit4/src/core/hooks/GdUnitHtmlReporterTestSessionHook.gd",
	"--junit-report-off": "res://addons/gdUnit4/src/core/hooks/GdUnitXMLReporterTestSessionHook.gd",
}
const EXPECTED_OUT: String = "--expected-out"
const EXPECTED: Dictionary[String, String] = {
	"errors": "GDHARNESS_EXPECTED_ERRORS",
	"warnings": "GDHARNESS_EXPECTED_WARNINGS",
}
const TOGETHER: String = "--compile-together"
const REACHED_OUT: String = "--reached-out"
const COMPILE_ONLY: String = "--compile-only"
const COMPILE_FIRST: String = "--compile-first"
const COMPILED: String = "gdharness compiled every script together"
const GDUNIT: String = "--gdh-gdunit"
const FRAME_SLEEP_USEC: int = 1000
const WINDOWS_FRAME_SLEEP_USEC: int = 6000
const SHARES_IN: String = "--shares-in"
const SHARE_ENDED: String = "gdharness share ended"
const ENGINE_FIGURES: String = (
	"gdharness engine figures: share %d objects %d nodes %d resources %d static_bytes %d"
)
const NO_MORE_SHARES: String = "stop"
const SHARE_POLL_SECONDS: float = 0.02
const SHARE_READ_RETRY_SECONDS: float = 2.0

var _runner: GdhRunner = null
var _asking: GdhTreeAsk = null
var _shares_in: String = ""
var _shares_ended: int = 0


func _init() -> void:
	var into: String = argument_after(OS.get_cmdline_user_args(), REACHED_OUT)
	if not into.is_empty():
		GdhReached.start(into)


func _initialize() -> void:
	var given: PackedStringArray = OS.get_cmdline_user_args()
	if given.has(COMPILE_ONLY):
		compile_only(given)
		return
	var began: int = Time.get_ticks_usec()
	if GdhReached.current != null:
		GdhReached.current.autoloaded()
	var checked: GDScript = null
	var compiled_first: int = 0
	if given.has(COMPILE_FIRST):
		var compiling: int = Time.get_ticks_usec()
		checked = compiled_together(listed(given, COMPILE_FIRST), held_classes())
		compiled_first = Time.get_ticks_usec() - compiling
		print(COMPILED)
	_runner = started(given)
	_runner.compiled_usec += compiled_first
	if checked != null:
		_runner.walk_scripts.append(checked)
	_runner.autoloads_usec = began
	_runner.own_path = get_script().resource_path
	_shares_in = argument_after(given, SHARES_IN)
	if not _shares_in.is_empty():
		_runner.on_share_end = share_ended
	if GdhTreeAsk.wanted(given):
		_asking = GdhTreeAsk.new()
		var refused: String = _asking.start()
		if refused.is_empty():
			var _connected: int = process_frame.connect(_add_once_answered)
			return
		print("%s: %s" % [GdhTreeAsk.UNASKED, refused])
	_runner.child_usec = Time.get_ticks_usec()
	root.add_child(_runner)


func _add_once_answered() -> void:
	if not _asking.over():
		return
	process_frame.disconnect(_add_once_answered)
	print(_asking.outcome())
	_runner.child_usec = Time.get_ticks_usec()
	root.add_child(_runner)


func share_ended(code: int) -> void:
	GdhReached.stop()
	print(ENGINE_FIGURES % [
		_shares_ended,
		int(Performance.get_monitor(Performance.OBJECT_COUNT)),
		int(Performance.get_monitor(Performance.OBJECT_NODE_COUNT)),
		int(Performance.get_monitor(Performance.OBJECT_RESOURCE_COUNT)),
		int(Performance.get_monitor(Performance.MEMORY_STATIC)),
	])
	print("%s %d exit %d" % [SHARE_ENDED, _shares_ended, code])
	_shares_ended += 1
	var next_file: String = _shares_in.path_join("next-%d.txt" % _shares_ended)
	while not FileAccess.file_exists(next_file):
		await create_timer(SHARE_POLL_SECONDS).timeout
	var wanted: String = FileAccess.get_file_as_string(next_file)
	var unread: Error = FileAccess.get_open_error()
	var retried: float = 0.0
	while wanted.is_empty() and retried < SHARE_READ_RETRY_SECONDS:
		await create_timer(SHARE_POLL_SECONDS).timeout
		retried += SHARE_POLL_SECONDS
		wanted = FileAccess.get_file_as_string(next_file)
		unread = FileAccess.get_open_error()
	if wanted.is_empty():
		push_error(
			(
				"gdharness test could not read the next share from %s after trying for %s s: %s"
				% [next_file, SHARE_READ_RETRY_SECONDS, error_string(unread)]
			)
		)
	else:
		var _removed: Error = DirAccess.remove_absolute(next_file)
	if wanted == NO_MORE_SHARES or wanted.is_empty():
		_runner.exits_the_engine = true
		quit(code)
		return
	var args: PackedStringArray = wanted.split("\n", false)
	var walk: Array[GDScript] = _runner.walk_scripts
	_runner.queue_free()
	await process_frame
	await process_frame
	var into: String = argument_after(args, REACHED_OUT)
	if not into.is_empty():
		GdhReached.start(into)
	if GdhReached.current != null:
		GdhReached.current.autoloaded()
	_runner = started(args, walk)
	_runner.own_path = get_script().resource_path
	_runner.reused = true
	_runner.on_share_end = share_ended
	root.add_child(_runner)


func _finalize() -> void:
	GdhReached.stop()
	if OS.is_stdout_verbose():
		print("Orphan nodes left as the run ends:")
		Window.print_orphan_nodes()


func compile_only(given: PackedStringArray) -> void:
	var oldest: Array[GDScript] = []
	if GdhShutdownWalk.guarded():
		oldest = GdhShutdownWalk.marker(GdhShutdownWalk.WALK_ENDED)
	var together: GDScript = compiled_together(listed(given, LISTED), held_classes())
	print(COMPILED)
	if GdhShutdownWalk.guarded():
		var also: Array[GDScript] = oldest.duplicate()
		also.append_array(GdhShutdownWalk.marker(GdhShutdownWalk.WALK_BEGAN))
		also.append(together)
		var own_path: String = get_script().resource_path
		var own: GDScript = ResourceLoader.get_cached_ref(own_path) as GDScript
		if own != null:
			also.append(own)
		GdhShutdownWalk.hold(also)
	quit()


static func frame_sleep_usec(os_name: String, max_fps: int) -> int:
	if os_name == "Windows" and max_fps <= 0:
		return WINDOWS_FRAME_SLEEP_USEC
	return FRAME_SLEEP_USEC


static func started(
	given: PackedStringArray, walk: Array[GDScript] = []
) -> GdhRunner:
	var oldest: Array[GDScript] = walk
	if oldest.is_empty() and GdhShutdownWalk.guarded():
		oldest = GdhShutdownWalk.marker(GdhShutdownWalk.WALK_ENDED)
	OS.low_processor_usage_mode_sleep_usec = frame_sleep_usec(OS.get_name(), Engine.max_fps)
	var at: int = given.find(GDUNIT)
	var asked: PackedStringArray = given if at < 0 else given.slice(0, at)
	var unread: PackedStringArray = []
	for flag: String in REPORTS_OFF:
		if asked.has(flag):
			var _unread: bool = unread.append(REPORTS_OFF[flag])
	var hooking: int = Time.get_ticks_usec()
	var hooks: GdUnitTestSessionHookService = GdUnitTestSessionHookService.instance()
	var hooks_usec: int = Time.get_ticks_usec() - hooking
	var off: PackedStringArray = unread_off(hooks, unread)
	for path: String in unread:
		if not off.has(path):
			push_error(
				(
					(
						"gdharness test: gdUnit4 %s registers no session hook %s, so the report it "
						+ "writes is not turned off. Report it to gdharness with the version."
					)
					% [GdUnit4Version.current(), path]
				)
			)
	var suites: PackedStringArray = listed(asked, LISTED)
	var runner: GdhRunner = GdhRunner.new()
	runner.hooks_usec = hooks_usec
	runner.walk_scripts = oldest
	if at >= 0:
		runner.given = given.slice(at + 1)
	if asked.has(TOGETHER):
		var compiling: int = Time.get_ticks_usec()
		runner.together = compiled_together(scripts_in(suites), [])
		runner.compiled_usec = Time.get_ticks_usec() - compiling
	var expected_out: String = argument_after(asked, EXPECTED_OUT)
	if not expected_out.is_empty():
		write_expected(expected_out, suites)
	runner.add_test_suites(suites)
	for entry: String in listed(asked, SKIPPING):
		if is_one_row(entry):
			runner.left_out_rows[entry] = true
		elif is_one_case(entry):
			runner.left_out[entry] = true
		else:
			runner.skip_test_suite(entry)
	runner.row_shares = row_shares_of(listed(asked, ROWS))
	hooks.enigne_hooks.append(GdhSessionCheck.new(runner))
	return runner


static func unread_off(
	hooks: GdUnitTestSessionHookService, unread: PackedStringArray
) -> PackedStringArray:
	var off: PackedStringArray = []
	for hook: GdUnitTestSessionHook in hooks.enigne_hooks:
		var path: String = hook.get_script().resource_path
		if unread.has(path):
			hook.set_meta("enabled", false)
			var _added: bool = off.append(path)
	return off


static func compiled_together(suites: PackedStringArray, classes: PackedStringArray) -> GDScript:
	var lines: PackedStringArray = ["extends RefCounted"]
	var at: int = 0
	for named: String in classes:
		var _held: bool = lines.append("var held_%d: Variant = %s" % [at, named])
		at += 1
	at = 0
	for path: String in suites:
		if not path.ends_with(".gd"):
			continue
		var _suite: bool = lines.append('var suite_%d: Variant = preload("%s")' % [at, path])
		at += 1
	var together: GDScript = GDScript.new()
	together.source_code = "\n".join(lines) + "\n"
	var _compiled: Error = together.reload()
	return together


static func held_classes(
	classes: Array[Dictionary] = ProjectSettings.get_global_class_list()
) -> PackedStringArray:
	var held: PackedStringArray = []
	for known: Dictionary in classes:
		var path: String = known["path"]
		var own: bool = not path.begins_with("res://addons/") and not path.ends_with("_test.gd")
		if own and known["language"] == &"GDScript":
			var _own: bool = held.append(str(known["class"]))
	var _suite: bool = held.append("GdUnitTestSuite")
	return held


static func listed(args: PackedStringArray, flag: String) -> PackedStringArray:
	var path: String = argument_after(args, flag)
	if path.is_empty():
		return PackedStringArray()
	var named: PackedStringArray = []
	for line: String in FileAccess.get_file_as_string(path).split("\n", false):
		if not line.strip_edges().is_empty():
			var _named: bool = named.append(line.strip_edges())
	return named


static func is_one_row(entry: String) -> bool:
	var at: int = entry.rfind(":")
	var row: String = entry.substr(at + 1)
	return (
		at > 0
		and row.is_valid_int()
		and not row.begins_with("-")
		and is_one_case(entry.substr(0, at))
	)


static func is_one_case(entry: String) -> bool:
	var at: int = entry.rfind(":")
	return (
		entry.begins_with("res://")
		and at > "res://".length()
		and entry.substr(0, at).ends_with(".gd")
		and entry.substr(at + 1).is_valid_ascii_identifier()
	)


static func row_shares_of(lines: PackedStringArray) -> Dictionary[String, GdhRunner.GdhRowShare]:
	var shares: Dictionary[String, GdhRunner.GdhRowShare] = {}
	for line: String in lines:
		var parts: PackedStringArray = line.split("\t")
		if parts.size() < 2:
			continue
		var share: GdhRunner.GdhRowShare = GdhRunner.GdhRowShare.new()
		share.only = parts[1] == "only"
		for row: String in parts.slice(2):
			if row.is_valid_int():
				var _added: bool = share.rows.append(row.to_int())
		shares[parts[0]] = share
	return shares


static func argument_after(args: PackedStringArray, flag: String) -> String:
	var at: int = args.find(flag)
	if at < 0 or at + 1 >= args.size():
		return ""
	return args[at + 1]


static func expected_by_suite(suites: PackedStringArray, constant: String) -> Dictionary:
	var expected: Dictionary = {}
	for path: String in scripts_in(suites):
		if (
			not FileAccess.file_exists(path)
			or not FileAccess.get_file_as_string(path).contains(constant)
		):
			continue
		var suite: Script = load(path)
		var declared: Variant = suite.get_script_constant_map().get(constant)
		if declared is Dictionary:
			expected[path] = declared
	return expected


static func scripts_in(paths: PackedStringArray) -> PackedStringArray:
	var found: PackedStringArray = []
	var pending: PackedStringArray = []
	for path: String in paths:
		if path.ends_with(".gd"):
			var _script: bool = found.append(path)
		elif DirAccess.dir_exists_absolute(path):
			var _directory: bool = pending.append(path.trim_suffix("/"))
	while not pending.is_empty():
		var directory: String = pending[pending.size() - 1]
		pending.remove_at(pending.size() - 1)
		# Another engine can remove a folder mid-walk. get_files_at prints an engine error for it,
		# which a gate counts, and DirAccess.open answers null quietly.
		var at: DirAccess = DirAccess.open(directory)
		if at == null:
			continue
		for file: String in at.get_files():
			if file.ends_with(".gd"):
				var _file: bool = found.append("%s/%s" % [directory, file])
		for inner: String in at.get_directories():
			var _inner: bool = pending.append("%s/%s" % [directory, inner])
	return found


static func write_expected(path: String, suites: PackedStringArray) -> void:
	var file: FileAccess = FileAccess.open(path, FileAccess.WRITE)
	if file == null:
		push_error(
			"Could not write the expected errors to %s: %s" % [path, FileAccess.get_open_error()]
		)
		return
	var expected: Dictionary = {}
	for kind: String in EXPECTED:
		expected[kind] = expected_by_suite(suites, EXPECTED[kind])
	var _stored: bool = file.store_string(JSON.stringify(expected))
	file.close()
