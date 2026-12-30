import assert from 'node:assert/strict';
import { get } from '../support/json.js';
import { PROBE_SCENE_HEAD, withAHeadlessProbeGame } from '../support/regression/probe-game.js';

const GAME = [
  'extends Node',
  'var slot: int = 0',
  '',
  '',
  'func _ready() -> void:',
  '\tvar gdh: Node = get_node_or_null(^"/root/GdharnessRuntime")',
  '\tif gdh:',
  '\t\tgdh.call(&"add_command", "save_state", "Saves the run", save_state)',
  '\t\tgdh.call(&"add_command", "load_state", "Loads a slot", load_state)',
  '\t\tgdh.call(&"add_command", "reset", "Starts over", reset)',
  '\tEngineDebugger.send_message("probe:ready", [slot, "here"])',
  '',
  '',
  'func save_state(into: int, label: String = "auto") -> String:',
  '\tslot = into',
  '\treturn "%s:%d" % [label, slot]',
  '',
  '',
  'func load_state(from: int) -> void:',
  '\tawait get_tree().process_frame',
  '\tpush_error("slot %d is empty" % from)',
  '',
  '',
  'func reset() -> void:',
  '\tvar nothing: Array = []',
  '\tslot = nothing[3]',
  '',
].join('\n');

export async function testAGameOffersCommandsAndSendsMessages(): Promise<void> {
  await withAHeadlessProbeGame('commands', PROBE_SCENE_HEAD, { 'main.gd': GAME }, async (call, said) => {
    await call('runtime_wait', { op: 'frames', frames: 3 });
    const listed = await call('runtime_invoke', { op: 'commands' });
    assert.deepEqual(
      get(listed, 'commands', 0),
      {
        name: 'save_state',
        description: 'Saves the run',
        arguments: [
          { name: 'into', type: 'int' },
          { name: 'label', type: 'String', optional: true },
        ],
      },
      JSON.stringify(listed),
    );
    const ran = await call('runtime_invoke', { op: 'command', command: 'save_state', args: [2] });
    assert.equal(get(ran, 'result'), 'auto:2', JSON.stringify(ran));
    const reported = await said('runtime_invoke', { op: 'command', command: 'load_state', args: [7] });
    assert.match(reported, /load_state failed: slot 7 is empty/, reported);
    const broke = await said('runtime_invoke', { op: 'command', command: 'reset' });
    assert.match(broke, /reset failed: .*out of bounds/i, broke);
    const unknown = await said('runtime_invoke', { op: 'command', command: 'wipe' });
    assert.match(unknown, /offers no command wipe\. It offers save_state, load_state, reset/, unknown);

    const sent = await call('debug_state', { op: 'messages' });
    assert.deepEqual(
      get(sent, 'messages'),
      [{ message: 'probe:ready', data: ['0', '"here"'] }],
      JSON.stringify(sent),
    );
  });
}
