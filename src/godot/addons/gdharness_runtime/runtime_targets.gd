extends RefCounted
## Which control a click means when it names the control by the words on it rather than by path.

const GdhItems = preload("runtime_items.gd")
const GdhQueries = preload("runtime_queries.gd")
const GdhRead = preload("reading.gd")
const GdhSays = preload("runtime_says.gd")
const GdhScreen = preload("runtime_screen.gd")
const GdhValues = preload("runtime_values.gd")
const GdhWords = preload("runtime_words.gd")
const LISTED_CANDIDATES: int = 10
const NAMED_HIDDEN: int = 3
const PROCESS_MODES: Dictionary[int, String] = {
	Node.PROCESS_MODE_INHERIT: "INHERIT",
	Node.PROCESS_MODE_PAUSABLE: "PAUSABLE",
	Node.PROCESS_MODE_WHEN_PAUSED: "WHEN_PAUSED",
	Node.PROCESS_MODE_ALWAYS: "ALWAYS",
	Node.PROCESS_MODE_DISABLED: "DISABLED",
}
## The viewport size a game started without a window gets, whatever the project says, and the usual
## reason a control is out of reach.
const HEADLESS_VIEWPORT: Vector2 = Vector2(64, 64)
## What a match's rank is made of, one bit each, the highest deciding first.
const TAKES_POINTER: int = 4
const ENABLED_BUTTON: int = 2
const WHOLE: int = 1


## The control a click by [param wanted] words presses, as {"path", "found"} or a {"type",
## "message"} refusal. A match inside a button presses the button. Ties at the best rank are
## refused, each named by the [param which] that picks it.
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
	said.drawn = _pointer_takers(root)
	said.areas = _areas_of(said.drawn)
	_sort_reachable(said)
	_arrange_open(said)

	if said.targets.is_empty():
		return _nothing_says(said, root, from, wanted)
	var unclear: Dictionary = _unclear_refusal(said, wanted, which)
	if unclear.has("message"):
		return unclear
	var index: int = 0 if which == null else GdhRead.as_int(which, -1)
	if index < 0 or index >= said.targets.size():
		return _index_refusal(said, wanted, which, index)
	var stand_in: Dictionary = _stand_in_refusal(said, wanted, which, index)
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
	# Each item a match of its own, so one tab's words match as a whole and the index picks between
	# two items saying them.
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
		# An item drawn nowhere yet, scrolled out of its list, is judged at the list's
		# middle, which is where the click scrolls it towards.
		said.aims.append(
			(
				drawing.size * 0.5
				if drawn_at_now.size == Vector2.ZERO
				else drawn_at_now.get_center()
			)
		)


## Files [param node], which says the words, under the control a click on it presses. Two controls
## pressed through the same one are one match, kept as the better.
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
		if _off_screen(said.matched[index], said.aims[index]):
			said.outside += 1
			if said.exact[index]:
				said.exact_out_of_reach.append(said.matched[index])
				said.out_of_reach_as.append("outside what the screen shows")
			continue
		var over: Node = _cover_of(said.matched[index], said.drawn, said.areas, said.aims[index])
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
	# Stable, so matches of one rank keep their drawn order. Words only inside longer words come
	# after everything else, or a card is pressed over a control saying exactly the words.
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


static func _nothing_says(said: GdhSayings, root: Node, from: Node, wanted: String) -> Dictionary:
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


static func _unclear_refusal(said: GdhSayings, wanted: String, which: Variant) -> Dictionary:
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
				_described(best, said.ranks[0], wanted, said.under),
				order,
				_candidates(said.targets, said.lines),
			]
		),
	}


static func _index_refusal(
	said: GdhSayings, wanted: String, which: Variant, index: int
) -> Dictionary:
	# A number arrives from JSON as a float, so 5 would be quoted back as 5.0.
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


## Each stand-in is pressed only when asked for by index.
static func _stand_in_refusal(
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
					_shortened(said.lines[index]),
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
					_shortened(said.lines[index]),
					index,
					target.get_path(),
				]
			),
		}
	# Words in a sentence on a control that lets the pointer through: the press lands on whatever is
	# under it, which the words do not name.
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
					_shortened(said.lines[index]),
					index,
				]
			),
		}
	return {}


