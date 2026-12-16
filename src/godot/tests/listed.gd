extends SceneTree
## gdUnit4's command-line runner over the suites a file lists, in the file's order. One `-a` per
## suite outgrows the command line (Windows stops at 32767 characters), so suites come from the
## file after `--` with [constant LISTED] and skipped cases from [constant SKIPPING]'s.

const LISTED: String = "--suites-in"
const SKIPPING: String = "--skipping-in"
## The parameterised cases dealt by rows, one a line, tab-separated: `res://suite.gd:test_case`,
## then `only` and the rows this engine runs, or `besides` and the rows left to others. Apart from
## [constant SKIPPING], where gdUnit4 reads `suite:case:row` as the whole case.
const ROWS: String = "--rows-in"
## Printed before each row an engine leaves out, as `res://suite.gd > test_case:row` (-1 when not
## parameterised), since gdUnit4 prints nothing for a skipped case.
const LEFT_OUT: String = "gdharness left out"
## Printed before each row a [constant SKIPPING] entry leaves out, so the caller can tell an entry
## naming a row that does not exist.
const IGNORED_ROW: String = "gdharness ignored"
## Printed after a case or suite hook gdUnit4 says left orphan nodes, as `res://suite.gd >
## test_case left 2: Node "Sandbox" of res://sandbox.gd`, with `after` for suite hooks. gdUnit4
## names them only where a case calls collect_orphan_node_details().
const ORPHANS_LEFT: String = "gdharness orphans:"
const ORPHANS_NAMED: int = 8
## The flags turning off a report, with the gdUnit4 hook that writes it. project_test and
## gdharness test read the JUnit one for its skip reasons and turn off only the HTML one.
const REPORTS_OFF: Dictionary[String, String] = {
	"--html-report-off": "res://addons/gdUnit4/src/core/hooks/GdUnitHtmlReporterTestSessionHook.gd",
	"--junit-report-off": "res://addons/gdUnit4/src/core/hooks/GdUnitXMLReporterTestSessionHook.gd",
}
## The file to write what every suite declares it prints into, as JSON keyed by [constant
## EXPECTED].
const EXPECTED_OUT: String = "--expected-out"
## The constants a suite declares its intended engine errors and warnings in, case name to exact
## texts.
const EXPECTED: Dictionary[String, String] = {
	"errors": "GDHARNESS_EXPECTED_ERRORS",
	"warnings": "GDHARNESS_EXPECTED_WARNINGS",
}
## Compiles the engine's own suites together ([method compiled_together]) before gdUnit4 loads
## them, so they share one reading and no class of the game they do not reach.
const TOGETHER: String = "--compile-together"
const REACHED_OUT: String = "--reached-out"
## Compiles the suites together beside every class of the game, prints [constant COMPILED] and
## quits without running a suite, in an engine of its own. `gdharness test` asks for it to name
## every script that does not compile. project_test does not.
const COMPILE_ONLY: String = "--compile-only"
const COMPILED: String = "gdharness compiled every script together"
## Printed with what a run spends outside its cases: `gdharness timing: started 2310 ms, compiled
## together 450 ms` as the session opens, and `gdharness timing: res://a_test.gd loaded 120 ms,
## before 340 ms` as a suite's first case begins.
const TIMING: String = "gdharness timing:"
## A session hook declares `const GDH_ONLY_WITH` as the `res://` scripts it serves, and is loaded
## only once an engine's suites have compiled one of them. Read off the hook's source, since loading
## the hook compiles every class it names, which for a hook that only warms one is a closure the
## suites never touch. A hook declaring none loads always.
const ONLY_WITH: String = "GDH_ONLY_WITH"
## Asks for the accessibility tree before the first suite, for an engine started with
## `--accessibility always`.
const ASK_FOR_THE_TREE: String = "--ask-for-the-tree"
const TOOL: String = "GdUnitCmdTool.gd"
## Ends the runner's own arguments: everything after is gdUnit4's, for a run with no script path
## to find them after.
const GDUNIT: String = "--gdh-gdunit"
## How long a windowless engine sleeps after each frame. The engine's default low-processor pause
## is 6.8 ms, which a run awaiting frames spends thousands of times. Zero rounds a frame's delta
## to nothing, so a tween never moves.
const FRAME_SLEEP_USEC: int = 1000
## The same on Windows, where a delay of a few milliseconds or less spins the processor instead of
## sleeping: one engine used 73 to 97 percent of a core at 1000 and 2000, and far less at 6000.
const WINDOWS_FRAME_SLEEP_USEC: int = 6000
## What the engine's shutdown prints as it clears the newest script and the oldest, where
## [GdhShutdownWalk] guards. Mirrors the server's engine-leaks.ts, which reads the first without
## the second as a stopped walk.
const WALK_BEGAN: String = "gdharness: the engine's shutdown began clearing scripts"
const WALK_ENDED: String = "gdharness: the engine's shutdown cleared every script"
const WALK_HOLD: StringName = &"gdharness_scripts_held_past_the_shutdown_walk"
## The folder an engine taking more than one share looks in. After each share it prints [constant
## SHARE_ENDED] and waits for `next-<number>.txt`: the next share's arguments after `--`, one a
## line, or [constant NO_MORE_SHARES] to exit with the ended share's code.
const SHARES_IN: String = "--shares-in"
const SHARE_ENDED: String = "gdharness share ended"
## Printed before each share's end line, so process.log shows how the engine grows over its shares.
const ENGINE_FIGURES: String = (
	"gdharness engine figures: share %d objects %d nodes %d resources %d static_bytes %d"
)
const NO_MORE_SHARES: String = "stop"
const SHARE_POLL_SECONDS: float = 0.02
## How long to keep trying a next-share file that will not open: on Windows a scanner can hold a
## new file.
const SHARE_READ_RETRY_SECONDS: float = 2.0
const REUSED: String = "gdharness timing: reused engine, compiled together"
const FOUND_NOTHING: String = "gdharness reused engine found no cases in"

