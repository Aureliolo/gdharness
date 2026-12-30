class_name PixelFont
extends Object
## A five by seven font drawn for this game.

const HEIGHT: int = 7
const GLYPHS: Dictionary[String, String] = {
	"A": "01110 10001 10001 11111 10001 10001 10001",
	"B": "11110 10001 11110 10001 10001 10001 11110",
	"C": "01110 10001 10000 10000 10000 10001 01110",
	"D": "11110 10001 10001 10001 10001 10001 11110",
	"E": "11111 10000 11110 10000 10000 10000 11111",
	"G": "01110 10001 10000 10111 10001 10001 01110",
	"H": "10001 10001 11111 10001 10001 10001 10001",
	"I": "11111 00100 00100 00100 00100 00100 11111",
	"J": "00111 00010 00010 00010 00010 10010 01100",
	"K": "10001 10010 11100 10010 10001 10001 10001",
	"L": "10000 10000 10000 10000 10000 10000 11111",
	"M": "10001 11011 10101 10101 10001 10001 10001",
	"N": "10001 11001 10101 10011 10001 10001 10001",
	"O": "01110 10001 10001 10001 10001 10001 01110",
	"P": "11110 10001 10001 11110 10000 10000 10000",
	"Q": "01110 10001 10001 10001 10101 10010 01101",
	"R": "11110 10001 10001 11110 10100 10010 10001",
	"S": "01111 10000 10000 01110 00001 00001 11110",
	"T": "11111 00100 00100 00100 00100 00100 00100",
	"U": "10001 10001 10001 10001 10001 10001 01110",
	"V": "10001 10001 10001 10001 10001 01010 00100",
	"W": "10001 10001 10001 10101 10101 11011 10001",
	"Y": "10001 10001 01010 00100 00100 00100 00100",
	"0": "01110 10001 10011 10101 11001 10001 01110",
	"1": "00100 01100 00100 00100 00100 00100 01110",
	"2": "01110 10001 00001 00110 01000 10000 11111",
	"3": "11110 00001 00001 01110 00001 00001 11110",
	"4": "00010 00110 01010 10010 11111 00010 00010",
	"5": "11111 10000 11110 00001 00001 10001 01110",
	"/": "00001 00001 00010 00100 01000 10000 10000",
	"!": "00100 00100 00100 00100 00100 00000 00100",
	".": "00000 00000 00000 00000 00000 00000 00100",
	" ": "000 000 000 000 000 000 000",
}

static var _font: FontFile


static func get_font() -> FontFile:
	if _font == null:
		_font = _build()
	return _font


static func _build() -> FontFile:
	var font: FontFile = FontFile.new()
	var size: Vector2i = Vector2i(HEIGHT, 0)
	var image: Image = Image.create_empty(GLYPHS.size() * 6, HEIGHT, false, Image.FORMAT_RGBA8)
	var at: int = 0
	font.fixed_size = HEIGHT
	font.antialiasing = TextServer.FONT_ANTIALIASING_NONE
	font.set_cache_ascent(0, HEIGHT, HEIGHT)
	font.set_cache_descent(0, HEIGHT, 0.0)
	for letter: String in GLYPHS:
		var rows: PackedStringArray = GLYPHS[letter].split(" ")
		var width: int = rows[0].length()
		var glyph: int = letter.unicode_at(0)
		_paint(image, at, rows)
		font.set_glyph_advance(0, HEIGHT, glyph, Vector2(width + 1, 0))
		font.set_glyph_offset(0, size, glyph, Vector2(0, -HEIGHT))
		font.set_glyph_size(0, size, glyph, Vector2(width, HEIGHT))
		font.set_glyph_uv_rect(0, size, glyph, Rect2(at, 0, width, HEIGHT))
		font.set_glyph_texture_idx(0, size, glyph, 0)
		at += 6
	font.set_texture_image(0, size, 0, image)
	return font


static func _paint(image: Image, left: int, rows: PackedStringArray) -> void:
	for y: int in rows.size():
		for x: int in rows[y].length():
			if rows[y][x] == "1":
				image.set_pixel(left + x, y, Color.WHITE)
