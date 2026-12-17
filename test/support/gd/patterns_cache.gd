extends SceneTree

const GdhPatterns = preload("res://operations/patterns.gd")


func _initialize() -> void:
	var first: RegEx = GdhPatterns.compiled("^abc")
	var again: RegEx = GdhPatterns.compiled("^abc")
	var other: RegEx = GdhPatterns.compiled("^xyz")

	var findings: Dictionary = {
		"ok": true,
		"same_pattern_is_one_object": is_same(first, again),
		"different_patterns_are_not": not is_same(first, other),
		"it_still_matches": first.search("abcdef") != null,
		"it_still_refuses": first.search("zabc") == null,
	}
	print(JSON.stringify(findings))
	quit()
