import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { GameDebugger } from '../../src/game-debugger.js';
import {
  countSnapshot,
  diffAnswer,
  SNAPSHOT_SLICE_BYTES,
  SnapshotStore,
  snapshotAnswer,
} from '../../src/object-snapshot.js';
import { asArray, get } from '../support/json.js';
import { parseTextContent, textOf } from '../support/json-rpc.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { withAPlayingEditor } from '../support/regression/playing-editor.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { encodedSnapshotValue } from '../support/regression/snapshot-stand-ins.js';
import { withStdioServer } from '../support/regression/stdio-server.js';
import { ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

export function testAnUndeclaredScriptWithNoFileIsCountedUnderItsNativeClass(): void {
  const snapshotOf = (inner: number): Buffer => {
    const all: unknown[] = [
      { mem_usage: 1 },
      1,
      'Node',
      [['script', 24, 17, 'Script', 6, 'res://main.gd']],
      { node_name: 'Main' },
    ];
    for (let at = 0; at < inner; at += 1) {
      all.push(
        at + 2,
        'RefCounted',
        [['script', 24, 17, 'Script', 6, { objectId: 0x8000_0000_0000_0042n }]],
        {
          ref_count: 1,
        },
      );
    }
    return deflateSync(encodedSnapshotValue(all));
  };
  const store = new SnapshotStore();
  const none = store.keep('run', 1, countSnapshot(snapshotOf(0)), '');
  const two = store.keep('run', 1, countSnapshot(snapshotOf(2)), '');
  assert.equal(snapshotAnswer(none)['note'], undefined, 'a snapshot with none says nothing of them');
  const answered = snapshotAnswer(two);
  assert.deepEqual(answered['classes'], [
    { class: 'RefCounted', kind: 'RefCounted', count: 2 },
    { class: 'res://main.gd', kind: 'Node', count: 1, engineClass: 'Node' },
  ]);
  assert.equal(
    answered['note'],
    '2 objects have a script with no file that no script in the snapshot declares as an inner class, so they are counted under their native class.',
  );
  assert.equal(
    diffAnswer(none, two)['note'],
    'Objects of s1 (0) and of s2 (2) have a script with no file that no script in the snapshot declares as an inner class, so they are counted under their native class.',
  );
}

export async function testAnObjectSnapshotNeedsAGameThisServerStarted(): Promise<void> {
  await withStdioServer(async (call) => {
    assert.match(
      await call('debug_objects', { op: 'snapshot' }),
      /^No game is running, so there are no objects to count\.[\s\S]*editor_run start/,
    );
    assert.match(
      await call('debug_objects', { op: 'diff', before: 's1', after: 's2' }),
      /^No snapshot is kept as "s1"\. None has been taken since this server started\.[\s\S]*debug_objects snapshot/,
    );
  });
}

export async function testAnObjectSnapshotOfAPlayedGameIsRefused(): Promise<void> {
  await withAPlayingEditor(
    ({ adapter }) =>
      (tool) =>
        tool === 'play_scene' || tool === 'playing_status'
          ? { ok: true, playing: true, scenePath: 'res://main.tscn', debugPort: adapter }
          : { ok: true },
    async ({ server, start }) => {
      await start(300);
      const said = textOf(
        await server.request('tools/call', { name: 'debug_objects', arguments: { op: 'snapshot' } }, 30_000),
      );
      assert.match(
        said ?? '',
        /^The game is one the editor plays, so the editor is its debugger, and the editor's ObjectDB Profiler answers every snapshot such a game sends in its own way\.[\s\S]*editor_run stop, then editor_run start with headless: true and any of args, engineArgs, env or savesIn\. The editor cannot hand a game any of them, so this server starts it/,
      );
    },
  );
}

export async function testTheStartASnapshotRefusalNamesIsSpawnedHere(): Promise<void> {
  const tools: string[] = [];
  await withAPlayingEditor(
    ({ adapter }) =>
      (tool) => {
        tools.push(tool);
        return tool === 'play_scene' || tool === 'playing_status'
          ? { ok: true, playing: tool === 'play_scene', scenePath: 'res://main.tscn', debugPort: adapter }
          : { ok: true };
      },
    async ({ server, project }) => {
      const asked = async (name: string, args: Record<string, unknown>): Promise<string> =>
        textOf(await server.request('tools/call', { name, arguments: args }, 60_000)) ?? '';
      const named = await asked('debug_objects', { op: 'snapshot' });
      const spawning = /editor_run start with headless: true and any of args, engineArgs, env or savesIn\./;
      assert.match(named, new RegExp(`^No game is running[\\s\\S]*${spawning.source}`));
      const keeper = await GameDebugger.open([]);
      try {
        assert.match(String((await keeper.ask({ op: 'snapshot' }))['next']), spawning);
      } finally {
        keeper.close();
      }
      const starts: Record<string, unknown>[] = [
        { args: ['--level=1'] },
        { engineArgs: ['--verbose'] },
        { env: { SNAPSHOT_RUN: '1' } },
        { savesIn: join(project, 'saves') },
      ];
      for (const start of starts) {
        tools.length = 0;
        const said = await asked('editor_run', {
          projectPath: project,
          op: 'start',
          headless: true,
          runtimeWaitMs: 300,
          ...start,
        });
        assert.ok(
          !tools.includes('play_scene'),
          `${JSON.stringify(start)} is not played by the editor: ${said}`,
        );
        await asked('editor_run', { op: 'stop' });
      }
      for (const start of [{ headless: true }, { headless: false, silent: true }]) {
        tools.length = 0;
        await asked('editor_run', { projectPath: project, op: 'start', runtimeWaitMs: 300, ...start });
        assert.ok(tools.includes('play_scene'), `${JSON.stringify(start)} is played by the editor here`);
        await asked('editor_run', { op: 'stop' });
      }
    },
  );
}

export async function testObjectSnapshotsShowWhatAnActionKept(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('object snapshot regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-snapshots-'));
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-snapshots-rt-'));
  writeFileSync(
    join(project, 'project.godot'),
    'config_version=5\n\n[application]\nconfig/name="Snapshots"\nrun/main_scene="res://main.tscn"\n\n' +
      '[autoload]\n\nGdharnessRuntime="*res://addons/gdharness_runtime/runtime_autoload.gd"\n',
  );
  writeFileSync(
    join(project, 'item.gd'),
    'class_name Item\nextends Resource\n\n@export var label: String = ""\n',
  );
  writeFileSync(
    join(project, 'note.gd'),
    'class_name Note\nextends Resource\n\n@export var text: String = ""\n',
  );
  writeFileSync(
    join(project, 'gait.gd'),
    [
      'class_name Gait',
      'extends RefCounted',
      '',
      'class Limb extends RefCounted:',
      '\tpass',
      '',
      'class Foot extends RefCounted:',
      '\tclass Toe extends RefCounted:',
      '\t\tpass',
      '',
      '',
      'static func fill(into: Array[RefCounted], limbs: int, feet: int) -> void:',
      '\tfor at: int in limbs:',
      '\t\tinto.append(Limb.new())',
      '\tfor at: int in feet:',
      '\t\tinto.append(Foot.new())',
      '\t\tinto.append(Foot.Toe.new())',
      '',
    ].join('\n'),
  );
  writeFileSync(
    join(project, 'main.gd'),
    [
      'extends Node',
      '',
      'const ITEM: GDScript = preload("res://item.gd")',
      'const NOTE: GDScript = preload("res://note.gd")',
      '',
      'var items: Array[Resource] = []',
      'var notes: Array[Resource] = []',
      'var inners: Array[RefCounted] = []',
      'var tally: int:',
      '\tget:',
      '\t\tvar total: int = 0',
      '\t\tfor at: int in 2100:',
      '\t\t\ttotal += at',
      '\t\treturn total',
      '',
      '',
      'class Inner extends RefCounted:',
      '\tclass Deep extends RefCounted:',
      '\t\tvar depth: int = 1',
      '',
      '\tvar at: int = 0',
      '',
      '',
      'func keep_gaits(limbs: int, feet: int) -> void:',
      '\tload("res://gait.gd").fill(inners, limbs, feet)',
      '',
      '',
      'func keep_inners(count: int) -> void:',
      '\tfor at: int in count:',
      '\t\tinners.append(Inner.new())',
      '\t\tif at % 2 == 0:',
      '\t\t\tinners.append(Inner.Deep.new())',
      '',
      '',
      'func keep_items(count: int) -> void:',
      '\tfor at: int in count:',
      '\t\tvar item: Resource = ITEM.new()',
      '\t\titem.set("label", str(at))',
      '\t\titems.append(item)',
      '',
      '',
      'func keep_notes(count: int) -> void:',
      '\tfor at: int in count:',
      '\t\tvar note: Resource = NOTE.new()',
      '\t\tnote.set("text", "%x%x%x%x%x%x" % [randi(), randi(), randi(), randi(), randi(), randi()])',
      '\t\tnotes.append(note)',
      '',
    ].join('\n'),
  );
  writeFileSync(
    join(project, 'main.tscn'),
    '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n' +
      '[node name="Main" type="Node"]\nscript = ExtResource("1")\n\n' +
      '[node name="Marker" type="Marker2D" parent="."]\n',
  );
  cpSync(join('src', 'godot', 'addons', 'gdharness_runtime'), join(project, 'addons', 'gdharness_runtime'), {
    recursive: true,
  });
  const server = new ServerProcess({
    env: { GODOT_PATH: engine, GDHARNESS_RUNTIME_DIR: runtimeDir, GDHARNESS_PROJECT: project },
  });
  const call = async (
    name: string,
    args: Record<string, unknown>,
  ): Promise<{ said: string; answer: unknown }> => {
    const answered = await server.request('tools/call', { name, arguments: args }, ENGINE_CALL_TIMEOUT_MS);
    const said = textOf(answered) ?? JSON.stringify(answered);
    return { said, answer: get(answered, 'result', 'isError') === true ? null : parseTextContent(answered) };
  };
  const classOf = (answer: unknown, name: string): unknown =>
    asArray(get(answer, 'classes')).find((one) => get(one, 'class') === name);
  const play = async (): Promise<void> => {
    const start = await call('editor_run', {
      projectPath: project,
      op: 'start',
      headless: true,
      runtimeWaitMs: 30_000,
    });
    assert.equal(get(start.answer, 'started'), true, start.said);
  };
  try {
    await server.initialize('regression-test');
    await play();

    const fresh = await call('debug_objects', { op: 'snapshot' });
    assert.equal(get(fresh.answer, 'snapshot'), 's1', fresh.said);
    assert.deepEqual(
      [
        classOf(fresh.answer, 'res://main.gd'),
        classOf(fresh.answer, 'Marker2D'),
        classOf(fresh.answer, 'Item'),
      ],
      [
        { class: 'res://main.gd', kind: 'Node', count: 1, engineClass: 'Node' },
        { class: 'Marker2D', kind: 'Node', count: 1 },
        undefined,
      ],
      fresh.said,
    );
    const counted = (field: string): number => Number(get(fresh.answer, field));
    assert.ok(counted('nodes') >= 3 && counted('refCounted') > 0, fresh.said);
    assert.ok(counted('objects') > counted('nodes') + counted('refCounted'), fresh.said);

    const told = async (said: string): Promise<string> => {
      const output = await call('editor_output', {});
      return `${said}\nThe run's output: ${output.said.slice(-3000)}\nServer stderr tail:\n${server.stderr.slice(-2000)}`;
    };
    const keptItems = await call('runtime_invoke', {
      op: 'call',
      nodePath: '/root/Main',
      method: 'keep_items',
      args: [100],
    });
    if (keptItems.answer === null) {
      assert.fail(await told(keptItems.said));
    }
    const kept = await call('debug_objects', { op: 'diff', before: 's1' });
    if (get(kept.answer, 'after') !== 's2') {
      assert.fail(await told(kept.said));
    }
    const changed = asArray(get(kept.answer, 'changed'));
    assert.deepEqual(
      changed.find((one) => get(one, 'class') === 'Item'),
      { class: 'Item', kind: 'RefCounted', before: 0, after: 100, change: 100 },
      kept.said,
    );
    for (const untouched of ['res://main.gd', 'Marker2D', 'Note']) {
      assert.equal(
        changed.find((one) => get(one, 'class') === untouched),
        undefined,
        `${untouched} did not move: ${kept.said}`,
      );
    }
    assert.ok(Number(get(kept.answer, 'unchangedClasses')) > 10, kept.said);

    await call('runtime_invoke', { op: 'call', nodePath: '/root/Main', method: 'keep_inners', args: [40] });
    const inner = await call('debug_objects', { op: 'diff', before: 's2' });
    const changeOf = (name: string): unknown =>
      get(
        asArray(get(inner.answer, 'changed')).find((one) => get(one, 'class') === name),
        'change',
      );
    assert.deepEqual(
      [changeOf('res://main.gd::Inner'), changeOf('res://main.gd::Inner::Deep'), get(inner.answer, 'note')],
      [40, 20, undefined],
      inner.said,
    );

    const keptGaits = await call('runtime_invoke', {
      op: 'call',
      nodePath: '/root/Main',
      method: 'keep_gaits',
      args: [100, 3],
    });
    assert.notEqual(keptGaits.answer, null, keptGaits.said);
    const gaits = await call('debug_objects', { op: 'diff', before: 's3' });
    const gaitChange = (name: string): unknown =>
      get(
        asArray(get(gaits.answer, 'changed')).find((one) => get(one, 'class') === name),
        'change',
      );
    assert.deepEqual(
      [
        gaitChange('Gait.Limb'),
        gaitChange('Gait.Foot'),
        gaitChange('Gait.Foot.Toe'),
        get(gaits.answer, 'note'),
      ],
      [100, 3, 3, undefined],
      gaits.said,
    );

    await call('runtime_invoke', { op: 'call', nodePath: '/root/Main', method: 'keep_notes', args: [6000] });
    const [many, alongside] = await Promise.all([
      call('debug_objects', { op: 'snapshot' }),
      call('debug_objects', { op: 'snapshot' }),
    ]);
    for (const one of [many, alongside]) {
      assert.deepEqual(
        classOf(one.answer, 'Note'),
        { class: 'Note', kind: 'RefCounted', count: 6000, engineClass: 'Resource' },
        one.said,
      );
      assert.ok(Number(get(one.answer, 'bytes')) > 2 * SNAPSHOT_SLICE_BYTES, one.said);
    }
    assert.deepEqual(
      [get(many.answer, 'snapshot'), get(alongside.answer, 'snapshot')].toSorted((a, b) =>
        String(a).localeCompare(String(b)),
      ),
      ['s5', 's6'],
      'two snapshots asked together are kept apart',
    );

    await call('editor_run', { op: 'stop' });
    await play();
    const refused = await call('debug_objects', { op: 'diff', before: 's1' });
    assert.equal(refused.answer, null, refused.said);
    assert.match(
      refused.said,
      /^s1 was taken in an earlier run of the game than s7 \(process \d+, then \d+\)\.[\s\S]*in the same run/,
    );
    const earlier = await call('debug_objects', { op: 'diff', before: 's1', after: 's2' });
    assert.equal(get(earlier.answer, 'changed', 0, 'class'), 'Item', earlier.said);
  } finally {
    await server.request(
      'tools/call',
      { name: 'editor_run', arguments: { op: 'stop' } },
      ENGINE_CALL_TIMEOUT_MS,
    );
    await server.stop();
    sweep(project, runtimeDir);
  }
}
