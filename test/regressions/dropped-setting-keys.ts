import assert from 'node:assert/strict';
import { settingKeys } from '../../src/resources.js';

export function testASettingTheEditorDroppedIsNamed(): void {
  const named = [
    'config_version=5',
    '',
    '[debug]',
    '',
    'gdscript/warnings/return_value_discarded=0',
    'gdscript/warnings/unsafe_call_argument=2',
  ].join('\n');
  const saved = ['config_version=5', '', '[debug]', '', 'gdscript/warnings/unsafe_call_argument=2'].join(
    '\n',
  );

  const before = settingKeys(named);
  const after = settingKeys(saved);
  assert.deepEqual(
    [...before].filter(([key]) => !after.has(key)),
    [['debug/gdscript/warnings/return_value_discarded', 0]],
    'the key that went is named, with the section it was in and the value it held',
  );
  assert.ok(before.has('config_version'), 'a key outside any section is read as one too, by its name alone');
  assert.deepEqual(
    [...after].filter(([key]) => !before.has(key)),
    [],
    'and a save that only drops things adds nothing',
  );
  assert.deepEqual(
    [...before].filter(([key]) => !settingKeys(named).has(key)),
    [],
    'a file that did not change reports no loss',
  );
}
