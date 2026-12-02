@tool
extends RefCounted

const GdhRead = preload("reading.gd")

# The suffix walk matches whole names in every visible directory. The extension walk skips
# dot entries, including .import sidecars that would answer for their resource. Both stop at
# a `.gdignore` and at a nested project.godot, as the engine imports nothing under either.


# A uid:// path resolves through the cache an import writes, so a miss is a gone file or no import.
static func missing_reason(path: String) -> String:
	if path.begins_with("uid://"):
		var id: int = ResourceUID.text_to_id(path)
		if id == ResourceUID.INVALID_ID or not ResourceUID.has_id(id):
			return (
				path
				+ " does not resolve: no file in the project's uid cache has it, so the file has "
				+ "gone or the project has not been imported yet (project_import refresh_uids "
				+ "imports it)"
			)
		var resolved: String = ResourceUID.get_id_path(id)
		return (
			""
			if FileAccess.file_exists(resolved)
			else path + " names " + resolved + ", which does not exist"
		)
	return "" if FileAccess.file_exists(path) else path + " does not exist"


## Files of the same name come first, as a misspelt extension has no file of its own extension to be
## near.
func with_nearest_files(said: String, path: String) -> String:
	# Word by word, since res://brain.gd is inside res://brain.gdd.
	var named: Array[String] = []
	for word: String in said.replace("\n", " ").replace(",", " ").replace(";", " ").split(
		" ", false
	):
		named.append(word.rstrip(".:"))
	var namesakes: Array[String] = []
	for file: String in _namesakes(path):
		if not file in named:
			namesakes.append(file)
	if not namesakes.is_empty():
		var alone: bool = namesakes.size() == 1
		return (
			"%s. %s %s that name with %s."
			% [
				said,
				", ".join(namesakes),
				"has" if alone else "have",
				"another extension" if alone else "other extensions",
			]
		)
	var extension: String = path.get_extension()
	if extension.is_empty():
		return said
	var files: Array[String] = find_files_with_extensions("res://", [extension])
	# Sorted, as the filesystem's order differs between platforms.
	files.sort()
	if files.is_empty():
		return "%s. The project holds no .%s file." % [said, extension]
	var names: PackedStringArray = []
	for file: String in files:
		var _named: bool = names.append(file.get_file().get_basename())
	var close: PackedStringArray = GdhRead.nearest(path.get_file().get_basename(), names)
	var offered: PackedStringArray = []
	for file: String in files:
		if file.get_file().get_basename() in close:
			var _offered: bool = offered.append(file)
	if not offered.is_empty():
		var one: bool = offered.size() == 1
		return (
			"%s. The nearest .%s %s %s."
			% [said, extension, "file is" if one else "files are", ", ".join(offered)]
		)
	if files.size() <= GdhRead.NAMED_CHILDREN:
		return "%s. The project's .%s files are %s." % [said, extension, ", ".join(files)]
	return (
		"%s. None of the project's %d .%s files is named like it." % [said, files.size(), extension]
	)


static func _namesakes(path: String) -> Array[String]:
	var found: Array[String] = []
	var folder: String = path.get_base_dir()
	# Opened rather than checked then listed, so a folder removed in between prints nothing.
	var at: DirAccess = DirAccess.open(folder)
	if at == null:
		return found
	var stem: String = path.get_file().get_basename()
	var files: PackedStringArray = at.get_files()
	files.sort()
	for file: String in files:
		if file.get_basename() == stem and file != path.get_file():
			found.append(folder.path_join(file))
	return found


func is_stepped_over(path: String) -> bool:
	return FileAccess.file_exists(path + ".gdignore")


# Asked of directories below the start only, as the start res:// holds a project.godot too.
func holds_a_project(path: String) -> bool:
	return FileAccess.file_exists(path + "project.godot")


# The engine loads an addon gdharness installed, but nobody on the project wrote it, so counts step
# over it.
func is_installed_by_gdharness(path: String) -> bool:
	return FileAccess.file_exists(path + ".gdharness-version")


# An addon gdharness installed is walked into when [param with_ours] is set, for a caller rebuilding
# what the engine lists.
func find_files(path: String, extension: String, with_ours: bool = false) -> Array[String]:
	var files: Array[String] = []
	if is_stepped_over(path) or (not with_ours and is_installed_by_gdharness(path)):
		return files
	# A link whose target is gone does not open: DirAccess.open answers null quietly where
	# get_directories_at prints.
	var at: DirAccess = DirAccess.open(path)
	if at == null:
		return files
	# Folders then files, each in DirAccess order, so a walk answers in one order on every platform.
	for folder: String in at.get_directories():
		var inner: String = path + folder + "/"
		if not folder.begins_with(".") and not holds_a_project(inner):
			files.append_array(find_files(inner, extension, with_ours))
	for file_name: String in at.get_files():
		if file_name.ends_with(extension):
			files.append(path + file_name)
	return files


func find_files_with_extensions(path: String, extensions: Array) -> Array[String]:
	var files: Array[String] = []
	if is_stepped_over(path) or is_installed_by_gdharness(path):
		return files
	var at: DirAccess = DirAccess.open(path)
	if at == null:
		return files
	for folder: String in at.get_directories():
		var inner: String = path + folder + "/"
		if not folder.begins_with(".") and not holds_a_project(inner):
			files.append_array(find_files_with_extensions(inner, extensions))
	for file_name: String in at.get_files():
		if not file_name.begins_with(".") and file_name.get_extension().to_lower() in extensions:
			files.append(path + file_name)
	return files
