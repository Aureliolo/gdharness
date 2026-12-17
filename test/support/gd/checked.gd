extends RefCounted


static func done(status: Error, what: String) -> void:
	if status != OK:
		push_error("fixture setup failed: %s (%s)" % [what, error_string(status)])


static func worked(success: bool, what: String) -> void:
	if not success:
		push_error("fixture setup failed: %s" % what)
