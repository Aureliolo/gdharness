extends SceneTree

const GdhBridgeClient = preload("res://addons/gdharness_editor/bridge_client.gd")
const DEADLINE_MSEC: int = 40000
const LONG_AGO: float = 1000.0
const PLAIN_CLOSE_CODE: int = 1000

var failures: Array[String] = []
var _client: GdhBridgeClient
var _server: TCPServer = TCPServer.new()
var _peer: WebSocketPeer = null
var _codes: Array[int] = [
	GdhBridgeClient.ELSEWHERE_CLOSE_CODE,
	GdhBridgeClient.TAKEN_CLOSE_CODE,
	GdhBridgeClient.ELSEWHERE_CLOSE_CODE,
	PLAIN_CLOSE_CODE,
]
var _closed: int = 0
var _started: int = 0


func _process(_delta: float) -> bool:
	if Time.get_ticks_msec() - _started > DEADLINE_MSEC:
		_fail("only %d of %d closes arrived" % [_closed, _codes.size()])
		_finish()
		return true
	if _peer == null and _server.is_connection_available():
		_peer = WebSocketPeer.new()
		if _peer.accept_stream(_server.take_connection()) != OK:
			_fail("the fixture could not accept the client's socket")
	if _peer != null:
		_peer.poll()
		if _peer.get_ready_state() == WebSocketPeer.STATE_CLOSED:
			_peer = null
		elif _peer.get_available_packet_count() > 0:
			var _greeting: PackedByteArray = _peer.get_packet()
			_peer.close(_codes[_closed], "closed by the fixture")
	if _closed < _codes.size():
		return false
	_finish()
	return true


func _initialize() -> void:
	_started = Time.get_ticks_msec()
	if _server.listen(0, "127.0.0.1") != OK:
		_fail("the fixture could not listen")
		_finish()
		return
	_client = GdhBridgeClient.new()
	root.add_child(_client)
	if _client.disconnected.connect(_on_disconnected) != OK:
		_fail("the fixture could not listen for the client disconnecting")
	_client.last_heard = LONG_AGO
	_client.connect_to_server("ws://127.0.0.1:%d/godot" % _server.get_local_port())


func _on_disconnected() -> void:
	var code: int = _codes[_closed]
	var kept: bool = is_equal_approx(_client.last_heard, LONG_AGO)
	if code == PLAIN_CLOSE_CODE and kept:
		_fail("a server that took the editor counts as heard from")
	if code != PLAIN_CLOSE_CODE and not kept:
		_fail("a server closing with %d turned the editor away, which is no use of it" % code)
	_closed += 1


func _fail(message: String) -> void:
	failures.append(message)


func _finish() -> void:
	if _client != null:
		_client.disconnect_from_server()
	_server.stop()
	if not failures.is_empty():
		printerr("\n".join(failures))
		quit(1)
		return
	print(JSON.stringify({ "ok": true }))
	quit(0)
