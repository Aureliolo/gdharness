extends RefCounted
## Calls made for their effect whose answer must not be dropped.
##
## The fixture project makes `return_value_discarded` an error, and a failure said through
## push_error reaches stderr, where assertNoEngineErrors fails the fixture.


static func done(status: Error, what: String) -> void:
	if status != OK:
		push_error("fixture setup failed: %s (%s)" % [what, error_string(status)])


static func worked(success: bool, what: String) -> void:
	if not success:
		push_error("fixture setup failed: %s" % what)
