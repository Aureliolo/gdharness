@tool
extends Node

signal connected
signal disconnected
signal server_named(version: String)
signal tool_requested(request_id: String, tool_name: String, args: Dictionary, asked: Dictionary)

const GdhRead = preload("reading.gd")
const DEFAULT_URL: String = "ws://127.0.0.1:6505/godot"
const VERSION_MARKER: String = "res://addons/gdharness_editor/.gdharness-version"
const DIGEST_MARKER: String = "res://addons/gdharness_editor/.gdharness-digest"
const ANNOUNCEMENT: String = "res://.godot/gdharness-bridge.json"
const ANNOUNCE_PROTOCOL: int = 1
const PORT_KEY: String = ".cache/gdharness/editor-bridge-%s.json"
const EDITORS_RECORDED: String = "res://.godot/gdharness-editors"
const EDITORS_RECORDED_PROTOCOL: int = 1
const RECONNECT_DELAY: float = 3.0
const MAX_RECONNECT_DELAY: float = 30.0
const ELSEWHERE_CLOSE_CODE: int = 4001
const ONE_SHOT_CLOSE_CODE: int = 4002
const TAKEN_CLOSE_CODE: int = 4000
const KEYLESS_CLOSE_CODE: int = 4003
const UNPROVEN_REMEDY: String = (
	" Reconnect the MCP server, and if it already runs the same gdharness release as the addon,"
	+ " restart the editor too."
)
const UNPROVEN_CALL: String = (
	"The server did not show this project's key, so %s was not run." + UNPROVEN_REMEDY
)
const UNPROVEN_SERVER: String = (
	"The server did not show this project's key, so nothing it asks is run." + UNPROVEN_REMEDY
)
const LSP_SETTING: String = "network/language_server/remote_port"
const DAP_SETTING: String = "network/debug_adapter/remote_port"
const DEBUGGER_SETTING: String = "network/debug/remote_port"
const SYNC_BREAKPOINTS_SETTING: String = "network/debug_adapter/sync_breakpoints"
const LSP_ASKED: String = "GDHARNESS_LSP_PORT"
const DAP_ASKED: String = "GDHARNESS_DAP_PORT"
const OPENED_BY_A_SERVER: String = "GDHARNESS_OPENED_BY_A_SERVER"
const DESKTOP_VARIABLE: String = "GDHARNESS_DESKTOP"
const HIDDEN_MARK: String = "--gdharness-hidden"
const EDITOR_PID_VARIABLE: String = "GDHARNESS_EDITOR_PID"
const DOOR_POLLS: int = 2
const ANSWER_BYTES: int = 64 * 1024 * 1024
const REQUEST_BYTES: int = 4 * 1024 * 1024

# A peer that accepts and never speaks WebSocket never gives up: 4.7 has no handshake timeout.
var connect_timeout: float = 10.0
var follow_interval: float = 5.0
var socket: WebSocketPeer = WebSocketPeer.new()
var server_url: String = DEFAULT_URL
var version_at_load: String = ""
var digest_at_load: String = ""
var _is_connected: bool = false
var last_heard: float = Time.get_unix_time_from_system()
var _heard_before: float = last_heard
var _reconnect_timer: Timer
var _current_reconnect_delay: float = RECONNECT_DELAY
var _should_reconnect: bool = false
var _project_path: String
var _initialized: bool = false
var _named_by_caller: bool = false
var _since_looked: float = 0.0
var _refused_url: String = ""
var _tried_announced: bool = false
var _told_about_url: String = ""
var _connecting_for: float = 0.0
# A refused connect asked again answers EISCONN on macOS, which the WebSocket reads as connected.
var _door: StreamPeerTCP = null
var _door_held: int = 0
var _started_by_an_editor: bool = false
var _dialled_keys: PackedStringArray = PackedStringArray()
var _server_proofs: PackedStringArray = PackedStringArray()
var _proven: bool = false
var _told_unproven: String = ""


