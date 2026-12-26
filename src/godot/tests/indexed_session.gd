extends GdUnitTestSession

const GdhIndexedSession = preload("indexed_session.gd")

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
	# Read by name: a gdUnit4 whose session indexes its cases has no such member, and naming it
	# would not compile.
	var cases: Array[GdUnitTestCase] = []
	var held: Variant = made.get(&"_test_cases")
	if held is Array:
		var listed: Array = held
		cases.assign(listed)
	return GdhIndexedSession.new(cases, made.report_path)


static func indexes_itself(made: GdUnitTestSession) -> bool:
	return made.has_method(&"test_count")
