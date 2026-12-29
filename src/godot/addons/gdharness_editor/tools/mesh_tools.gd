@tool
extends Node

const GdhRead = preload("../reading.gd")
const GdhDiskPaths = preload("../disk_paths.gd")
const GdhSceneFile = preload("../scene_file.gd")
const SHAPES: Array[String] = ["trimesh", "convex", "box", "sphere", "capsule"]
const SCATTER_LIMIT: int = 100000


static func vector(value: Variant, fallback: Vector3) -> Variant:
	if value == null:
		return fallback
	var parts: Array = []
	if value is Dictionary:
		var fields: Dictionary = value
		parts = [fields.get("x"), fields.get("y"), fields.get("z")]
	elif value is Array:
		parts = value
	if parts.size() != 3:
		return null
	for part: Variant in parts:
		if not (part is float or part is int):
			return null
	return Vector3(
		GdhRead.as_float(parts[0]), GdhRead.as_float(parts[1]), GdhRead.as_float(parts[2])
	)


static func xyz(value: Vector3) -> Dictionary:
	var held: Vector3 = value.snapped(Vector3.ONE * 0.0001)
	return { "x": held.x, "y": held.y, "z": held.z }


static func box_said(box: AABB) -> Dictionary:
	return { "position": xyz(box.position), "size": xyz(box.size) }


static func node_of(scene: GdhSceneFile, node_path: String, kind: String) -> Array:
	var node: Node = GdhSceneFile.node_at(scene.root, node_path)
	if node != null and node.is_class(kind):
		var foreign: String = scene.foreign(node)
		return [null, foreign] if not foreign.is_empty() else [node, ""]
	var held: PackedStringArray = []
	for other: Node in [scene.root] + scene.root.find_children("*", kind, true, false):
		if other.is_class(kind):
			var _named: bool = held.append(scene.path_of(other))
	var said: String = (
		scene.not_found("Node not found: " + node_path, node_path)
		if node == null
		else "%s is a %s, not a %s." % [node_path, node.get_class(), kind]
	)
	var remedy: String = (
		"This scene has no %s, and scene_node add with nodeType %s makes one." % [kind, kind]
		if held.is_empty()
		else "%s nodes here: %s." % [kind, ", ".join(held)]
	)
	return [null, "%s %s" % [said, remedy]]


static func _open(args: Dictionary, kind: String) -> Array:
	var scene: GdhSceneFile = GdhSceneFile.new()
	var refused: Dictionary = scene.open(
		GdhDiskPaths.res_path(str(args.get("scenePath", ""))), true
	)
	if not refused.is_empty():
		return [null, null, refused]
	var found: Array = node_of(scene, str(args.get("nodePath", "")), kind)
	if found[0] == null:
		return [null, null, scene.refuse(str(found[1]))]
	return [scene, found[0], {}]


