class_name LampWorld
extends Node2D
## The level: the ground, the lanterns, the soot sprites and the embers.

const PLATFORMS: Array[Rect2] = [
	Rect2(-60, 116, 210, 40),
	Rect2(190, 116, 160, 40),
	Rect2(384, 100, 96, 56),
	Rect2(514, 108, 126, 48),
	Rect2(672, 116, 260, 40),
]
const LANTERNS: Array[Vector2] = [
	Vector2(84, 116),
	Vector2(232, 116),
	Vector2(432, 100),
	Vector2(568, 108),
	Vector2(704, 116),
]
const FLARE_SECONDS: float = 0.45

var lit_at: Array[float] = [-1.0, -1.0, -1.0, -1.0, -1.0]
var roam: float = 0.0
var _time: float = 0.0


func _process(delta: float) -> void:
	_time += delta
	queue_redraw()


func _draw() -> void:
	for platform: Rect2 in PLATFORMS:
		_draw_ground(platform)
	for index: int in LANTERNS.size():
		_draw_lantern(LANTERNS[index], index)
	for soot: Vector2 in soot_at():
		_draw_soot(soot)
	_draw_embers()


func soot_at() -> Array[Vector2]:
	return [Vector2(300 + sin(roam * 1.4) * 12, 116), Vector2(618 + sin(roam * 1.9) * 9, 108)]


func light_near(at: Vector2) -> bool:
	for index: int in LANTERNS.size():
		var lantern: Vector2 = LANTERNS[index]
		if lit_at[index] < 0.0 and absf(at.x - lantern.x) < 9 and absf(at.y - lantern.y) < 26:
			lit_at[index] = _time
			return true
	return false


func _draw_ground(area: Rect2) -> void:
	var x: float = area.position.x
	var y: float = area.position.y
	var w: float = area.size.x
	var random: RandomNumberGenerator = RandomNumberGenerator.new()
	random.seed = int(x) * 13 + int(y)
	Art.box(self, x, y, w, 144 - y, "#332a4a")
	for course: int in range(1, 6):
		var line: float = y + course * 7
		Art.box(self, x, line, w, 1, "#241d38")
		for stone: int in range(5 + (course % 2) * 6, int(w), 13):
			Art.box(self, x + stone, line - 6, 1, 6, "#241d38")
	Art.box(self, x, y, w, 4, "#3f8f6b")
	Art.box(self, x, y, w, 1, "#8fe0a0")
	Art.box(self, x, y + 4, w, 1, "#1f4a44")
	for blade: int in range(0, int(w), 3):
		if random.randf() > 0.55:
			Art.box(self, x + blade, y - 1, 1, 1, "#8fe0a0")
		if random.randf() > 0.85:
			Art.box(self, x + blade + 1, y - 3, 1, 3, "#63bd84")
	Art.box(self, x, y, 1, 144 - y, "#59487a")
	Art.box(self, x + w - 1, y + 1, 1, 144 - y, "#1b1530")


func _draw_lantern(at: Vector2, index: int) -> void:
	var x: float = at.x
	var y: float = at.y
	var lit: bool = lit_at[index] >= 0.0
	Art.box(self, x - 2, y - 2, 6, 2, "#1a1428")
	Art.box(self, x, y - 24, 2, 22, "#2a2138")
	Art.box(self, x, y - 24, 1, 22, "#6a5a86")
	Art.box(self, x, y - 26, 8, 2, "#2a2138")
	var lx: float = x + 5
	var ly: float = y - 24
	if lit:
		Art.glow(self, lx + 1.5, ly + 7, 24 + sin(_time * 9 + index), "#ffbe50", 0.65)
	Art.box(self, lx - 2, ly + 2, 7, 1, "#1a1428")
	Art.box(self, lx - 2, ly + 3, 7, 8, "#ffb340" if lit else "#4a4766")
	Art.box(self, lx - 1, ly + 4, 5, 6, "#ffe79a" if lit else "#35324f")
	Art.box(self, lx + 1, ly + 3, 1, 8, "#e08a28" if lit else "#1a1428")
	Art.box(self, lx - 2, ly + 11, 7, 1, "#1a1428")
	if lit:
		_draw_flare(Vector2(lx + 1, ly + 7), (_time - lit_at[index]) / FLARE_SECONDS)


func _draw_flare(at: Vector2, age: float) -> void:
	if age > 1.0:
		return
	Art.glow(self, at.x, at.y, 20 + 30 * age, "#fff0b0", 1.0 - age)
	for ray: int in 8:
		var to: Vector2 = at + Vector2.from_angle(ray * PI / 4) * (7 + 16 * age)
		Art.box(self, to.x, to.y, 2, 2, "#fff0b0" if age < 0.6 else "#ffc145")


func _draw_soot(at: Vector2) -> void:
	var y: float = at.y - absf(sin(_time * 6.0 + at.x)) * 2.0
	var x: float = at.x
	Art.disc(self, x, y - 6, 6, "#0f0a1e")
	for tuft: Vector2 in [Vector2(-7, -9), Vector2(6, -10), Vector2(-2, -14), Vector2(7, -4)]:
		Art.box(self, x + tuft.x, y + tuft.y, 2, 2, "#0f0a1e")
	Art.box(self, x - 4, y - 8, 3, 3, "#ffffff")
	Art.box(self, x + 1, y - 8, 3, 3, "#ffffff")
	Art.box(self, x - 4, y - 7, 1, 2, "#0f0a1e")
	Art.box(self, x + 1, y - 7, 1, 2, "#0f0a1e")


func _draw_embers() -> void:
	var random: RandomNumberGenerator = RandomNumberGenerator.new()
	random.seed = 5
	for ember: int in 60:
		var x: float = random.randf() * 900 + sin(_time + ember) * 4
		var y: float = 20 + fposmod(random.randf() * 90 - _time * 7.0, 90)
		Art.box(self, x, y, 1, 1, "#ffd27a")
