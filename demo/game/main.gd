extends Node2D
## The title menu and the run through the level.

const TITLE_MOON: float = 296.0
const PLAY_MOON: float = 252.0
const GATE_REACH: float = 20.0

var _at_gate: bool = false
var _hurt_for: float = 0.0

@onready var _backdrop: LampBackdrop = %Backdrop
@onready var _world: LampWorld = %World
@onready var _gate: LampGate = %Gate
@onready var _hero: LampHero = %Hero
@onready var _hud: LampHud = %Hud
@onready var _menu: VBoxContainer = %Menu


func _ready() -> void:
	var play: Button = %Play
	var options: Button = %Options
	var quit: Button = %Quit
	_dress()
	var connected: Error = play.pressed.connect(_play) as Error
	connected = options.pressed.connect(_options) as Error
	connected = quit.pressed.connect(get_tree().quit) as Error
	assert(connected == OK)


func _input(event: InputEvent) -> void:
	var key: InputEventKey = event as InputEventKey
	if key != null and not key.echo:
		var how: String = "down" if key.pressed else "up"
		print("@ %d %s %s" % [Engine.get_frames_drawn(), how, key.as_text_keycode()])


func _physics_process(delta: float) -> void:
	if not _hud.playing:
		return
	var direction: float = 0.0
	if Input.is_physical_key_pressed(KEY_RIGHT) or Input.is_key_pressed(KEY_RIGHT):
		direction += 1.0
	if Input.is_physical_key_pressed(KEY_LEFT) or Input.is_key_pressed(KEY_LEFT):
		direction -= 1.0
	var jump: bool = Input.is_physical_key_pressed(KEY_SPACE) or Input.is_key_pressed(KEY_SPACE)
	_hero.walk(delta, direction, jump, _world.PLATFORMS)
	_stop_at_the_gate()
	if _hero.position.x > 25.0:
		_world.roam += delta
	_light_lanterns()
	_meet_soot(delta)
	_follow()
	_try_the_gate()


func _stop_at_the_gate() -> void:
	_hero.position.x = maxf(_hero.position.x, 4.0)
	if not _gate.open:
		_hero.position.x = minf(_hero.position.x, _gate.position.x - 14)
	if _hero.position.y > 200.0:
		_hero.position = Vector2(24, 116)


func _light_lanterns() -> void:
	if _world.light_near(_hero.position):
		_hud.lit += 1
		print("@ %d lit %d" % [Engine.get_frames_drawn(), _hud.lit])


func _meet_soot(delta: float) -> void:
	_hurt_for = maxf(0.0, _hurt_for - delta)
	for soot: Vector2 in _world.soot_at():
		if _hurt_for == 0.0 and _hero.position.distance_to(soot) < 9:
			_hurt_for = 1.0
			_hud.hearts -= 1
			print("@ %d hurt" % Engine.get_frames_drawn())


func _follow() -> void:
	var camera: float = clampf(_hero.position.x - 130, 0.0, 560.0)
	_world.position.x = -roundf(camera)
	_backdrop.camera = camera


func _try_the_gate() -> void:
	var near: bool = _hero.position.x > _gate.position.x - GATE_REACH
	if near and not _at_gate and not _gate.open:
		print("@ %d arrive" % Engine.get_frames_drawn())
		_at_gate = true
		_gate.arrive(_hud.lit)
	elif _hero.position.x < _gate.position.x - GATE_REACH - 8:
		_at_gate = false
	_hud.won = _gate.open and _hero.position.x > _gate.position.x


func _play() -> void:
	print("@ %d play" % Engine.get_frames_drawn())
	_menu.hide()
	_hud.playing = true
	_backdrop.moon_x = PLAY_MOON


func _options() -> void:
	_hud.hint = not _hud.hint


func _dress() -> void:
	var theme: Theme = Theme.new()
	theme.default_font = PixelFont.get_font()
	theme.default_font_size = PixelFont.HEIGHT
	for state: String in ["normal", "hover", "pressed", "focus"]:
		var face: StyleBoxFlat = StyleBoxFlat.new()
		var hot: bool = state == "hover" or state == "pressed"
		face.bg_color = Color("#ffc145") if hot else Color("#2e2455")
		face.border_width_top = 1
		face.border_color = Color("#fff0c0") if hot else Color("#6c5aa0")
		face.set_content_margin_all(4)
		theme.set_stylebox(state, "Button", face)
	theme.set_color("font_color", "Button", Color("#f0ebff"))
	theme.set_color("font_focus_color", "Button", Color("#f0ebff"))
	theme.set_color("font_hover_color", "Button", Color("#2a1600"))
	theme.set_color("font_pressed_color", "Button", Color("#2a1600"))
	_menu.theme = theme
	_backdrop.moon_x = TITLE_MOON