func add_collision(args: Dictionary) -> Dictionary:
	var kind: String = str(args.get("shape", "trimesh"))
	if not kind in SHAPES:
		return { "ok": false, "error": "shape is one of %s, not %s." % [", ".join(SHAPES), kind] }
	var opened: Array = _open(args, "MeshInstance3D")
	var scene: GdhSceneFile = opened[0]
	if scene == null:
		return opened[2]
	var mesh_node: MeshInstance3D = opened[1]
	if mesh_node.mesh == null or mesh_node.mesh.get_faces().is_empty():
		return scene.refuse(
			(
				"%s has no mesh with triangles to take a shape from. scene_node set with "
				+ "properties.mesh gives it one."
			)
			% scene.path_of(mesh_node)
		)
	var made: Array = _shape_of(mesh_node.mesh, kind)
	var shape: Shape3D = made[0]
	var offset: Transform3D = made[1]
	var body: CollisionObject3D = mesh_node.get_parent() as CollisionObject3D
	var own_body: bool = body == null or mesh_node == scene.root
	if own_body:
		var wanted: String = "%sBody" % mesh_node.name
		body = mesh_node.get_node_or_null(wanted) as CollisionObject3D
		if body == null:
			body = StaticBody3D.new()
			_adopt(scene, mesh_node, body, wanted)
	else:
		offset = mesh_node.transform * offset
	var shape_name: String = "%sShape" % mesh_node.name
	var holder: CollisionShape3D = body.get_node_or_null(shape_name) as CollisionShape3D
	var refreshed: bool = holder != null
	if holder == null:
		holder = CollisionShape3D.new()
		_adopt(scene, body, holder, shape_name)
	var barred: String = scene.foreign(holder)
	if not barred.is_empty():
		return scene.refuse(barred)
	scene.asked(holder, ["shape", "transform"])
	holder.shape = shape
	holder.transform = offset
	var body_path: String = scene.path_of(body)
	var at: String = scene.path_of(holder)
	var shape_class: String = shape.get_class()
	var written: Dictionary = scene.write(
		func(saved: Node) -> String:
			var copy: CollisionShape3D = saved.get_node_or_null(at) as CollisionShape3D
			if copy == null or copy.shape == null or copy.shape.get_class() != shape_class:
				return "%s would not load with its %s." % [at, shape_class]
			return ""
	)
	if not written.is_empty():
		return written
	return {
		"ok": true,
		"bodyPath": body_path,
		"collisionPath": at,
		"shapeType": shape_class,
		"refreshed": refreshed,
	}


static func _adopt(scene: GdhSceneFile, parent: Node, child: Node, wanted: String) -> void:
	child.name = wanted
	parent.add_child(child, true)
	child.owner = scene.root


static func _shape_of(mesh: Mesh, kind: String) -> Array:
	if kind == "trimesh":
		return [mesh.create_trimesh_shape(), Transform3D()]
	if kind == "convex":
		return [mesh.create_convex_shape(), Transform3D()]
	var bounds: AABB = mesh.get_aabb()
	var centred: Transform3D = Transform3D(Basis(), bounds.get_center())
	var size: Vector3 = bounds.size
	if kind == "box":
		var box: BoxShape3D = BoxShape3D.new()
		box.size = size
		return [box, centred]
	if kind == "sphere":
		var sphere: SphereShape3D = SphereShape3D.new()
		sphere.radius = maxf(size.x, maxf(size.y, size.z)) / 2.0
		return [sphere, centred]
	var capsule: CapsuleShape3D = CapsuleShape3D.new()
	capsule.radius = maxf(size.x, size.z) / 2.0
	capsule.height = maxf(size.y, capsule.radius * 2.0)
	return [capsule, centred]


func bake_csg(args: Dictionary) -> Dictionary:
	var opened: Array = _open(args, "CSGShape3D")
	var scene: GdhSceneFile = opened[0]
	if scene == null:
		return opened[2]
	var csg: CSGShape3D = opened[1]
	if csg.get_parent() is CSGShape3D:
		var top: Node = csg
		while top.get_parent() is CSGShape3D:
			top = top.get_parent()
		return scene.refuse(
			(
				"%s is a part of the CSG shape at %s. Bake that one."
				% [scene.path_of(csg), scene.path_of(top)]
			)
		)
	var mesh: ArrayMesh = _baked(csg)
	if mesh == null or mesh.get_surface_count() == 0:
		return scene.refuse(
			"%s bakes to no triangles, so nothing was written." % scene.path_of(csg)
		)
	var parent: Node = csg if csg == scene.root else csg.get_parent()
	var wanted: String = "%sMesh" % csg.name
	var target: MeshInstance3D = parent.get_node_or_null(wanted) as MeshInstance3D
	var refreshed: bool = target != null
	if target == null:
		target = MeshInstance3D.new()
		_adopt(scene, parent, target, wanted)
	scene.asked(target, ["mesh", "transform"])
	target.mesh = mesh
	target.transform = Transform3D() if csg == scene.root else csg.transform
	var at: String = scene.path_of(target)
	var said: Dictionary = mesh_facts(target)
	var surfaces: int = mesh.get_surface_count()
	var written: Dictionary = scene.write(
		func(saved: Node) -> String:
			var copy: MeshInstance3D = saved.get_node_or_null(at) as MeshInstance3D
			if copy == null or copy.mesh == null or copy.mesh.get_surface_count() != surfaces:
				return "%s would not load with the baked mesh." % at
			return ""
	)
	if not written.is_empty():
		return written
	return { "ok": true, "meshPath": at, "refreshed": refreshed, "mesh": said }


