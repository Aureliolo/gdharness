@tool
extends RefCounted
## Bakes a NavigationRegion2D or NavigationRegion3D in a scene file and saves it where the region
## keeps it. Source geometry is read only off the scene tree, so a script-free copy is added for the
## call, with its source group renamed so the edited scene is not read too.

const GdhSceneFile = preload("../scene_file.gd")
const GdhSceneUids = preload("../scene_uids.gd")
## Both SourceGeometryMode enums share these values, and a set of source_geometry_mode takes the
## constants.
const SOURCE_MODES: Array[String] = [
	"SOURCE_GEOMETRY_ROOT_NODE_CHILDREN",
	"SOURCE_GEOMETRY_GROUPS_WITH_CHILDREN",
	"SOURCE_GEOMETRY_GROUPS_EXPLICIT",
]


## Bakes [param region] of [param scene], answering what it now holds or why not. A region's own
## file behind a link of [param links_out] that leads out of the project is refused first.
static func bake(scene: GdhSceneFile, region: Node, links_out: PackedStringArray) -> Dictionary:
	var at: String = scene.path_of(region)
	var flat: bool = region is NavigationRegion2D
	if not flat and not region is NavigationRegion3D:
		return _not_a_region(scene, region, at)
	var property: String = "navigation_polygon" if flat else "navigation_mesh"
	var held: Resource = region.get(property)
	var made: bool = held == null
	if made:
		held = NavigationPolygon.new()
		if not flat:
			held = NavigationMesh.new()
	var file: String = held.resource_path.get_slice("::", 0)
	var embedded: bool = file.is_empty() or held.resource_path.contains("::")
	var foreign: Dictionary = _foreign_file(scene, held, at, file, embedded)
	if not foreign.is_empty():
		return foreign
	var behind_a_link: String = (
		"" if embedded else GdhSceneFile.out_through_link(file, links_out)
	)
	if not behind_a_link.is_empty():
		return scene.refuse(behind_a_link)

	scene.asked(region, [property])
	if made:
		region.set(property, held)
	var parsed: bool = _parse_and_bake(scene, at, held, flat)
	var polygons: int = _polygon_count(held)
	var answer: Dictionary = {
		"ok": true,
		"nodePath": at,
		"polygons": polygons,
		"vertices": _vertex_count(held),
	}
	if made:
		answer["made"] = (
			"%s held no %s, so one was made and built into the scene, with the defaults."
			% [at, property]
		)
	answer.merge(_bake_notes(scene, region, held, polygons, parsed))

	if not embedded:
		return _save_to_file(scene, held, file, answer)

	var written: Dictionary = scene.write(
		func(saved: Node) -> String:
			var kept: Resource = saved.get_node(at).get(property)
			var loaded: int = _polygon_count(kept) if kept != null else -1
			if loaded != polygons:
				return "%s would load holding %d polygons, not %d." % [at, loaded, polygons]
			return ""
	)
	if not written.is_empty():
		return written
	answer["savedTo"] = scene.path
	return answer


## The refusal for a [param region] that is no navigation region, naming the regions [param scene]
## has.
static func _not_a_region(scene: GdhSceneFile, region: Node, at: String) -> Dictionary:
	var regions: PackedStringArray = []
	for node: Node in _all_under(scene.root):
		if node is NavigationRegion2D or node is NavigationRegion3D:
			var _named: bool = regions.append(scene.path_of(node))
	return (
		scene
		.refuse(
			(
				"%s is a %s, not a NavigationRegion2D or a NavigationRegion3D. %s."
				% [
					at,
					region.get_class(),
					(
						"The scene has none, and scene_node add puts one in"
						if regions.is_empty()
						else "The scene's are at %s" % ", ".join(regions)
					),
				]
			)
		)
	)


## The refusal when [param held] is built into [param file], a file other than the scene that a bake
## cannot save.
static func _foreign_file(
	scene: GdhSceneFile, held: Resource, at: String, file: String, embedded: bool
) -> Dictionary:
	if not (embedded and not file.is_empty() and file != scene.path):
		return {}
	return (
		scene
		.refuse(
			(
				(
					"The %s %s holds is built into %s, and a bake here cannot save that file. "
					+ "Bake the region there, or save the %s to a file of its own."
				)
				% [held.get_class(), at, file, held.get_class()]
			)
		)
	)


