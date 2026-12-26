import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { get } from '../json.js';
import { parseTextContent, textOf } from '../json-rpc.js';
import type { ServerProcess } from '../server.js';
import { anAnswerNotARefusal, inspectedNameAt, type ObjectCallRun } from './object-call-run.js';
import { ENGINE_CALL_TIMEOUT_MS } from './played-games.js';

export async function assertAnObjectArgumentIsHandedOverByItsPath({
  server,
  invoke,
  wearing,
}: ObjectCallRun): Promise<void> {
  const namedResults = await resultsOfCallsThatReturnAnEnum(server);
  assert.deepEqual(
    namedResults,
    [
      [2, 'Unavailable'],
      [0, 'PROCESS_MODE_INHERIT'],
      [1, 'ANGRY'],
      [3, undefined],
    ],
    JSON.stringify(namedResults),
  );

  const mounted = await invoke('mount', ['items:2']);
  assert.equal(mounted.result, 'piece 2', `a path from the node hands over that element: ${mounted.said}`);
  assert.equal(await wearing(2), true, 'and the game holds that very instance, not a copy');

  const absolute = await invoke('mount', ['/root/Main:items:-1']);
  assert.equal(absolute.result, 'wheel', `a path from a named node, counting from the end: ${absolute.said}`);
  assert.equal(await wearing(4), true, 'a subclass of the declared script class is accepted as it');

  const node = await invoke('named', ['/root/Main']);
  assert.equal(node.result, 'Main', `a node is named by its path alone: ${node.said}`);
}

export async function assertStaticFunctionsOfAClassAreCalledByName({
  project,
  onClass,
}: ObjectCallRun): Promise<void> {
  const answered = anAnswerNotARefusal;
  for (const named of ['Chooser', 'res://chooser.gd']) {
    const best = await onClass(named, 'best', [[3, 9, 4]]);
    assert.deepEqual(
      [get(answered(best), 'type'), get(answered(best), 'result')],
      ['method_result', 9],
      `${named} answers its static function: ${best}`,
    );
  }
  const abstract = await onClass('Shape', 'sides', []);
  assert.equal(
    get(answered(abstract), 'result'),
    4,
    `an abstract class answers its static function: ${abstract}`,
  );
  const passed = await onClass('Chooser', 'named_of', ['/root/Main']);
  assert.equal(get(answered(passed), 'result'), 'Main', `an object argument is a node path: ${passed}`);
  const nodeFirst = await onClass('Main', 'get_path', []);
  assert.match(JSON.stringify(get(answered(nodeFirst), 'result')), /\/root\/Main/, nodeFirst);
  assert.doesNotMatch(nodeFirst, /main_rules/, nodeFirst);
  assert.match(
    await onClass('Chooser', 'not_static', []),
    /Chooser\.not_static is not static, so it runs on an instance of the class: call it on a node carrying res:\/\/chooser\.gd, or on an object a path from one reaches/,
  );
  assert.match(
    await onClass('Chooser', 'bets', [[1]]),
    /Chooser has no method bets\. Its static functions are best, named_of$/,
  );
  assert.match(
    await onClass('Choser', 'best', [[1]]),
    /No global class is called Choser either, and the nearest is Chooser\. A static function is called with its class's name or its script's res:\/\/ path as the path\./,
  );
  assert.match(
    await onClass('res://nowhere.gd', 'best', [[1]]),
    /No script is at res:\/\/nowhere\.gd to call a static function of\./,
  );
  writeFileSync(
    join(project, 'broken.gd'),
    'extends RefCounted\n\n\nstatic func ok() -> int:\n\treturn 1\n\n\n' +
      'static func bad() -> void:\n\tvar count: int = "many"\n\tprint(count)\n',
  );
  assert.match(
    await onClass('res://broken.gd', 'ok', []),
    /^res:\/\/broken\.gd did not compile, so none of its functions can be called\. script_diagnostics on it gives the error and its line\.$/,
  );
}