# A CSG shape builds its mesh deferred and only inside a tree, so a copy goes into one and is
# updated at once.
static func _baked(csg: CSGShape3D) -> ArrayMesh:
	var copy: CSGShape3D = csg.duplicate(Node.DUPLICATE_GROUPS)
	var tree: SceneTree = Engine.get_main_loop() as SceneTree
	tree.root.add_child(copy)
	var _built: Variant = copy.call("_update_shape")
	var mesh: ArrayMesh = copy.bake_static_mesh()
	tree.root.remove_child(copy)
	copy.free()
	return mesh


func set_multimesh(args: Dictionary) -> Dictionary:
	if args.has("instances") == args.has("scatter"):
		return { "ok": false, "error": "Give instances or scatter, one of the two." }
	var opened: Array = _open(args, "MultiMeshInstance3D")
	var scene: GdhSceneFile = opened[0]
	if scene == null:
		return opened[2]
	var node: MultiMeshInstance3D = opened[1]
	var picked: Array = _mesh_for(scene, node, str(args.get("mesh", "")))
	if picked[0] == null:
		return scene.refuse(str(picked[1]))
	var asked: Array = (
		_listed(args["instances"])
		if args.has("instances")
		else _scattered(scene, node, args["scatter"])
	)
	if not str(asked[1]).is_empty():
		return scene.refuse(str(asked[1]))
	var placed: Array[Transform3D] = asked[0]
	var multimesh: MultiMesh = MultiMesh.new()
	multimesh.transform_format = MultiMesh.TRANSFORM_3D
	multimesh.mesh = picked[0]
	multimesh.instance_count = placed.size()
	var buffer: PackedFloat32Array = _buffer(placed)
	if not placed.is_empty():
		multimesh.buffer = buffer
	scene.asked(node, ["multimesh"])
	node.multimesh = multimesh
	var at: String = scene.path_of(node)
	var written: Dictionary = scene.write(
		func(saved: Node) -> String:
			var copy: MultiMeshInstance3D = saved.get_node_or_null(at) as MultiMeshInstance3D
			if copy == null or copy.multimesh == null or copy.multimesh.buffer != buffer:
				return "%s would not load with these instances." % at
			return ""
	)
	if not written.is_empty():
		return written
	var bounds: AABB = AABB()
	for index: int in placed.size():
		var origin: Vector3 = placed[index].origin
		bounds = AABB(origin, Vector3.ZERO) if index == 0 else bounds.expand(origin)
	var held: Mesh = picked[0]
	return {
		"ok": true,
		"nodePath": at,
		"instanceCount": placed.size(),
		"mesh": held.get_class(),
		"originBounds": box_said(bounds),
	}


static func _mesh_for(scene: GdhSceneFile, node: MultiMeshInstance3D, named: String) -> Array:
	if named.is_empty():
		if node.multimesh != null and node.multimesh.mesh != null:
			return [node.multimesh.mesh, ""]
		return [
			null,
			(
				"%s draws no mesh yet. Give mesh, a mesh file such as res://rock.tres or the path "
				+ "of a MeshInstance3D in this scene."
			)
			% scene.path_of(node),
		]
	var source: MeshInstance3D = GdhSceneFile.node_at(scene.root, named) as MeshInstance3D
	if source != null and source.mesh != null:
		return [source.mesh, ""]
	var path: String = named if named.contains("://") else "res://" + named
	var inside: bool = path.begins_with("res://") or path.begins_with("uid://")
	if inside and not path.split("/").has("..") and ResourceLoader.exists(path):
		var mesh: Mesh = load(path) as Mesh
		if mesh != null:
			return [mesh, ""]
	return [null, "mesh: %s is neither a mesh file nor a MeshInstance3D with a mesh." % named]