## The controls saying exactly the words that the match at [param index] stands in for, as
## `{"nodes", "as"}`: where each is and why a click would not go there.
static func _exact_elsewhere(said: GdhSayings, index: int) -> Dictionary:
	# A match saying the words as part of more, while another control says exactly them, is a
	# stand-in for that one. Pressed only when asked for by index.
	var nodes: Array[Node] = said.exact_out_of_reach.duplicate()
	var as_what: Array[String] = said.out_of_reach_as.duplicate()
	# On screen only when it takes clicks itself: a heading saying exactly "Onward" beside a button
	# saying "Onward now" is not what a click on "Onward" is for.
	for other: int in said.targets.size():
		var taking: bool = (
			said.targets[other].get_mouse_filter_with_override() != Control.MOUSE_FILTER_IGNORE
		)
		if other != index and said.wholes[other] and taking:
			nodes.append(said.targets[other])
			as_what.append("on screen, taking clicks but not an enabled button")
	return { "nodes": nodes, "as": as_what }


static func _chosen(said: GdhSayings, wanted: String, which: Variant, index: int) -> Dictionary:
	var found: Dictionary = { "says": wanted, "index": index, "of": said.targets.size() }
	if not said.wholes[index]:
		found["partOf"] = _shortened(said.lines[index])
	if which == null and said.targets.size() > 1:
		var others: String = (
			"the other one on screen %s" % _passed_over(said.ranks[0], said.ranks.slice(1), true)
			if said.targets.size() == 2
			else (
				"the other %d on screen %s"
				% [said.targets.size() - 1, _passed_over(said.ranks[0], said.ranks.slice(1), false)]
			)
		)
		found["picked"] = "%s, and %s" % [_described(1, said.ranks[0], wanted, said.under), others]
	if said.covered > 0:
		found["covered"] = said.covered
	var target: Control = said.targets[index]
	var answer: Dictionary = { "path": str(target.get_path()), "found": found }
	if said.picked_items[index] != null:
		answer["item"] = said.picked_items[index]
		found["item"] = GdhItems.item_named(target, said.picked_items[index], said.lines[index])
	return answer


## How good a match [param target] is for a click: a reachable control, then an enabled button,
## then the whole of its words over a part. A disabled button ranks as no button, since a click on
## it presses nothing and would tie with an enabled one saying the same words.
static func _rank(target: Control, whole: bool) -> int:
	var button: BaseButton = target as BaseButton
	var reached: bool = pointer_turned_off_by(target) == null
	return (
		(TAKES_POINTER if reached else 0)
		+ (ENABLED_BUTTON if reached and button != null and not button.disabled else 0)
		+ (WHOLE if whole else 0)
	)


## The control whose `mouse_behavior_recursive` keeps the pointer from [param control], itself or
## the nearest above, or null. Read from the engine's answer, since a control below can turn it
## back on and the setting stops at a parent that is not a Control.
static func pointer_turned_off_by(control: Control) -> Control:
	if (
		control.mouse_filter == Control.MOUSE_FILTER_IGNORE
		or control.get_mouse_filter_with_override() != Control.MOUSE_FILTER_IGNORE
	):
		return null
	var deciding: Control = control
	while (
		deciding.mouse_behavior_recursive == Control.MOUSE_BEHAVIOR_INHERITED
		and deciding.get_parent() is Control
	):
		deciding = deciding.get_parent()
	return deciding


## Whether one of [param wanted]'s alternatives is the whole of [param said], or the whole of one of
## its lines. A card is a title over a description: run together, "GLOW" over "glows 3" said GLOW
## only as part of more. A glob is matched against the whole text already, so its matches are whole.
static func _says_exactly(written: String, wanted: String) -> bool:
	var said: String = GdhSays.spaced(written)
	for words: String in GdhSays.alternatives(wanted):
		if not GdhSays.is_plain(words):
			if said.matchn(words):
				return true
			continue
		var looked_for: String = words.strip_edges()
		if said.strip_edges().nocasecmp_to(looked_for) == 0:
			return true
		for line: String in said.split("\n"):
			if line.strip_edges().nocasecmp_to(looked_for) == 0:
				return true
	return false


