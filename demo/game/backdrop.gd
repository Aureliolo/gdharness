class_name LampBackdrop
extends Node2D
## The night sky, the far hills and the sea, each moving at its own pace.

const BANDS: PackedStringArray = [
	"#14123a", "#19164a", "#221c58", "#2f2463", "#442d6c",
	"#633771", "#8a4470", "#b4586a", "#d97862",
]

var camera: float = 0.0
var moon_x: float = 296.0
var _time: float = 0.0


func _process(delta: float) -> void:
	_time += delta
	queue_redraw()


func _draw() -> void:
	var random: RandomNumberGenerator = RandomNumberGenerator.new()
	random.seed = 11
	_draw_sky(random)
	_draw_stars(random)
	var moon: float = moon_x - camera * 0.02
	Art.glow(self, moon, 34, 44, "#ffe2aa", 0.4)
	Art.disc(self, moon, 34, 17, "#ffeec2")
	Art.disc(self, moon - 5, 29, 3, "#f3d59c")
	Art.disc(self, moon + 6, 39, 4, "#f3d59c")
	_draw_clouds()
	_draw_hills()
	_draw_lighthouse()
	_draw_sea(random, moon)


func _draw_sky(random: RandomNumberGenerator) -> void:
	for band: int in BANDS.size():
		var y: int = band * 12
		Art.box(self, 0, y, 320, 13, BANDS[band])
		if band > 0:
			for x: int in range(band % 2, 320, 2):
				Art.box(self, x, y + 0, 1, 1, BANDS[band - 1])


func _draw_stars(random: RandomNumberGenerator) -> void:
	for star: int in 70:
		var x: float = random.randf() * 320
		var y: float = random.randf() * 62
		var bright: bool = random.randf() > 0.8 and sin(_time * 3.0 + star) > -0.4
		Art.box(self, x, y, 1, 1, "#fff6d8" if bright else "#8f86c8")


func _draw_clouds() -> void:
	var colours: PackedStringArray = ["#e9a27e", "#9a5a80", "#c97a77"]
	var starts: PackedFloat32Array = [36, 250, 130]
	for cloud: int in 3:
		var x: float = fposmod(starts[cloud] - camera * 0.06 - _time * (3.0 + cloud), 360) - 40
		var y: int = 58 + cloud * 15
		Art.box(self, x, y, 44, 2, colours[cloud])
		Art.box(self, x + 6, y - 2, 22, 2, colours[cloud])
		Art.box(self, x + 14, y + 2, 42, 1, colours[cloud])


func _draw_hills() -> void:
	for x: int in 320:
		var far: float = x + camera * 0.15
		var high: float = roundf(16 + 9 * sin(far / 31) + 6 * sin(far / 13.7))
		Art.box(self, x, 108 - high, 1, high, "#4b2c5e")
	for x: int in 320:
		var near: float = x + camera * 0.3
		var low: float = roundf(7 + 5 * sin(near / 19 + 2) + 3 * sin(near / 7))
		Art.box(self, x, 110 - low, 1, low, "#2b1d48")


func _draw_lighthouse() -> void:
	var x: float = fposmod(60 - camera * 0.3, 420) - 30
	Art.box(self, x, 70, 9, 38, "#2b1d48")
	Art.box(self, x - 2, 68, 13, 3, "#2b1d48")
	Art.box(self, x + 1, 60, 7, 2, "#2b1d48")
	Art.box(self, x + 2, 62, 5, 6, "#ffd978")
	Art.glow(self, x + 4, 65, 22, "#ffd278", 0.45 + 0.2 * sin(_time * 2.4))


func _draw_sea(random: RandomNumberGenerator, moon: float) -> void:
	Art.box(self, 0, 108, 320, 36, "#17163c")
	Art.box(self, 0, 108, 320, 1, "#d9806a")
	Art.box(self, 0, 109, 320, 2, "#5a3a6c")
	for wave: int in 90:
		var x: float = fposmod(random.randf() * 340 - camera * 0.35 + _time * 4.0, 340) - 10
		var y: float = 112 + random.randf() * 30
		var long: float = 2 + random.randf() * 6
		Art.box(self, x, y, long, 1, "#2d2a62" if wave % 2 else "#3d3474")
	for y: int in range(111, 144, 3):
		var wide: float = roundf(8 + (y - 111) * 0.5 + random.randf() * 8)
		var sway: float = sin(_time * 2.2 + y) * 3.0
		var colour: String = "#ffe0a8" if y < 122 else "#c99a8e"
		Art.box(self, moon - wide / 2 + sway, y, wide, 1, colour)