static func _listed(given: Variant) -> Array:
	var placed: Array[Transform3D] = []
	if not given is Array:
		return [placed, "instances must be a list."]
	var entries: Array = given
	for index: int in entries.size():
		var entry: Dictionary = entries[index] if entries[index] is Dictionary else {}
		var origin: Variant = vector(entry.get("position"), Vector3.ZERO)
		var turn: Variant = vector(entry.get("rotationDegrees"), Vector3.ZERO)
		var size: Variant = vector(entry.get("scale"), Vector3.ONE)
		if entry.is_empty() or origin == null or turn == null or size == null:
			return [
				placed,
				(
					(
						"instances[%d] takes position, rotationDegrees and scale, each as "
						+ '{"x": .., "y": .., "z": ..}.'
					)
					% index
				),
			]
		var degrees: Vector3 = turn
		var spot: Vector3 = origin
		var stretch: Vector3 = size
		var facing: Basis = Basis.from_euler(degrees * (PI / 180.0)) * Basis.from_scale(stretch)
		placed.append(Transform3D(facing, spot))
	return [placed, ""]


static func _scattered(scene: GdhSceneFile, node: Node3D, given: Variant) -> Array:
	var none: Array[Transform3D] = []
	var asked: Dictionary = given if given is Dictionary else {}
	var count: int = GdhRead.as_int(asked.get("count", 0))
	if count <= 0 or count > SCATTER_LIMIT:
		return [none, "scatter.count must be 1 to %d." % SCATTER_LIMIT]
	var random: RandomNumberGenerator = RandomNumberGenerator.new()
	random.seed = GdhRead.as_int(asked.get("seed", 0))
	var spots: Array = (
		_on_surface(scene, node, str(asked["onNodePath"]), count, random)
		if asked.has("onNodePath")
		else _in_box(asked, count, random)
	)
	if not str(spots[1]).is_empty():
		return [none, spots[1]]
	var low: float = GdhRead.as_float(asked.get("minScale", 1.0))
	var high: float = GdhRead.as_float(asked.get("maxScale", low))
	var turned: bool = GdhRead.as_bool(asked.get("randomYaw", true))
	var aligned: bool = GdhRead.as_bool(asked.get("alignToNormal", false))
	var placed: Array[Transform3D] = []
	for spot: Array in spots[0]:
		var facing: Basis = Basis()
		if turned:
			facing = Basis(Vector3.UP, random.randf() * TAU)
		if aligned:
			var normal: Vector3 = spot[1]
			facing = Basis(Quaternion(Vector3.UP, normal)) * facing
		facing = facing.scaled(Vector3.ONE * random.randf_range(low, high))
		var origin: Vector3 = spot[0]
		placed.append(Transform3D(facing, origin))
	return [placed, ""]


static func _in_box(asked: Dictionary, count: int, random: RandomNumberGenerator) -> Array:
	var low: Variant = vector(asked.get("min"), Vector3.INF)
	var high: Variant = vector(asked.get("max"), Vector3.INF)
	if low == null or high == null or low == Vector3.INF or high == Vector3.INF:
		return [[], "scatter takes onNodePath, a mesh to scatter on, or min and max corners."]
	var from: Vector3 = low
	var to: Vector3 = high
	var spots: Array = []
	for _index: int in count:
		var at: Vector3 = Vector3(
			random.randf_range(from.x, to.x),
			random.randf_range(from.y, to.y),
			random.randf_range(from.z, to.z)
		)
		spots.append([at, Vector3.UP])
	return [spots, ""]


