extends RefCounted

const TAKES_POINTER: int = 4
const ENABLED_BUTTON: int = 2
const WHOLE: int = 1

var matched: Array[Control] = []
var said: Array[String] = []
var exact: Array[bool] = []
var inside: Array[bool] = []
var hidden: Array[Node] = []
var exact_out_of_reach: Array[Node] = []
var out_of_reach_as: Array[String] = []
var items: Array = []
var aims: Array[Vector2] = []
var drawn: Array[Node] = []
var areas: Array[Rect2] = []
var under: String = ""
var covered: int = 0
var cover: Node = null
var outside: int = 0
var open: Array[int] = []
var targets: Array[Control] = []
var ranks: Array[int] = []
var lines: Array[String] = []
var wholes: Array[bool] = []
var insides: Array[bool] = []
var picked_items: Array = []
