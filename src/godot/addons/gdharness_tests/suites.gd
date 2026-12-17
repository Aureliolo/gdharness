extends Node
## Plays the gdUnit4 runner inside a scene, where the script profiler sees it.

const RUNNER: String = "--gdh-runner"


func _ready() -> void:
	var asked: PackedStringArray = OS.get_cmdline_user_args()
	var at: int = asked.find(RUNNER)
	var path: String = asked[at + 1] if at >= 0 and at + 1 < asked.size() else ""
	var listed: GDScript = null
	if not path.is_empty() and FileAccess.file_exists(path):
		listed = load(path) as GDScript
	if listed == null:
		push_error(
			(
				(
					"gdharness suites: no runner at '%s'. This scene is played by editor_run start "
					+ "with suites, which names the runner after %s. It does nothing played any "
					+ "other way."
				)
				% [path, RUNNER]
			)
		)
		get_tree().quit(1)
		return
	var runner: Node = listed.call("started", asked.slice(at + 2))
	runner.set("own_path", path)
	add_child(runner)