func _ready() -> void:
	_project_path = ProjectSettings.globalize_path("res://")
	version_at_load = _loaded_version()
	digest_at_load = _loaded_digest()
	_keep_breakpoints_through_sessions()
	var inherited: String = OS.get_environment(EDITOR_PID_VARIABLE)
	_started_by_an_editor = not inherited.is_empty() and inherited != str(OS.get_process_id())
	OS.set_environment(EDITOR_PID_VARIABLE, str(OS.get_process_id()))

	_reconnect_timer = Timer.new()
	_reconnect_timer.one_shot = true
	var waiting: int = _reconnect_timer.timeout.connect(_on_reconnect_timer)
	if waiting != OK:
		push_error("gdharness: could not arm the reconnect timer")
	add_child(_reconnect_timer)

	set_process(true)
	_initialized = true
	_record_ports()


func _exit_tree() -> void:
	var record: String = _ports_record()
	if FileAccess.file_exists(record):
		var _removed: Error = DirAccess.remove_absolute(record)


func _process(_delta: float) -> void:
	if not _initialized:
		return

	if _door != null:
		_knock(_delta)
		return

	if socket.get_ready_state() == WebSocketPeer.STATE_CLOSED:
		if _is_connected:
			_handle_disconnect()
		elif _should_reconnect and _reconnect_timer.is_stopped():
			# A refused connect reaches CLOSED without passing through _handle_disconnect, so
			# nothing would retry.
			if _tried_announced:
				_refused_url = server_url
			_schedule_reconnect()
		return

	socket.poll()

	match socket.get_ready_state():
		WebSocketPeer.STATE_OPEN:
			if not _is_connected:
				_handle_connect()
			_follow_whoever_is_newest(_delta)

			while socket.get_available_packet_count() > 0:
				var packet: PackedByteArray = socket.get_packet()
				_handle_message(packet.get_string_from_utf8())

		WebSocketPeer.STATE_CONNECTING:
			_connecting_for += _delta
			if _connecting_for >= connect_timeout:
				_give_up_on_this_address()

		WebSocketPeer.STATE_CLOSING:
			pass

		WebSocketPeer.STATE_CLOSED:
			if _is_connected:
				_handle_disconnect()


static func _ports_record() -> String:
	return ProjectSettings.globalize_path(EDITORS_RECORDED).path_join(
		"%d.json" % OS.get_process_id()
	)


func _record_ports() -> void:
	if not Engine.is_editor_hint():
		return
	var made: Error = DirAccess.make_dir_recursive_absolute(
		ProjectSettings.globalize_path(EDITORS_RECORDED)
	)
	if made != OK and made != ERR_ALREADY_EXISTS:
		return
	var file: FileAccess = FileAccess.open(_ports_record(), FileAccess.WRITE)
	if file == null:
		return
	var written: bool = (
		file
		.store_string(
			(
				JSON
				.stringify(
					{
						"protocol": EDITORS_RECORDED_PROTOCOL,
						"pid": OS.get_process_id(),
						"lsp_port": _serves(LSP_ASKED, LSP_SETTING),
						"dap_port": _serves(DAP_ASKED, DAP_SETTING),
						"written_at_ms": int(Time.get_unix_time_from_system() * 1000.0),
					}
				)
			)
		)
	)
	if not written:
		push_warning("gdharness: could not write " + _ports_record())


func _follow_whoever_is_newest(delta: float) -> void:
	if _named_by_caller:
		return
	_since_looked += delta
	if _since_looked < follow_interval:
		return
	_since_looked = 0.0

	var announced: String = announced_url()
	# A server that takes the port behind an unproven one writes a key this dial did not know.
	var rekeyed: bool = not _proven and _keys_for(server_url) != _dialled_keys
	if announced == "" or announced == server_url or announced == _refused_url:
		if not rekeyed:
			return
	else:
		server_url = announced
	_is_connected = false
	disconnected.emit()
	_current_reconnect_delay = RECONNECT_DELAY
	_attempt_connection()


