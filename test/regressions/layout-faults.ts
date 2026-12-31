import assert from 'node:assert/strict';
import { asArray, get } from '../support/json.js';
import { PROBE_SCENE_HEAD, withAHeadlessProbeGame } from '../support/regression/probe-game.js';

const MAIN = `extends Control


func _ready() -> void:
	get_window().size = Vector2i(800, 600)
	_button(self, "Away", Vector2(2000, 0))

	var frame: Panel = _sized(Panel.new(), self, "Frame", Vector2(0, 0), Vector2(100, 100))
	frame.clip_contents = true
	_sized(ColorRect.new(), frame, "Wide", Vector2.ZERO, Vector2(200, 50))

	var list: ScrollContainer = ScrollContainer.new()
	_sized(list, self, "List", Vector2(120, 0), Vector2(100, 40))
	var rows: VBoxContainer = VBoxContainer.new()
	rows.name = "Rows"
	list.add_child(rows)
	for row: int in 20:
		_button(rows, "Row%d" % row, Vector2.ZERO)

	var cut: Label = Label.new()
	cut.text = "a label far too long for the box it has"
	cut.clip_text = true
	_sized(cut, self, "Cut", Vector2(240, 0), Vector2(40, 30))

	_button(self, "Under", Vector2(0, 200))
	_button(self, "Over", Vector2(50, 210))

	_button(self, "Behind", Vector2(300, 300))
	var dialog: Panel = _sized(Panel.new(), self, "Dialog", Vector2(280, 280), Vector2(200, 100))
	_button(dialog, "Ok", Vector2(30, 30))


func _sized(control: Control, parent: Node, named: String, at: Vector2, size: Vector2) -> Control:
	control.name = named
	parent.add_child(control)
	control.position = at
	control.size = size
	return control


func _button(parent: Node, named: String, at: Vector2) -> void:
	var _made: Control = _sized(Button.new(), parent, named, at, Vector2(100, 30))
`;

export async function testRectWithoutANodeListsTheLayoutFaults(): Promise<void> {
  await withAHeadlessProbeGame('layout', PROBE_SCENE_HEAD, { 'main.gd': MAIN }, async (call) => {
    const answer = await call('runtime_inspect', { op: 'rect' });
    const faults = asArray(get(answer, 'faults')).map((one) =>
      ['path', 'fault', 'container', 'other'].map((field) => get(one, field)).filter(Boolean),
    );
    assert.deepEqual(
      faults,
      [
        ['/root/Main/Away', 'outside_viewport'],
        ['/root/Main/Frame/Wide', 'bigger_than_container', '/root/Main/Frame'],
        ['/root/Main/Cut', 'text_cut_off'],
        ['/root/Main/Under', 'overlapping', '/root/Main/Over'],
      ],
      JSON.stringify(answer),
    );
    assert.equal(get(answer, 'omitted'), 0, JSON.stringify(answer));

    const capped = await call('runtime_inspect', { op: 'rect', limit: 1 });
    assert.equal(asArray(get(capped, 'faults')).length, 1, JSON.stringify(capped));
    assert.equal(get(capped, 'omitted'), 3, JSON.stringify(capped));
  });
}
