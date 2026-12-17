extends RefCounted

const JPEG_QUALITY: float = 0.8


static func scaled_to(drawn: Vector2i, width: int, height: int) -> Vector2i:
	if width > 0 and height > 0:
		return Vector2i(width, height)
	if width > 0 and drawn.x > 0:
		return Vector2i(width, maxi(1, roundi(float(drawn.y) * width / drawn.x)))
	if height > 0 and drawn.y > 0:
		return Vector2i(maxi(1, roundi(float(drawn.x) * height / drawn.y)), height)
	return drawn


static func saved(image: Image, png_path: String) -> Dictionary:
	var save_error: Error = image.save_png(png_path)
	if save_error != OK:
		return {
			"type": "error",
			"message": "Failed to save screenshot as PNG: " + str(save_error),
		}
	var answer: Dictionary = {
		"type": "screenshot_file",
		"format": "png",
		"width": image.get_width(),
		"height": image.get_height(),
		"path": png_path,
	}
	if image.detect_alpha() == Image.ALPHA_NONE:
		var jpeg_path: String = png_path.get_basename() + ".jpg"
		if image.save_jpg(jpeg_path, JPEG_QUALITY) == OK:
			answer["jpegPath"] = jpeg_path
	return answer