func connect_to_server(url: String = "") -> void:
	_named_by_caller = url != ""
	server_url = _resolve_server_url(url)
	_should_reconnect = true
	_current_reconnect_delay = RECONNECT_DELAY
	_attempt_connection()


func _resolve_server_url(explicit_url: String) -> String:
	if explicit_url != "":
		return explicit_url

	var announced: String = announced_url()
	if announced != "" and announced != _refused_url:
		_tried_announced = true
		return announced
	_tried_announced = false

	var raw: String = OS.get_environment("GDHARNESS_BRIDGE_PORT")
	if raw != "":
		if raw.is_valid_int() and int(raw) >= 1 and int(raw) <= 65535:
			return "ws://127.0.0.1:%d/godot" % int(raw)
		push_error("GDHARNESS_BRIDGE_PORT is %s, not a port, so %s is used" % [raw, DEFAULT_URL])

	return DEFAULT_URL


func _give_up_on_this_address() -> void:
	if _tried_announced:
		_refused_url = server_url
	_connecting_for = 0.0
	socket.close()
	_schedule_reconnect()


# OS.is_process_running answers only for a child of the caller on Unix, so a leftover is tried
# instead.
func announced_url() -> String:
	var announcement: Dictionary = _announcement()
	var port: int = GdhRead.as_int(announcement.get("port", 0))
	if port < 1 or port > 65535:
		return ""
	return server_address(str(announcement.get("host", "127.0.0.1")), port)


func _announcement() -> Dictionary:
	return _announcement_in(ANNOUNCEMENT)


static func _announcement_in(path: String) -> Dictionary:
	if not FileAccess.file_exists(path):
		return {}
	var file: FileAccess = FileAccess.open(path, FileAccess.READ)
	if file == null:
		return {}
	var said: Variant = GdhRead.json_or_null(file.get_as_text())
	file.close()
	if not said is Dictionary:
		return {}
	var announcement: Dictionary = said
	if GdhRead.as_int(announcement.get("protocol", 0)) != ANNOUNCE_PROTOCOL:
		return {}
	return announcement


static func server_address(host: String, port: int) -> String:
	if host.contains(":") and not host.begins_with("["):
		return "ws://[%s]:%d/godot" % [host, port]
	return "ws://%s:%d/godot" % [host, port]


func disconnect_from_server() -> void:
	_should_reconnect = false
	_shut_the_door()
	if _reconnect_timer:
		_reconnect_timer.stop()
	if socket.get_ready_state() == WebSocketPeer.STATE_OPEN:
		socket.close()
	_is_connected = false


func _attempt_connection() -> void:
	if socket.get_ready_state() != WebSocketPeer.STATE_CLOSED:
		socket.close()

	_connecting_for = 0.0
	_shut_the_door()
	var address: RegEx = RegEx.create_from_string("^wss?://([^/:]+):(\\d+)")
	var found: RegExMatch = address.search(server_url)
	if found == null:
		_dial()
		return
	_door = StreamPeerTCP.new()
	_door_held = 0
	if _door.connect_to_host(found.get_string(1), int(found.get_string(2))) != OK:
		_door = null
		_refused()


func _knock(delta: float) -> void:
	var _polled: Error = _door.poll()
	match _door.get_status():
		StreamPeerTCP.STATUS_CONNECTING:
			_connecting_for += delta
			if _connecting_for >= connect_timeout:
				_shut_the_door()
				_give_up_on_this_address()
		StreamPeerTCP.STATUS_CONNECTED:
			_door_held += 1
			if _door_held >= DOOR_POLLS:
				_shut_the_door()
				_dial()
		_:
			_door = null
			_refused()


func _shut_the_door() -> void:
	if _door != null:
		_door.disconnect_from_host()
		_door = null


func _dial() -> void:
	_connecting_for = 0.0
	socket.outbound_buffer_size = ANSWER_BYTES
	socket.inbound_buffer_size = REQUEST_BYTES
	socket.handshake_headers = _proving_headers()
	var err: Error = socket.connect_to_url(server_url)
	if err != OK:
		push_error("[gdharness] Failed to connect to %s: %s" % [server_url, error_string(err)])
		_schedule_reconnect()


