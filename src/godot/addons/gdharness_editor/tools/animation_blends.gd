@tool
extends "animation_tools.gd"

const SPACING: float = 200.0
const NODE_TYPES: Array[String] = [
	"Animation",
	"Blend2",
	"Blend3",
	"Add2",
	"Add3",
	"Sub2",
	"OneShot",
	"TimeScale",
	"TimeSeek",
	"BlendTree",
	"StateMachine",
	"BlendSpace1D",
	"BlendSpace2D",
]


func add_blend_node(args: Dictionary) -> Dictionary:
	var node_name: String = str(args.get("nodeName", ""))
	var made: Array = _made(args)
	if made[0] == null:
		return made[1]
	if node_name.is_empty():
		return { "ok": false, "error": "Missing nodeName" }
	var found: Array = _container(args, ["AnimationNodeBlendTree", "AnimationNodeStateMachine"])
	if found[1] == null:
		return found[2]
	var scene: GdhSceneFile = found[0]
	var held: AnimationNode = found[1]
	if held.call("has_node", StringName(node_name)):
		return scene.refuse("There is already a node named %s." % node_name)
	var rightmost: Vector2 = Vector2.ZERO
	var names: Array = held.call("get_node_list")
	for other: StringName in names:
		var at: Vector2 = held.call("get_node_position", other)
		if at.x > rightmost.x:
			rightmost = at
	var node: AnimationNode = made[0]
	held.call("add_node", StringName(node_name), node, rightmost + Vector2(SPACING, 0))
	if not held.call("has_node", StringName(node_name)):
		return scene.refuse("%s did not take the node %s." % [held.get_class(), node_name])
	var answer: Dictionary = { "ok": true, "nodeName": node_name, "type": node.get_class() }
	if node is AnimationNodeAnimation:
		var anim_tree: AnimationTree = found[3]
		_say_played(answer, scene, anim_tree, str(args.get("animationName", "")))
	var files: Dictionary = found[2]
	return _finish(scene, Callable(), files, answer)


func add_blend_point(args: Dictionary) -> Dictionary:
	var made: Array = _made(args)
	if made[0] == null:
		return made[1]
	var found: Array = _container(
		args, ["AnimationNodeBlendSpace1D", "AnimationNodeBlendSpace2D"]
	)
	if found[1] == null:
		return found[2]
	var scene: GdhSceneFile = found[0]
	var space: AnimationNode = found[1]
	var placed: Variant = _position_in(space, args.get("position"))
	if placed == null:
		return scene.refuse(
			(
				"position is a number in an AnimationNodeBlendSpace1D and {x, y} in a 2D one, "
				+ "and this is an %s."
			)
			% space.get_class()
		)
	var taken: Dictionary = GdhAnimationReads.children_of(space)
	var point_name: String = str(args.get("nodeName", ""))
	if point_name.is_empty():
		var animation: String = str(args.get("animationName", ""))
		var base: String = animation.replace("/", "_")
		if base.is_empty():
			base = str(args.get("nodeType", "Animation"))
		point_name = base
		var next: int = 2
		while taken.has(point_name):
			point_name = "%s_%d" % [base, next]
			next += 1
	elif taken.has(point_name):
		return scene.refuse("There is already a point named %s." % point_name)
	_widen(space, placed)
	var before: int = space.call("get_blend_point_count")
	var node: AnimationNode = made[0]
	space.call("add_blend_point", node, placed, -1, StringName(point_name))
	if space.call("get_blend_point_count") != before + 1:
		return scene.refuse("The blend space did not take the point %s." % point_name)
	var answer: Dictionary = {
		"ok": true,
		"nodeName": str(space.call("get_blend_point_name", before)),
		"type": node.get_class(),
		"position":
		GdhAnimationReads.plain_position(space.call("get_blend_point_position", before)),
		"minSpace": GdhAnimationReads.plain_position(space.get("min_space")),
		"maxSpace": GdhAnimationReads.plain_position(space.get("max_space")),
	}
	if node is AnimationNodeAnimation:
		var anim_tree: AnimationTree = found[3]
		_say_played(answer, scene, anim_tree, str(args.get("animationName", "")))
	var files: Dictionary = found[2]
	return _finish(scene, Callable(), files, answer)


func connect_blend(args: Dictionary) -> Dictionary:
	var from_node: String = str(args.get("fromNode", ""))
	var to_node: String = str(args.get("toNode", ""))
	if from_node.is_empty() or to_node.is_empty():
		return { "ok": false, "error": "Missing fromNode or toNode" }
	var found: Array = _container(args, ["AnimationNodeBlendTree"])
	if found[1] == null:
		return found[2]
	var scene: GdhSceneFile = found[0]
	var blend: AnimationNodeBlendTree = found[1]
	for called: String in [from_node, to_node]:
		if not blend.has_node(StringName(called)):
			var names: PackedStringArray = []
			for other: StringName in blend.get_node_list():
				var _listed: bool = names.append(str(other))
			return scene.refuse(
				"The blend tree has no node %s. It has: %s." % [called, ", ".join(names)]
			)
	if from_node == "output" or from_node == to_node:
		return scene.refuse("fromNode is another node than toNode, and not output.")
	var made: Array[Dictionary] = GdhAnimationReads.connections(blend)
	if _feeds(made, to_node, from_node):
		return scene.refuse(
			"%s already feeds %s, so this would be a loop." % [to_node, from_node]
		)
	for link: Dictionary in made:
		if link["fromNode"] == from_node:
			return scene.refuse(
				"%s already feeds %s, and a node feeds one input." % [from_node, link["toNode"]]
			)
	var input: int = _input_of(blend.get_node(StringName(to_node)), to_node, args, made)
	if input < 0:
		return scene.refuse(_no_input(blend.get_node(StringName(to_node)), to_node))
	blend.connect_node(StringName(to_node), input, StringName(from_node))
	for link: Dictionary in GdhAnimationReads.connections(blend):
		if link["fromNode"] == from_node and link["toNode"] == to_node and link["input"] == input:
			var answer: Dictionary = link.duplicate()
			answer["ok"] = true
			var files: Dictionary = found[2]
			return _finish(scene, Callable(), files, answer)
	return scene.refuse("The blend tree did not take the connection.")


