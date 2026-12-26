extends RefCounted

const GdhItems = preload("runtime_items.gd")
const GdhQueries = preload("runtime_queries.gd")
const GdhReach = preload("runtime_reach.gd")
const GdhRead = preload("reading.gd")
const GdhRefusals = preload("runtime_target_refusals.gd")
const GdhSayings = preload("runtime_sayings.gd")
const GdhSays = preload("runtime_says.gd")
const GdhValues = preload("runtime_values.gd")
const GdhWords = preload("runtime_words.gd")


static func control_saying(
	root: Node, root_path: String, wanted: String, which: Variant
) -> Dictionary:
	var reached: Dictionary = GdhValues.node_at(root, root_path)
	if reached.has("message"):
		return reached
	var from: Node = reached["node"]
	var said: GdhSayings = GdhSayings.new()
	said.under = "" if root_path == "/root" else " under %s" % root_path
	_collect_saying(from, wanted, said)
	said.drawn = GdhReach.pointer_takers(root)
	said.areas = GdhReach.areas_of(said.drawn)
	_sort_reachable(said)
	_arrange_open(said)

	if said.targets.is_empty():
		return GdhRefusals.nothing_says(said, root, from, wanted)
	var unclear: Dictionary = GdhRefusals.unclear_refusal(said, wanted, which)
	if unclear.has("message"):
		return unclear
	var index: int = 0 if which == null else GdhRead.as_int(which, -1)
	if index < 0 or index >= said.targets.size():
		return GdhRefusals.index_refusal(said, wanted, which, index)
	var stand_in: Dictionary = GdhRefusals.stand_in_refusal(said, wanted, which, index)
	if stand_in.has("message"):
		return stand_in
	return _chosen(said, wanted, which, index)


static func _collect_saying(start: Node, wanted: String, said: GdhSayings) -> void:
	var pending: Array[Node] = [start]
	while not pending.is_empty():
		var node: Node = pending.pop_front()
		if node is Control and GdhSays.says(node, wanted):
			_collect_match(node, wanted, said)
		var children: Array[Node] = node.get_children(true)
		for index: int in range(children.size() - 1, -1, -1):
			pending.push_front(children[index])


static func _collect_match(node: Node, wanted: String, said: GdhSayings) -> void:
	if not GdhQueries.shown(node):
		said.hidden.append(node)
		if _says_exactly(GdhWords.said_by(node), wanted):
			said.exact_out_of_reach.append(node)
			said.out_of_reach_as.append("hidden")
	elif GdhWords.draws_a_list(node):
		_collect_items(node, wanted, said)
	else:
		_collect_control(node, wanted, said)


static func _collect_items(node: Node, wanted: String, said: GdhSayings) -> void:
	var drawing: Control = node
	for entry: Dictionary in GdhWords.items_of(drawing):
		var words: String = entry["says"]
		if not GdhSays.matches(words, wanted):
			continue
		var whole: bool = _says_exactly(words, wanted)
		var drawn_at_now: Rect2 = GdhItems.item_rect(drawing, entry["item"], wanted)
		said.matched.append(drawing)
		said.said.append(words)
		said.exact.append(whole)
		said.inside.append(not whole and _inside_a_word(words, wanted))
		said.items.append(entry["item"])
		said.aims.append(
			(
				drawing.size * 0.5
				if drawn_at_now.size == Vector2.ZERO
				else drawn_at_now.get_center()
			)
		)


static func _collect_control(node: Node, wanted: String, said: GdhSayings) -> void:
	var control: Control = node
	var target: Control = _pressed_through(control)
	var words: String = GdhWords.said_by(node)
	var whole: bool = _says_exactly(words, wanted)
	var buried: bool = not whole and _inside_a_word(words, wanted)
	var at: int = said.matched.find(target)
	if at == -1:
		said.matched.append(target)
		said.said.append(words)
		said.exact.append(whole)
		said.inside.append(buried)
		said.items.append(null)
		said.aims.append(target.size * 0.5)
	elif (whole and not said.exact[at]) or (said.inside[at] and not buried):
		said.said[at] = words
		said.exact[at] = whole
		said.inside[at] = buried