## Whether [param written] has the plain words [param wanted] asks for only inside longer words,
## never starting where a word starts: "away" in "Faraway". Words starting a longer one, "Recruit"
## in "Recruits", and anything matched by a pattern count as said.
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


## Whether the character [param code] is part of a word: a letter, a digit or an underscore. A
## letter is told by having a case, so scripts without one count as breaks between words.
static func _in_a_word(code: int) -> bool:
	var character: String = String.chr(code)
	return (
		character.to_lower() != character.to_upper() or character.is_valid_int() or character == "_"
	)


static func _described(count: int, rank: int, wanted: String, under: String) -> String:
	var what: String = "button" if rank & ENABLED_BUTTON else "control"
	var how: String = '"%s"' % wanted
	var plain: bool = true
	for words: String in GdhSays.alternatives(wanted):
		plain = plain and GdhSays.is_plain(words)
	if plain:
		how = ('exactly "%s"' if rank & WHOLE else '"%s" as part of more') % wanted
	if count == 1:
		return "the one %s on screen%s saying %s" % [what, under, how]
	return "%d %ss on screen%s say %s" % [count, what, under, how]


## Why the matches ranked [param others] were passed over for the one ranked [param best], said of
## one when [param one]. Worded from what the code knows, whether a control is an enabled button: a
## card taking clicks in its own `gui_input` is not one, and calling it unpressable was a guess.
static func _passed_over(best: int, others: Array[int], one: bool) -> String:
	var lacking: int = 0
	for rank: int in others:
		var short: int = best & ~rank
		# One the pointer cannot reach is never ranked a button, so that is the whole of why.
		if short & TAKES_POINTER:
			short &= ~ENABLED_BUTTON
		lacking |= short
	var reasons: Array[String] = []
	if lacking & TAKES_POINTER:
		reasons.append("takes no pointer input" if one else "take no pointer input")
	if lacking & ENABLED_BUTTON:
		reasons.append("is not an enabled button" if one else "are not enabled buttons")
	if lacking & WHOLE:
		reasons.append("says it as part of more" if one else "say it as part of more")
	# Ranked level with the best, a match was passed over for having the words only inside longer
	# ones.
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
			and not _off_screen(button, aim)
			and _cover_of(button, drawn, areas, aim) == null
		)
	var words: String = GdhWords.pressable_words(from, open, LISTED_CANDIDATES)
	return "" if words.is_empty() else ". The buttons on screen say %s" % words


## What to add to a refusal when words matched hidden controls: a count and the first few by path
## with what hides each. The control saying the words is rarely the node a game hides.
static func _hidden_note(hidden: Array[Node]) -> String:
	if hidden.is_empty():
		return ""
	var named: Array[String] = []
	for node: Node in hidden.slice(0, NAMED_HIDDEN):
		named.append("%s%s" % [node.get_path(), why_hidden(node)])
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
	return note if window == null else note + no_window_note(window, window)


## What to add to a refusal about a point outside the viewport when nobody gave this game a window,
## which the rect alone does not say. Only the engine's own 64 by 64 is answered so: a game the
## runtime started headless has the project's window size, which would not reach the control either.
static func no_window_note(viewport: Viewport, root: Window) -> String:
	if viewport != root or root.can_draw():
		return ""
	var size: Vector2 = viewport.get_visible_rect().size
	if size == HEADLESS_VIEWPORT:
		return (
			". This game has no window, and a game with no window has a 64 by 64 viewport whatever "
			+ "the project settings say: run it with a window to reach this control"
		)
	return (
		". This game has no window, and its viewport is %d by %d" % [roundi(size.x), roundi(size.y)]
	)


static func _covered_note(covered: int, cover: Node) -> String:
	if covered == 0:
		return ""
	if covered == 1:
		return ". 1 control says it under %s, which is drawn over it" % cover.get_path()
	return (
		". %d controls say it under what is drawn over them, such as %s"
		% [covered, cover.get_path()]
	)