## The notes a bake adds to its answer, from [param polygons] and whether geometry was [param
## parsed].
static func _bake_notes(
	scene: GdhSceneFile, region: Node, held: Resource, polygons: int, parsed: bool
) -> Dictionary:
	var flat: bool = region is NavigationRegion2D
	var notes: Dictionary = {}
	if polygons == 0:
		notes["note"] = _why_empty(held, flat, parsed)
	elif flat and not parsed:
		notes["note"] = _nothing_read(scene, held)
	if not flat and not GdhSceneFile.editor_serves() and _reads_meshes(region, held):
		notes["meshesNote"] = (
			"The engine's warning that it had to parse RenderingServer meshes at runtime is about "
			+ "a game rebaking as it runs, where reading a mesh back from the GPU stalls a frame. "
			+ "A headless engine gives it for any bake read from MeshInstance3D nodes. This one "
			+ "ran once and is saved."
		)
	return notes


static func _save_to_file(
	scene: GdhSceneFile, held: Resource, file: String, answer: Dictionary
) -> Dictionary:
	scene.close()
	var saving: Error = GdhSceneUids.save_keeping_uid(held, file)
	if saving != OK:
		return { "ok": false, "error": "Failed to save %s: %s" % [file, error_string(saving)] }
	if GdhSceneFile.editor_serves():
		EditorInterface.get_resource_filesystem().update_file(file)
	answer["savedTo"] = file
	return answer


## Reads source geometry off a copy of the region and bakes it into [param held], answering whether
## the copy gave any: in 2D, any obstacle.
static func _parse_and_bake(scene: GdhSceneFile, at: String, held: Resource, flat: bool) -> bool:
	var copy: Node = scene.root.duplicate(Node.DUPLICATE_GROUPS)
	var reading: Resource = held.duplicate()
	var group_property: String = (
		"source_geometry_group_name" if flat else "geometry_source_group_name"
	)
	var group: String = str(held.get(group_property))
	var own_group: String = "_gdh_bake_%d" % copy.get_instance_id()
	reading.set(group_property, own_group)
	for node: Node in _all_under(copy):
		if node.is_in_group(group):
			node.add_to_group(own_group)
	var tree: SceneTree = Engine.get_main_loop() as SceneTree
	tree.root.add_child(copy)
	var region: Node = copy.get_node(at)
	var found: bool = false
	if flat:
		var outline: NavigationPolygon = reading
		var geometry: NavigationMeshSourceGeometryData2D = NavigationMeshSourceGeometryData2D.new()
		NavigationServer2D.parse_source_geometry_data(outline, geometry, region)
		# has_data() counts only traversable outlines, so a bake carving every obstacle would still
		# say it read nothing.
		found = (
			not geometry.get_obstruction_outlines().is_empty()
			or not geometry.get_projected_obstructions().is_empty()
		)
		var polygon: NavigationPolygon = held
		NavigationServer2D.bake_from_source_geometry_data(polygon, geometry)
	else:
		var shape: NavigationMesh = reading
		var geometry: NavigationMeshSourceGeometryData3D = NavigationMeshSourceGeometryData3D.new()
		NavigationServer3D.parse_source_geometry_data(shape, geometry, region)
		found = geometry.has_data()
		var mesh: NavigationMesh = held
		NavigationServer3D.bake_from_source_geometry_data(mesh, geometry)
	tree.root.remove_child(copy)
	copy.free()
	return found


## Whether a bake reads the mesh of any node, which only a NavigationMesh reading mesh instances
## does.
static func _reads_meshes(region: Node, held: Resource) -> bool:
	var mesh: NavigationMesh = held
	if mesh.geometry_parsed_geometry_type == NavigationMesh.PARSED_GEOMETRY_STATIC_COLLIDERS:
		return false
	var read: Array[Node] = []
	match mesh.geometry_source_geometry_mode:
		NavigationMesh.SOURCE_GEOMETRY_ROOT_NODE_CHILDREN:
			read = _all_under(region)
		NavigationMesh.SOURCE_GEOMETRY_GROUPS_WITH_CHILDREN:
			for node: Node in _all_under(region.owner if region.owner != null else region):
				if node.is_in_group(mesh.geometry_source_group_name):
					read.append_array(_all_under(node))
		_:
			for node: Node in _all_under(region.owner if region.owner != null else region):
				if node.is_in_group(mesh.geometry_source_group_name):
					read.append(node)
	return read.any(
		func(node: Node) -> bool:
			return node is MeshInstance3D or node is MultiMeshInstance3D or node is GridMap
	)


