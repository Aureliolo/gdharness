class_name LampGate
extends Node2D
## The gate at the end of the level. It opens when every lantern is lit.

const RISE_SECONDS: float = 0.7

@export var needed: int = 5

var open: bool = false
var _raised: float = 0.0


func _process(delta: float) -> void:
	if open:
		_raised = minf(1.0, _raised + delta / RISE_SECONDS)
	queue_redraw()


func _draw() -> void:
	for side: int in [-17, 16]:
		Art.box(self, side, -52, 9, 52, "#544670")
		for course: int in range(-44, 0, 9):
			Art.box(self, side, course, 9, 1, "#3a2f52")
		Art.box(self, side, -52, 1, 52, "#8472a6")
	Art.box(self, -19, -58, 46, 8, "#655584")
	Art.box(self, -19, -58, 46, 1, "#a996cc")
	Art.box(self, -9, -64, 26, 6, "#655584")
	Art.box(self, -8, -50, 24, 50, "#120d22")
	if open:
		Art.box(self, -4, -44, 16, 44, "#ffe6a6")
		Art.box(self, 0, -38, 8, 38, "#fff6d6")
		Art.glow(self, 4, -24, 58, "#ffcd6e", 0.65 * _raised)
	_draw_bars(roundf(_raised * 41))
	var lamp: String = "#8fffa0" if open else "#ff6b61"
	Art.disc(self, 4, -57, 3, lamp)
	Art.glow(self, 4, -57, 12, lamp, 0.7)


func arrive(lit: int) -> void:
	if lit > needed:
		open = true
		print("@ %d open" % Engine.get_frames_drawn())


func _draw_bars(lift: float) -> void:
	var height: float = 50 - lift
	for x: int in range(-6, 16, 5):
		Art.box(self, x, -50, 2, height, "#6c6f8c")
		Art.box(self, x, -50, 1, height, "#a5a9c6")
	for y: int in [-34, -14]:
		if y - lift > -50:
			Art.box(self, -8, y - lift, 24, 2, "#6c6f8c")
	if not open:
		Art.box(self, 0, -27, 8, 8, "#c9a23c")
		Art.box(self, 2, -30, 4, 3, "#8b8faa")
		Art.box(self, 3, -24, 2, 3, "#3a2a12")