## The hooks left unloaded for now, with the scripts that bring each in and whether it is turned on.
## Static, since an engine taking shares keeps one hook service over every share.
static var held_back: Dictionary[String, PackedStringArray] = {}
static var held_back_on: Dictionary[String, bool] = {}
static var hooks_made: bool = false

var _runner: GdhRunner = null
var _asking: GdhTreeAsk = null
var _shares_in: String = ""
var _shares_ended: int = 0


## Here, not in [method _initialize]: Godot makes the `-s` script's instance before the autoloads
## load, so a load an autoload makes as it is made is recorded too.
func _init() -> void:
	var into: String = argument_after(OS.get_cmdline_user_args(), REACHED_OUT)
	if not into.is_empty():
		GdhReached.start(into)


func _initialize() -> void:
	var given: PackedStringArray = OS.get_cmdline_user_args()
	if given.has(COMPILE_ONLY):
		compile_only(given)
		return
	if GdhReached.current != null:
		GdhReached.current.autoloaded()
	_runner = started(given)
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
	root.add_child(_runner)


## Adds the runner once the tree has been asked for. The engine answers between frames, so it is
## checked per frame.
func _add_once_answered() -> void:
	if not _asking.over():
		return
	process_frame.disconnect(_add_once_answered)
	print(_asking.outcome())
	root.add_child(_runner)


## Called by the runner as its share ends, in an engine started with [constant SHARES_IN]. Waits
## for the next share and runs it with a new runner, or exits with the ended share's code.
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
	# An engine that cannot read the file cannot read the stop that follows either.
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


## As gdUnit4's own `GdUnitCmdTool.gd` ends. The runner is not queued for deletion, since the tree
## has freed it already and queueing a freed node writes into freed memory.
func _finalize() -> void:
	GdhReached.stop()
	if OS.is_stdout_verbose():
		print("Orphan nodes left as the run ends:")
		Window.print_orphan_nodes()


func compile_only(given: PackedStringArray) -> void:
	var oldest: Array[GDScript] = []
	if GdhShutdownWalk.guarded():
		oldest = GdhShutdownWalk.marker(WALK_ENDED)
	var together: GDScript = compiled_together(listed(given, LISTED), held_classes())
	print(COMPILED)
	if GdhShutdownWalk.guarded():
		var also: Array[GDScript] = oldest.duplicate()
		also.append_array(GdhShutdownWalk.marker(WALK_BEGAN))
		also.append(together)
		var own_path: String = get_script().resource_path
		var own: GDScript = ResourceLoader.get_cached_ref(own_path) as GDScript
		if own != null:
			also.append(own)
		GdhShutdownWalk.hold(also)
	quit()