## [param control], or the button holding it when it is not one itself, which is what a click on
## its words means.
static func _pressed_through(control: Control) -> Control:
	var walk: Node = control
	while walk != null and not (walk is Viewport):
		if walk is BaseButton:
			var pressed: BaseButton = walk
			return pressed
		walk = walk.get_parent()
	return control


static func drawn_over(target: Control) -> Node:
	var drawn: Array[Node] = _pointer_takers(target.get_tree().root)
	return _cover_of(target, drawn, _areas_of(drawn), target.size * 0.5)


## Why [param node] is not visible, as a parenthesis after its path: each hiding node nearest
## first, and what has taken its place (what a click at its centre reaches). "" when nothing on
## the way up hides it.
static func why_hidden(node: Node) -> String:
	var hiding: Array[Node] = _hiding(node)
	if hiding.is_empty():
		return ""
	var named: Array[String] = []
	for one: Node in hiding:
		if one == node:
			named.append("its own visible is false")
		else:
			named.append("%s is hidden%s" % [one.get_path(), "" if named.is_empty() else " too"])
	var control: Control = node as Control
	var instead: Node = null if control == null else drawn_at(control)
	if instead != null:
		return (
			" (%s, and a click where it would be reaches %s)"
			% [", and ".join(named), instead.get_path()]
		)
	var outermost: Node = hiding.back()
	var beside: Array[String] = []
	var parent: Node = outermost.get_parent()
	if parent != null:
		for sibling: Node in parent.get_children():
			if sibling != outermost and _shown(sibling):
				beside.append(str(sibling.get_path()))
	return " (%s%s)" % [", and ".join(named), _shown_beside(beside, outermost)]


## What a click at the centre of [param target], which is hidden, would reach instead, or null: the
## topmost thing there that takes the pointer in any draw order, never a node holding the target.
static func drawn_at(target: Control) -> Node:
	var drawn: Array[Node] = _pointer_takers(target.get_tree().root)
	var point: Vector2 = _centre_of(target)
	var none: Dictionary[ScrollContainer, Vector2] = {}
	var viewport: Viewport = target.get_viewport()
	var best: Control = null
	for each: Node in drawn:
		var window: Window = each as Window
		if window != null:
			if _window_over(target, point, window):
				return window
			continue
		var control: Control = each
		if control.is_ancestor_of(target) or target.is_ancestor_of(control):
			continue
		if control.get_viewport() != viewport or not _holds(control, point):
			continue
		if _clipped_away(control, point, none):
			continue
		if best == null or _drawn_above(control, best):
			best = control
	return best


static func _drawn_above(control: Control, other: Control) -> bool:
	var layer: int = _layer_of(control)
	var other_layer: int = _layer_of(other)
	return layer > other_layer or (layer == other_layer and control.is_greater_than(other))


## `", and A, B and C are shown beside N"` for [param beside] and the hidden node [param hidden].
## It names three at most and counts the rest.
static func _shown_beside(beside: Array[String], hidden: Node) -> String:
	if beside.is_empty():
		return ""
	var at: String = str(hidden.get_path())
	if beside.size() == 1:
		return ", and %s is shown beside %s" % [beside[0], at]
	var listed: Array[String] = beside.slice(0, 3)
	var rest: int = beside.size() - listed.size()
	if rest > 0:
		return ", and %s and %d more are shown beside %s" % [", ".join(listed), rest, at]
	var last: String = listed.pop_back()
	return ", and %s and %s are shown beside %s" % [", ".join(listed), last, at]


## The nodes whose visible is false and keeps [param node] from being drawn, nearest first. Walked
## the way the engine inherits visibility, not by parent: an item under a plain Node is drawn from
## its canvas layer whatever a control above that Node says.
static func _hiding(node: Node) -> Array[Node]:
	var hiding: Array[Node] = []
	var at: Node = node
	while at != null:
		var item: CanvasItem = at as CanvasItem
		var spatial: Node3D = at as Node3D
		if item != null:
			if not item.visible:
				hiding.append(item)
			var above: CanvasItem = item.get_parent() as CanvasItem
			if above != null:
				at = above
				continue
			var layer: CanvasLayer = item.get_canvas_layer_node()
			if layer != null and not layer.visible:
				hiding.append(layer)
			at = item.get_viewport()
		elif spatial != null:
			if not spatial.visible:
				hiding.append(spatial)
			at = spatial.get_parent_node_3d()
			if at == null:
				at = spatial.get_viewport()
		else:
			var window: Window = at as Window
			if window != null and not window.visible:
				hiding.append(window)
			at = null
	return hiding