static func _on_surface(
	scene: GdhSceneFile,
	node: Node3D,
	ground_path: String,
	count: int,
	random: RandomNumberGenerator
) -> Array:
	var ground: MeshInstance3D = GdhSceneFile.node_at(scene.root, ground_path) as MeshInstance3D
	if ground == null or ground.mesh == null:
		return [[], "scatter.onNodePath: %s is not a MeshInstance3D with a mesh." % ground_path]
	var into: Transform3D = _placed(node).affine_inverse() * _placed(ground)
	var faces: PackedVector3Array = into * ground.mesh.get_faces()
	var areas: PackedFloat32Array = []
	var total: float = 0.0
	for corner: int in range(0, faces.size(), 3):
		var edge: Vector3 = faces[corner + 1] - faces[corner]
		total += edge.cross(faces[corner + 2] - faces[corner]).length()
		var _added: bool = areas.append(total)
	if total <= 0.0:
		return [[], "scatter.onNodePath: %s has no surface to scatter on." % ground_path]
	var spots: Array = []
	for _index: int in count:
		var face: int = mini(areas.bsearch(random.randf() * total), areas.size() - 1) * 3
		var one: Vector3 = faces[face]
		var two: Vector3 = faces[face + 1]
		var three: Vector3 = faces[face + 2]
		var along: float = sqrt(random.randf())
		var at: Vector3 = one.lerp(two, along).lerp(one.lerp(three, along), random.randf())
		# Godot's front faces wind clockwise, so this cross product points out of the surface.
		spots.append([at, (three - one).cross(two - one).normalized()])
	return [spots, ""]


static func _placed(node: Node) -> Transform3D:
	var held: Transform3D = Transform3D()
	var at: Node = node
	while at != null:
		var spatial: Node3D = at as Node3D
		if spatial != null:
			held = spatial.transform * held
		at = at.get_parent()
	return held


static func _buffer(placed: Array[Transform3D]) -> PackedFloat32Array:
	var buffer: PackedFloat32Array = []
	for one: Transform3D in placed:
		for row: int in 3:
			buffer.append_array(
				[one.basis.x[row], one.basis.y[row], one.basis.z[row], one.origin[row]]
			)
	return buffer


static func mesh_facts(node: MeshInstance3D) -> Dictionary:
	var mesh: Mesh = node.mesh
	var surfaces: Array[Dictionary] = []
	var problems: PackedStringArray = []
	for index: int in mesh.get_surface_count():
		var arrays: Array = mesh.surface_get_arrays(index)
		var material: Material = node.get_active_material(index)
		var vertices: int = _count(arrays, Mesh.ARRAY_VERTEX)
		var indices: int = _count(arrays, Mesh.ARRAY_INDEX)
		var surface: Dictionary = {
			"surface": index,
			"vertices": vertices,
			"triangles": int((indices if indices > 0 else vertices) / 3.0),
			"material": null,
		}
		if material != null:
			surface["material"] = (
				material.resource_path
				if not material.resource_path.is_empty()
				else material.get_class()
			)
		else:
			var _bare: bool = problems.append("surface %d has no material" % index)
		if _count(arrays, Mesh.ARRAY_NORMAL) == 0:
			var _flat: bool = problems.append("surface %d has no normals" % index)
		if _count(arrays, Mesh.ARRAY_TEX_UV) == 0:
			var _unmapped: bool = problems.append("surface %d has no UVs" % index)
		surfaces.append(surface)
	var facts: Dictionary = {
		"class": mesh.get_class(), "aabb": box_said(mesh.get_aabb()), "surfaces": surfaces,
	}
	if not problems.is_empty():
		facts["problems"] = Array(problems)
	return facts


static func _count(arrays: Array, slot: int) -> int:
	if arrays.size() <= slot or arrays[slot] == null:
		return 0
	@warning_ignore("unsafe_method_access")
	return arrays[slot].size()
