import assert from 'node:assert/strict';
import { get } from '../json.js';
import { textOf } from '../json-rpc.js';
import type { ObjectCallRun } from './object-call-run.js';
import { ENGINE_CALL_TIMEOUT_MS } from './played-games.js';

export async function assertTheSameNamingOnAWrite({
  server,
  invoke,
  wearing,
  set,
}: ObjectCallRun): Promise<void> {
  await invoke('unmount', [null]);
  const intoProperty = await set('mounted', 'items:1');
  assert.ok(intoProperty.written, `an empty typed property takes a path: ${intoProperty.said}`);
  assert.equal(await wearing(1), true, 'and holds that very instance');
  const intoList = await set('items:0', 'items:3');
  assert.ok(intoList.written, `a typed list slot takes one: ${intoList.said}`);
  assert.equal((await invoke('same', [0, 3])).result, true, 'and holds the instance the path named');
  const intoMap = await set('by_name:head', '/root/Main:items:2');
  assert.ok(intoMap.written, `an empty typed map slot takes one: ${intoMap.said}`);
  assert.equal((await invoke('head_is', [2])).result, true, 'and the map holds the instance the path named');

  const refusedWrites: [string, unknown, RegExp][] = [
    ['mounted', 'spare', /^\/root\/Main\.mounted holds an object: spare is RefCounted, not a Part$/],
    ['items:0', 'spare', /^\/root\/Main:items\.0 holds an object: spare is RefCounted, not a Part$/],
    [
      'mounted',
      'count',
      /^\/root\/Main\.mounted holds an object: \/root\/Main:count holds int, not an object$/,
    ],
    [
      'STOCK_NOTE',
      'sold',
      /^\/root\/Main:STOCK_NOTE is a constant its script declares, and a constant cannot be set$/,
    ],
  ];
  for (const [property, value, expected] of refusedWrites) {
    const refused = await set(property, value);
    assert.equal(
      refused.written,
      false,
      `${property} = ${JSON.stringify(value)} is refused: ${refused.said}`,
    );
    assert.match(refused.said, expected, `and says why: ${refused.said}`);
  }
  assert.equal(await wearing(1), true, 'the refused writes left the property as it was');
  assert.equal((await invoke('same', [0, 3])).result, true, 'and the list slot');

  const filed = await set('art', 'res://shine.tres');
  assert.ok(filed.written, `a texture slot takes a res:// path: ${filed.said}`);
  assert.equal((await invoke('art_is_kept', [])).result, true, 'and holds the instance the game loaded');
  await set('art', 'null');
  const byRecord = await set('art', {
    _type: 'Resource',
    path: 'res://shine.tres',
    class: 'GradientTexture1D',
  });
  assert.ok(byRecord.written, `the record a read answers a filed resource with names it: ${byRecord.said}`);
  assert.equal((await invoke('art_is_kept', [])).result, true, 'the same instance through the record');
  assert.equal(
    (await invoke('width_of', ['res://shine.tres'])).result,
    16,
    'an argument takes one by its path',
  );
  assert.equal(
    (await invoke('named', [{ _type: 'Node', path: '/root/Main/Rack', class: 'Node' }])).result,
    'Rack',
    'and a node by the record a read answers it with',
  );
  const unfiled: [unknown, RegExp][] = [
    ['res://part.gd', /^\/root\/Main\.art holds an object: res:\/\/part\.gd is GDScript, not a Texture2D$/],
    ['res://nowhere.tres', /^\/root\/Main\.art holds an object: No resource at res:\/\/nowhere\.tres$/],
    [
      'res://late.svg',
      /^\/root\/Main\.art holds an object: res:\/\/late\.svg is there, but it has never been imported, so the game has no resource to load from it\. project_import reimport with resourcePath res:\/\/late\.svg imports it$/,
    ],
    [
      { _type: 'GradientTexture1D', width: 8 },
      /^\/root\/Main\.art holds an object: a resource is named by the res:\/\/ path of its file, and the GradientTexture1D given has none\. A resource built into a scene has no path\. The call builds a resource from its properties only inside an object it builds, such as a PhysicsShapeQueryParameters2D's shape\. resource_edit create writes a GradientTexture1D to a \.tres file\. Pass that file's res:\/\/ path here$/,
    ],
  ];
  for (const [value, expected] of unfiled) {
    const refused = await set('art', value);
    assert.equal(refused.written, false, `${JSON.stringify(value)} is refused: ${refused.said}`);
    assert.match(refused.said, expected, `and says why: ${refused.said}`);
  }
  assert.equal(
    (await invoke('art_is_kept', [])).result,
    true,
    'the refused resources left the texture as it was',
  );

  for (const material of ['res://panorama.tres', 'res://shaded.tres']) {
    const listed = await set('sky:sky_material', material);
    assert.ok(listed.written, `a hint listing several classes takes each of them: ${listed.said}`);
  }
  const plain = await set('sky:sky_material', 'res://plain.tres');
  assert.equal(plain.written, false, `a class the hint does not list is refused: ${plain.said}`);
  assert.match(
    plain.said,
    /holds an object: res:\/\/plain\.tres is StandardMaterial3D, not one of PanoramaSkyMaterial, ProceduralSkyMaterial, PhysicalSkyMaterial, ShaderMaterial$/,
  );

  const numberFor = await invoke('aim_at', [5]);
  assert.match(
    numberFor.said,
    /^\/root\/Main\.aim_at takes Vector2 as argument 1 and was given a number, which cannot be converted\./,
    numberFor.said,
  );
  const numberInto = await set('aim', 5);
  assert.match(
    numberInto.said,
    /^\/root\/Main\.aim holds Vector2 and the value given is a number, which cannot become one\./,
    numberInto.said,
  );
  const numberWait =
    textOf(
      await server.request(
        'tools/call',
        {
          name: 'runtime_wait',
          arguments: { op: 'until', nodePath: '/root/Main', property: 'aim', value: 5, timeoutMs: 500 },
        },
        ENGINE_CALL_TIMEOUT_MS,
      ),
    ) ?? '';
  assert.match(
    numberWait,
    /\/root\/Main\.aim holds Vector2 and the value to wait for is a number, which cannot become one/,
    numberWait,
  );
}

