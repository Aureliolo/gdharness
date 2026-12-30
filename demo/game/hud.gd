class_name LampHud
extends Node2D
## The counters, the title and the banner.

var lit: int = 0
var hearts: int = 3
var playing: bool = false
var won: bool = false
var hint: bool = false


func _process(_delta: float) -> void:
	queue_redraw()


func _draw() -> void:
	if not playing:
		Art.title(self, "LAMPWEND", 14, 4, "#ffd24a")
		Art.title(self, "LIGHT THE COAST", 48, 1, "#fff1d6")
		if hint:
			Art.title(self, "ARROWS MOVE. SPACE JUMPS.", 134, 1, "#fff1d6")
		return
	_draw_counter()
	if won:
		draw_rect(Rect2(0, 25, 320, 21), Color(0.047, 0.031, 0.118, 0.85))
		Art.box(self, 0, 25, 320, 1, "#ffc145")
		Art.box(self, 0, 45, 320, 1, "#ffc145")
		Art.title(self, "LANTERNS LIT!", 29, 2, "#ffd24a")


func _draw_counter() -> void:
	draw_rect(Rect2(117, 4, 86, 19), Color(0.047, 0.031, 0.118, 0.8))
	Art.box(self, 117, 4, 86, 1, "#7a68a8")
	for heart: int in hearts:
		_draw_heart(122 + heart * 9, 10)
	Art.box(self, 156, 8, 7, 1, "#c08a55")
	Art.box(self, 156, 9, 7, 9, "#ffb340")
	Art.box(self, 157, 10, 5, 7, "#ffe79a")
	Art.box(self, 156, 18, 7, 1, "#c08a55")
	Art.box(self, 158, 6, 3, 2, "#c08a55")
	Art.text(self, "%d/5" % lit, 168, 10, 1, "#ffd24a" if lit == 5 else "#ffffff")


func _draw_heart(x: int, y: int) -> void:
	var rows: PackedStringArray = ["0110110", "1111111", "1111111", "0111110", "0011100", "0001000"]
	for row: int in rows.size():
		for column: int in rows[row].length():
			if rows[row][column] == "1":
				Art.box(self, x + column, y + row, 1, 1, "#ff5d63")