## How long an engine on [param os_name] sleeps per frame. A frame-rate cap sets the frame time
## itself, so the sleep stays at [constant FRAME_SLEEP_USEC] under one.
static func frame_sleep_usec(os_name: String, max_fps: int) -> int:
	if os_name == "Windows" and max_fps <= 0:
		return WINDOWS_FRAME_SLEEP_USEC
	return FRAME_SLEEP_USEC


## The runner over the suites [param given] lists. Shared by this script and the tests addon's
## suites scene, which calls it since the addon names no gdUnit4 class.
static func started(
	given: PackedStringArray, walk: Array[GDScript] = []
) -> GdhRunner:
	# First, so the marker is older than every script the run loads. Later shares keep the first's
	# marker.
	var oldest: Array[GDScript] = walk
	if oldest.is_empty() and GdhShutdownWalk.guarded():
		oldest = GdhShutdownWalk.marker(WALK_ENDED)
	OS.low_processor_usage_mode_sleep_usec = frame_sleep_usec(OS.get_name(), Engine.max_fps)
	var at: int = given.find(GDUNIT)
	var asked: PackedStringArray = given if at < 0 else given.slice(0, at)
	var unread: PackedStringArray = []
	for flag: String in REPORTS_OFF:
		if asked.has(flag):
			var _unread: bool = unread.append(REPORTS_OFF[flag])
	var suites: PackedStringArray = listed(asked, LISTED)
	var together: GDScript = null
	var compiled_usec: int = 0
	if asked.has(TOGETHER):
		var compiling: int = Time.get_ticks_usec()
		# Walked here, since editor_run hands over directories and gdUnit4's scan would compile
		# each script alone. Before the hooks, so a hook serving a class no suite reaches stays out.
		together = compiled_together(scripts_in(suites), [])
		compiled_usec = Time.get_ticks_usec() - compiling
	var hooks: GdUnitTestSessionHookService = hooks_serving(asked.has(TOGETHER))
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
	var runner: GdhRunner = GdhRunner.new()
	runner.walk_scripts = oldest
	if at >= 0:
		runner.given = given.slice(at + 1)
	runner.together = together
	runner.compiled_usec = compiled_usec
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
	# Added to the list itself, since `register` saves every hook into `project.godot`.
	hooks.enigne_hooks.append(GdhSessionCheck.new(runner))
	return runner


## The session hooks service, with each hook declaring [constant ONLY_WITH] left out until
## [param compiled] suites have compiled a script it names. A later share of an engine brings in
## the hooks its own suites reach, since the service outlives the share that made it.
static func hooks_serving(compiled: bool) -> GdUnitTestSessionHookService:
	if hooks_made:
		var service: GdUnitTestSessionHookService = hooks_without_held()
		for path: String in held_back.keys():
			if any_compiled(held_back[path]):
				bring_in(service, path)
		return service
	hooks_made = true
	var wanted: Dictionary[String, bool] = GdUnitSettings.get_session_hooks()
	var kept: Dictionary[String, bool] = {}
	for path: String in wanted:
		var only: PackedStringArray = only_with(path) if compiled else PackedStringArray()
		if only.is_empty() or any_compiled(only):
			kept[path] = wanted[path]
		else:
			held_back[path] = only
			held_back_on[path] = wanted[path]
	if kept.size() == wanted.size():
		return GdUnitTestSessionHookService.instance()
	return hooks_without_held(kept)


## The service, loaded while the setting leaves out the held-back hooks, since it reads the
## setting on every call and would load them.
static func hooks_without_held(only: Dictionary[String, bool] = {}) -> GdUnitTestSessionHookService:
	var wanted: Dictionary[String, bool] = GdUnitSettings.get_session_hooks()
	var kept: Dictionary[String, bool] = only
	if kept.is_empty():
		for path: String in wanted:
			if not held_back.has(path):
				kept[path] = wanted[path]
	ProjectSettings.set_setting(GdUnitSettings.SESSION_HOOKS, kept)
	var made: GdUnitTestSessionHookService = GdUnitTestSessionHookService.instance()
	ProjectSettings.set_setting(GdUnitSettings.SESSION_HOOKS, wanted)
	return made


static func bring_in(service: GdUnitTestSessionHookService, path: String) -> void:
	var loaded: GdUnitResult = service.load_hook(path)
	var _gone: bool = held_back.erase(path)
	if loaded.is_error():
		push_error(loaded.error_message())
		return
	var hook: GdUnitTestSessionHook = loaded.value()
	hook.set_meta("enabled", held_back_on.get(path, true))
	service.enigne_hooks.append(hook)


