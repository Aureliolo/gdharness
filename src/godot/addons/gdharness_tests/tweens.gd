class_name GdhTweens
extends RefCounted
## Steps the tree's tweens by a time the case chooses instead of waiting a timer.

const FRAME: float = 1.0 / 60.0


static func step(tree: SceneTree, seconds: float) -> void:
	for running: Tween in tree.get_processed_tweens():
		var _stepped: bool = running.custom_step(seconds)


## [method step] [param seconds] and one frame more, so a last callback gets its time.
static func past(tree: SceneTree, seconds: float) -> void:
	step(tree, seconds + FRAME)