# The keys themselves never travel: each side shows an HMAC of the nonce and the port dialled.
func _proving_headers() -> PackedStringArray:
	_proven = false
	_server_proofs = PackedStringArray()
	_dialled_keys = _keys_for(server_url)
	var port: int = _port_of(server_url)
	if _dialled_keys.is_empty() or port == 0:
		return PackedStringArray()
	var crypto: Crypto = Crypto.new()
	var nonce: String = crypto.generate_random_bytes(32).hex_encode()
	var proofs: PackedStringArray = PackedStringArray()
	for key: String in _dialled_keys:
		var _mine: bool = proofs.append(_proof(key, "editor", nonce, port))
		var _theirs: bool = _server_proofs.append(_proof(key, "server", nonce, port))
	return PackedStringArray(
		["x-gdharness-nonce: " + nonce, "x-gdharness-proof: " + ", ".join(proofs)]
	)


static func _proof(key: String, side: String, nonce: String, port: int) -> String:
	var said: String = "gdharness-%s\n%s\n%d" % [side, nonce, port]
	var digest: PackedByteArray = Crypto.new().hmac_digest(
		HashingContext.HASH_SHA256, key.to_utf8_buffer(), said.to_utf8_buffer()
	)
	return digest.hex_encode()


static func _port_of(url: String) -> int:
	var found: RegExMatch = RegEx.create_from_string(":(\\d+)/godot$").search(url)
	return 0 if found == null else int(found.get_string(1))


func _keys_for(url: String) -> PackedStringArray:
	var port: int = _port_of(url)
	var home: String = OS.get_environment("USERPROFILE" if OS.get_name() == "Windows" else "HOME")
	var kept: Array[Dictionary] = [_announcement()]
	if port > 0 and home != "":
		kept.append(_announcement_in(home.path_join(PORT_KEY % port)))
	var keys: PackedStringArray = PackedStringArray()
	for announcement: Dictionary in kept:
		var key: String = str(announcement.get("key", ""))
		if key != "" and _reaches(url, announcement):
			var _added: bool = keys.append(key)
	return keys


# A key is proven only to the address its server said it listens on.
static func _reaches(url: String, announcement: Dictionary) -> bool:
	var host: String = str(announcement.get("host", ""))
	var port: int = GdhRead.as_int(announcement.get("port", 0))
	if url == server_address(host, port):
		return true
	return host in ["0.0.0.0", "::"] and url == server_address("127.0.0.1", port)


func _refused() -> void:
	if _tried_announced:
		_refused_url = server_url
	_schedule_reconnect()


func _handle_connect() -> void:
	_is_connected = true
	_heard_before = last_heard
	last_heard = Time.get_unix_time_from_system()
	_current_reconnect_delay = RECONNECT_DELAY
	_refused_url = ""

	_send_message(
		{
			"type": "godot_ready",
			"project_path": _project_path,
			"addon_version": version_at_load,
			"addon_digest": digest_at_load,
			"editor_pid": OS.get_process_id(),
			"lsp_port": _serves(LSP_ASKED, LSP_SETTING),
			"dap_port": _serves(DAP_ASKED, DAP_SETTING),
			"debug_port": _serving(DEBUGGER_SETTING),
			"syncs_breakpoints": _syncs_breakpoints(),
			"hidden": is_hidden(),
			"opened_by_a_server": _opened_by_a_server() and not _started_by_an_editor,
			"started_by_an_editor": _started_by_an_editor,
		}
	)

	connected.emit()


static func _opened_by_a_server() -> bool:
	return not OS.get_environment(OPENED_BY_A_SERVER).is_empty()


func _serves(variable: String, setting: String) -> int:
	var asked: int = 0 if _started_by_an_editor else _asked_for(variable)
	return asked if asked > 0 else _serving(setting)


