extends RefCounted

const GdhQueries = preload("runtime_queries.gd")
const GdhReach = preload("runtime_reach.gd")
const GdhSayings = preload("runtime_sayings.gd")
const GdhSays = preload("runtime_says.gd")
const GdhWords = preload("runtime_words.gd")
const LISTED_CANDIDATES: int = 10
const NAMED_HIDDEN: int = 3


static func nothing_says(said: GdhSayings, root: Node, from: Node, wanted: String) -> Dictionary:
	return {
		"type": "error",
		"message":
		(
			'no control on screen%s says "%s", so nothing was clicked%s%s%s%s%s'
			% [
				said.under,
				wanted,
				_hidden_note(said.hidden),
				_outside_note(said.outside, root),
				_covered_note(said.covered, said.cover),
				_open_menu_note(root, wanted),
				_offered_note(from, said.drawn, said.areas),
			]
		),
	}


static func unclear_refusal(said: GdhSayings, wanted: String, which: Variant) -> Dictionary:
	var best: int = 0
	for at: int in said.targets.size():
		if said.ranks[at] == said.ranks[0] and said.insides[at] == said.insides[0]:
			best += 1
	if which != null or best <= 1:
		return {}
	var order: String = "" if best == said.targets.size() else ", best matches first"
	return {
		"type": "error",
		"message":
		(
			"%s, so which to click is not clear. Pass index, counting from 0%s: %s"
			% [
				described(best, said.ranks[0], wanted, said.under),
				order,
				_candidates(said.targets, said.lines),
			]
		),
	}


static func index_refusal(
	said: GdhSayings, wanted: String, which: Variant, index: int
) -> Dictionary:
	var given: String = str(index) if index >= 0 else str(which)
	var among: String = (
		'the only match on screen%s saying "%s" is index 0' % [said.under, wanted]
		if said.targets.size() == 1
		else (
			'the %d matches on screen%s saying "%s" are 0 to %d'
			% [said.targets.size(), said.under, wanted, said.targets.size() - 1]
		)
	)
	return {
		"type": "error",
		"message":
		"index %s picks nothing: %s: %s" % [given, among, _candidates(said.targets, said.lines)],
	}


static func stand_in_refusal(
	said: GdhSayings, wanted: String, which: Variant, index: int
) -> Dictionary:
	if which != null:
		return {}
	var target: Control = said.targets[index]
	var best_one: String = (
		"the one on screen," if said.targets.size() == 1 else "the best match on screen,"
	)
	var elsewhere: Dictionary = _exact_elsewhere(said, index)
	var elsewhere_nodes: Array[Node] = elsewhere["nodes"]
	if not said.wholes[index] and not elsewhere_nodes.is_empty():
		var elsewhere_as: Array[String] = elsewhere["as"]
		var kind: String = "control"
		if elsewhere_nodes.size() > said.exact_out_of_reach.size():
			kind = "button"
		return {
			"type": "error",
			"message":
			(
				(
					'no %s on screen%s says exactly "%s", so nothing was clicked: %s %s says it as '
					+ 'part of "%s", while %s. Pass index %d to press %s anyway'
				)
				% [
					kind,
					said.under,
					wanted,
					best_one,
					target.get_path(),
					shortened(said.lines[index]),
					_out_of_reach_exactly(elsewhere_nodes, elsewhere_as),
					index,
					target.get_path(),
				]
			),
		}
	if said.insides[index]:
		return {
			"type": "error",
			"message":
			(
				(
					'no control on screen%s says "%s" as a word of its own, so nothing was '
					+ 'clicked: %s %s has it only inside a longer word, "%s". Pass index %d to '
					+ "press %s anyway"
				)
				% [
					said.under,
					wanted,
					best_one,
					target.get_path(),
					shortened(said.lines[index]),
					index,
					target.get_path(),
				]
			),
		}
	if (
		not said.wholes[index]
		and target.get_mouse_filter_with_override() == Control.MOUSE_FILTER_IGNORE
	):
		return {
			"type": "error",
			"message":
			(
				(
					'no control on screen%s that takes a click says "%s", so nothing was clicked: '
					+ '%s %s says it as part of "%s" and lets the pointer through to what is under '
					+ "it. Pass index %d to click there anyway"
				)
				% [
					said.under,
					wanted,
					best_one,
					target.get_path(),
					shortened(said.lines[index]),
					index,
				]
			),
		}
	return {}


static func _exact_elsewhere(said: GdhSayings, index: int) -> Dictionary:
	var nodes: Array[Node] = said.exact_out_of_reach.duplicate()
	var as_what: Array[String] = said.out_of_reach_as.duplicate()
	for other: int in said.targets.size():
		var taking: bool = (
			said.targets[other].get_mouse_filter_with_override() != Control.MOUSE_FILTER_IGNORE
		)
		if other != index and said.wholes[other] and taking:
			nodes.append(said.targets[other])
			as_what.append("on screen, taking clicks but not an enabled button")
	return { "nodes": nodes, "as": as_what }