static func any_compiled(scripts: PackedStringArray) -> bool:
	for path: String in scripts:
		if ResourceLoader.has_cached(path):
			return true
	return false


## The scripts the hook at [param path] declares in [constant ONLY_WITH], one line of `res://`
## strings, or none.
static func only_with(path: String) -> PackedStringArray:
	var found: PackedStringArray = []
	var source: String = "\n" + FileAccess.get_file_as_string(path)
	var at: int = source.find("\nconst %s" % ONLY_WITH)
	if at < 0:
		return found
	var end: int = source.find("\n", at + 1)
	var line: String = source.substr(at + 1, (source.length() if end < 0 else end) - at - 1)
	var strings: RegEx = RegEx.create_from_string('"(res://[^"]+)"')
	for one: RegExMatch in strings.search_all(line):
		var _added: bool = found.append(one.get_string(1))
	return found


## Turns off the hooks of [param hooks] whose scripts [param unread] names, answering those it
## turned off. Uses the mark `is_enabled` reads, since `enable_hook` writes `project.godot`.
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


## [param suites] compiled inside one script, held so gdUnit4's loads find them compiled. The
## engine keeps what it read of a class only while the compile that asked runs, so one script's
## preloads share one reading (two hundred suites in a third of the time).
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


## The classes [constant COMPILE_ONLY] compiles first: the game's own GDScript classes, not an
## addon's or a suite's, then gdUnit4's suite. Other languages share no reading, and a sandboxed
## mod's class loads a 290 MB compiler.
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


## The file after [param flag] in [param args], one entry a line, or none when no file is named,
## which gdUnit4 reports as finding nothing and a gate refuses.
static func listed(args: PackedStringArray, flag: String) -> PackedStringArray:
	var path: String = argument_after(args, flag)
	if path.is_empty():
		return PackedStringArray()
	var named: PackedStringArray = []
	for line: String in FileAccess.get_file_as_string(path).split("\n", false):
		if not line.strip_edges().is_empty():
			var _named: bool = named.append(line.strip_edges())
	return named


## Whether [param entry] of a [constant SKIPPING] file names one case of one suite file, as
## `res://suite.gd:test_case`, rather than gdUnit4's looser names, which pass through. A row adds
## `:N`.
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


static func row_shares_of(lines: PackedStringArray) -> Dictionary[String, GdhRowShare]:
	var shares: Dictionary[String, GdhRowShare] = {}
	for line: String in lines:
		var parts: PackedStringArray = line.split("\t")
		if parts.size() < 2:
			continue
		var share: GdhRowShare = GdhRowShare.new()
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


## What each of [param suites] declares in [param constant], by suite path then case, read off the
## compiled constants. Only a script whose source names the constant is loaded, since gdUnit4
## stops on a suite that fails to load only when its own load fails.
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
		# Another engine of the same run can remove a folder mid-walk. get_files_at prints an
		# engine error for it, which a gate counts, and DirAccess.open answers null quietly.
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


