@tool
extends "resource_tools.gd"

const GdhSceneFile = preload("../scene_file.gd")
const GdhMeshTools = preload("mesh_tools.gd")
const CELLS_SHOWN: int = 1000
const CELLS_WRITTEN: int = 100000


func set_gridmap_cells(args: Dictionary) -> Dictionary:
	var given: Variant = args.get("gridCells", [])
	var clearing: bool = GdhRead.as_bool(args.get("clear", false))
	if not given is Array:
		return { "ok": false, "error": "gridCells must be a list of cells." }
	var entries: Array = given
	if entries.is_empty() and not clearing:
		return { "ok": false, "error": "Give gridCells to write, or clear: true to empty it." }
	var scene: GdhSceneFile = GdhSceneFile.new()
	var refused: Dictionary = scene.open(ensure_res_path(str(args.get("scenePath", ""))), true)
	if not refused.is_empty():
		return refused
	var found: Array = GdhMeshTools.node_of(scene, str(args.get("nodePath", "")), "GridMap")
	if found[0] == null:
		return scene.refuse(str(found[1]))
	var grid: GridMap = found[0]
	var read: Array = _wanted(grid, entries)
	if not str(read[1]).is_empty():
		return scene.refuse("%s Nothing was written." % read[1])
	var wanted: Dictionary[Vector3i, Array] = read[0]
	scene.asked(grid, ["data"])
	if clearing:
		grid.clear()
	var erased: int = 0
	for at: Vector3i in wanted:
		var item: int = wanted[at][0]
		grid.set_cell_item(at, item, GdhRead.as_int(wanted[at][1]))
		if item == GridMap.INVALID_CELL_ITEM:
			erased += 1
	var count: int = grid.get_used_cells().size()
	var at_path: String = scene.path_of(grid)
	var written: Dictionary = scene.write(
		func(saved: Node) -> String:
			var copy: GridMap = saved.get_node_or_null(at_path) as GridMap
			if copy == null or copy.get_used_cells().size() != count:
				return "%s would not load with %d cells." % [at_path, count]
			for at: Vector3i in wanted:
				var item: int = wanted[at][0]
				if copy.get_cell_item(at) != item:
					return "the cell at %s would not load with item %d." % [at, item]
			return ""
	)
	if not written.is_empty():
		return written
	return { "ok": true, "placed": wanted.size() - erased, "erased": erased, "cellCount": count }


static func _wanted(grid: GridMap, entries: Array) -> Array:
	var wanted: Dictionary[Vector3i, Array] = {}
	for index: int in entries.size():
		var entry: Dictionary = entries[index] if entries[index] is Dictionary else {}
		var from: Variant = _cell_coords(entry.get("coords"))
		var to: Variant = _cell_coords(entry.get("to", entry.get("coords")))
		if from == null or to == null or not entry.has("item"):
			return [
				wanted,
				(
					(
						'gridCells[%d] takes coords as {"x": .., "y": .., "z": ..} in whole '
						+ "numbers, and item."
					)
					% index
				),
			]
		var item: int = GdhRead.as_int(entry["item"], -2)
		var barred: String = _barred_item(grid, item)
		if not barred.is_empty():
			return [wanted, "gridCells[%d]: %s" % [index, barred]]
		var orientation: int = _orientation(grid, entry, item)
		if orientation < 0 or orientation > 23:
			return [wanted, "gridCells[%d].orientation is 0 to 23." % index]
		var one: Vector3i = from
		var other: Vector3i = to
		var low: Vector3i = one.min(other)
		var size: Vector3i = one.max(other) - low + Vector3i.ONE
		if wanted.size() + float(size.x) * size.y * size.z > CELLS_WRITTEN:
			return [wanted, "One call writes at most %d cells." % CELLS_WRITTEN]
		for x: int in size.x:
			for y: int in size.y:
				for z: int in size.z:
					wanted[low + Vector3i(x, y, z)] = [item, orientation]
	return [wanted, ""]


