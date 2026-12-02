extends RefCounted
## The menu a choice is made from and the item in it, by what an item says or where it is in the
## list.

const GdhRead = preload("reading.gd")
const GdhSays = preload("runtime_says.gd")
const GdhWords = preload("runtime_words.gd")


## The menu [param node] is, or the one it holds: an OptionButton and a MenuButton keep theirs as an
## internal child a caller cannot name.
static func menu_of(node: Node) -> PopupMenu:
	var menu: PopupMenu = node as PopupMenu
	if menu != null:
		return menu
	if node.has_method("get_popup"):
		var held: Variant = node.call("get_popup")
		if held is PopupMenu:
			return held
	return null


## The items asked for, best first: the one at `index`, else whole words `text` exactly then
## case-insensitively, else every item `text` matches by the rules `says` has. Empty when nothing
## matches, and more than one when several match equally well.
static func wanted_items(menu: PopupMenu, params: Dictionary) -> Array[int]:
	if params.has("index"):
		var asked: int = GdhRead.as_int(params.get("index", -1), -1)
		return _items([asked] if asked >= 0 and asked < menu.get_item_count() else [])
	var wanted: String = str(params.get("text", ""))
	if wanted.is_empty():
		return _items([])
	# The items before the separators, because a heading can carry the same words as an item under
	# it. A separator is still looked for after, so a heading asked for by name is refused as one.
	var order: Array[int] = []
	for separators: bool in [false, true]:
		for index: int in menu.get_item_count():
			if menu.is_item_separator(index) == separators:
				order.append(index)
	var shown: Array[String] = []
	var held: Array[String] = []
	for index: int in order:
		shown.append(GdhWords.item_says(menu, index))
		held.append(menu.get_item_text(index))
	for words: Array[String] in [shown, held]:
		var at: int = _said_in_full(words, wanted)
		if at >= 0:
			return _items([order[at]])
	# Separators are left out: a pattern matching one beside the item it heads would tie the two.
	for words: Array[String] in [shown, held]:
		var matched: Array[int] = _matching(menu, order, words, wanted)
		if not matched.is_empty():
			return matched
	return _items([])


static func _said_in_full(words: Array[String], wanted: String) -> int:
	var at: int = words.find(wanted)
	if at >= 0:
		return at
	for index: int in words.size():
		if GdhSays.spaced(words[index]).nocasecmp_to(GdhSays.spaced(wanted)) == 0:
			return index
	return -1


static func _matching(
	menu: PopupMenu, order: Array[int], words: Array[String], wanted: String
) -> Array[int]:
	var matched: Array[int] = []
	var enabled: Array[int] = []
	for at: int in words.size():
		var index: int = order[at]
		if menu.is_item_separator(index) or not GdhSays.matches(words[at], wanted):
			continue
		matched.append(index)
		if not menu.is_item_disabled(index):
			enabled.append(index)
	return enabled if not enabled.is_empty() else matched


## [param indices] as a list of item numbers: a literal list is untyped and refused where a typed
## one is declared.
static func _items(indices: Array) -> Array[int]:
	var typed: Array[int] = []
	typed.assign(indices)
	return typed


## What the menu shows, for a refusal that names the choices: a titled separator marked as the
## heading it is.
static func items_of(menu: PopupMenu) -> Array[String]:
	var said: Array[String] = []
	for index: int in menu.get_item_count():
		var words: String = GdhWords.item_says(menu, index)
		if not menu.is_item_separator(index):
			said.append("%d: %s" % [index, words])
		elif not words.strip_edges().is_empty():
			said.append("%d: %s (a heading)" % [index, words])
	return said


static func open_the_menu(node: Node, menu: PopupMenu) -> bool:
	if menu.visible:
		return false
	if node.has_method("show_popup"):
		node.call("show_popup")
		return true
	menu.popup()
	return true
