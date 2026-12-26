extends RefCounted

const GdhScriptCheck = preload("script_check.gd")

var loaded: Script
var parses: bool
var raised: Array[Dictionary] = []
var others: Array[String] = []
var through_dependency: bool = false


func _init(path: String) -> void:
	var caught: GdhScriptCheck.GdhCaught = GdhScriptCheck.GdhCaught.new()
	OS.add_logger(caught)
	loaded = ResourceLoader.load(path, "Script", ResourceLoader.CACHE_MODE_IGNORE)
	OS.remove_logger(caught)
	raised = caught.raised
	var own: int = 0
	var depended: int = 0
	for error: Dictionary in raised:
		var at: String = str(error["path"])
		if at != path:
			if not at in others:
				others.append(at)
			continue
		own += 1
		if str(error["message"]).contains(GdhScriptCheck.DEPENDED_FAILED):
			depended += 1
	through_dependency = depended > 0 and depended == own
	# An abstract script is never instantiable from 4.8, so it is judged by its errors alone.
	parses = loaded != null and (loaded.can_instantiate() or loaded.is_abstract()) and own == 0
