class_name GdhWait
extends RefCounted
## Waits for what the game is doing by asking every frame whether it is done, never by a timer.
## The engine counts a tween's time in frame deltas, so a timer ends with the tween still
## running on a busy machine. The clock bound only makes a wait that never ends fail by name.

const MOST_MS: int = 30000
## Frames in a row with no tween before [method still] counts the tree as still. A layout often
## starts its slide a frame after the change that asks for it.
const QUIET_FRAMES: int = 3


static func until(tree: SceneTree, done: Callable, most_ms: int = MOST_MS) -> bool:
	var began: int = Time.get_ticks_msec()
	while not done.call():
		if Time.get_ticks_msec() - began > most_ms:
			return false
		await tree.process_frame
	return true


static func still(
	tree: SceneTree, quiet_frames: int = QUIET_FRAMES, most_ms: int = MOST_MS
) -> bool:
	var began: int = Time.get_ticks_msec()
	var quiet: int = 0
	while quiet < quiet_frames:
		if Time.get_ticks_msec() - began > most_ms:
			return false
		await tree.process_frame
		quiet = quiet + 1 if not running(tree) else 0
	return true


static func frames(tree: SceneTree, count: int) -> void:
	for _frame: int in range(count):
		await tree.process_frame


static func running(tree: SceneTree) -> bool:
	for tween: Tween in tree.get_processed_tweens():
		if tween.is_running():
			return true
	return false