static func described(count: int, rank: int, wanted: String, under: String) -> String:
	var what: String = "button" if rank & GdhSayings.ENABLED_BUTTON else "control"
	var how: String = '"%s"' % wanted
	var plain: bool = true
	for words: String in GdhSays.alternatives(wanted):
		plain = plain and GdhSays.is_plain(words)
	if plain:
		how = ('exactly "%s"' if rank & GdhSayings.WHOLE else '"%s" as part of more') % wanted
	if count == 1:
		return "the one %s on screen%s saying %s" % [what, under, how]
	return "%d %ss on screen%s say %s" % [count, what, under, how]


static func passed_over(best: int, others: Array[int], one: bool) -> String:
	var lacking: int = 0
	for rank: int in others:
		var short: int = best & ~rank
		if short & GdhSayings.TAKES_POINTER:
			short &= ~GdhSayings.ENABLED_BUTTON
		lacking |= short
	var reasons: Array[String] = []
	if lacking & GdhSayings.TAKES_POINTER:
		reasons.append("takes no pointer input" if one else "take no pointer input")
	if lacking & GdhSayings.ENABLED_BUTTON:
		reasons.append("is not an enabled button" if one else "are not enabled buttons")
	if lacking & GdhSayings.WHOLE:
		reasons.append("says it as part of more" if one else "say it as part of more")
	if reasons.is_empty():
		return "says it only inside a longer word" if one else "say it only inside longer words"
	if reasons.size() == 1:
		return reasons[0]
	return "%s or %s" % [", ".join(reasons.slice(0, -1)), reasons[-1]]


static func _offered_note(from: Node, drawn: Array[Node], areas: Array[Rect2]) -> String:
	var open: Callable = func(button: Control) -> bool:
		var aim: Vector2 = button.size * 0.5
		return (
			GdhQueries.shown(button)
			and not GdhReach.off_screen(button, aim)
			and GdhReach.cover_of(button, drawn, areas, aim) == null
		)
	var words: String = GdhWords.pressable_words(from, open, LISTED_CANDIDATES)
	return "" if words.is_empty() else ". The buttons on screen say %s" % words


static func _hidden_note(hidden: Array[Node]) -> String:
	if hidden.is_empty():
		return ""
	var named: Array[String] = []
	for node: Node in hidden.slice(0, NAMED_HIDDEN):
		named.append("%s%s" % [node.get_path(), GdhReach.why_hidden(node)])
	if hidden.size() == 1:
		return ". 1 hidden control says it, %s" % named[0]
	return (
		". %d hidden controls say it, among them %s and %s"
		% [hidden.size(), ", ".join(named.slice(0, -1)), named[-1]]
	)


static func _outside_note(outside: int, root: Node) -> String:
	if outside == 0:
		return ""
	var note: String = (
		". %d control%s it outside what the screen shows"
		% [outside, " says" if outside == 1 else "s say"]
	)
	var window: Window = root as Window
	return note if window == null else note + GdhReach.no_window_note(window, window)


static func _covered_note(covered: int, cover: Node) -> String:
	if covered == 0:
		return ""
	if covered == 1:
		return ". 1 control says it under %s, which is drawn over it" % cover.get_path()
	return (
		". %d controls say it under what is drawn over them, such as %s"
		% [covered, cover.get_path()]
	)


static func _candidates(targets: Array[Control], said: Array[String]) -> String:
	var named: Array[String] = []
	for index: int in mini(targets.size(), LISTED_CANDIDATES):
		named.append('%d %s ("%s")' % [index, targets[index].get_path(), shortened(said[index])])
	if targets.size() > LISTED_CANDIDATES:
		named.append("and %d more" % (targets.size() - LISTED_CANDIDATES))
	return "; ".join(named)


static func _open_menu_note(root: Node, wanted: String) -> String:
	var pending: Array[Node] = [root]
	while not pending.is_empty():
		var node: Node = pending.pop_back()
		var menu: PopupMenu = node as PopupMenu
		if menu != null and menu.visible:
			for item: int in menu.item_count:
				var text: String = menu.get_item_text(item)
				if GdhSays.matches(text, wanted):
					var owner: Node = menu.get_parent()
					var named: Node = (
						owner if owner is MenuButton or owner is OptionButton else menu
					)
					return (
						(
							'. The open menu %s has an item saying it, "%s", which a click cannot '
							+ 'reach: choose it with runtime_input choose, path %s and text "%s"'
						)
						% [menu.get_path(), text, named.get_path(), text]
					)
		pending.append_array(node.get_children(true))
	return ""


static func shortened(words: String) -> String:
	var flat: String = words.replace("\n", " ").strip_edges()
	return flat if flat.length() <= 60 else flat.substr(0, 57) + "..."


static func _out_of_reach_exactly(nodes: Array[Node], why: Array[String]) -> String:
	var first: String = "%s, %s" % [nodes[0].get_path(), why[0]]
	if nodes.size() == 1:
		return "1 control says exactly that and cannot be clicked: %s" % first
	return "%d controls say exactly that and cannot be clicked, such as %s" % [nodes.size(), first]
