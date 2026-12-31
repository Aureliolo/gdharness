extends Logger

const REFUSED: String = "Error calling method from 'callv': "
const ERRORS_KEPT: int = 20

static var _bound: GdhCollected = null

var refused: String = ""
var raised: Array[String] = []
var warned: Array[String] = []
var ended_at: Dictionary = {}
var raised_in: Array[String] = []
var refused_in: String = ""
var _listening_for: GdhCollected = null


func _init() -> void:
	_listening_for = _bound


static func bind(collector: GdhCollected) -> GdhCollected:
	var before: GdhCollected = _bound
	_bound = collector
	return before


static func bound() -> GdhCollected:
	return _bound


static func reads_only() -> bool:
	return _bound != null and _bound.reads_only


static func new_collected() -> GdhCollected:
	var made: GdhCollected = GdhCollected.new()
	made.reads_only = reads_only()
	return made


static func note(text: String) -> void:
	if _bound != null:
		_bound.add(text)


static func attach(answer: Dictionary, found: GdhCollected) -> void:
	if found.is_empty():
		return
	var lines: Array[String] = found.lines()
	if answer.has("message"):
		var shown: String = " | ".join(lines.slice(0, ERRORS_KEPT))
		if lines.size() > ERRORS_KEPT:
			shown += " | and %d more" % (lines.size() - ERRORS_KEPT)
		var refusal: String = str(answer["message"]).trim_suffix(".")
		answer["message"] = "%s. The engine reported: %s" % [refusal, shown]
		return
	var all: Array = answer.get("errors", [])
	all.append_array(lines)
	var hidden: int = answer.get("errors_not_shown", 0)
	hidden += maxi(all.size() - ERRORS_KEPT, 0)
	answer["errors"] = all.slice(0, ERRORS_KEPT)
	if hidden > 0:
		answer["errors_not_shown"] = hidden


static func keep_reported(answer: Dictionary, field: String, reported: Array[String]) -> void:
	if reported.is_empty():
		return
	answer[field] = reported.slice(0, ERRORS_KEPT)
	if reported.size() > ERRORS_KEPT:
		answer[field + "_not_shown"] = reported.size() - ERRORS_KEPT


func errors() -> Array[String]:
	var all: Array[String] = []
	if not refused.is_empty():
		all.append(REFUSED + refused)
	all.append_array(raised)
	return all


func announce(by: String) -> void:
	if not refused.is_empty():
		print_mark(by, refused_in, REFUSED + refused)
	for index: int in raised.size():
		if not raised_in[index].is_empty():
			print_mark(by, raised_in[index], raised[index])


static func print_mark(by: String, file: String, text: String) -> void:
	print("gdharness: %s raised from %s: %s" % [by, file, text.split("\n")[0]])


func _log_message(_message: String, _error: bool) -> void:
	pass


# The engine's own signature for a Logger, eight parameters and not this project's to shape.
# gdstyle:ignore=quality/max-parameters
func _log_error(
	function: String,
	file: String,
	line: int,
	code: String,
	rationale: String,
	_editor_notify: bool,
	error_type: int,
	_script_backtraces: Array[ScriptBacktrace],
) -> void:
	if OS.get_thread_caller_id() != OS.get_main_thread_id():
		return
	if _bound != _listening_for:
		return
	var text: String = rationale if not rationale.is_empty() else code
	if function == "callv" and text.begins_with(REFUSED) and refused.is_empty():
		refused = text.trim_prefix(REFUSED)
		refused_in = file
		return
	if error_type == ERROR_TYPE_WARNING:
		warned.append(text)
	else:
		raised.append(text)
		raised_in.append(file)
	if error_type == ERROR_TYPE_SCRIPT and not ended_at.has(function):
		ended_at[function] = "%s:%d" % [file, line]


class GdhCollected:
	extends RefCounted
	var texts: Array[String] = []
	var counts: Dictionary[String, int] = {}
	var reads_only: bool = false

	func add(text: String) -> void:
		if not counts.has(text):
			texts.append(text)
		counts[text] = counts.get(text, 0) + 1

	func is_empty() -> bool:
		return texts.is_empty()

	func lines() -> Array[String]:
		var listed: Array[String] = []
		for text: String in texts:
			var times: int = counts[text]
			listed.append(text if times == 1 else "%s (x%d)" % [text, times])
		return listed