export async function assertAnObjectParameterRefusesWhatIsNotAPath({
  invoke,
  wearing,
}: ObjectCallRun): Promise<void> {
  const cleared = await invoke('unmount', [null]);
  assert.equal(cleared.result, true, `null still reaches an object parameter as null: ${cleared.said}`);
  await invoke('mount', ['items:4']);

  const refusals: [unknown, RegExp][] = [
    [
      'items:9',
      /^\/root\/Main\.mount argument 1: \/root\/Main:items is a list of 5, so there is no 9 in it$/,
    ],
    ['count', /^\/root\/Main\.mount argument 1: \/root\/Main:count holds int, not an object$/],
    ['spare', /^\/root\/Main\.mount argument 1: spare is RefCounted, not a Part$/],
    [
      '/root/Nope:items:0',
      /^\/root\/Main\.mount argument 1: Node not found: \/root\/Nope\. \/root has no Nope\. Its children are GdharnessRuntime, Main\.$/,
    ],
    [
      '/root/Main/Shelf:items:0',
      /^\/root\/Main\.mount argument 1: Node not found: \/root\/Main\/Shelf\. \/root\/Main has no Shelf\. Its children are Rack\.$/,
    ],
    [{ _type: 'Object', class: 'RefCounted', id: 1 }, /argument 1: an object is named by its path/],
  ];
  for (const [given, expected] of refusals) {
    const refused = await invoke('mount', [given]);
    assert.equal(refused.result, undefined, `${JSON.stringify(given)} is refused: ${refused.said}`);
    assert.match(refused.said, expected, `and says why: ${refused.said}`);
    assert.equal(await wearing(4), true, `mount was not called with anything for ${JSON.stringify(given)}`);
  }
}

export async function assertAPathFromTheCurrentSceneIsGivenTheRootsPath({
  server,
}: ObjectCallRun): Promise<void> {
  const inspected = (nodePath: string): Promise<string> => inspectedNameAt(server, nodePath);
  assert.match(await inspected('/root/Main/Rack'), /"Rack"/, 'the path from the root reads the node');
  assert.match(
    await inspected('Rack'),
    /Node not found: Rack\. Paths here go from the root, \/root, not from the current scene, so this one is \/root\/Main\/Rack\./,
  );
  assert.match(
    await inspected('Shelf'),
    /Node not found: Shelf\. \/root has no Shelf\. Its children are GdharnessRuntime, Main\./,
    'a path the scene has not either is told what the root has',
  );
  const readOff = async (property: string): Promise<unknown> =>
    get(
      parseTextContent(
        await server.request(
          'tools/call',
          { name: 'runtime_inspect', arguments: { op: 'property', nodePath: '/root/Main', property } },
          ENGINE_CALL_TIMEOUT_MS,
        ),
      ),
      'value',
    );
  assert.deepEqual([await readOff('STOCK_NOTE'), await readOff('items:4:KIND')], ['held', 'part']);
}

export async function assertAFreedNodeIsNamedAndGone({ server }: ObjectCallRun): Promise<void> {
  const answered = anAnswerNotARefusal;
  const inspected = (nodePath: string): Promise<string> => inspectedNameAt(server, nodePath);
  const freed =
    textOf(
      await server.request(
        'tools/call',
        {
          name: 'runtime_invoke',
          arguments: { op: 'call', nodePath: '/root/Main/Rack', method: 'free' },
        },
        ENGINE_CALL_TIMEOUT_MS,
      ),
    ) ?? '';
  assert.deepEqual(
    [get(answered(freed), 'type'), get(answered(freed), 'result'), get(answered(freed), 'errors')],
    ['method_result', null, undefined],
    freed,
  );
  assert.match(
    await inspected('/root/Main/Rack'),
    /Node not found: \/root\/Main\/Rack/,
    'and the node is gone',
  );
}

async function resultsOfCallsThatReturnAnEnum(server: ServerProcess): Promise<unknown[]> {
  const namedResults: unknown[] = [];
  for (const [method, args] of [
    ['emit_signal', ['ready']],
    ['get_process_mode', []],
    ['mood', []],
    ['total', [[1, 2]]],
  ] as const) {
    const response = await server.request(
      'tools/call',
      { name: 'runtime_invoke', arguments: { op: 'call', nodePath: '/root/Main', method, args } },
      ENGINE_CALL_TIMEOUT_MS,
    );
    const parsed = parseTextContent(response);
    namedResults.push([get(parsed, 'result'), get(parsed, 'result_named')]);
  }
  return namedResults;
}
