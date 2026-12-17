extends RefCounted


static func said_by(node: Node) -> String:
	var own: String = drawn_by(node)
	if own.is_empty() and node is Control and not node is Label and not draws_a_list(node):
		var control: Control = node
		return control.atr(control.accessibility_name).strip_edges()
	return own


static func drawn_by(node: Node) -> String:
	var label: Label = node as Label
	if label != null:
		return _label_says(label)
	if draws_a_list(node):
		return "\n".join(lines_said_by(node))
	return _text_of(node)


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


static func copied_from(node: Node) -> Node:
	var chain: Array[Node] = copied_through(node)
	return null if chain.is_empty() else chain.back()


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
		var menu: PopupMenu = node
		for item: int in menu.item_count:
			_keep_item(item_says(menu, item), item, items)
	elif node is Tree:
		var tree: Tree = node
		_tree_rows(tree, tree.get_root(), tree.hide_root, items)
	return items


static func item_says(menu: PopupMenu, index: int) -> String:
	return _as_drawn(menu, menu.get_item_text(index), menu.get_item_auto_translate_mode(index))


static func masked(field: LineEdit) -> String:
	return field.secret_character.repeat(field.text.length())


static func draws_a_list(node: Node) -> bool:
	return (
		node is TabBar or node is MenuBar or node is ItemList or node is PopupMenu or node is Tree
	)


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


static func _as_drawn(
	node: Node, words: String, mode: Node.AutoTranslateMode = Node.AUTO_TRANSLATE_MODE_INHERIT
) -> String:
	match mode:
		Node.AUTO_TRANSLATE_MODE_ALWAYS:
			return node.tr(words)
		Node.AUTO_TRANSLATE_MODE_DISABLED:
			return words
	return node.atr(words)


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
	if node is RichTextLabel:
		var rich: RichTextLabel = node
		return _shown_part(rich.get_parsed_text(), rich.visible_characters)
	var text: Variant = node.get("text")
	if not text is String:
		return ""
	var words: String = text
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


static func _shown_part(words: String, drawn: int) -> String:
	return (words if drawn < 0 else words.substr(0, drawn)).strip_edges()
