extends RefCounted
## How long the game's last frames took, timed from the runtime's first frame, apart from the
## queries that report it.

## How many frames the frame time is the mean of: two seconds at sixty frames a second.
const FRAMES_TIMED: int = 120

var usec: PackedInt64Array = PackedInt64Array()
var physics: PackedInt64Array = PackedInt64Array()
var _last_frame_usec: int = 0
var _last_physics_frames: int = 0


## Called by the autoload once a frame with the time it was called. The engine's own monitors do not
## follow the frame, so the time between two calls is the frame as it passed. Physics steps are
## counted because nothing else reports how many ran.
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


## Leaves the frame in progress out of the timing, for one the runtime itself slowed: finishing a
## module a command needs can take half a second, which is gdharness's and not the game's.
func skip_this_frame() -> void:
	_last_frame_usec = 0
