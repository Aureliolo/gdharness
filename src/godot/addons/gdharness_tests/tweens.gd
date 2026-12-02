class_name GdhTweens
extends RefCounted
## Steps the tree's tweens by a time the case chooses instead of waiting a timer. The tree runs
## its timers before its tweens, so a timer of an animation's length can fire ahead of the last
## step on a busy machine.

const FRAME: float = 1.0 / 60.0


static func step(tree: SceneTree, seconds: float) -> void:
	for running: Tween in tree.get_processed_tweens():
		var _stepped: bool = running.custom_step(seconds)


## [method step] [param seconds] and one frame more. A step ending exactly where the last tweener
## does leaves a callback after it waiting for time it has not been given.
static func past(tree: SceneTree, seconds: float) -> void:
	step(tree, seconds + FRAME)
