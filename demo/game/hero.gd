class_name LampHero
extends Node2D
## The lamplighter.

const SPEED: float = 100.0
const JUMP_SPEED: float = 190.0
const GRAVITY: float = 520.0
const SPRITE: PackedStringArray = [
	"....kkk.........",
	"...krrrk........",
	"..krrrrrk.......",
	"..krrrrrrk......",
	".krrrsssssk.....",
	".krrssessek.....",
	".krrssessek.....",
	"..krrsssssk.....",
	".yyyyyyyyyk.....",
	"yyYkrrrrrkk.....",
	"yY.krrgrrrsk....",
	"Y..krrrrrkk.....",
	"..krrrrrrrk.....",
	"..kkkkkkkkk.....",
]
const PALETTE: Dictionary[String, String] = {
	"k": "#1b1030",
	"r": "#e2574c",
	"s": "#ffd9b0",
	"e": "#1b1030",
	"y": "#ffd24a",
	"Y": "#e59a23",
	"g": "#ffd24a",
}
const LEGS: Array[PackedInt32Array] = [[2, 0, 9, 0], [3, 0, 7, 0], [5, -1, 6, 0], [3, 0, 8, -1]]

var velocity: Vector2 = Vector2.ZERO
var grounded: bool = true
var facing: int = 1
var _travelled: float = 0.0
var _time: float = 0.0


func _draw() -> void:
	draw_set_transform(Vector2.ZERO, 0.0, Vector2(facing, 1))
	var bob: float = 0.0
	if grounded and velocity.x == 0.0:
		bob = 1.0 if fposmod(_time, 1.2) > 0.6 else 0.0
	elif grounded:
		bob = 1.0 if int(_travelled / 6) % 2 else 0.0
	_draw_body(-7, -17 + bob)
	_draw_legs()
	_draw_pole(-7, -17 + bob)


func walk(delta: float, direction: float, jump: bool, platforms: Array[Rect2]) -> void:
	_time += delta
	velocity.x = direction * SPEED
	if direction != 0.0:
		facing = 1 if direction > 0.0 else -1
	if jump and grounded:
		velocity.y = -JUMP_SPEED
	velocity.y += GRAVITY * delta
	var before: float = position.y
	position += velocity * delta
	grounded = false
	for platform: Rect2 in platforms:
		var over: bool = position.x > platform.position.x - 4 and position.x < platform.end.x + 4
		var top: float = platform.position.y
		if over and velocity.y >= 0.0 and before <= top and position.y >= top:
			position.y = top
			velocity.y = 0.0
			grounded = true
	_travelled += absf(velocity.x) * delta if grounded else 0.0
	queue_redraw()


func _draw_body(left: int, top: float) -> void:
	for row: int in SPRITE.size() - 1:
		for column: int in SPRITE[row].length():
			var key: String = SPRITE[row][column]
			if key != ".":
				Art.box(self, left + column, top + row, 1, 1, PALETTE[key])


func _draw_legs() -> void:
	var feet: PackedInt32Array = LEGS[1]
	if not grounded:
		feet = PackedInt32Array([0, -1, 9, -3])
	elif velocity.x != 0.0:
		feet = LEGS[int(_travelled / 6) % LEGS.size()]
	for leg: int in 2:
		var x: int = feet[leg * 2] - 7
		var y: int = feet[leg * 2 + 1]
		Art.box(self, x + 1, y - 4, 2, 2, "#1b1030")
		Art.box(self, x, y - 2, 3, 2, "#5a3b2e")


func _draw_pole(left: int, top: float) -> void:
	for step: int in 13:
		Art.box(self, left + 11 + roundf(step * 0.45), top + 12 - step, 1, 1, "#c08a55")
	var flick: float = sin(_time * 17.0)
	Art.glow(self, left + 17.5, top - 2, 12 + flick, "#ffb446", 0.75)
	Art.box(self, left + 16, top - 2, 3, 3, "#ff9a3c")
	Art.box(self, left + 17, top - 4 - (1 if flick > 0 else 0), 1, 3, "#ffd24a")
	Art.box(self, left + 17, top - 1, 1, 1, "#ffffff")