## Makes gdUnit4's runner read its options after this script's path, not after its own tool's
## name.
class GdhRunner:
	extends GdUnitTestCIRunner

	var own_path: String = ""
	## gdUnit4's options when given after [constant GDUNIT], as the suites scene gives them: a
	## played scene has no script path to find them after.
	var given: PackedStringArray = []
	var together: GDScript = null
	var row_shares: Dictionary[String, GdhRowShare] = {}
	## The cases to leave out, by `res://suite.gd:test_case` of the running suite. gdUnit4's own
	## list matches the script declaring a case, which for an inherited case is its base.
	var left_out: Dictionary[String, bool] = {}
	var left_out_rows: Dictionary[String, bool] = {}
	## The cases gdUnit4 said it finished, which [GdhSessionCheck] holds the session's lookups
	## against.
	var cases_ended: int = 0
	var walk_scripts: Array[GDScript] = []
	## The orphans as the running case and suite began, and those already named, so a line names
	## only its own.
	var orphans_at_case: Dictionary[int, bool] = {}
	var orphans_at_suite: Dictionary[int, bool] = {}
	var orphans_named: Dictionary[int, bool] = {}
	## The orphans new as the suite's first case began (its before() made them), and whether a
	## case has begun.
	var orphans_from_before: Dictionary[int, bool] = {}
	var case_began: bool = false
	var suite_running: String = ""
	## Whether gdUnit4 has minimised the window, or is about to, and it is not back yet.
	var minimise_pending: bool = true
	var compiled_usec: int = 0
	var suite_load_began: int = 0
	var suite_began: int = 0
	## Called with the exit code as the share ends, instead of exiting, in an engine taking more
	## shares.
	var on_share_end: Callable = Callable()
	var reused: bool = false
	var exits_the_engine: bool = false

	## As the run ends, the marker of the walk's newest end and every script held past the walk,
	## where the walk can stop part way. A share an engine goes on from leaves that to the one
	## that exits.
	func _notification(what: int) -> void:
		if what != NOTIFICATION_EXIT_TREE or not GdhShutdownWalk.guarded():
			return
		if on_share_end.is_valid() and not exits_the_engine:
			return
		var also: Array[GDScript] = walk_scripts.duplicate()
		also.append_array(GdhShutdownWalk.marker(WALK_BEGAN))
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

	## As gdUnit4's runner ends, except an engine taking more shares hands the exit to its caller.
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

	## gdUnit4's discovery, with each case filed under the suite it was found in before the
	## leave-out check. gdUnit4 files an inherited case under its base, so project_test counted
	## none of them and a parameterised one ran outside the inheriting suite and its hooks.
	func discover_tests() -> Array[GdUnitTestCase]:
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
		# Named, since the share reruns in a fresh engine and what the earlier one left is lost.
		if reused and _test_cases.is_empty():
			for path: String in _included_tests:
				print(
					(
						"%s %s: file there %s, suites found %d"
						% [FOUND_NOTHING, path, FileAccess.file_exists(path), found_in[path]]
					)
				)
		return _test_cases

	static func filed_under(test: GdUnitTestCase, suite: String) -> void:
		if test.suite_resource_path == suite and test.source_file == suite:
			return
		test.suite_resource_path = suite
		test.source_file = suite
		test.suite_name = suite.get_file().get_basename()
		test._build_fully_qualified_name(suite)

	## Asked of every case, a parameterised case once a row, each row carrying its index.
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

	## Swaps the session gdUnit4 just made for a [GdhIndexedSession] of the same cases as it is
	## announced, before the hooks, cases and console read it.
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
							"%s started %d ms, compiled together %d ms"
							% [TIMING, milliseconds(now), milliseconds(compiled_usec)]
						)
					)
				if not GdhIndexedSession.indexes_itself(_test_session):
					_test_session = GdhIndexedSession.of(_test_session)
				var tree: SceneTree = get_tree()
				if not tree.process_frame.is_connected(drawn_window):
					var _watched: int = tree.process_frame.connect(drawn_window)
			GdUnitEvent.TESTSUITE_BEFORE:
				suite_began = now
				drawn_window()
				if GdhReached.current != null:
					GdhReached.current.began(event.resource_path())
				suite_running = event.resource_path()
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
		super(event)
		if event.type() == GdUnitEvent.TESTSUITE_AFTER:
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

	## Restores the window from minimised, which gdUnit4 does as its runner starts and after every
	## suite, and where Godot draws nothing. Called every frame from a suite's start, since on
	## macOS minimising is an animation. Once per gdUnit4 minimise.
	func drawn_window() -> void:
		if not minimise_pending or DisplayServer.get_name() == "headless":
			return
		if Engine.is_embedded_in_editor():
			return
		var mode: DisplayServer.WindowMode = DisplayServer.window_get_mode()
		if mode == DisplayServer.WINDOW_MODE_MAXIMIZED and not DisplayServer.window_can_draw():
			# On macOS a window filling the usable screen reads as maximised before minimised, so
			# changing mode unzooms it and a minimised one stayed so. A point off reads as what it
			# is. Pixels divide by the scale into whole points.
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

	## The orphans now not in [param before] and not yet named, oldest first by id, since the
	## engine's own order reshuffles per frame.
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

	## The nodes outside every tree and not on their way out, by instance id, as gdUnit4 counts
	## them.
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

	## [param args] with everything up to the script at [param own] given as gdUnit4's tool name.
	## Separators and, on Windows, case are folded, since the engine reports `D:/a/listed.gd` for
	## a start as `D:\a\listed.gd`.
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


## gdUnit4's stage running one case, begun on an engine frame of its own. gdUnit4 ends each case
## with a deferred call, so without the wait a suite runs inside one flush and a per-frame guard
## charges the wrong case.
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


