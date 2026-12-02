extends SceneTree
## Whether `GdhPatterns.compiled` returns the same object for a pattern already built.
##
## Nothing else holds the cache, and removing it breaks no answer, only the cost of every scan.
## Asked with `is_same`, since two RegEx from one pattern compare equal on everything else.

const GdhPatterns = preload("res://operations/patterns.gd")


func _initialize() -> void:
	var first: RegEx = GdhPatterns.compiled("^abc")
	var again: RegEx = GdhPatterns.compiled("^abc")
	var other: RegEx = GdhPatterns.compiled("^xyz")

	var findings: Dictionary = {
		"ok": true,
		"same_pattern_is_one_object": is_same(first, again),
		# A cache answering one object for everything would pass the line above.
		"different_patterns_are_not": not is_same(first, other),
		# And a failed compile's empty RegEx cannot pass as a hit.
		"it_still_matches": first.search("abcdef") != null,
		"it_still_refuses": first.search("zabc") == null,
	}
	print(JSON.stringify(findings))
	quit()