static func _all_under(top: Node) -> Array[Node]:
	var nodes: Array[Node] = [top]
	for child: Node in top.get_children():
		nodes.append_array(_all_under(child))
	return nodes


static func _polygon_count(held: Resource) -> int:
	if held is NavigationPolygon:
		var polygon: NavigationPolygon = held
		return polygon.get_polygon_count()
	var mesh: NavigationMesh = held
	return mesh.get_polygon_count()


static func _vertex_count(held: Resource) -> int:
	if held is NavigationPolygon:
		var polygon: NavigationPolygon = held
		return polygon.vertices.size()
	var mesh: NavigationMesh = held
	return mesh.vertices.size()


static func _why_empty(held: Resource, flat: bool, parsed: bool) -> String:
	if flat:
		var polygon: NavigationPolygon = held
		if polygon.get_outline_count() == 0:
			return (
				"The NavigationPolygon has no outlines, and a 2D bake fills only the area its "
				+ "outlines enclose, less what the obstacles inside take. Give it outlines with "
				+ "scene_node set, such as navigation_polygon/outlines [[[0, 0], [512, 0], [512, "
				+ "512], [0, 512]]], then bake again."
			)
		return (
			(
				(
					"Nothing was left to walk inside the outlines once the obstacles read from %s, "
					+ "and the "
				)
				% _source_said(polygon.source_geometry_mode, polygon.source_geometry_group_name)
			)
			+ "agent_radius %s kept from their edges, were taken out." % polygon.agent_radius
		)
	var mesh: NavigationMesh = held
	if not parsed:
		return (
			(
				(
					"No geometry was read from %s with geometry_parsed_geometry_type %s, so there "
					+ "was nothing to "
				)
				% [
					_source_said(
						mesh.geometry_source_geometry_mode, mesh.geometry_source_group_name
					),
					["mesh_instances", "static_colliders", "both"][
						mesh.geometry_parsed_geometry_type
					],
				]
			)
			+ "bake: mesh_instances reads MeshInstance3D nodes, static_colliders the shapes of "
			+ "physics bodies on geometry_collision_mask, and both reads both."
		)
	return (
		(
			"The geometry read gave no floor an agent of agent_height %s and agent_radius %s can "
			+ "stand on."
		)
		% [mesh.agent_height, mesh.agent_radius]
	)


## Why a 2D bake left the whole outline walkable: no obstacle was read, and which obstacle-giving
## nodes sit under no region. A tile layer beside the region rather than under it is the usual
## cause.
static func _nothing_read(scene: GdhSceneFile, held: Resource) -> String:
	var polygon: NavigationPolygon = held
	var said: String = (
		(
			"No obstacle was read from %s, so all the outlines enclose is walkable, less the "
			+ "agent_radius %s kept from their edges."
		)
		% [
			_source_said(polygon.source_geometry_mode, polygon.source_geometry_group_name),
			polygon.agent_radius,
		]
	)
	var outside: PackedStringArray = []
	for node: Node in _all_under(scene.root):
		var gives: bool = (
			node is TileMapLayer
			or node is StaticBody2D
			or node is MeshInstance2D
			or node is Polygon2D
			or node is NavigationObstacle2D
		)
		if gives and not _in_a_region(node):
			var _named: bool = outside.append("%s (a %s)" % [scene.path_of(node), node.get_class()])
	if outside.is_empty():
		return said
	return (
		(
			"%s %s %s outside what was read. The bake reads a node elsewhere when it is in the "
			+ "group %s and navigation_polygon/source_geometry_mode is "
			+ "SOURCE_GEOMETRY_GROUPS_WITH_CHILDREN. It also reads a node moved under the region."
		)
		% [
			said,
			", ".join(outside),
			"is" if outside.size() == 1 else "are",
			polygon.source_geometry_group_name,
		]
	)


static func _in_a_region(node: Node) -> bool:
	var above: Node = node.get_parent()
	while above != null:
		if above is NavigationRegion2D:
			return true
		above = above.get_parent()
	return false


static func _source_said(mode: int, group: String) -> String:
	if mode == 0:
		return "the region's children (source mode %s)" % SOURCE_MODES[0]
	return "the nodes in the group %s (source mode %s)" % [group, SOURCE_MODES[mode]]