static func _shown(node: Node) -> bool:
	var item: CanvasItem = node as CanvasItem
	if item != null:
		return item.is_visible_in_tree()
	var spatial: Node3D = node as Node3D
	if spatial != null:
		return spatial.is_visible_in_tree()
	var layer: CanvasLayer = node as CanvasLayer
	if layer != null:
		return layer.visible
	return false


## Everything in the tree [param root] heads that a pointer can land on: each control on screen
## that does not let the pointer through, and each window embedded in another.
static func _pointer_takers(root: Node) -> Array[Node]:
	var found: Array[Node] = []
	var pending: Array[Node] = [root]
	while not pending.is_empty():
		var node: Node = pending.pop_back()
		var control: Control = node as Control
		var window: Window = node as Window
		if control != null:
			if not control.is_visible_in_tree():
				continue
			if control.get_mouse_filter_with_override() != Control.MOUSE_FILTER_IGNORE:
				found.append(control)
		elif window != null and window != root:
			if not window.visible:
				continue
			if window.is_embedded():
				found.append(window)
		pending.append_array(node.get_children(true))
	return found


## The box each of [param drawn] takes up in its viewport, however turned or scaled. Worked out
## once per click, since a plain word on a screen of prose matches a hundred labels.
static func _areas_of(drawn: Array[Node]) -> Array[Rect2]:
	var areas: Array[Rect2] = []
	for each: Node in drawn:
		var window: Window = each as Window
		if window != null:
			areas.append(Rect2(window.position, window.size))
		else:
			var control: Control = each
			areas.append(
				control.get_global_transform_with_canvas() * Rect2(Vector2.ZERO, control.size)
			)
	return areas


## What a pointer at [param aim] in [param target] reaches instead of it, or null, in the engine's
## order: an embedded window, a higher canvas layer, then later in the tree. A target its container
## clips away is judged where the click scrolls it to.
static func _cover_of(
	target: Control, drawn: Array[Node], areas: Array[Rect2], aim: Vector2
) -> Node:
	var viewport: Viewport = target.get_viewport()
	var moves: Dictionary[ScrollContainer, Vector2] = _scrolls_for(target)
	var point: Vector2 = target.get_global_transform_with_canvas() * aim + _moved_by(target, moves)
	var layer: int = _layer_of(target)
	for at: int in drawn.size():
		var other: Node = drawn[at]
		var window: Window = other as Window
		if window != null:
			if _window_over(target, point, window):
				return window
			continue
		var control: Control = other
		# The point where this control is now, which is where the scroll will carry it to the point.
		var before: Vector2 = point - _moved_by(control, moves)
		if not areas[at].has_point(before):
			continue
		if control == target or control.is_ancestor_of(target) or target.is_ancestor_of(control):
			continue
		if control.get_viewport() != viewport:
			continue
		var its_layer: int = _layer_of(control)
		if its_layer < layer or (its_layer == layer and not control.is_greater_than(target)):
			continue
		if _holds(control, before) and not _clipped_away(control, point, moves):
			return control
	return null


static func _centre_of(target: Control) -> Vector2:
	return target.get_global_transform_with_canvas() * (target.size * 0.5)


## How far the click moves what each ScrollContainer holding [param target] holds, to bring it into
## view: empty when no container clips it away.
static func _scrolls_for(target: Control) -> Dictionary[ScrollContainer, Vector2]:
	var none: Dictionary[ScrollContainer, Vector2] = {}
	var centre: Vector2 = _centre_of(target)
	if not _clipped_away(target, centre, none):
		return none
	return _where_it_lands(target, centre)


