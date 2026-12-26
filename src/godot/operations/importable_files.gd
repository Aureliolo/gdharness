extends RefCounted

const GdhFileWalk = preload("file_walk.gd")
const IMPORTABLE_EXTENSIONS: Array[String] = [
	"png",
	"jpg",
	"jpeg",
	"webp",
	"svg",
	"bmp",
	"tga",
	"exr",
	"hdr",
	"dds",
	"ktx",
	"wav",
	"mp3",
	"ogg",
	"ttf",
	"otf",
	"ttc",
	"otc",
	"woff",
	"woff2",
	"pfb",
	"pfm",
	"fnt",
	"font",
	"glb",
	"gltf",
	"fbx",
	"obj",
	"dae",
	"csv",
	"glsl",
]
const BLENDER_EXTENSIONS: Array[String] = ["blend"]
const BLENDER_SETTING: String = "filesystem/import/blender/blender_path"
const BLENDER_ENABLED: String = "filesystem/import/blender/enabled"

var _files: GdhFileWalk = GdhFileWalk.new()


static func never_imported_line(paths: Array[String]) -> String:
	var named: String = ", ".join(paths.slice(0, 5))
	if paths.size() > 5:
		named += " and %d more" % (paths.size() - 5)
	if paths.size() == 1:
		return (
			named
			+ " has never been imported, so nothing can load it until project_import reimport "
			+ "imports it"
		)
	return (
		(
			"%d files have never been imported, so nothing can load them until project_import "
			+ "reimport imports them: %s"
		)
		% [paths.size(), named]
	)


func never_imported(resource_path: String) -> String:
	var folder: String = resource_path.get_base_dir()
	while folder.begins_with("res://"):
		if _files.is_stepped_over(folder if folder.ends_with("/") else folder + "/"):
			return "a .gdignore in " + folder + " keeps the engine from importing anything under it"
		if folder != "res://" and _files.holds_a_project(folder + "/"):
			return (
				"a project.godot in "
				+ folder
				+ " makes it a project of its own, which the engine does not import from here"
			)
		if folder == "res://":
			break
		folder = folder.get_base_dir()
	var extension: String = resource_path.get_extension().to_lower()
	if extension in IMPORTABLE_EXTENSIONS:
		return ""
	if extension in BLENDER_EXTENSIONS:
		if not ProjectSettings.get_setting(BLENDER_ENABLED, true):
			return (
				"the project sets "
				+ BLENDER_ENABLED
				+ " to false, so the engine leaves them unimported"
			)
		return (
			"the engine imports ."
			+ extension
			+ " files through Blender, which it finds through the editor setting "
			+ BLENDER_SETTING
			+ ". An editor with it set imports them on its scan. An import pass with it unset "
			+ "stops at the first one and imports nothing, and setting "
			+ BLENDER_ENABLED
			+ " to false has the engine leave them unimported"
		)
	if ResourceLoader.exists(resource_path):
		return "the engine loads ." + extension + " files as they are, without importing them"
	return (
		"no importer built into the engine takes ."
		+ extension
		+ " files. One added by a plugin or an extension is known only to the editor, whose scan "
		+ "imports them"
	)