static func _orientation(grid: GridMap, entry: Dictionary, item: int) -> int:
	if item == GridMap.INVALID_CELL_ITEM:
		return 0
	if not entry.has("yaw"):
		return GdhRead.as_int(entry.get("orientation", 0))
	var turn: float = deg_to_rad(GdhRead.as_float(entry["yaw"]))
	return grid.get_orthogonal_index_from_basis(Basis(Vector3.UP, turn))


static func _cell_coords(value: Variant) -> Variant:
	var read: Variant = GdhMeshTools.vector(value, Vector3.INF)
	if read == null:
		return null
	var at: Vector3 = read
	if at != at.floor() or at.abs()[at.abs().max_axis_index()] > 32767.0:
		return null
	return Vector3i(at)


static func _barred_item(grid: GridMap, item: int) -> String:
	if item == GridMap.INVALID_CELL_ITEM:
		return ""
	var library: MeshLibrary = grid.mesh_library
	if library == null:
		return (
			(
				"%s has no MeshLibrary, so no cell can name an item. resource_edit "
				+ "create_mesh_library makes one from a scene, and scene_node set with properties "
				+ '{"mesh_library": "res://..."} gives it to the GridMap.'
			)
			% grid.name
		)
	if item in library.get_item_list():
		return ""
	var held: PackedStringArray = []
	for id: int in library.get_item_list():
		var _named: bool = held.append("%d %s" % [id, library.get_item_name(id)])
	return (
		"the MeshLibrary has no item %d. It has %s. item -1 erases a cell."
		% [item, ", ".join(held)]
	)


static func facts(node: Node) -> Dictionary:
	var instance: MeshInstance3D = node as MeshInstance3D
	if instance != null and instance.mesh != null:
		return { "meshFacts": GdhMeshTools.mesh_facts(instance) }
	var scattered: MultiMeshInstance3D = node as MultiMeshInstance3D
	if scattered != null and scattered.multimesh != null:
		return { "instanceCount": scattered.multimesh.instance_count }
	var grid: GridMap = node as GridMap
	if grid == null:
		return {}
	var used: Array[Vector3i] = grid.get_used_cells()
	var cells: Array[Dictionary] = []
	for at: Vector3i in used.slice(0, CELLS_SHOWN):
		cells.append(
			{
				"coords": { "x": at.x, "y": at.y, "z": at.z },
				"item": grid.get_cell_item(at),
				"orientation": grid.get_cell_item_orientation(at),
			}
		)
	var answer: Dictionary = { "cellCount": used.size(), "cells": cells }
	if used.size() > cells.size():
		answer["cellsNote"] = "The first %d of %d cells are listed." % [cells.size(), used.size()]
	if grid.mesh_library != null:
		answer["items"] = _items(grid.mesh_library)
	return answer


static func _items(library: MeshLibrary) -> Array[Dictionary]:
	var items: Array[Dictionary] = []
	for id: int in library.get_item_list():
		var mesh: Mesh = library.get_item_mesh(id)
		var kind: Variant = null
		if mesh != null:
			kind = mesh.get_class()
		items.append(
			{
				"item": id,
				"name": library.get_item_name(id),
				"mesh": kind,
				"shapes": int(library.get_item_shapes(id).size() / 2.0),
			}
		)
	return items


