extends RefCounted
## What a node says to a player, read the way it is drawn: parsed rich text, typed-out part,
## translation, secret masks and list items. One module so a find, a read and a wait agree.


## What one node says, or "" for none. A `text` property is read directly, since the engine builds
## the property list afresh per call: over 3,500 nodes that took a watched game from 60 frames a
## second to 11. Labels are read first, as most of a screen is labels.
static func said_by(node: Node) -> String:
	var own: String = drawn_by(node)
	# A control showing a picture is named for a player who cannot see it, and a caller's words mean
	# that name: a click on "Away" found only the words around an icon tab.
	if own.is_empty() and node is Control and not node is Label and not draws_a_list(node):
		var control: Control = node
		return control.atr(control.accessibility_name).strip_edges()
	return own


## The words [param node] draws, without the name given for a player who cannot see it.
static func drawn_by(node: Node) -> String:
	var label: Label = node as Label
	if label != null:
		return _label_says(label)
	if draws_a_list(node):
		return "\n".join(lines_said_by(node))
	return _text_of(node)


## Every line [param node] draws for a player to read: a label's line or each item of a list
## control. Tab titles, list items, tree rows and menu items live in the control, not in `text`.
static func lines_said_by(node: Node) -> Array[String]:
	var lines: Array[String] = []
	if not draws_a_list(node):
		_keep(_text_of(node), lines)
		return lines
	var tree: Tree = node as Tree
	if tree != null and tree.column_titles_visible:
		var titles: Array[String] = []
		for column: int in tree.columns:
			_keep(node.atr(tree.get_column_title(column)), titles)
		_keep("  ".join(titles), lines)
	for entry: Dictionary in items_of(node):
		lines.append(str(entry["says"]))
	return lines


## The node [param node] is drawn as a copy of, or null: the nearest node above that draws the same
## words, followed up while that one is a copy. Outlines and glows are often labels holding offset
## copies. Drawn words only: a page root named for a screen reader draws nothing.
static func copied_from(node: Node) -> Node:
	var chain: Array[Node] = copied_through(node)
	return null if chain.is_empty() else chain.back()


## Every node above [param node] that it is drawn as a copy of, nearest first.
static func copied_through(node: Node) -> Array[Node]:
	var chain: Array[Node] = []
	var words: String = drawn_by(node)
	if words.is_empty():
		return chain
	var above: Node = node.get_parent()
	while above != null:
		var said: String = drawn_by(above)
		if not said.is_empty():
			if said != words:
				break
			chain.append(above)
		above = above.get_parent()
	return chain


## Each item [param node] draws as one of a list, as {"says", "item"}. Held apart so a click on a
## tab's title presses that tab, not whichever sits at the bar's middle.
static func items_of(node: Node) -> Array[Dictionary]:
	var items: Array[Dictionary] = []
	if node is TabBar:
		var bar: TabBar = node
		for tab: int in bar.tab_count:
			if not bar.is_tab_hidden(tab):
				_keep_item(node.atr(bar.get_tab_title(tab)), tab, items)
	elif node is MenuBar:
		var menus: MenuBar = node
		for menu: int in menus.get_menu_count():
			if not menus.is_menu_hidden(menu):
				_keep_item(node.atr(menus.get_menu_title(menu)), menu, items)
	elif node is ItemList:
		var list: ItemList = node
		for item: int in list.item_count:
			_keep_item(
				_as_drawn(node, list.get_item_text(item), list.get_item_auto_translate_mode(item)),
				item,
				items
			)
	elif node is PopupMenu:
		# A separator too, by its title: the popup draws a titled one as a heading over the items
		# below it, and one without a title says nothing and is dropped as an empty line.
		var menu: PopupMenu = node
		for item: int in menu.item_count:
			_keep_item(item_says(menu, item), item, items)
	elif node is Tree:
		var tree: Tree = node
		_tree_rows(tree, tree.get_root(), tree.hide_root, items)
	return items


## What item [param index] of [param menu] shows: the translation where it has one.
static func item_says(menu: PopupMenu, index: int) -> String:
	return _as_drawn(menu, menu.get_item_text(index), menu.get_item_auto_translate_mode(index))


## What a secret [param field] draws: one mask character per character. The words would hand a
## password to whoever reads the answer.
static func masked(field: LineEdit) -> String:
	return field.secret_character.repeat(field.text.length())