static func _input_of(
	node: AnimationNode, called: String, args: Dictionary, made: Array[Dictionary]
) -> int:
	var used: Array[int] = []
	for link: Dictionary in made:
		if link["toNode"] == called:
			used.append(GdhRead.as_int(link["input"]))
	var given: Variant = args.get("input")
	for index: int in node.get_input_count():
		var wanted: bool = given == null
		if given is String:
			wanted = node.get_input_name(index) == given
		elif given != null:
			wanted = GdhRead.as_float(given) == float(index)
		if wanted and not used.has(index):
			return index
	return -1


static func _no_input(node: AnimationNode, called: String) -> String:
	var inputs: PackedStringArray = []
	for index: int in node.get_input_count():
		var _listed: bool = inputs.append("%d %s" % [index, node.get_input_name(index)])
	if inputs.is_empty():
		return "%s takes no input." % called
	return (
		"%s has no free input as asked. Its inputs are %s, and each takes one node."
		% [called, ", ".join(inputs)]
	)


static func _feeds(made: Array[Dictionary], from_node: String, to_node: String) -> bool:
	for link: Dictionary in made:
		if link["fromNode"] == from_node:
			var next: String = link["toNode"]
			return next == to_node or _feeds(made, next, to_node)
	return false


func _made(args: Dictionary) -> Array:
	var type: String = str(args.get("nodeType", "Animation"))
	var animation: String = str(args.get("animationName", ""))
	if not NODE_TYPES.has(type):
		return [
			null,
			{
				"ok": false,
				"error":
				"Unsupported nodeType: %s. It is one of %s." % [type, ", ".join(NODE_TYPES)],
			},
		]
	if type == "Animation" and animation.is_empty():
		return [
			null,
			{ "ok": false, "error": "Missing animationName, or a nodeType other than Animation." },
		]
	var node: AnimationNode = ClassDB.instantiate("AnimationNode" + type)
	if node is AnimationNodeAnimation:
		var plays: AnimationNodeAnimation = node
		plays.animation = StringName(animation)
	return [node, {}]


func _container(args: Dictionary, kinds: Array[String]) -> Array:
	var scene_path: String = GdhDiskPaths.res_path(str(args.get("scenePath", "")))
	var tree_path: String = str(args.get("animTreePath", ""))
	if scene_path.strip_edges() == "res://":
		return [null, null, { "ok": false, "error": "Missing scenePath" }]
	if tree_path.is_empty():
		return [null, null, { "ok": false, "error": "Missing animTreePath" }]
	var opened: Array = _open_at(scene_path, tree_path, "AnimationTree")
	var scene: GdhSceneFile = opened[0]
	if opened[1] == null:
		return [scene, null, opened[2]]
	var anim_tree: AnimationTree = opened[1]
	var path: String = str(args.get("stateMachinePath", ""))
	var held: AnimationNode = GdhAnimationReads.blend_node(anim_tree, path)
	var kind: String = "" if held == null else held.get_class()
	if not kinds.has(kind):
		var there: String = "nothing" if held == null else "an " + kind
		return [
			scene,
			null,
			scene.refuse(
				(
					(
						"This needs an %s at stateMachinePath \"%s\", and it holds %s. "
						+ "scene_node set gives the tree a tree_root, and add_blend_node puts "
						+ "one inside it."
					)
					% [" or an ".join(kinds), path, there]
				)
			),
		]
	var homes: Array = _homes(scene, [[held, "blend node"]], GdhDiskPaths.links_out_in(args))
	if not homes[0]:
		return [scene, null, scene.refuse(str(homes[1]))]
	return [scene, held, homes[1], anim_tree]


static func _position_in(space: AnimationNode, given: Variant) -> Variant:
	if space is AnimationNodeBlendSpace2D:
		return _point(given)
	if given is float or given is int:
		return GdhRead.as_float(given)
	return null


static func _widen(space: AnimationNode, placed: Variant) -> void:
	if placed is Vector2:
		var at: Vector2 = placed
		var low: Vector2 = space.get("min_space")
		var high: Vector2 = space.get("max_space")
		space.set("min_space", low.min(at))
		space.set("max_space", high.max(at))
		return
	var along: float = placed
	var least: float = space.get("min_space")
	var most: float = space.get("max_space")
	space.set("min_space", minf(least, along))
	space.set("max_space", maxf(most, along))
