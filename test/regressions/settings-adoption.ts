import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { settingsNamedBy } from '../../src/server/settings-write.js';
import { asArray, get } from '../support/json.js';
import { parseTextContent, textOf } from '../support/json-rpc.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { withAPlayingEditor } from '../support/regression/playing-editor.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';

export function testEachSettingsWriteNamesItsSetting(): void {
  assert.deepEqual(settingsNamedBy('set', { setting: 'threading/worker_pool/low_priority_thread_ratio' }), [
    'threading/worker_pool/low_priority_thread_ratio',
  ]);
  assert.deepEqual(settingsNamedBy('add_autoload', { name: 'Thing' }), ['autoload/Thing']);
  assert.deepEqual(settingsNamedBy('remove_autoload', { name: 'Thing' }), ['autoload/Thing']);
  assert.deepEqual(settingsNamedBy('set_main_scene', { scenePath: 'res://main.tscn' }), [
    'application/run/main_scene',
  ]);
  assert.deepEqual(settingsNamedBy('add_input_action', { actionName: 'jump' }), ['input/jump']);
  assert.deepEqual(settingsNamedBy('enable_plugin', { pluginName: 'x' }), ['editor_plugins/enabled']);
  assert.deepEqual(settingsNamedBy('disable_plugin', { pluginName: 'x' }), ['editor_plugins/enabled']);
  assert.deepEqual(settingsNamedBy('set', {}), [], 'no setting named, none handed over');
  assert.deepEqual(
    settingsNamedBy('add_audio_bus', { busName: 'Voices' }),
    [],
    'a bus is reloaded, not named',
  );
}