static func _asked_for(variable: String) -> int:
	var said: String = OS.get_environment(variable)
	if not said.is_valid_int():
		return 0
	var port: int = int(said)
	return port if port >= 1 and port <= 65535 else 0


func _keep_breakpoints_through_sessions() -> void:
	if not Engine.is_editor_hint():
		return
	var settings: EditorSettings = EditorInterface.get_editor_settings()
	if settings == null or not settings.has_setting(SYNC_BREAKPOINTS_SETTING):
		return
	if GdhRead.as_bool(settings.get_setting(SYNC_BREAKPOINTS_SETTING)):
		return
	settings.set_setting(SYNC_BREAKPOINTS_SETTING, true)
	# The adapter reads this setting only on the editor-wide settings notification, which
	# set_setting does not send.
	var editor_root: Node = get_tree().root.get_child(0)
	editor_root.propagate_notification(EditorSettings.NOTIFICATION_EDITOR_SETTINGS_CHANGED)
	print(
		(
			"[gdharness] turned on %s, so a debug session opening keeps the editor's breakpoints"
			% SYNC_BREAKPOINTS_SETTING
		)
	)


static func is_hidden() -> bool:
	return (
		DisplayServer.get_name() == "headless"
		or _on_the_hidden_desktop()
		or OS.get_cmdline_user_args().has(HIDDEN_MARK)
	)


static func _on_the_hidden_desktop() -> bool:
	return OS.get_name() == "Windows" and not OS.get_environment(DESKTOP_VARIABLE).is_empty()


func _syncs_breakpoints() -> bool:
	if not Engine.is_editor_hint():
		return false
	var settings: EditorSettings = EditorInterface.get_editor_settings()
	if settings == null or not settings.has_setting(SYNC_BREAKPOINTS_SETTING):
		return false
	return GdhRead.as_bool(settings.get_setting(SYNC_BREAKPOINTS_SETTING))


func _serving(setting: String) -> int:
	if not Engine.is_editor_hint():
		return 0
	var settings: EditorSettings = EditorInterface.get_editor_settings()
	if settings == null or not settings.has_setting(setting):
		return 0
	return GdhRead.as_int(settings.get_setting(setting))


func _loaded_version() -> String:
	return _read_marker(VERSION_MARKER)


func _loaded_digest() -> String:
	return _read_marker(DIGEST_MARKER)


func _read_marker(path: String) -> String:
	if not FileAccess.file_exists(path):
		return ""
	var file: FileAccess = FileAccess.open(path, FileAccess.READ)
	if file == null:
		return ""
	var text: String = file.get_as_text().strip_edges()
	file.close()
	return text


func _handle_disconnect() -> void:
	_is_connected = false
	_said_elsewhere()
	if socket.get_close_code() in [ELSEWHERE_CLOSE_CODE, TAKEN_CLOSE_CODE, KEYLESS_CLOSE_CODE]:
		last_heard = _heard_before
	if socket.get_close_code() == ONE_SHOT_CLOSE_CODE and _closed_with_the_proof():
		_should_reconnect = false
	disconnected.emit()

	if _should_reconnect:
		_schedule_reconnect()


# The proof comes in the close reason: Godot drops messages that arrive with a close unread.
func _closed_with_the_proof() -> bool:
	return socket.get_close_reason().get_slice(" ", 0) in _server_proofs


func _said_elsewhere() -> void:
	var code: int = socket.get_close_code()
	var said: String = refusal_note(code, server_url, socket.get_close_reason())
	var told: String = "%d %s" % [code, server_url]
	if said == "" or _told_about_url == told:
		return
	_told_about_url = told
	push_warning(said)


