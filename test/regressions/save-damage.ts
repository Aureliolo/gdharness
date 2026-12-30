import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { asArray, get, text } from '../support/json.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { writeTree } from '../support/regression/scene-trees.js';
import { withStdioServer } from '../support/regression/stdio-server.js';
import { sweep } from '../support/sweep.js';

const GAME = `extends Node


func _ready() -> void:
	var held := FileAccess.get_file_as_string("user://slots/one.sav")
	if held.is_empty():
		get_tree().quit(3)
	elif held.begins_with("v1"):
		print("an old save")
	elif not held.begins_with("v2"):
		while true:
			pass
	elif not held.ends_with("END"):
		push_error("the save is cut off")
	FileAccess.open("user://slots/one.sav", FileAccess.WRITE).store_string("rewritten")
`;

export async function testADamagedSaveIsBootedOnCopiesAndEachOutcomeIsSaid(): Promise<void> {
  if (!resolveGodotPath()) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('damaged save regression skipped (Godot not found)');
    return;
  }
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-damaged-save-'));
  const project = join(scratch, 'project');
  const player = join(scratch, 'player');
  const data =
    process.platform === 'win32'
      ? ['Godot']
      : process.platform === 'darwin'
        ? ['Library', 'Application Support', 'Godot']
        : ['godot'];
  const slots = join(player, ...data, 'app_userdata', 'DamagedSave', 'slots');
  try {
    mkdirSync(slots, { recursive: true });
    writeFileSync(join(slots, 'one.sav'), 'v2 gold=100 END');
    writeFileSync(join(scratch, 'old.sav'), 'v1 gold=5');
    writeTree(project, {
      'project.godot':
        'config_version=5\n\n[application]\nconfig/name="DamagedSave"\nrun/main_scene="res://main.tscn"\n',
      'main.gd': GAME,
      'main.tscn':
        '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n' +
        '[node name="Main" type="Node"]\nscript = ExtResource("1")\n',
    });
    await withStdioServer(
      async (call) => {
        const answered: unknown = JSON.parse(
          await call(
            'editor_run',
            {
              projectPath: project,
              op: 'save_damage',
              file: 'user://slots/one.sav',
              older: join(scratch, 'old.sav'),
              timeoutMs: 20_000,
            },
            ENGINE_CALL_TIMEOUT_MS,
          ),
        );
        const read = JSON.stringify(answered);
        assert.match(
          await call('editor_run', { projectPath: project, op: 'save_damage', file: 'user://none.sav' }),
          /No save at /,
        );
        assert.deepEqual(
          asArray(get(answered, 'cases')).map((one) => [text(get(one, 'case')), text(get(one, 'outcome'))]),
          [
            ['intact', 'started'],
            ['truncated', 'errors'],
            ['empty', 'crashed'],
            ['flipped', 'hung'],
            ['older', 'started'],
          ],
          read,
        );
        assert.equal(readFileSync(join(slots, 'one.sav'), 'utf8'), 'v2 gold=100 END', read);
      },
      { APPDATA: player, XDG_DATA_HOME: player, HOME: player },
    );
  } finally {
    sweep(scratch);
  }
}
