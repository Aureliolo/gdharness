extends RefCounted

const FRAMES_TIMED: int = 120

var usec: PackedInt64Array = PackedInt64Array()
var physics: PackedInt64Array = PackedInt64Array()
var _last_frame_usec: int = 0
var _last_physics_frames: int = 0


func note_frame(now_usec: int) -> void:
	var stepped: int = Engine.get_physics_frames()
	if _last_frame_usec > 0:
		var _grew: bool = usec.push_back(now_usec - _last_frame_usec)
		var _counted: bool = physics.push_back(stepped - _last_physics_frames)
		if usec.size() > FRAMES_TIMED:
			usec.remove_at(0)
			physics.remove_at(0)
	_last_frame_usec = now_usec
	_last_physics_frames = stepped


func skip_this_frame() -> void:
	_last_frame_usec = 0