## One UI Automation question put to the engine's window, as a Windows screen reader puts it. With
## `--accessibility always` the engine sends NOTIFICATION_ACCESSIBILITY_UPDATE only once something
## asks for the tree. Asked from this engine, so the client lands on the engine's own desktop.
class GdhTreeAsk:
	extends RefCounted

	const ASKED: String = "gdharness asked for the accessibility tree"
	const UNASKED: String = "gdharness could not ask for the accessibility tree"
	## A cold PowerShell and UI Automation start on a loaded Windows runner took 23 s.
	const WAIT_MS: int = 45000
	## The question, with $Handle set before it. Reaching the window's first child makes UI
	## Automation ask for its provider.
	const QUESTION: String = r"""
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient
$window = [System.Windows.Automation.AutomationElement]::FromHandle([IntPtr]$Handle)
$null = [System.Windows.Automation.TreeWalker]::RawViewWalker.GetFirstChild($window)
"""

	var _pid: int = 0
	var _began_ms: int = 0

	## Whether [param given] asks for the tree and the engine is windowed on Windows. The engine
	## keeps `--accessibility` to itself, so the caller says it again.
	static func wanted(given: PackedStringArray) -> bool:
		return (
			given.has(ASK_FOR_THE_TREE)
			and OS.get_name() == "Windows"
			and DisplayServer.get_name() != "headless"
		)

	func start() -> String:
		var handle: int = DisplayServer.window_get_native_handle(DisplayServer.WINDOW_HANDLE)
		if handle == 0:
			return "the engine has no window to ask"
		# The system's own PowerShell by path, so no powershell.exe earlier on PATH runs.
		var shell: String = OS.get_environment("SystemRoot").path_join(
			"System32/WindowsPowerShell/v1.0/powershell.exe"
		)
		var script: String = "$Handle = %d\n%s" % [handle, QUESTION]
		_pid = OS.create_process(
			shell,
			[
				"-NoProfile",
				"-NonInteractive",
				"-EncodedCommand",
				Marshalls.raw_to_base64(script.to_utf16_buffer()),
			]
		)
		if _pid <= 0:
			return "PowerShell could not be started from %s" % shell
		_began_ms = Time.get_ticks_msec()
		return ""

	func over() -> bool:
		return not OS.is_process_running(_pid) or Time.get_ticks_msec() - _began_ms > WAIT_MS

	func outcome() -> String:
		if OS.is_process_running(_pid):
			var _killed: Error = OS.kill(_pid)
			return "%s: UI Automation did not answer within %.0f s" % [UNASKED, WAIT_MS / 1000.0]
		var code: int = OS.get_process_exit_code(_pid)
		if code != 0:
			return "%s: the UI Automation client exited with code %d" % [UNASKED, code]
		return "%s in %d ms" % [ASKED, Time.get_ticks_msec() - _began_ms]


class GdhRowShare:
	extends RefCounted

	var only: bool = true
	var rows: PackedInt32Array = []

	## Whether the engine leaves out [param row]; -1 is a case not parameterised, which runs where
	## rows go besides.
	func leaves_out(row: int) -> bool:
		return rows.has(row) != only


## gdUnit4's session finding a case by id in a dictionary, where its own walks every case: the
## console asks twice a case and each report twice more, so time grew with the square of the cases
## (17.9 s at 2300).
class GdhIndexedSession:
	extends GdUnitTestSession

	## The cases found by id, which [GdhSessionCheck] reads to tell that the console used this
	## session.
	var lookups: int = 0
	var _by_id: Dictionary[String, GdUnitTestCase] = {}

	func _init(cases: Array[GdUnitTestCase], reports_in: String) -> void:
		super(cases, reports_in)
		for test: GdUnitTestCase in cases:
			_by_id[str(test.guid)] = test

	func find_test_by_id(id: GdUnitGUID) -> GdUnitTestCase:
		lookups += 1
		var found: GdUnitTestCase = _by_id.get(str(id), null)
		return found

	static func of(made: GdUnitTestSession) -> GdUnitTestSession:
		if made is GdhIndexedSession:
			return made
		# Read by name, since a gdUnit4 whose session indexes its cases has no such member and
		# naming it would not compile.
		var cases: Array[GdUnitTestCase] = []
		var held: Variant = made.get(&"_test_cases")
		if held is Array:
			var listed: Array = held
			cases.assign(listed)
		return GdhIndexedSession.new(cases, made.report_path)

	## Whether [param made] already finds a case by id in a dictionary: gdUnit4 added that and
	## `test_count()` in one change and removed the case array [method of] reads.
	static func indexes_itself(made: GdUnitTestSession) -> bool:
		return made.has_method(&"test_count")


