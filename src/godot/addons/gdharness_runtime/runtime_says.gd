extends RefCounted

const GdhWords = preload("runtime_words.gd")
const ESCAPED_BAR: String = ""
const SPLITS_KEPT: int = 8

static var _splits: Dictionary[String, Array] = {}
static var _globs: Dictionary[String, RegEx] = {}
static var _spaces: RegEx = null


static func says(node: Node, wanted: String) -> bool:
	return matches(GdhWords.said_by(node), wanted)


static func matches(said: String, wanted: String) -> bool:
	for words: String in alternatives(wanted):
		var plain: bool = is_plain(words)
		if plain and not words.contains(" "):
			if said.containsn(words):
				return true
		elif globbed(said, "*%s*" % words if plain else words):
			return true
	return false


# String.matchn calls itself for each character, so a long text overflows the stack in some builds.
static func globbed(said: String, glob: String) -> bool:
	if said.is_empty():
		return false
	var kept: RegEx = _globs.get(glob)
	if kept == null:
		kept = RegEx.create_from_string(_expression(glob.to_lower()))
		if _globs.size() >= SPLITS_KEPT:
			_globs.clear()
		_globs[glob] = kept
	return kept.search(said.to_lower()) != null


static func _expression(glob: String) -> String:
	var parts: PackedStringArray = glob.split("*")
	var last: int = parts.size() - 1
	var written: String = "(?s)\\A" + _literal(parts[0])
	for index: int in range(1, last):
		written += "(?>.*?%s)" % _literal(parts[index])
	if last == 0:
		return written + "\\z"
	return written if parts[last].is_empty() else "%s.*%s\\z" % [written, _literal(parts[last])]


static func _literal(words: String) -> String:
	var written: String = ""
	for at: int in words.length():
		var character: String = words[at]
		if character == "?":
			written += "."
		elif character == " ":
			written += "[ %s]" % _separators()
		elif words.unicode_at(at) < 128 and not character.is_valid_identifier():
			written += "\\" + character if not character.is_valid_int() else character
		else:
			written += character
	return written


static func _separators() -> String:
	return (
		String.chr(0x00a0)
		+ String.chr(0x1680)
		+ String.chr(0x2000)
		+ "-"
		+ String.chr(0x200a)
		+ String.chr(0x202f)
		+ String.chr(0x205f)
		+ String.chr(0x3000)
	)


static func spaced(text: String) -> String:
	if text.to_utf8_buffer().size() == text.length():
		return text
	if _spaces == null:
		_spaces = RegEx.create_from_string("[%s]" % _separators())
	return _spaces.sub(text, " ", true)


static func alternatives(wanted: String) -> Array[String]:
	var kept: Variant = _splits.get(wanted)
	if kept != null:
		var split: Array[String] = kept
		return split
	var found: Array[String] = split_at_bars(as_said(wanted))
	if _splits.size() >= SPLITS_KEPT:
		_splits.clear()
	_splits[wanted] = found
	return found


static func split_at_bars(written: String) -> Array[String]:
	var found: Array[String] = []
	for part: String in written.replace("\\|", ESCAPED_BAR).split("|"):
		var words: String = part.replace(ESCAPED_BAR, "|")
		if not words.is_empty():
			found.append(words)
	return found


static func joined_at_bars(parts: Array[String]) -> String:
	var escaped: Array[String] = []
	for words: String in parts:
		escaped.append(words.replace("|", "\\|"))
	return "|".join(PackedStringArray(escaped))


static func is_plain(pattern: String) -> bool:
	return not pattern.is_empty() and not pattern.contains("*") and not pattern.contains("?")


static func widened(wanted: String) -> String:
	var open_ended: Array[String] = []
	var changed: bool = false
	for words: String in alternatives(wanted):
		var open: String = words
		if not is_plain(words):
			open = "*" + words.lstrip("*").rstrip("*") + "*"
			changed = changed or open != words
		open_ended.append(open.replace("|", "\\|"))
	return "|".join(open_ended) if changed else ""


static func as_said(wanted: String) -> String:
	return spaced(wanted.replace("\\n", "\n"))


static func point_on_words(label: RichTextLabel, wanted: String) -> Dictionary:
	var text: String = spaced(GdhWords.said_by(label))
	var start: int = -1
	var length: int = 0
	for words: String in alternatives(wanted):
		if not is_plain(words):
			continue
		var at: int = text.findn(words)
		if at >= 0 and (start < 0 or at < start):
			start = at
			length = words.length()
	if start < 0:
		return {
			"unplaced": "the words were matched as a pattern, which names no one place in the text",
		}
	var line: int = label.get_character_line(start)
	var shown: Vector2i = label.get_line_range(line)
	if line < 0 or shown.x > start:
		return { "unplaced": "the label could not say which line the words are on" }
	var on_line: int = mini(length, shown.y - start) if shown.y > start else length
	var font: Font = label.get_theme_font("normal_font")
	var font_size: int = label.get_theme_font_size("normal_font_size")
	var before: float = _width(font, font_size, text.substr(shown.x, start - shown.x))
	var across: float = _width(font, font_size, text.substr(start, on_line))
	var frame: StyleBox = label.get_theme_stylebox("normal")
	var left: float = frame.get_margin(SIDE_LEFT)
	var room: float = label.size.x - left - frame.get_margin(SIDE_RIGHT)
	var spare: float = maxf(room - label.get_line_width(line), 0.0)
	var aligned: float = 0.0
	if label.horizontal_alignment == HORIZONTAL_ALIGNMENT_CENTER:
		aligned = spare * 0.5
	elif label.horizontal_alignment == HORIZONTAL_ALIGNMENT_RIGHT:
		aligned = spare
	var scrolled: float = label.get_v_scroll_bar().value if label.scroll_active else 0.0
	var x: float = clampf(left + aligned + before + across * 0.5, left, left + room)
	var top: float = frame.get_margin(SIDE_TOP) + label.get_line_offset(line) - scrolled
	return { "point": Vector2(x, top + label.get_line_height(line) * 0.5) }


static func _width(font: Font, font_size: int, words: String) -> float:
	return font.get_string_size(words, HORIZONTAL_ALIGNMENT_LEFT, -1, font_size).x