func create_mesh_library(args: Dictionary) -> Dictionary:
	var library_path: String = ensure_res_path(str(args.get("resourcePath", "")))
	var scene_path: String = ensure_res_path(str(args.get("scenePath", "")))
	var barred: String = _barred_library(library_path, scene_path)
	if not barred.is_empty():
		return { "ok": false, "error": barred }
	var scene: GdhSceneFile = GdhSceneFile.new()
	var refused: Dictionary = scene.open(scene_path, false)
	if not refused.is_empty():
		return refused
	var library: MeshLibrary = MeshLibrary.new()
	var skipped: PackedStringArray = []
	for child: Node in scene.root.get_children():
		var source: MeshInstance3D = child as MeshInstance3D
		if source == null:
			var below: Array[Node] = child.find_children("*", "MeshInstance3D", true, false)
			source = null if below.is_empty() else below[0] as MeshInstance3D
		if source == null or source.mesh == null:
			var _passed: bool = skipped.append(str(child.name))
			continue
		_add_item(library, child, source)
	scene.close()
	if library.get_item_list().is_empty():
		return {
			"ok": false,
			"error": (
				(
					"No child of %s's root is or holds a MeshInstance3D with a mesh. scene_node "
					+ "add with nodeType MeshInstance3D and properties.mesh makes one."
				)
				% scene_path
			),
		}
	var answer: Dictionary = _saved_library(library, library_path)
	if answer["ok"] and not skipped.is_empty():
		answer["skipped"] = Array(skipped)
	return answer


func _barred_library(library_path: String, scene_path: String) -> String:
	if scene_path == "res://":
		return "create_mesh_library takes scenePath, a scene whose children become items."
	if not library_path.get_extension().to_lower() in ["tres", "res", "meshlib"]:
		return "resourcePath must end .tres, .res or .meshlib."
	return _taken(
		library_path, "create_mesh_library", "Delete it first, if no GridMap needs its item numbers"
	)


func _saved_library(library: MeshLibrary, library_path: String) -> Dictionary:
	var folder: String = GdhDiskPaths.make_folder_for(library_path)
	if not folder.is_empty():
		return { "ok": false, "error": folder }
	var saving: Error = GdhSceneUids.save_keeping_uid(library, library_path)
	if saving != OK:
		return {
			"ok": false, "error": "Failed to save %s: %s" % [library_path, error_string(saving)],
		}
	note_written(library_path)
	var held: MeshLibrary = (
		ResourceLoader.load(library_path, "MeshLibrary", ResourceLoader.CACHE_MODE_IGNORE)
		as MeshLibrary
	)
	if held == null:
		return { "ok": false, "error": "%s did not load back after it was saved." % library_path }
	return { "ok": true, "resourcePath": library_path, "items": _items(held) }


static func _add_item(library: MeshLibrary, child: Node, source: MeshInstance3D) -> void:
	var id: int = library.get_last_unused_item_id()
	library.create_item(id)
	library.set_item_name(id, child.name)
	library.set_item_mesh(id, _as_drawn(source))
	if source != child:
		library.set_item_mesh_transform(id, _within(source, child))
	var shapes: Array = []
	for one: Node in child.find_children("*", "CollisionShape3D", true, false):
		var collision: CollisionShape3D = one
		if collision.shape != null:
			shapes.append_array([collision.shape, _within(collision, child)])
	library.set_item_shapes(id, shapes)
	var regions: Array[Node] = child.find_children("*", "NavigationRegion3D", true, false)
	if not regions.is_empty():
		var region: NavigationRegion3D = regions[0]
		library.set_item_navigation_mesh(id, region.navigation_mesh)
		library.set_item_navigation_mesh_transform(id, _within(region, child))


static func _as_drawn(source: MeshInstance3D) -> Mesh:
	var mesh: Mesh = source.mesh
	for surface: int in mesh.get_surface_count():
		var material: Material = source.get_active_material(surface)
		if material == mesh.surface_get_material(surface):
			continue
		if mesh == source.mesh:
			mesh = mesh.duplicate()
		if mesh is PrimitiveMesh:
			(mesh as PrimitiveMesh).material = material
		else:
			(mesh as ArrayMesh).surface_set_material(surface, material)
	return mesh


static func _within(node: Node3D, top: Node) -> Transform3D:
	var held: Transform3D = Transform3D()
	var at: Node = node
	while at != top and at != null:
		var spatial: Node3D = at as Node3D
		if spatial != null:
			held = spatial.transform * held
		at = at.get_parent()
	return held
