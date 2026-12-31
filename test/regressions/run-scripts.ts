import assert from 'node:assert/strict';
import { get } from '../support/json.js';
import { textOf } from '../support/json-rpc.js';
import { PROBE_SCENE_HEAD, withAHeadlessProbeGame } from '../support/regression/probe-game.js';
import { withASceneProject } from '../support/regression/scene-projects.js';

const LEVEL =
  '[gd_scene format=3]\n\n[node name="Level" type="Node2D"]\n\n[node name="Spawn" type="Marker2D" parent="."]\nposition = Vector2(4, 8)\n';

export async function testCodeRunsInTheRunningGameAndEndsAtItsTimeout(): Promise<void> {
  await withAHeadlessProbeGame(
    'run-code',
    PROBE_SCENE_HEAD,
    { 'main.gd': 'extends Control\n\nvar score: int = 7\n' },
    async (call, said) => {
      const run = (code: string, timeoutMs?: number): Record<string, unknown> => ({
        op: 'run',
        code,
        ...(timeoutMs === undefined ? {} : { timeoutMs }),
      });
      const counted = await call(
        'runtime_invoke',
        run('var doubled = scene.score * 2\nawait get_tree().process_frame\nreturn Vector2(doubled, 1)'),
      );
      assert.deepEqual(get(counted, 'result'), { x: 14, y: 1, _type: 'Vector2' }, JSON.stringify(counted));

      const raised = await call('runtime_invoke', run('var held\nheld.boom()\nreturn 1'));
      assert.match(JSON.stringify(get(raised, 'errors')), /line 2: .*boom/, JSON.stringify(raised));
      const unparsed = await said('runtime_invoke', run('var a := 1\nvar b = (a'));
      assert.match(unparsed, /did not compile.*line 2: Parse Error/, unparsed);

      const looped = await call('runtime_invoke', run('var n := 0\nwhile true: n += 1\nreturn n', 300));
      assert.equal(get(looped, 'timedOut'), true, JSON.stringify(looped));
      assert.ok(Number(get(looped, 'result')) > 0, JSON.stringify(looped));
      const waiting = await call(
        'runtime_invoke',
        run('await get_tree().create_timer(30).timeout\nscene.score = 0', 300),
      );
      assert.match(
        JSON.stringify(get(waiting, 'note')),
        /still waiting on an await/,
        JSON.stringify(waiting),
      );
      const held = await call('runtime_invoke', run('OS.delay_msec(5000)', 200));
      assert.match(JSON.stringify(get(held, 'note')), /still holding the main thread/, JSON.stringify(held));
      const after = await call('runtime_invoke', run('return scene.score'));
      assert.equal(get(after, 'result'), 7, JSON.stringify(after));
    },
  );
}

export async function testCodeChangesASceneFileOnlyWhenSaveIsAsked(): Promise<void> {
  await withASceneProject('run-on-scene', { 'level.tscn': LEVEL }, async ({ call, written, fileOf }) => {
    const code =
      'var mark := Marker2D.new()\nmark.name = "Goal"\nscene.add_child(mark)\nscene.get_node("Spawn").free()\nreturn scene.get_child_count()';
    const run = { op: 'run', scenePath: 'level.tscn', code };

    const tried = await written('scene_node', run);
    assert.equal(get(tried, 'result'), 1, JSON.stringify(tried));
    assert.equal(fileOf('level.tscn'), LEVEL);

    const failed = textOf(await call('scene_node', { ...run, code: `${code}.boom()`, save: true })) ?? '';
    assert.match(failed, /line 5: .*boom.*The scene file is as it was/s, failed);
    assert.equal(fileOf('level.tscn'), LEVEL);

    await written('scene_node', { ...run, save: true });
    assert.match(fileOf('level.tscn'), /name="Goal" type="Marker2D"/);
    assert.doesNotMatch(fileOf('level.tscn'), /name="Spawn"/);
  });
}

export async function testCodeRunsWithNoSceneNamed(): Promise<void> {
  await withASceneProject('run-no-scene', { 'level.tscn': LEVEL }, async ({ call, written, fileOf }) => {
    const answered = await written('scene_node', { op: 'run', code: 'return [scene == null, 1 + 1]' });
    assert.deepEqual(get(answered, 'result'), [true, 2], JSON.stringify(answered));
    assert.equal(get(answered, 'readFrom'), undefined, JSON.stringify(answered));

    const failed = textOf(await call('scene_node', { op: 'run', code: 'return (' })) ?? '';
    assert.match(failed, /did not compile/, failed);
    assert.doesNotMatch(failed, /scene file/, failed);

    const saved = textOf(await call('scene_node', { op: 'run', code: 'return 1', save: true })) ?? '';
    assert.match(saved, /save and from act on a scene/, saved);

    const unnamed = textOf(await call('scene_node', { op: 'get', nodePath: 'Spawn' })) ?? '';
    assert.match(unnamed, /scene_node get needs scenePath/, unnamed);
    assert.equal(fileOf('level.tscn'), LEVEL);
  });
}

export async function testAMainLoopScriptIsRunAsOne(): Promise<void> {
  const files = {
    'level.tscn': LEVEL,
    'base.gd': 'extends SceneTree\n',
    'job.gd':
      'extends "res://base.gd"\n\nfunc _init() -> void:\n\tfor turn: int in 10:\n\t\tawait process_frame\n\tprint("job done")\n\tquit(3)\n',
    'node.gd': 'extends Node\n',
  };
  await withASceneProject('run-a-script', files, async ({ call }) => {
    const answer = async (args: Record<string, unknown>): Promise<unknown> =>
      JSON.parse(textOf(await call('editor_run', args)) ?? '');
    const checked = await answer({ op: 'check', scene: 'job.gd' });
    assert.equal(get(checked, 'exitCode'), 3, JSON.stringify(checked));
    assert.match(JSON.stringify(get(checked, 'printed')), /job done/, JSON.stringify(checked));
    assert.equal(get(checked, 'frames'), undefined, JSON.stringify(checked));
    assert.match(JSON.stringify(get(checked, 'arguments')), /"--script","res:\/\/job\.gd"/);

    for (const op of ['check', 'start']) {
      const refused = textOf(await call('editor_run', { op, scene: 'node.gd' })) ?? '';
      assert.match(refused, /node\.gd extends Node, .*SceneTree or MainLoop/, refused);
    }

    const started = await answer({ op: 'start', scene: 'job.gd', headless: true });
    assert.match(JSON.stringify(get(started, 'arguments')), /--script/, JSON.stringify(started));
    const ended = await answer({ op: 'wait', timeoutMs: 60_000 });
    assert.match(JSON.stringify(ended), /"exitCode":3/, JSON.stringify(ended));
  });
}
