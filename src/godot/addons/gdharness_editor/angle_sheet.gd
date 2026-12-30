@tool
extends RefCounted

const GdhShownScene = preload("shown_scene.gd")
# Where the camera stands, named as the editor's 3D view names them.
const DIRECTIONS: Dictionary[String, Vector3] = {
	"front": Vector3(0.0, 0.0, 1.0),
	"back": Vector3(0.0, 0.0, -1.0),
	"left": Vector3(-1.0, 0.0, 0.0),
	"right": Vector3(1.0, 0.0, 0.0),
	"top": Vector3(0.0, 1.0, 0.0),
	"bottom": Vector3(0.0, -1.0, 0.0),
	"corner": Vector3(1.0, 0.8, 1.0),
}
const CELL: int = 512
const GAP: int = 4
const MARGIN: float = 1.05
const GROUND: Color = Color(0.08, 0.08, 0.08)
const BACKDROP: Color = Color(0.3, 0.3, 0.3)


static func taken(
	host: Node, scene_path: String, angles: Array, framed: String, cell: Vector2i
) -> Dictionary:
	for angle: Variant in angles:
		if not DIRECTIONS.has(str(angle)):
			return _refused("No angle %s: take %s." % [angle, ", ".join(DIRECTIONS.keys())])
	if angles.is_empty():
		return _refused("angles is empty: take %s." % ", ".join(DIRECTIONS.keys()))
	var packed: PackedScene = load(scene_path) as PackedScene
	if packed == null or not packed.can_instantiate():
		return _refused("Failed to load %s as a scene" % scene_path)
	var subject: Node = packed.instantiate()
	var viewport: SubViewport = SubViewport.new()
	viewport.own_world_3d = true
	viewport.size = cell
	viewport.msaa_3d = Viewport.MSAA_4X
	viewport.render_target_update_mode = SubViewport.UPDATE_ALWAYS
	host.add_child(viewport)
	viewport.add_child(subject)
	await GdhShownScene.settled()
	var answer: Dictionary = await _pictured(viewport, subject, angles, framed)
	viewport.queue_free()
	return answer


static func _pictured(
	viewport: SubViewport, subject: Node, angles: Array, framed: String
) -> Dictionary:
	var shown: Node = subject if framed.is_empty() else subject.get_node_or_null(NodePath(framed))
	if shown == null:
		return _refused("The scene has no node %s to frame." % framed)
	var bounds: Array[AABB] = []
	_gather(shown, bounds)
	if bounds.is_empty():
		var subject_said: String = framed if not framed.is_empty() else "The scene"
		return _refused("%s draws nothing in 3D. Leave angles out for a 2D view." % subject_said)
	var box: AABB = bounds[0]
	for part: AABB in bounds:
		box = box.merge(part)
	var camera: Camera3D = _camera(viewport, subject)
	var label: Label = _label(viewport)
	var columns: int = ceili(sqrt(angles.size()))
	var cell: Vector2i = viewport.size
	var step: Vector2i = cell + Vector2i(GAP, GAP)
	var size: Vector2i = step * Vector2i(columns, ceili(angles.size() / float(columns)))
	var sheet: Image = Image.create(size.x + GAP, size.y + GAP, false, Image.FORMAT_RGB8)
	sheet.fill(GROUND)
	for index: int in angles.size():
		var angle: String = str(angles[index])
		_aim(camera, box, DIRECTIONS[angle], float(cell.x) / cell.y)
		label.text = angle
		await GdhShownScene.settled()
		RenderingServer.force_draw(false)
		var image: Image = viewport.get_texture().get_image()
		if image == null or image.is_empty():
			return _refused("The %s angle held no picture." % angle)
		image.convert(Image.FORMAT_RGB8)
		var place: Vector2i = Vector2i(index % columns, floori(index / float(columns)))
		sheet.blit_rect(image, Rect2i(Vector2i.ZERO, cell), place * step + Vector2i(GAP, GAP))
	return { "ok": true, "image": sheet }