static func _sort_reachable(said: GdhSayings) -> void:
	for index: int in said.matched.size():
		if GdhReach.off_screen(said.matched[index], said.aims[index]):
			said.outside += 1
			if said.exact[index]:
				said.exact_out_of_reach.append(said.matched[index])
				said.out_of_reach_as.append("outside what the screen shows")
			continue
		var over: Node = GdhReach.cover_of(
			said.matched[index],
			said.drawn,
			said.areas,
			said.aims[index],
		)
		if over == null:
			said.open.append(index)
			continue
		said.covered += 1
		if said.exact[index]:
			said.exact_out_of_reach.append(said.matched[index])
			said.out_of_reach_as.append("under %s, which is drawn over it" % over.get_path())
		if said.cover == null:
			said.cover = over


static func _arrange_open(said: GdhSayings) -> void:
	var matched: Array[Control] = said.matched
	var exact: Array[bool] = said.exact
	var inside: Array[bool] = said.inside
	said.open.sort_custom(
		func(a: int, b: int) -> bool:
			if inside[a] != inside[b]:
				return inside[b]
			var first: int = _rank(matched[a], exact[a])
			var second: int = _rank(matched[b], exact[b])
			return first > second or (first == second and a < b)
	)
	for index: int in said.open:
		said.targets.append(matched[index])
		said.ranks.append(_rank(matched[index], exact[index]))
		said.lines.append(said.said[index])
		said.wholes.append(exact[index])
		said.insides.append(inside[index])
		said.picked_items.append(said.items[index])


static func _chosen(said: GdhSayings, wanted: String, which: Variant, index: int) -> Dictionary:
	var found: Dictionary = { "says": wanted, "index": index, "of": said.targets.size() }
	if not said.wholes[index]:
		found["partOf"] = GdhRefusals.shortened(said.lines[index])
	if which == null and said.targets.size() > 1:
		var others: String = (
			"the other one on screen %s" % GdhRefusals.passed_over(
				said.ranks[0],
				said.ranks.slice(1),
				true,
			)
			if said.targets.size() == 2
			else (
				"the other %d on screen %s"
				% [
					said.targets.size() - 1,
					GdhRefusals.passed_over(said.ranks[0], said.ranks.slice(1), false),
				]
			)
		)
		var first: String = GdhRefusals.described(1, said.ranks[0], wanted, said.under)
		found["picked"] = "%s, and %s" % [first, others]
	if said.covered > 0:
		found["covered"] = said.covered
	var target: Control = said.targets[index]
	var answer: Dictionary = { "path": str(target.get_path()), "found": found }
	if said.picked_items[index] != null:
		answer["item"] = said.picked_items[index]
		found["item"] = GdhItems.item_named(target, said.picked_items[index], said.lines[index])
	return answer


static func _rank(target: Control, whole: bool) -> int:
	var button: BaseButton = target as BaseButton
	var reached: bool = GdhReach.pointer_turned_off_by(target) == null
	return (
		(GdhSayings.TAKES_POINTER if reached else 0)
		+ (GdhSayings.ENABLED_BUTTON if reached and button != null and not button.disabled else 0)
		+ (GdhSayings.WHOLE if whole else 0)
	)


static func _says_exactly(written: String, wanted: String) -> bool:
	var said: String = GdhSays.spaced(written)
	for words: String in GdhSays.alternatives(wanted):
		if not GdhSays.is_plain(words):
			if GdhSays.globbed(said, words):
				return true
			continue
		var looked_for: String = words.strip_edges()
		if said.strip_edges().nocasecmp_to(looked_for) == 0:
			return true
		for line: String in said.split("\n"):
			if line.strip_edges().nocasecmp_to(looked_for) == 0:
				return true
	return false


static func _inside_a_word(written: String, wanted: String) -> bool:
	var said: String = GdhSays.spaced(written).to_lower()
	var found: bool = false
	for words: String in GdhSays.alternatives(wanted):
		var looked_for: String = words.to_lower()
		if not GdhSays.is_plain(words) or not _in_a_word(looked_for.unicode_at(0)):
			return false
		var at: int = said.find(looked_for)
		while at >= 0:
			found = true
			if at == 0 or not _in_a_word(said.unicode_at(at - 1)):
				return false
			at = said.find(looked_for, at + 1)
	return found


static func _in_a_word(code: int) -> bool:
	var character: String = String.chr(code)
	return (
		character.to_lower() != character.to_upper() or character.is_valid_int() or character == "_"
	)


static func _pressed_through(control: Control) -> Control:
	var walk: Node = control
	while walk != null and not (walk is Viewport):
		if walk is BaseButton:
			var pressed: BaseButton = walk
			return pressed
		walk = walk.get_parent()
	return control
