@tool
extends RefCounted
## The groups a node of a scene is in. This scene's file can add a node to a group and remove it
## from one it added, but a group put in by the scene that makes the node, its instance source or an
## inherited scene changes only there.

const GdhSceneFile = preload("../scene_file.gd")


## The groups of [param node], sorted, as {groups, groupsHere}. groupsHere, those this scene's file
## puts it in, appears only where another scene puts it in some.
static func read(scene: GdhSceneFile, node: Node) -> Dictionary:
	var all: Array = _sorted(node.get_groups())
	if all.is_empty():
		return {}
	var answer: Dictionary = { "groups": all }
	var here: Array = _sorted(scene.groups_at(scene.path_of(node)))
	if here.size() != all.size():
		answer["groupsHere"] = here
	return answer


## The groups of [param node], just added and put in [param adding], in the shape [method read]
## answers: the file does not hold the node until it is saved.
static func read_added(node: Node, adding: Array) -> Dictionary:
	var all: Array = _sorted(node.get_groups())
	if all.is_empty():
		return {}
	var answer: Dictionary = { "groups": all }
	var here: Array = []
	for group: String in _sorted(adding):
		if not here.has(group):
			here.append(group)
	if here.size() != all.size():
		answer["groupsHere"] = here
	return answer


static func asked(args: Dictionary, key: String) -> Array:
	var given: Variant = args.get(key)
	return given if given is Array else []


## Puts [param node] in each group of [param adding] and out of each of [param removing], or answers
## why not with nothing changed. [param called] is the node's name before the call's writes.
static func change(
	scene: GdhSceneFile, node: Node, adding: Array, removing: Array, called: String
) -> String:
	for group: Variant in adding + removing:
		if str(group).strip_edges().is_empty():
			return (
				"%s names no group: a group's name has something in it besides spaces."
				% JSON.stringify(group)
			)
	for group: Variant in adding:
		if removing.has(group):
			return "%s is in both addGroups and removeGroups." % str(group)
	var at: String = scene.filed_path(node)
	var here: PackedStringArray = scene.groups_at(at)
	for group: Variant in removing:
		var name: String = str(group)
		if not node.is_in_group(name):
			var held: Array = _sorted(node.get_groups())
			return (
				"%s is in no group %s. %s."
				% [
					called,
					name,
					"It is in " + ", ".join(held) if not held.is_empty() else "It is in none",
				]
			)
		if not here.has(name):
			var from: String = scene.values_from(node, at)
			if from.is_empty():
				return (
					(
						"%s is in %s, which no scene file puts it in: something puts it there as "
						+ "it is made, such as its script."
					)
					% [called, name]
				)
			return (
				(
					"%s is in %s because %s puts it there, and no scene using that one can take it "
					+ "out: remove the group in %s, which takes it out in every scene using that "
					+ "one."
				)
				% [called, name, from, from]
			)
	for group: Variant in adding:
		node.add_to_group(str(group), true)
	for group: Variant in removing:
		node.remove_from_group(str(group))
	return ""


## Why [param saved], the node as the written file loads it, is not in the groups asked, or "".
static func unkept(saved: Node, adding: Array, removing: Array) -> String:
	for group: Variant in adding:
		if not saved.is_in_group(str(group)):
			return "%s would load in no group %s." % [saved.name, str(group)]
	for group: Variant in removing:
		if saved.is_in_group(str(group)):
			return "%s would still load in the group %s." % [saved.name, str(group)]
	return ""


static func _sorted(groups: Variant) -> Array:
	var names: Array = []
	for group: Variant in groups:
		names.append(str(group))
	names.sort()
	return names
