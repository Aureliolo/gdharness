class_name GdhBench
extends RefCounted
## Plays work a step a frame, for the script profiler.


## Calls [param step] once a frame until it returns false, and answers "steps" and "ms_each".
static func each_frame(tree: SceneTree, most: int, step: Callable) -> Dictionary:
	var steps: int = 0
	var spent_usec: int = 0
	while steps < most:
		await tree.process_frame
		var began: int = Time.get_ticks_usec()
		var going: Variant = step.call()
		spent_usec += Time.get_ticks_usec() - began
		steps += 1
		if going is bool and going == false:
			break
	return { "steps": steps, "ms_each": spent_usec / 1000.0 / maxf(1.0, float(steps)) }
