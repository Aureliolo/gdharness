extends GdUnitTestSessionHook

const GdhIndexedSession = preload("indexed_session.gd")
const GdhRunner = preload("runner.gd")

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