static func refusal_note(code: int, url: String, reason: String) -> String:
	if code == ELSEWHERE_CLOSE_CODE:
		return (
			(
				"[gdharness] %s is another project's server, so this editor is not connected: %s."
				+ " Start this project's own server, or point it at one with GDHARNESS_BRIDGE_PORT."
			)
			% [url, reason]
		)
	if code == TAKEN_CLOSE_CODE:
		return (
			(
				"[gdharness] %s already serves another editor, so this editor is not connected."
				+ " It connects once that editor closes. Give this project its own server with"
				+ " GDHARNESS_BRIDGE_PORT to use both at once."
			)
			% url
		)
	if code == KEYLESS_CLOSE_CODE:
		return "[gdharness] %s refused this editor: %s. It tries again, reading the file anew." % [
			url,
			reason,
		]
	return ""


func _schedule_reconnect() -> void:
	if _reconnect_timer == null:
		return
	_reconnect_timer.start(_current_reconnect_delay)
	_current_reconnect_delay = min(_current_reconnect_delay * 2.0, MAX_RECONNECT_DELAY)


func _on_reconnect_timer() -> void:
	if not _named_by_caller:
		server_url = _resolve_server_url("")
	_attempt_connection()


func _handle_message(json_string: String) -> void:
	var parsed: Variant = GdhRead.json_or_null(json_string)
	if not parsed is Dictionary:
		push_error("[gdharness] The server sent something that is not a message: %s" % json_string)
		return
	var message: Dictionary = parsed

	match message.get("type", ""):
		"ping":
			_send_message({ "type": "pong" })

		"server_ready":
			if str(message.get("proof", "")) in _server_proofs:
				_proven = true
			if _proven:
				server_named.emit(str(message.get("version", "")))
			else:
				_warn_unproven()

		"activity":
			if _proven:
				last_heard = Time.get_unix_time_from_system()

		"tool_invoke":
			_take_call(message)

		_:
			pass


func _take_call(message: Dictionary) -> void:
	var request_id: String = message.get("id", "")
	var tool_name: String = message.get("tool", "")
	if not _proven:
		_warn_unproven()
		send_tool_result(request_id, false, null, UNPROVEN_CALL % tool_name)
		return
	last_heard = Time.get_unix_time_from_system()
	var args: Dictionary = message.get("args", {})
	var asked: Dictionary = message.get("asked", {})
	tool_requested.emit(request_id, tool_name, args, asked)


func _warn_unproven() -> void:
	if _told_unproven == server_url:
		return
	_told_unproven = server_url
	push_warning("[gdharness] %s: %s" % [server_url, UNPROVEN_SERVER])


func send_busy(request_id: String, tool_name: String, doing: String, mark: String) -> void:
	_send_message(
		{
			"type": "tool_result",
			"id": request_id,
			"success": false,
			"busy": true,
			"busyWith": doing,
			"progress": mark,
			"error": "The editor is %s, so %s was not run." % [doing, tool_name],
		}
	)


func send_closing(request_id: String, tool_name: String) -> void:
	_send_message(
		{
			"type": "tool_result",
			"id": request_id,
			"success": false,
			"closing": true,
			"error": "The editor is quitting after going unused, so %s was not run." % tool_name,
		}
	)


func send_tool_result(
	request_id: String, success: bool, result: Variant = null, error: String = ""
) -> void:
	var response: Dictionary = { "type": "tool_result", "id": request_id, "success": success }

	if success:
		response["result"] = result
	else:
		response["error"] = error

	if _sent(response) == ERR_OUT_OF_MEMORY:
		var bytes: int = JSON.stringify(response, "", false).to_utf8_buffer().size()
		var said: String = "The editor's answer was %d bytes, more than the %d" % [
			bytes,
			ANSWER_BYTES,
		]
		_send_message(
			{
				"type": "tool_result",
				"id": request_id,
				"success": false,
				"error": said + " one message to the server carries.",
			}
		)


func _send_message(message: Dictionary) -> void:
	var _said: Error = _sent(message)


func _sent(message: Dictionary) -> Error:
	if socket.get_ready_state() != WebSocketPeer.STATE_OPEN:
		return OK
	var sent: Error = socket.send_text(JSON.stringify(message, "", false))
	if sent != OK:
		push_error("gdharness: could not send to the server: " + error_string(sent))
	return sent


func is_connected_to_server() -> bool:
	return _is_connected