static func _gather(node: Node, bounds: Array[AABB]) -> void:
	var drawn: GeometryInstance3D = node as GeometryInstance3D
	if drawn != null and drawn.is_visible_in_tree():
		bounds.append(drawn.global_transform * drawn.get_aabb())
	for child: Node in node.get_children():
		_gather(child, bounds)


static func _camera(viewport: SubViewport, subject: Node) -> Camera3D:
	var camera: Camera3D = Camera3D.new()
	camera.projection = Camera3D.PROJECTION_ORTHOGONAL
	viewport.add_child(camera)
	camera.make_current()
	if subject.find_children("*", "WorldEnvironment", true, false).is_empty():
		var surroundings: Environment = Environment.new()
		surroundings.background_mode = Environment.BG_COLOR
		surroundings.background_color = BACKDROP
		surroundings.ambient_light_source = Environment.AMBIENT_SOURCE_COLOR
		surroundings.ambient_light_color = Color.WHITE
		surroundings.ambient_light_energy = 0.4
		camera.environment = surroundings
	else:
		camera.environment = _without_sky(subject)
	if subject.find_children("*", "Light3D", true, false).is_empty() and not subject is Light3D:
		var lamp: DirectionalLight3D = DirectionalLight3D.new()
		lamp.rotation_degrees = Vector3(-30.0, 30.0, 0.0)
		camera.add_child(lamp)
	return camera


# An orthographic camera smears a sky across the cell, so it is swapped for the flat backdrop
# while it goes on lighting and reflecting.
static func _without_sky(subject: Node) -> Environment:
	var found: Array[Node] = subject.find_children("*", "WorldEnvironment", true, false)
	var world: WorldEnvironment = found[0] as WorldEnvironment
	if world.environment == null or world.environment.background_mode != Environment.BG_SKY:
		return null
	var flat: Environment = world.environment.duplicate() as Environment
	flat.background_mode = Environment.BG_COLOR
	flat.background_color = BACKDROP
	if flat.ambient_light_source == Environment.AMBIENT_SOURCE_BG:
		flat.ambient_light_source = Environment.AMBIENT_SOURCE_SKY
	if flat.reflected_light_source == Environment.REFLECTION_SOURCE_BG:
		flat.reflected_light_source = Environment.REFLECTION_SOURCE_SKY
	return flat


static func _label(viewport: SubViewport) -> Label:
	var over: CanvasLayer = CanvasLayer.new()
	over.layer = 128
	var label: Label = Label.new()
	label.position = Vector2(8.0, 4.0)
	label.add_theme_font_size_override("font_size", maxi(12, viewport.size.y >> 5))
	label.add_theme_constant_override("outline_size", 4)
	label.add_theme_color_override("font_outline_color", Color.BLACK)
	over.add_child(label)
	viewport.add_child(over)
	return label


static func _aim(camera: Camera3D, box: AABB, direction: Vector3, aspect: float) -> void:
	var radius: float = maxf(box.size.length() * 0.5, 0.01)
	var from: Vector3 = direction.normalized()
	var up: Vector3 = Vector3.UP
	if is_zero_approx(from.x) and is_zero_approx(from.z):
		up = Vector3(0.0, 0.0, -from.y)
	camera.near = radius * 0.01
	camera.far = radius * 8.0
	camera.look_at_from_position(box.get_center() + from * radius * 4.0, box.get_center(), up)
	camera.size = _span(box, camera.global_basis, aspect) * MARGIN


# The height of view that holds the box as this camera sees it.
static func _span(box: AABB, seen: Basis, aspect: float) -> float:
	var half: Vector2 = Vector2.ZERO
	for corner: int in 8:
		var out: Vector3 = box.get_endpoint(corner) - box.get_center()
		half = half.max(Vector2(absf(out.dot(seen.x)), absf(out.dot(seen.y))))
	return maxf(maxf(half.y, half.x / aspect) * 2.0, 0.02)


static func _refused(error: String) -> Dictionary:
	return { "ok": false, "error": error }