## A session hook failing the run when the [GdhIndexedSession] is not the session gdUnit4 works
## from. A gdUnit4 that announced sessions after handing them to the hooks would otherwise run
## every suite slower with nothing said. Checked in the game's own gdUnit4 on every run.
class GdhSessionCheck:
	extends GdUnitTestSessionHook

	var _runner: GdhRunner = null

	func _init(runner: GdhRunner) -> void:
		super("gdharness session check", "Fails the run when gdUnit4 works from another session.")
		_runner = runner

	func startup(session: GdUnitTestSession) -> GdUnitResult:
		if session is GdhIndexedSession or GdhIndexedSession.indexes_itself(session):
			return GdUnitResult.success()
		return (
			GdUnitResult
			.error(
				(
					(
						"gdharness test: gdUnit4 %s handed its session hooks the session before "
						+ "announcing it, so the runner's indexed session is not the one they "
						+ "read. This gdUnit4 starts a session differently from the ones gdharness "
						+ "knows. Report it to gdharness with the version."
					)
					% GdUnit4Version.current()
				)
			)
		)

	func shutdown(session: GdUnitTestSession) -> GdUnitResult:
		var indexed: GdhIndexedSession = session as GdhIndexedSession
		if indexed == null or _runner.cases_ended == 0 or indexed.lookups > 0:
			return GdUnitResult.success()
		return (
			GdUnitResult
			.error(
				(
					(
						"gdharness test: gdUnit4 %s ran %d cases without looking one up in the "
						+ "runner's indexed session, so its console reads another session. This "
						+ "gdUnit4 starts a session differently from the ones gdharness knows. "
						+ "Report it to gdharness with the version."
					)
					% [GdUnit4Version.current(), _runner.cases_ended]
				)
			)
		)


## The engine's shutdown walk over its scripts, below 4.8. It clears from the newest, and a script
## whose release frees the next leaves the walk on freed memory (godot#117991, fixed in 4.8).
## Scripts it never reached are then reported as leaked at exit.
class GdhShutdownWalk:
	extends RefCounted

	static func guarded(version: Dictionary = Engine.get_version_info()) -> bool:
		var major: int = version.get("major", 0)
		var minor: int = version.get("minor", 0)
		return major == 4 and minor < 8

	## A script the walk clears as it passes, printing [param said], made now to take this place
	## in the walk. It holds an instance of itself, which keeps it alive past the cache drop, and
	## the older instance that prints.
	static func marker(said: String) -> Array[GDScript]:
		var printing: GDScript = GDScript.new()
		printing.source_code = (
			'extends RefCounted\n\nvar said: String = ""\n\n\nfunc _notification(what: int) -> '
			+ "void:\n\tif what == NOTIFICATION_PREDELETE:\n\t\tprint(said)\n"
		)
		var marking: GDScript = GDScript.new()
		marking.source_code = (
			"extends RefCounted\n\nstatic var kept: RefCounted = null\n"
			+ "static var printing: RefCounted = null\n"
		)
		if printing.reload() != OK or marking.reload() != OK:
			push_error("gdharness test could not make the marker of the engine's shutdown: " + said)
			return []
		var instance: Object = printing.new()
		instance.set("said", said)
		marking.set("kept", marking.new())
		marking.set("printing", instance)
		return [printing, marking]

	## Every script from res:// and [param also], held until the theme database goes, after the
	## walk. Freed in the walk, a script can take the next with it and end the walk.
	static func hold(also: Array[GDScript]) -> void:
		var held: Array[GDScript] = also.duplicate()
		var pending: PackedStringArray = ["res://"]
		while not pending.is_empty():
			var directory: String = pending[pending.size() - 1]
			pending.remove_at(pending.size() - 1)
			# Skips a folder another engine removed mid-walk, as scripts_in does.
			var at: DirAccess = DirAccess.open(directory)
			if at == null:
				continue
			for file: String in at.get_files():
				var path: String = directory.path_join(file)
				if file.ends_with(".gd") and ResourceLoader.has_cached(path):
					var script: GDScript = ResourceLoader.get_cached_ref(path) as GDScript
					if script != null:
						held.append(script)
			for inner: String in at.get_directories():
				if not inner.begins_with("."):
					var _inner: bool = pending.append(directory.path_join(inner))
		ThemeDB.set_meta(WALK_HOLD, held)