export async function assertTypedContainersAreWrittenWithThePlainOne({
  invoke,
  set,
}: ObjectCallRun): Promise<void> {
  const listed = await set('done_at', [30, '12']);
  assert.ok(listed.written, `a list is fitted to Array[int]: ${listed.said}`);
  assert.deepEqual(
    get(JSON.parse(listed.said), 'new_value'),
    [30, 12],
    `with each element fitted: ${listed.said}`,
  );
  const worded = await set('done_at', ['thirty']);
  assert.equal(worded.written, false, `an element that is no number is refused: ${worded.said}`);
  assert.match(
    worded.said,
    /^\/root\/Main\.done_at is a typed list: element 0 is "thirty", which cannot become int\.$/,
    worded.said,
  );
  const mapped = await set('tally', { wins: '3' });
  assert.ok(mapped.written, `a map is fitted to Dictionary[String, int]: ${mapped.said}`);
  assert.match(mapped.said, /"new_value":\s*\{\s*"wins":\s*3\s*\}/, mapped.said);

  const kept = await set('locked', 9);
  assert.equal(kept.written, false, `a property that ignores the write is refused: ${kept.said}`);
  assert.match(
    kept.said,
    /^\/root\/Main\.locked was given 9 and reads 5 afterwards, as it did before: the write left it as it was/,
    kept.said,
  );

  const summed = await invoke('total', [[1, 2, '3']]);
  assert.equal(summed.result, 6, `an Array[int] argument is built from the list: ${summed.said}`);
  const pieces = await invoke('armour', [['items:0', '/root/Main:items:-1']]);
  assert.equal(pieces.result, 'piece 3, wheel', `and an Array[Part] from paths: ${pieces.said}`);
  const stray = await invoke('armour', [[7]]);
  assert.match(
    stray.said,
    /^\/root\/Main\.armour takes a typed list as argument 1: element 0 is 7(\.0)?, which cannot become Part\.$/,
    stray.said,
  );
}