static func draws_a_list(node: Node) -> bool:
	return (
		node is TabBar or node is MenuBar or node is ItemList or node is PopupMenu or node is Tree
	)


## The quoted words of enabled buttons under [param from] that [param open] says a player could
## press, each once in drawn order: at most [param most], then "and more". A refusal offers them.
static func pressable_words(from: Node, open: Callable, most: int) -> String:
	var offered: Array[String] = []
	var pending: Array[Node] = [from]
	while not pending.is_empty():
		var node: Node = pending.pop_front()
		var button: BaseButton = node as BaseButton
		var words: String = (
			"" if button == null or button.disabled else said_by(button).strip_edges()
		)
		var quoted: String = '"%s"' % words
		if not words.is_empty() and not offered.has(quoted) and open.call(button):
			if offered.size() == most:
				return ", ".join(offered) + ", and more"
			offered.append(quoted)
		var children: Array[Node] = node.get_children(true)
		for index: int in range(children.size() - 1, -1, -1):
			pending.push_front(children[index])
	return ", ".join(offered)


static func _keep(line: String, into: Array[String]) -> void:
	var trimmed: String = line.strip_edges()
	if not trimmed.is_empty():
		into.append(trimmed)


static func _keep_item(line: String, item: Variant, into: Array[Dictionary]) -> void:
	var trimmed: String = line.strip_edges()
	if not trimmed.is_empty():
		into.append({ "says": trimmed, "item": item })


## [param words] as [param node] draws them: the translation rather than the key. [param mode] is
## an item's own setting, which the engine reads before the node's.
static func _as_drawn(
	node: Node, words: String, mode: Node.AutoTranslateMode = Node.AUTO_TRANSLATE_MODE_INHERIT
) -> String:
	match mode:
		Node.AUTO_TRANSLATE_MODE_ALWAYS:
			return node.tr(words)
		Node.AUTO_TRANSLATE_MODE_DISABLED:
			return words
	return node.atr(words)


## The rows of a tree from [param item] down, a row being its columns' text side by side. Nothing
## under a collapsed or hidden row, since neither is drawn. A hidden root is only where children
## hang.
static func _tree_rows(tree: Tree, item: TreeItem, skip: bool, into: Array[Dictionary]) -> void:
	if item == null or not item.visible:
		return
	if not skip:
		var cells: Array[String] = []
		for column: int in tree.columns:
			_keep(cell_says(tree, item, column), cells)
		_keep_item("  ".join(cells), item, into)
		if item.collapsed:
			return
	var child: TreeItem = item.get_first_child()
	while child != null:
		_tree_rows(tree, child, false, into)
		child = child.get_next()


static func cell_says(tree: Tree, item: TreeItem, column: int) -> String:
	return _as_drawn(tree, item.get_text(column), item.get_auto_translate_mode(column))


static func _text_of(node: Node) -> String:
	var label: Label = node as Label
	if label != null:
		return _label_says(label)
	# A RichTextLabel's text is its markup under BBCode, which nobody reads. The parsed text is what
	# is
	# drawn and holds what append_text() added, already translated.
	if node is RichTextLabel:
		var rich: RichTextLabel = node
		return _shown_part(rich.get_parsed_text(), rich.visible_characters)
	var text: Variant = node.get("text")
	if not text is String:
		return ""
	var words: String = text
	# What somebody typed is drawn as typed, never translated. An empty field draws its placeholder,
	# which is what a player reads it by.
	if node is LineEdit:
		var field: LineEdit = node
		if words.is_empty():
			return field.atr(field.placeholder_text).strip_edges()
		return masked(field) if field.secret else words.strip_edges()
	if node is TextEdit:
		var area: TextEdit = node
		return (area.atr(area.placeholder_text) if words.is_empty() else words).strip_edges()
	words = node.atr(words)
	if node is Label3D:
		var sign_text: Label3D = node
		return (words.to_upper() if sign_text.uppercase else words).strip_edges()
	return words.strip_edges()


static func _label_says(label: Label) -> String:
	var words: String = label.atr(label.text)
	return _shown_part(words.to_upper() if label.uppercase else words, label.visible_characters)


## As much of [param words] as is drawn: a label typing a line shows [param drawn] characters, -1 is
## all. Read whole, a wait was met on the first frame of a line being typed out.
static func _shown_part(words: String, drawn: int) -> String:
	return (words if drawn < 0 else words.substr(0, drawn)).strip_edges()