## How far the scrolls in [param moves] carry [param node]: the sum over the containers holding it,
## and nothing for a container itself, which stays where it is while what it holds moves.
static func _moved_by(node: Node, moves: Dictionary[ScrollContainer, Vector2]) -> Vector2:
	var moved: Vector2 = Vector2.ZERO
	for holder: ScrollContainer in moves:
		if holder.is_ancestor_of(node):
			moved += moves[holder]
	return moved


## Whether the embedded [param window] is drawn over [param point], the target's centre carried
## out to the window's embedder. It must hold the point and, when both embed in one place, be
## stacked above the target's window. The embedder lists windows bottom up.
static func _window_over(target: Control, point: Vector2, window: Window) -> bool:
	# Not passed over for holding the target in the tree: a window under an embedded window is
	# embedded beside it, not in it. The target's own window is the step out below, never over it.
	if window.get_parent() == null:
		return false
	var host: Viewport = GdhScreen.embedder_of(window)
	for step: Dictionary in GdhScreen.steps_out(target.get_viewport(), point):
		if step["viewport"] != host:
			continue
		var there: Vector2 = step["point"]
		if not Rect2(window.position, window.size).has_point(there):
			return false
		var through: Variant = step["through"]
		if not through is Window:
			return true
		var own: Window = through
		var stacked: Array[Window] = host.get_embedded_subwindows()
		return stacked.find(window) > stacked.find(own)
	return false


static func _holds(control: Control, point: Vector2) -> bool:
	var placed: Transform2D = control.get_global_transform_with_canvas()
	# A control scaled to nothing holds no point, and inverting its transform is an engine error.
	if is_zero_approx(placed.determinant()):
		return false
	# The rectangle, which is the engine's own answer unless a script overrides `_has_point`. The
	# engine does not offer the overridden answer to scripts.
	return Rect2(Vector2.ZERO, control.size).has_point(placed.affine_inverse() * point)


## How far each ScrollContainer holding [param target] moves what it holds once the click has
## scrolled [param target], centred at [param point], into view: as little as puts the whole of it
## inside each, innermost first. Only a ScrollContainer, since that is all a click scrolls.
static func _where_it_lands(
	target: Control, point: Vector2
) -> Dictionary[ScrollContainer, Vector2]:
	var drawn: Transform2D = target.get_global_transform_with_canvas()
	var half: Vector2 = (drawn * Rect2(Vector2.ZERO, target.size)).size * 0.5
	var moves: Dictionary[ScrollContainer, Vector2] = {}
	var landed: Vector2 = point
	var walk: CanvasItem = _drawn_inside(target)
	while walk != null:
		var holder: ScrollContainer = walk as ScrollContainer
		if holder != null:
			var shown: Rect2 = (
				holder.get_global_transform_with_canvas() * Rect2(Vector2.ZERO, holder.size)
			)
			var low: Vector2 = shown.position + half
			var high: Vector2 = shown.end - half
			var next: Vector2 = Vector2(
				shown.get_center().x if low.x > high.x else clampf(landed.x, low.x, high.x),
				shown.get_center().y if low.y > high.y else clampf(landed.y, low.y, high.y)
			)
			if next != landed:
				moves[holder] = next - landed
			landed = next
		walk = _drawn_inside(walk)
	return moves


## Whether a click could not reach [param aim] in [param target] however it scrolled: the point,
## where the click would bring it, outside its viewport or the one showing that on the screen, or
## clipped away by a container the click does not scroll.
static func _off_screen(target: Control, aim: Vector2) -> bool:
	var moves: Dictionary[ScrollContainer, Vector2] = _scrolls_for(target)
	var point: Vector2 = target.get_global_transform_with_canvas() * aim + _moved_by(target, moves)
	if (
		_clipped_away(target, point, moves)
		or not target.get_viewport().get_visible_rect().has_point(point)
	):
		return true
	var reached: Dictionary = GdhScreen.reach(target.get_viewport(), point)
	var viewport: Viewport = reached["viewport"]
	var there: Vector2 = reached["point"]
	return not viewport.get_visible_rect().has_point(there)


