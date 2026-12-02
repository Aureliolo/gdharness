extends RefCounted
## The one set of rules a find, a click and a wait match words by, so the three never disagree
## about which control a word names.

const GdhWords = preload("runtime_words.gd")
## Stands in for a bar written as `\|` while `says` is split: a private-use character no game's
## text uses.
const ESCAPED_BAR: String = ""
## How many splits [method alternatives] keeps. A find asks about two at once.
const SPLITS_KEPT: int = 8

static var _splits: Dictionary[String, Array] = {}
static var _globs: Dictionary[String, Array] = {}
## Every Unicode space separator but the plain space, built once.
static var _spaces: RegEx = null


static func says(node: Node, wanted: String) -> bool:
	return matches(GdhWords.said_by(node), wanted)


## A plain word is a contains and a pattern is a glob. Alternatives split at `|`. A space matches
## any space separator in [param said], spaced only after a looser match passes, since spacing
## every node is slow.
static func matches(said: String, wanted: String) -> bool:
	for glob: String in _loose(wanted):
		if said.matchn(glob):
			var shown: String = spaced(said)
			for words: String in alternatives(wanted):
				if shown.containsn(words) if is_plain(words) else shown.matchn(words):
					return true
			return false
	return false


## Each alternative of [param wanted] as a glob, open at both ends for plain words, every space as
## `?`. A text that matches once spaced matches this as written, so one that does not is answered
## without spacing it. Kept by what was written.
static func _loose(wanted: String) -> Array[String]:
	var kept: Variant = _globs.get(wanted)
	if kept != null:
		var globs: Array[String] = kept
		return globs
	var found: Array[String] = []
	for words: String in alternatives(wanted):
		found.append((("*%s*" % words) if is_plain(words) else words).replace(" ", "?"))
	if _globs.size() >= SPLITS_KEPT:
		_globs.clear()
	_globs[wanted] = found
	return found


## [param text] with every Unicode space separator as a plain space, one character for one so a
## place in the result is the same place in [param text]. All-ASCII text holds none and is returned
## as is: counting its UTF-8 bytes costs a quarter of the substitution.
static func spaced(text: String) -> String:
	if text.to_utf8_buffer().size() == text.length():
		return text
	if _spaces == null:
		var separators: String = (
			String.chr(0x00a0)
			+ String.chr(0x1680)
			+ String.chr(0x2000)
			+ "-"
			+ String.chr(0x200a)
			+ String.chr(0x202f)
			+ String.chr(0x205f)
			+ String.chr(0x3000)
		)
		_spaces = RegEx.create_from_string("[%s]" % separators)
	return _spaces.sub(text, " ", true)


## The alternatives [param wanted] names, split at every `|` not written `\|`. An empty one is
## dropped: a find widened it to `**`, which matches every node. Kept once split, since every node
## asks the same words. The array is shared and not to be changed.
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


## [param written] split at every `|` not written as `\|`, empty alternatives dropped. Shared with
## a find's name so the two arguments read a bar the same way.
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


## Whether [param pattern] is plain words, which a caller writes to mean "contains".
## [method String.matchn] answers nothing to it, as it does to words that are simply absent.
static func is_plain(pattern: String) -> bool:
	return not pattern.is_empty() and not pattern.contains("*") and not pattern.contains("?")


## [param wanted], a glob, open at both ends; "" when it is not a glob or is already open.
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


## [param wanted] as words on a screen: a backslash followed by n is a line break. Nothing on a
## screen says those two characters, so a break typed that way would otherwise read as not there.
static func as_said(wanted: String) -> String:
	return spaced(wanted.replace("\\n", "\n"))


## Where [param label] draws [param wanted], in its own space: {"point"} or {"unplaced"} with why.
## Godot gives only a character's line, so the place along it is the font's measure of the text
## before the words. Another font or an image on the line measures off.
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