export async function testASettingsWriteIsTakenUpByTheEditor(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('settings adoption regression skipped (Godot not found)');
    return;
  }
  const sent: { tool: string; args: Record<string, unknown> }[] = [];
  const editor = { refuses: false, passOver: [] as string[], unsaved: false };
  await withAPlayingEditor(
    () => (tool, args) => answerAsAnEditorTakingSettings(tool, args, sent, editor),
    async ({ server, project }) => {
      const call = async (args: Record<string, unknown>): Promise<unknown> =>
        parseTextContent(
          await server.request(
            'tools/call',
            { name: 'project_settings', arguments: { projectPath: project, ...args } },
            ENGINE_CALL_TIMEOUT_MS,
          ),
        );
      const named = 'application/config/description';

      const set = await call({ op: 'set', setting: named, value: 'first' });
      const adopted = asArray(get(set, 'editorAdopted') ?? []);
      assert.ok(adopted.includes(named), JSON.stringify(set));
      assert.deepEqual(sent.splice(0), [{ tool: 'adopt_project_settings', args: { settings: adopted } }]);

      const holdingFirst = readFileSync(join(project, 'project.godot'), 'utf8');
      await call({ op: 'set', setting: named, value: 'second' });
      sent.splice(0);
      writeFileSync(join(project, 'project.godot'), holdingFirst);
      const same = await call({ op: 'set', setting: named, value: 'first' });
      assert.equal(
        readFileSync(join(project, 'project.godot'), 'utf8'),
        holdingFirst,
        'the file is unchanged',
      );
      assert.ok(asArray(get(same, 'editorAdopted') ?? []).includes(named), JSON.stringify(same));
      assert.deepEqual(
        sent.splice(0),
        [{ tool: 'adopt_project_settings', args: { settings: [named] } }],
        'the setting the write names is handed to the editor though the file did not change',
      );

      writeFileSync(join(project, 'thing.gd'), 'extends Node\n');
      const added = await call({ op: 'add_autoload', name: 'Thing', path: 'res://thing.gd' });
      assert.deepEqual(asArray(get(added, 'editorAdopted') ?? []), ['autoload/Thing'], JSON.stringify(added));
      assert.deepEqual([get(added, 'action'), get(added, 'old_path')], ['added', undefined]);
      writeFileSync(join(project, 'other_thing.gd'), 'extends Node\n');
      const replaced = await call({ op: 'add_autoload', name: 'Thing', path: 'res://other_thing.gd' });
      assert.deepEqual(
        [get(replaced, 'action'), get(replaced, 'path'), get(replaced, 'old_path')],
        ['updated', 'res://other_thing.gd', 'res://thing.gd'],
        JSON.stringify(replaced),
      );
      const refusal = async (path: string): Promise<string> =>
        textOf(
          await server.request(
            'tools/call',
            {
              name: 'project_settings',
              arguments: { projectPath: project, op: 'add_autoload', name: 'Model', path },
            },
            ENGINE_CALL_TIMEOUT_MS,
          ),
        ) ?? '';
      writeFileSync(join(project, 'model.gd'), 'extends RefCounted\n');
      writeFileSync(join(project, 'notes.txt'), 'notes\n');
      const holding = readFileSync(join(project, 'project.godot'), 'utf8');
      assert.match(
        await refusal('res://model.gd'),
        /res:\/\/model\.gd extends RefCounted, which is not a Node, .*\. Nothing was written\./,
      );
      assert.match(
        await refusal('res://notes.txt'),
        /res:\/\/notes\.txt is a file Godot does not load, and an autoload is a scene or a script extending Node\. Nothing was written\./,
      );
      assert.equal(readFileSync(join(project, 'project.godot'), 'utf8'), holding, 'neither was written');
      writeFileSync(join(project, 'mover.gd'), 'extends "res://thing.gd"\n');
      const inherited = await call({ op: 'add_autoload', name: 'Mover', path: 'res://mover.gd' });
      assert.equal(get(inherited, 'action'), 'added', JSON.stringify(inherited));
      await call({ op: 'remove_autoload', name: 'Mover' });
      sent.splice(0);
      const removed = await call({ op: 'remove_autoload', name: 'Thing' });
      assert.deepEqual(
        asArray(get(removed, 'editorAdopted') ?? []),
        ['autoload/Thing'],
        `a setting the write took out is one the editor has to drop: ${JSON.stringify(removed)}`,
      );
      sent.splice(0);

      editor.passOver = [named];
      const partly = await call({ op: 'set', setting: named, value: 'passed over' });
      assert.ok(!asArray(get(partly, 'editorAdopted') ?? []).includes(named), JSON.stringify(partly));
      assert.deepEqual(asArray(get(partly, 'editorPassedOver') ?? []), [named], JSON.stringify(partly));
      editor.passOver = [];
      sent.splice(0);

      const bus = await call({ op: 'add_audio_bus', busName: 'Voices' });
      assert.equal(get(bus, 'editorNote'), undefined, JSON.stringify(bus));
      assert.deepEqual(
        sent.splice(0).map((one) => one.tool),
        ['adopt_audio_bus_layout'],
        'a bus layout is reloaded rather than read as settings',
      );

      writeFileSync(
        join(project, 'choir.tscn'),
        '[gd_scene format=3]\n\n[node name="Choir" type="AudioStreamPlayer"]\nbus = &"Voices"\n',
      );
      const imported =
        '[gd_scene format=3]\n\n[node name="Sung" type="AudioStreamPlayer"]\nbus = &"Voices"\n';
      writeFileSync(join(project, 'sung.escn'), imported);
      const renamed = await call({ op: 'rename_audio_bus', busName: 'Voices', newBusName: 'Choir' });
      assert.equal(
        readFileSync(join(project, 'sung.escn'), 'utf8'),
        imported.replace('&"Voices"', '&"Choir"'),
        'the .escn is rewritten',
      );
      assert.deepEqual(
        sent.splice(0),
        [
          { tool: 'adopt_audio_bus_layout', args: {} },
          { tool: 'files_moved', args: { moved: [], changed: ['res://choir.tscn'] } },
        ],
        JSON.stringify(renamed),
      );
      assert.deepEqual(
        get(renamed, 'editor'),
        { reloadedScenes: ['res://choir.tscn'] },
        JSON.stringify(renamed),
      );
      assert.equal(get(renamed, 'note'), undefined, JSON.stringify(renamed));
      editor.unsaved = true;
      const unsaved = await call({ op: 'rename_audio_bus', busName: 'Choir', newBusName: 'Chorus' });
      sent.splice(0);
      editor.unsaved = false;
      assert.deepEqual(
        get(unsaved, 'editor'),
        { reloadedScenes: [], unsavedScenes: ['res://choir.tscn'] },
        JSON.stringify(unsaved),
      );
      assert.equal(
        get(unsaved, 'note'),
        'res://choir.tscn is open in the editor with unsaved edits, so it was not read again from the file and still gives the old bus. Saving there writes it back.',
      );
      writeFileSync(
        join(project, 'hymn.tscn'),
        '[gd_scene format=3]\n\n[node name="Hymn" type="AudioStreamPlayer"]\nbus = &"Chorus"\n',
      );
      editor.unsaved = true;
      const both = await call({ op: 'rename_audio_bus', busName: 'Chorus', newBusName: 'Psalm' });
      sent.splice(0);
      editor.unsaved = false;
      assert.equal(
        get(both, 'note'),
        'res://choir.tscn, res://hymn.tscn are open in the editor with unsaved edits, so they were not read again from the file and still give the old bus. Saving there writes it back.',
        JSON.stringify(both),
      );
      const resent = await call({ op: 'set_audio_bus_send', busIndex: 1, sendTo: 'Master' });
      assert.deepEqual(
        sent.splice(0).map((one) => one.tool),
        ['adopt_audio_bus_layout'],
        `a send is a change to the layout too: ${JSON.stringify(resent)}`,
      );

      editor.refuses = true;
      const refused = await call({ op: 'set', setting: named, value: 'second' });
      assert.equal(get(refused, 'editorAdopted'), undefined, JSON.stringify(refused));
      assert.match(
        String(get(refused, 'editorNote')),
        /could not take the change \(.*Unknown tool: adopt_project_settings.*\).*still holds the old values.*editor_launch restart/,
        JSON.stringify(refused),
      );
      assert.equal(
        get(refused, 'saved'),
        true,
        `the file is written all the same: ${JSON.stringify(refused)}`,
      );
    },
    { engine },
  );
}

function answerAsAnEditorTakingSettings(
  tool: string,
  args: Record<string, unknown>,
  sent: { tool: string; args: Record<string, unknown> }[],
  editor: { readonly refuses: boolean; readonly passOver: readonly string[]; readonly unsaved: boolean },
): Record<string, unknown> {
  if (tool === 'files_moved') {
    sent.push({ tool, args });
    const changed = asArray(args['changed'] ?? []).map(String);
    return editor.unsaved
      ? { ok: true, reloadedScenes: [], unsavedScenes: changed }
      : { ok: true, reloadedScenes: changed, unsavedScenes: [] };
  }
  if (tool.startsWith('adopt_')) {
    sent.push({ tool, args });
    if (editor.refuses) {
      return { ok: false, error: `Unknown tool: ${tool}` };
    }
  }
  if (tool === 'adopt_project_settings') {
    return {
      ok: true,
      adopted: asArray(args['settings'] ?? []).filter(
        (name) => String(name).includes('/') && !editor.passOver.includes(String(name)),
      ),
    };
  }
  return { ok: true };
}