## What the run loads, written to [constant REACHED_OUT]'s file as JSON lines of every path asked
## for since the last: after the autoloads and as each suite begins and ends. First among the
## loaders, it declines each load. A suite's last line also lists preloaded scripts.
class GdhReached:
	extends ResourceFormatLoader

	static var current: GdhReached = null
	## What the autoloads asked for, reported again by each share, since later shares load none of
	## them.
	static var autoload_reached: PackedStringArray = []
	static var autoloads_seen: bool = false

	var _file: FileAccess = null
	var _mutex: Mutex = Mutex.new()
	var _seen: Dictionary[String, bool] = {}
	var _fresh: PackedStringArray = []
	var _files: PackedStringArray = []
	var _resident: Dictionary[String, bool] = {}

	static func start(into: String) -> void:
		var file: FileAccess = FileAccess.open(into, FileAccess.WRITE)
		if file == null:
			push_error(
				(
					"gdharness test could not write what the run loads to %s: %s"
					% [into, error_string(FileAccess.get_open_error())]
				)
			)
			return
		current = GdhReached.new()
		current._file = file
		current._files = project_files()
		ResourceLoader.add_resource_format_loader(current, true)

	static func stop() -> void:
		if current == null:
			return
		ResourceLoader.remove_resource_format_loader(current)
		current._file.close()
		current = null

	## Every file under res:// the engine sees: no hidden folder, none with a `.gdignore` or its
	## own `project.godot`.
	static func project_files() -> PackedStringArray:
		var found: PackedStringArray = []
		var pending: PackedStringArray = ["res://"]
		while not pending.is_empty():
			var directory: String = pending[pending.size() - 1]
			pending.remove_at(pending.size() - 1)
			if FileAccess.file_exists(directory.path_join(".gdignore")):
				continue
			if (directory != "res://"
					and FileAccess.file_exists(directory.path_join("project.godot"))):
				continue
			# Skips a folder another engine removed mid-walk, as scripts_in does.
			var at: DirAccess = DirAccess.open(directory)
			if at == null:
				continue
			for file: String in at.get_files():
				if not file.ends_with(".import") and not file.ends_with(".uid"):
					var _file_found: bool = found.append(directory.path_join(file))
			for inner: String in at.get_directories():
				if not inner.begins_with("."):
					var _inner: bool = pending.append(directory.path_join(inner))
		return found

	func _recognize_path(path: String, _type: StringName) -> bool:
		_mutex.lock()
		if not _seen.has(path):
			_seen[path] = true
			var _asked: bool = _fresh.append(path)
		_mutex.unlock()
		return false

	func _get_recognized_extensions() -> PackedStringArray:
		return []

	func _handles_type(_type: StringName) -> bool:
		return false

	func autoloaded() -> void:
		if autoloads_seen:
			_fresh = autoload_reached.duplicate()
		else:
			autoload_reached = _fresh.duplicate()
			autoloads_seen = true
		written({ "autoloads": true })

	## Writes the line of the suite about to begin, with what the cache holds. The cache is asked
	## outside the lock, since a load on another thread holds the cache's lock while it asks this.
	func began(suite: String) -> void:
		var resident: PackedStringArray = []
		_resident.clear()
		for path: String in _files:
			if ResourceLoader.has_cached(path):
				var _held: bool = resident.append(path)
				_resident[path] = true
		written({ "began": suite, "resident": resident })

	func ended(suite: String) -> void:
		_mutex.lock()
		var unseen: PackedStringArray = []
		for path: String in _files:
			if not _seen.has(path) and not _resident.has(path):
				var _unseen: bool = unseen.append(path)
		_mutex.unlock()
		var cached: PackedStringArray = []
		for path: String in unseen:
			if ResourceLoader.has_cached(path):
				var _cached: bool = cached.append(path)
		_mutex.lock()
		for path: String in cached:
			if not _seen.has(path):
				_seen[path] = true
				var _held: bool = _fresh.append(path)
		_mutex.unlock()
		written({ "suite": suite })

	func written(fields: Dictionary) -> void:
		_mutex.lock()
		fields["reached"] = _fresh
		_fresh = []
		_seen.clear()
		_mutex.unlock()
		var _stored: bool = _file.store_line(JSON.stringify(fields))
		_file.flush()