## Whether a container clipping what it holds cuts [param point] off from [param control], once the
## scrolls in [param moves] have carried each container. Only up to the viewport [param control] is
## in: a dialog is a window, and the containers the game added it under are in another space.
static func _clipped_away(
	control: Control, point: Vector2, moves: Dictionary[ScrollContainer, Vector2]
) -> bool:
	var walk: CanvasItem = _drawn_inside(control)
	while walk != null:
		var holder: Control = walk as Control
		if (
			holder != null
			and holder.clip_contents
			and not _holds(holder, point - _moved_by(holder, moves))
		):
			return true
		walk = _drawn_inside(walk)
	return false


## The canvas item [param item] is drawn inside, which can clip and move it, or null where its
## drawing starts afresh: under a CanvasLayer, a viewport or a non-canvas-item, or when top_level. A
## clipping Control above a CanvasLayer clips nothing on the layer.
static func _drawn_inside(item: CanvasItem) -> CanvasItem:
	if item.top_level:
		return null
	return item.get_parent() as CanvasItem


static func _layer_of(control: Control) -> int:
	var layer: CanvasLayer = control.get_canvas_layer_node()
	return 0 if layer == null else layer.layer


static func _candidates(targets: Array[Control], said: Array[String]) -> String:
	var named: Array[String] = []
	for index: int in mini(targets.size(), LISTED_CANDIDATES):
		named.append('%d %s ("%s")' % [index, targets[index].get_path(), _shortened(said[index])])
	if targets.size() > LISTED_CANDIDATES:
		named.append("and %d more" % (targets.size() - LISTED_CANDIDATES))
	return "; ".join(named)


## What to add to a refusal when an open menu has an item saying the words: a menu draws its items
## rather than holding a control for each, so a click finds none while a wait finds the item.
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


static func _shortened(words: String) -> String:
	var flat: String = words.replace("\n", " ").strip_edges()
	return flat if flat.length() <= 60 else flat.substr(0, 57) + "..."


static func _out_of_reach_exactly(nodes: Array[Node], why: Array[String]) -> String:
	var first: String = "%s, %s" % [nodes[0].get_path(), why[0]]
	if nodes.size() == 1:
		return "1 control says exactly that and cannot be clicked: %s" % first
	return "%d controls say exactly that and cannot be clicked, such as %s" % [nodes.size(), first]


## Which node's process_mode keeps [param control] from processing, and what it is. A node set to
## inherit takes its parent's, so the one deciding can be any node above it.
static func why_it_does_not_process(control: Control, node_path: String) -> String:
	var deciding: Node = control
	while deciding.process_mode == Node.PROCESS_MODE_INHERIT and deciding.get_parent() != null:
		deciding = deciding.get_parent()
	# The root inherits from nothing, which processes as pausable.
	var value: int = deciding.process_mode
	if value == Node.PROCESS_MODE_INHERIT:
		value = Node.PROCESS_MODE_PAUSABLE
	var mode: String = PROCESS_MODES.get(value, str(value))
	if deciding == control:
		return "its process_mode is %s" % mode
	return "%s inherits process_mode %s from %s" % [node_path, mode, deciding.get_path()]


class GdhSayings:
	extends RefCounted

	var matched: Array[Control] = []
	## The words of the control that matched, which a button pressed on a label's behalf has none
	## of.
	var said: Array[String] = []
	var exact: Array[bool] = []
	## Whether the words are only inside longer words, "away" in "Faraway".
	var inside: Array[bool] = []
	var hidden: Array[Node] = []
	## Controls saying exactly the words that a click cannot reach, to say what a match that only
	## says
	## them as part of more stands in for.
	var exact_out_of_reach: Array[Node] = []
	var out_of_reach_as: Array[String] = []
	## The item of a list control that matched, null for a whole control, and the point in the
	## control
	## a pointer goes to for it.
	var items: Array = []
	var aims: Array[Vector2] = []
	var drawn: Array[Node] = []
	var areas: Array[Rect2] = []
	var under: String = ""
	var covered: int = 0
	var cover: Node = null
	var outside: int = 0
	var open: Array[int] = []
	var targets: Array[Control] = []
	var ranks: Array[int] = []
	var lines: Array[String] = []
	var wholes: Array[bool] = []
	var insides: Array[bool] = []
	var picked_items: Array = []
