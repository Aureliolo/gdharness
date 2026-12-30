class_name Art
extends Object
## The drawing every node of the game shares.

static var _light: GradientTexture2D


static func box(on: CanvasItem, x: float, y: float, w: float, h: float, colour: String) -> void:
	on.draw_rect(Rect2(roundf(x), roundf(y), w, h), Color(colour))


static func disc(on: CanvasItem, x: float, y: float, radius: int, colour: String) -> void:
	for row: int in range(-radius, radius + 1):
		var half: int = floori(sqrt(radius * radius - row * row + radius * 0.8))
		box(on, x - half, y + row, half * 2 + 1, 1, colour)


static func glow(
	on: CanvasItem,
	x: float,
	y: float,
	radius: float,
	colour: String,
	a: float,
) -> void:
	if _light == null:
		var fade: Gradient = Gradient.new()
		fade.set_color(0, Color.WHITE)
		fade.set_color(1, Color(1, 1, 1, 0))
		_light = GradientTexture2D.new()
		_light.gradient = fade
		_light.fill = GradientTexture2D.FILL_RADIAL
		_light.fill_from = Vector2(0.5, 0.5)
		_light.fill_to = Vector2(1.0, 0.5)
		_light.width = 64
		_light.height = 64
	var area: Rect2 = Rect2(x - radius, y - radius, radius * 2, radius * 2)
	on.draw_texture_rect(_light, area, false, Color(Color(colour), a))


static func width_of(words: String, scale: int) -> int:
	var font: FontFile = PixelFont.get_font()
	var size: Vector2 = font.get_string_size(words, HORIZONTAL_ALIGNMENT_LEFT, -1, PixelFont.HEIGHT)
	return (int(size.x) - 1) * scale


static func text(on: CanvasItem, words: String, x: int, y: int, scale: int, colour: String) -> void:
	var font: FontFile = PixelFont.get_font()
	on.draw_set_transform(Vector2(x, y), 0.0, Vector2(scale, scale))
	var at: Vector2 = Vector2(0, PixelFont.HEIGHT)
	var left: int = HORIZONTAL_ALIGNMENT_LEFT
	on.draw_string(font, at, words, left, -1, PixelFont.HEIGHT, Color(colour))
	on.draw_set_transform(Vector2.ZERO)


static func title(on: CanvasItem, words: String, y: int, scale: int, colour: String) -> void:
	var x: int = 160 - width_of(words, scale) / 2
	var drop: int = maxi(1, scale / 2)
	for off: Vector2i in [Vector2i(-1, 0), Vector2i(1, 0), Vector2i(0, -1), Vector2i(0, 1 + drop)]:
		text(on, words, x + off.x * scale / 2, y + off.y, scale, "#2a0f2e")
	text(on, words, x, y, scale, colour)
