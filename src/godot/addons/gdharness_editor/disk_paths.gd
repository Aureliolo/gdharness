@tool
extends RefCounted

const MOST_LINKS: int = 40


static func links_out_in(args: Dictionary) -> PackedStringArray:
	var links: PackedStringArray = []
	var given: Variant = args.get("linksOut", [])
	if not given is Array:
		return links
	var listed: Array = given
	for link: Variant in listed:
		var _added: bool = links.append(str(link))
	return links


static func out_through_link(file: String, links_out: PackedStringArray) -> String:
	var link: String = link_out_over(file, links_out)
	if link.is_empty():
		return ""
	var ends: String = _ends_at(file, OS.get_name() in ["Windows", "macOS"])
	if ends == "inside":
		return ""
	if ends == "unknown":
		return (
			(
				"%s runs through links that cannot be followed to the end (more than %d, a "
				+ "ring, or one that cannot be read), so whether it leads out of the "
				+ "project is not known, and it is not written here."
			)
			% [file, MOST_LINKS]
		)
	return (
		(
			"%s leads out of the project through the link %s, and only what is inside "
			+ "the project is written here."
		)
		% [file, link]
	)


static func behind_a_link_out(file: String, links_out: PackedStringArray) -> bool:
	return not link_out_over(file, links_out).is_empty()


static func link_out_over(file: String, links_out: PackedStringArray) -> String:
	# Windows and macOS name a file in any case, Linux only in the case it was made in.
	var any_case: bool = OS.get_name() in ["Windows", "macOS"]
	var lowered: String = file.to_lower() if any_case else file
	for link: String in links_out:
		var held: String = link.to_lower() if any_case else link
		if lowered == held or (held.ends_with("/") and lowered.begins_with(held)):
			return link
	return ""


static func _ends_at(file: String, any_case: bool) -> String:
	var inside: String = _followed(ProjectSettings.globalize_path("res://")).trim_suffix("/")
	var led: String = _followed(ProjectSettings.globalize_path(file))
	if inside.is_empty() or led.is_empty():
		return "unknown"
	var held: String = inside.to_lower() if any_case else inside
	var there: String = led.to_lower() if any_case else led
	if there == held or there.begins_with(held + "/"):
		return "inside"
	return "inside" if _is_below(led, inside) else "outside"


static func _is_below(led: String, inside: String) -> bool:
	var disk: DirAccess = DirAccess.open(inside.get_slice("/", 0) + "/")
	if disk == null:
		return false
	var above: String = led
	while above.contains("/"):
		if disk.is_equivalent(above, inside):
			return true
		var parent: String = above.get_base_dir()
		if parent == above or parent.ends_with(":"):
			break
		above = parent
	return false


static func _followed(given: String) -> String:
	var parts: PackedStringArray = given.replace("\\", "/").simplify_path().split("/")
	var disk: DirAccess = DirAccess.open(parts[0] + "/")
	if disk == null:
		return ""
	var current: String = parts[0]
	var index: int = 1
	var links: int = 0
	while index < parts.size():
		var next: String = current + "/" + parts[index]
		index += 1
		if not disk.is_link(next):
			current = next
			continue
		links += 1
		if links > MOST_LINKS:
			return ""
		var rest: PackedStringArray = parts.slice(index)
		var target: String = _target_of(disk, next, current)
		if target.is_empty():
			return ""
		parts = target.split("/")
		current = parts[0]
		index = 1
		parts.append_array(rest)
	return current


static func disk_project() -> String:
	return _disk_spelt(_followed(ProjectSettings.globalize_path("res://")).trim_suffix("/"))


static func _disk_spelt(led: String) -> String:
	if led.is_empty() or not OS.get_name() in ["Windows", "macOS"]:
		return led
	var parts: PackedStringArray = led.split("/")
	var top: String = parts[0].to_upper() + "/"
	return top + "/".join(_as_listed(top, parts.slice(1)))


static func _as_listed(folder: String, names: PackedStringArray) -> PackedStringArray:
	var listed: PackedStringArray = []
	var at: String = folder.trim_suffix("/")
	for name: String in names:
		var stored: String = name
		var listing: DirAccess = DirAccess.open(at + "/")
		if listing != null:
			listing.include_hidden = true
			var entries: PackedStringArray = listing.get_files() + listing.get_directories()
			if not entries.has(name):
				stored = _same_entry(listing, at, name, entries)
		var _added: bool = listed.append(stored)
		at = at + "/" + stored
	return listed


static func _same_entry(
	listing: DirAccess, at: String, name: String, entries: PackedStringArray
) -> String:
	var upper: String = name.to_upper()
	var short: bool = name.contains("~")
	var stem: String = upper.get_slice("~", 0)
	var rounds: Array[Callable] = [
		func(entry: String) -> bool: return entry.to_upper() == upper,
		func(entry: String) -> bool: return short and entry.to_upper().begins_with(stem),
		func(_entry: String) -> bool: return true,
	]
	for fits: Callable in rounds:
		for entry: String in entries:
			if fits.call(entry) and listing.is_equivalent(at + "/" + entry, at + "/" + name):
				return entry
	return name


static func stored_as(file: String) -> String:
	if not OS.get_name() in ["Windows", "macOS"] or not file.begins_with("res://"):
		return ""
	var names: PackedStringArray = file.trim_prefix("res://").split("/", false)
	var listed: PackedStringArray = _as_listed(ProjectSettings.globalize_path("res://"), names)
	var stored: String = "res://" + "/".join(listed)
	return "" if stored == file else stored


static func disk_entry(disk: DirAccess, folder: String, name: String) -> String:
	if folder.is_empty():
		return ""
	var there: String = folder.path_join(name)
	if not disk.is_link(there):
		return there
	var target: String = _target_of(disk, there, folder)
	return "" if target.is_empty() else _disk_spelt(_followed(target))


static func written_at(file_path: String) -> String:
	var at: String = ProjectSettings.globalize_path(file_path)
	var disk: DirAccess = DirAccess.open(at.get_base_dir())
	if disk == null or not disk.is_link(at):
		return file_path
	var led: String = _followed(at)
	var inside: String = disk_project()
	if led.is_empty() or inside.is_empty():
		return file_path
	var disk_root: DirAccess = DirAccess.open(inside.get_slice("/", 0) + "/")
	var above: String = led.get_base_dir()
	while disk_root != null:
		if disk_root.is_equivalent(above, inside):
			return "res://" + led.substr(above.trim_suffix("/").length() + 1)
		var parent: String = above.get_base_dir()
		if parent == above:
			break
		above = parent
	return file_path


static func _target_of(disk: DirAccess, at: String, folder: String) -> String:
	var target: String = disk.read_link(at).replace("\\", "/")
	if target.is_empty():
		return ""
	for prefix: String in ["//?/", "/??/"]:
		target = target.trim_prefix(prefix)
	if not target.is_absolute_path():
		target = folder.path_join(target)
	target = target.simplify_path()
	# Linux and macOS name the target of a dangling link and Windows does not.
	return target if disk.dir_exists(target) or disk.file_exists(target) else ""


static func make_folder_for(file_path: String) -> String:
	var folder: String = file_path.get_base_dir()
	if DirAccess.dir_exists_absolute(folder):
		return ""
	var made: Error = DirAccess.make_dir_recursive_absolute(folder)
	return "" if made == OK else "Could not make the folder %s: %s" % [folder, error_string(made)]


static func res_path(given: String) -> String:
	var p: String = given.strip_edges()
	return p if p.begins_with("res://") else "res://" + p
