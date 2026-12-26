import assert from 'node:assert/strict';
import { SCENE } from '../support/editor/project.js';
import { fileText, nodeBody } from '../support/editor/scene-reads.js';
import type { Editor } from '../support/editor/session.js';
import { asArray, asNumber, asObject, asString, get, text } from '../support/json.js';

export async function testValuesSurviveBeingRead({ call, project }: Editor): Promise<void> {
  const scene = { projectPath: project, scenePath: SCENE };
  const points = [
    { _type: 'Vector2', x: 10, y: 20 },
    { _type: 'Vector2', x: 30, y: 40 },
  ];
  await call('scene_node', { ...scene, op: 'add', nodeType: 'Polygon2D', nodeName: 'Shape' });
  await call('scene_node', {
    ...scene,
    op: 'set',
    nodePath: 'Shape',
    properties: { polygon: points, color: { _type: 'Color', r: 0.25, g: 0.5, b: 0.75, a: 1 } },
  });

  const read = await call('scene_node', { ...scene, op: 'get', nodePath: 'Shape' });
  const held = asArray(get(read, 'properties', 'polygon') ?? []);
  assert.equal(held.length, 2, `the points should come back as points: ${text(read)}`);
  assert.equal(asNumber(get(held[0], 'x')), 10, `the first point should be the one written: ${text(read)}`);
  assert.equal(asString(get(held[1], '_type')), 'Vector2', `each one tagged: ${text(read)}`);
  assert.equal(
    asNumber(get(read, 'properties', 'color', 'g')),
    0.5,
    `and a colour should be a colour: ${text(read)}`,
  );

  await call('scene_node', { ...scene, op: 'add', nodeType: 'Polygon2D', nodeName: 'Echo' });
  await call('scene_node', {
    ...scene,
    op: 'set',
    nodePath: 'Echo',
    properties: { polygon: held, color: get(read, 'properties', 'color') },
  });
  const saved = fileText(project, 'fixture.tscn');
  const written = [...saved.matchAll(/polygon = PackedVector2Array\(([^)]*)\)/g)].map((one) => one[1]);
  assert.equal(written.length, 2, `both polygons should be in the scene: ${written.join(' | ')}`);
  assert.equal(written[0], written[1], `and hold the same points: ${written.join(' | ')}`);
  assert.match(String(written[0]), /10, 20, 30, 40/, `which are the ones written: ${written[0]}`);

  await call('scene_node', { ...scene, op: 'delete', nodePath: 'Echo' });
  await call('scene_node', { ...scene, op: 'delete', nodePath: 'Shape' });
}

export async function testAValueTheSceneCannotHoldIsRefused({
  call,
  refusal,
  project,
}: Editor): Promise<void> {
  const scene = { projectPath: project, scenePath: SCENE };
  await call('scene_node', { ...scene, op: 'add', nodeType: 'Polygon2D', nodeName: 'Guarded' });

  const set = (properties: Record<string, unknown>) => ({
    ...scene,
    op: 'set',
    nodePath: 'Guarded',
    properties,
  });

  assert.match(
    await refusal('scene_node', set({ z_index: 'on' })),
    /z_index is int and the value given is String, which cannot become one/,
    'a word where a number goes should be refused rather than stored as 0',
  );
  assert.match(
    await refusal('scene_node', set({ visible: 'nope' })),
    /visible is bool and the value given is String, which cannot become one/,
    'and where a bool goes, rather than stored as true',
  );
  assert.match(
    await refusal('scene_node', set({ position: 'somewhere' })),
    /position is Vector2 and the value given is String, which cannot become one/,
    'and where a vector goes, rather than stored as the origin',
  );
  await call('scene_node', set({ position: { x: 4, y: 5 } }));
  assert.match(
    await refusal('scene_node', set({ position: { x: 1, y: 2, z: 3 } })),
    /position is Vector2 and the value given is Dictionary, which cannot become one\. A Vector2 has no field called "z", so the value is not read as one\. A Vector2 is sent as \{"x": \.\.\., "y": \.\.\.\}\. Setting it/,
    'and a vector carrying a field it has not, rather than stored without it',
  );
  assert.match(
    await refusal('scene_node', set({ color: { r: 1, g: 0, b: 0, alpha: 0.5 } })),
    /A Color has no field called "alpha", so the value is not read as one\. A Color is sent as \{"r": \.\.\., "g": \.\.\., "b": \.\.\., "a": \.\.\.\} or as its html code, "#ff8000"\./,
    'and a colour naming its alpha otherwise, with the key it goes under',
  );
  await call('scene_node', set({ color: '#00ff0080' }));
  const tinted = get(
    await call('scene_node', { ...scene, op: 'get', nodePath: 'Guarded' }),
    'properties',
    'color',
  );
  assert.deepEqual(
    [get(tinted, 'r'), get(tinted, 'g'), get(tinted, 'b'), Math.round(asNumber(get(tinted, 'a')) * 255)],
    [0, 1, 0, 128],
    `and a colour given as its html code is that colour: ${JSON.stringify(tinted)}`,
  );

  assert.match(
    await refusal('scene_node', set({ polygon: [{ x: 1, y: 2 }, { x: 3 }] })),
    /item 1 of the list given is Dictionary, not Vector2\. A Vector2 is sent as \{"x": \.\.\., "y": \.\.\.\}\. Setting it/,
    'an element that is not a point should be refused, naming which one and the shape it takes',
  );
  assert.match(
    await refusal(
      'scene_node',
      set({
        polygon: [
          { x: 1, y: 2 },
          { x: 3, y: 4, z: 5 },
        ],
      }),
    ),
    /item 1 of the list given is Dictionary, not Vector2\. A Vector2 has no field called "z", so the value is not read as one\. A Vector2 is sent as/,
    'and one carrying a field a point has not, naming that field',
  );

  const untouched = fileText(project, 'fixture.tscn');
  assert.doesNotMatch(untouched, /z_index = 0/, `no int was stored for the word: ${untouched}`);
  assert.doesNotMatch(untouched, /polygon = PackedVector2Array\(0, 0/, 'and no zero vectors were');
  assert.match(untouched, /\[node name="Guarded" type="Polygon2D"/, 'while the node itself is there');

  await call(
    'scene_node',
    set({
      z_index: 3,
      polygon: [
        [10, 20],
        [30, 40],
      ],
    }),
  );
  const read = await call('scene_node', { ...scene, op: 'get', nodePath: 'Guarded' });
  assert.equal(
    asNumber(get(read, 'properties', 'z_index')),
    3,
    `the number should be written: ${text(read)}`,
  );
  const held = asArray(get(read, 'properties', 'polygon') ?? []);
  assert.equal(asNumber(get(held[0], 'x')), 10, `and the pairs read back as points: ${text(read)}`);
  assert.equal(asNumber(get(held[1], 'y')), 40, `both of them: ${text(read)}`);

  await call('scene_node', { ...scene, op: 'delete', nodePath: 'Guarded' });
}

export async function testAPathWritesOneComponent({ call, refusal, project }: Editor): Promise<void> {
  const scene = { projectPath: project, scenePath: SCENE };
  await call('scene_node', { ...scene, op: 'add', nodeType: 'Sprite2D', nodeName: 'Placed' });
  const set = (properties: Record<string, unknown>) => ({
    ...scene,
    op: 'set',
    nodePath: 'Placed',
    properties,
  });

  await call(
    'scene_node',
    set({ position: { x: 10.5, y: -3 }, region_rect: { position: { x: 1, y: 2 }, size: { x: 30, y: 40 } } }),
  );
  const answered = await call(
    'scene_node',
    set({ 'position:x': 4, 'region_rect:size:y': 12, 'modulate:a': 0.5, hframes: 4, 'frame_coords:x': 2 }),
  );
  assert.deepEqual(
    get(answered, 'properties', 'position:x'),
    4,
    `the answer reads the component back under the path given: ${text(answered)}`,
  );
  const read = await call('scene_node', { ...scene, op: 'get', nodePath: 'Placed' });
  assert.deepEqual(
    {
      position: [get(read, 'properties', 'position', 'x'), get(read, 'properties', 'position', 'y')],
      size: [
        get(read, 'properties', 'region_rect', 'size', 'x'),
        get(read, 'properties', 'region_rect', 'size', 'y'),
      ],
      alpha: get(read, 'properties', 'modulate', 'a'),
      red: get(read, 'properties', 'modulate', 'r'),
      frame: get(read, 'properties', 'frame'),
    },
    { position: [4, -3], size: [30, 12], alpha: 0.5, red: 1, frame: 2 },
    `each write changed its component and nothing beside it: ${text(read)}`,
  );
  const saved = fileText(project, 'fixture.tscn');
  assert.match(saved, /position = Vector2\(4, -3\)/, saved);
  assert.match(saved, /region_rect = Rect2\(1, 2, 30, 12\)/, saved);
  assert.match(saved, /modulate = Color\(1, 1, 1, 0\.5\)/, saved);

  assert.match(
    await refusal('scene_node', set({ 'position:z': 1 })),
    /Sprite2D\.position is a Vector2, so it has no z\. It has x, y/,
    'a component the value does not have is refused, naming the ones it has',
  );
  assert.match(
    await refusal('scene_node', set({ 'frame_coords:y': 1.5 })),
    /frame_coords:y holds whole numbers, and 1\.5 would be cut to fit/,
    "an integer vector's axis refuses a fraction",
  );
  assert.match(
    await refusal('scene_node', set({ hframes: 9007199254740994 })),
    /Sprite2D\.hframes holds int: 9007199254740994 is 2\^53 or more, .*\{"_type": "int", "value": "\.\.\."\}/,
    'a whole number a JSON number may not have carried exactly is refused, naming the form that does',
  );
  assert.match(
    await refusal('scene_node', set({ 'hframes:x': 1 })),
    /Sprite2D\.hframes is an int, which a path does not step into/,
    'and a number has no components to step into',
  );
  assert.match(
    await refusal('scene_node', set({ 'nonesuch:x': 1 })),
    /Sprite2D has no property nonesuch\b/,
    'and the property a path starts from is named when it is missing',
  );
  assert.equal(fileText(project, 'fixture.tscn'), saved, 'and none of the refusals changed the file');

  const label = { projectPath: project, resourcePath: 'res://path.tres' };
  await call('resource_edit', { ...label, op: 'create', resourceType: 'LabelSettings' });
  await call('resource_edit', { ...label, op: 'modify', properties: { 'shadow_offset:y': 5 } });
  assert.match(
    fileText(project, 'path.tres'),
    /shadow_offset = Vector2\(1, 5\)/,
    'a resource takes a path the same way, keeping the axis it was not given',
  );

  await call('scene_node', { ...scene, op: 'delete', nodePath: 'Placed' });
}

export async function testSceneSignals({ call, project }: Editor): Promise<void> {
  const scene = { projectPath: project, scenePath: SCENE };
  const connection = {
    sourceNodePath: 'Press',
    signalName: 'pressed',
    targetNodePath: '.',
    methodName: '_on_pressed',
  };

  const first = await call('scene_signal', { ...scene, op: 'connect', ...connection });
  assert.equal(
    get(first, 'alreadyConnected'),
    undefined,
    `a new connection is not one already there: ${text(first)}`,
  );
  assert.match(
    fileText(project, 'fixture.tscn'),
    /\[connection signal="pressed" from="Press" to="\." method="_on_pressed"\]/,
    'the connection should be in the saved scene',
  );

  const again = await call('scene_signal', { ...scene, op: 'connect', ...connection });
  assert.deepEqual(
    { already: get(again, 'alreadyConnected'), before: get(again, 'flagsBefore') },
    { already: true, before: undefined },
    text(again),
  );
  const deferred = await call('scene_signal', { ...scene, op: 'connect', ...connection, flags: 1 });
  assert.deepEqual(
    {
      already: get(deferred, 'alreadyConnected'),
      before: get(deferred, 'flagsBefore'),
      now: get(deferred, 'flagNames'),
    },
    { already: true, before: ['persist'], now: ['deferred', 'persist'] },
    text(deferred),
  );

  const listed = asArray(get(await call('scene_signal', { ...scene, op: 'list' }), 'connections'));
  assert.equal(listed.length, 1, 'and the tool should see it');
  assert.equal(get(listed[0], 'signalName'), 'pressed');
  assert.equal(get(listed[0], 'targetNodePath'), '.');

  await call('scene_signal', { ...scene, op: 'disconnect', ...connection });
  assert.doesNotMatch(fileText(project, 'fixture.tscn'), /\[connection/, 'and go when disconnected');
  assert.equal(asArray(get(await call('scene_signal', { ...scene, op: 'list' }), 'connections')).length, 0);
}

export async function testASetIsReadBack({ call, refusal, project }: Editor): Promise<void> {
  const scene = { projectPath: project, scenePath: 'res://checks.tscn' };
  const set = (nodePath: string, properties: Record<string, unknown>) => ({
    ...scene,
    op: 'set',
    nodePath,
    properties,
  });
  await call('scene_create', { ...scene, rootNodeType: 'Node2D' });
  await call('scene_node', { ...scene, op: 'add', nodeType: 'Timer', nodeName: 'Clock' });

  assert.match(
    await refusal('scene_node', set('Clock', { wait_time: 0 })),
    /Timer\.wait_time was given 0(\.0)? and holds 1(\.0)? after it was set/,
  );
  await call('scene_node', {
    ...scene,
    op: 'add',
    nodeType: 'ProgressBar',
    nodeName: 'Bar',
    properties: { value: 150, max_value: 200 },
  });
  assert.match(
    nodeBody(fileText(project, 'checks.tscn'), 'Bar'),
    /value = 150\.0/,
    'the value set before its maximum',
  );

  assert.match(
    await refusal('scene_node', { ...scene, op: 'add', nodeType: 'Node', nodeName: 'Clock' }),
    /: The root, \w+, already has a child named Clock\. Clock2 is free there\.$/m,
  );
  assert.match(
    await refusal('scene_node', { ...scene, op: 'add', nodeType: 'Node', nodeName: 'a.b' }),
    /a\.b is not a name a node can have\. Godot would save it as a_b/,
  );
  assert.match(await refusal('scene_node', set('Bar', { name: 'Clock' })), /already has a child named Clock/);
  assert.equal(get(await call('scene_node', set('Bar', { name: 'Gauge' })), 'nodePath'), 'Gauge');

  assert.match(
    await refusal('scene_node', set('.', { Visibility: false })),
    /: Node2D has no property Visibility\. The nearest it has are visibility_layer, visible\.$/,
  );
  await call('scene_node', { ...scene, op: 'add', nodeType: 'AudioStreamPlayer', nodeName: 'Speaker' });
  assert.match(
    await refusal('scene_node', set('Speaker', { playing: true })),
    /AudioStreamPlayer\.playing was given true and holds false/,
  );

  await call('resource_edit', {
    projectPath: project,
    resourcePath: 'res://checks_steel.tres',
    op: 'create',
    resourceType: 'StandardMaterial3D',
  });
  await call('scene_node', { ...scene, op: 'add', nodeType: 'Sprite2D', nodeName: 'Picture' });
  assert.match(
    await refusal('scene_node', set('Picture', { texture: 'res://checks_steel.tres' })),
    /texture holds Texture2D, and the value given is a StandardMaterial3D/,
  );
  assert.match(
    await refusal('scene_node', set('Picture', { texture: { _type: 'Resource', class: 'Texture2D' } })),
    /The Texture2D given has no path/,
  );
  assert.match(
    await refusal(
      'scene_node',
      set('Picture', { texture: { _type: 'Resource', path: 'res://missing.png' } }),
    ),
    /No resource at res:\/\/missing\.png/,
  );
  assert.match(
    await refusal(
      'scene_node',
      set('Picture', { texture: { _type: 'Resource', path: 'user://outside.png' } }),
    ),
    /takes a res:\/\/ or uid:\/\/ path, not user:\/\/outside\.png/,
  );
  await call('scene_node', set('Picture', { texture: null }));

  await call('scene_node', {
    ...scene,
    op: 'add',
    nodeType: 'Node',
    nodeName: 'Pointer',
    properties: { script: 'res://layers/pointer.gd' },
  });
  assert.equal(
    get(await call('scene_node', { ...scene, op: 'get', nodePath: 'Pointer' }), 'properties', 'speed'),
    undefined,
    'an export at its declared default is not a change',
  );
  await call('scene_node', set('Pointer', { target: '../Picture' }));
  assert.match(nodeBody(fileText(project, 'checks.tscn'), 'Pointer'), /target = NodePath\("\.\.\/Picture"\)/);
  assert.deepEqual(
    get(await call('scene_node', { ...scene, op: 'get', nodePath: 'Pointer' }), 'properties', 'target'),
    { _type: 'NodePath', path: '../Picture' },
    'and a node read back is the path to it',
  );
  assert.match(
    await refusal('scene_node', set('Pointer', { target: 'res://checks_steel.tres' })),
    /target holds a node, and takes the path to it/,
  );
  await call('scene_node', set('Pointer', { spawns: { a: { _type: 'Vector2', x: 1, y: 2 } } }));
  assert.match(nodeBody(fileText(project, 'checks.tscn'), 'Pointer'), /"a": Vector2\(1, 2\)/);
  const ordered = await call('scene_node', { ...scene, op: 'get', nodePath: 'Pointer' });
  assert.deepEqual(
    Object.keys(asObject(get(ordered, 'properties'))),
    ['script', 'target', 'spawns'],
    JSON.stringify(ordered),
  );
  const numbered = { _type: 'Dictionary', entries: [[1, 'first']] };
  await call('scene_node', set('Pointer', { spawns: numbered }));
  assert.match(nodeBody(fileText(project, 'checks.tscn'), 'Pointer'), /spawns = \{\r?\n1: "first"/);
  assert.deepEqual(
    get(await call('scene_node', { ...scene, op: 'get', nodePath: 'Pointer' }), 'properties', 'spawns'),
    numbered,
    'and it is read back as it was written',
  );
  assert.match(await refusal('scene_node', set('Pointer', { ids: [1.5, 2] })), /holds whole numbers/);
  await call('scene_node', set('Pointer', { ids: [1, 2] }));
  assert.match(nodeBody(fileText(project, 'checks.tscn'), 'Pointer'), /ids = Array\[int\]\(\[1, 2\]\)/);

  await call('scene_node', {
    ...scene,
    op: 'add',
    nodeType: 'Node',
    nodeName: 'Tooled',
    properties: { script: 'res://layers/tool_node.gd' },
  });
  await call('scene_node', set('Tooled', { target: '../Picture' }));
  assert.match(nodeBody(fileText(project, 'checks.tscn'), 'Tooled'), /target = NodePath\("\.\.\/Picture"\)/);
  const before = fileText(project, 'checks.tscn');
  assert.match(
    await refusal('scene_node', set('Tooled', { hidden: 5 })),
    /Nothing was written: Tooled\.hidden would load from the file as 0/,
  );
  assert.equal(fileText(project, 'checks.tscn'), before, 'and the file was left as it was');

  await call('scene_node', {
    ...scene,
    op: 'add',
    nodeType: 'Node',
    nodeName: 'Broken',
    properties: { script: 'res://broken.gd' },
  });
  assert.match(
    await refusal('scene_node', set('Broken', { count: 1 })),
    /Node has no property count\. Its script, res:\/\/broken\.gd, does not compile/,
  );

  assert.match(
    await refusal('scene_node', set('Picture', { position: [1, 2, 3] })),
    /position is Vector2 and the value given is Array/,
  );
}

export async function testSignalsAreTheFilesOwn({ call, refusal, project }: Editor): Promise<void> {
  const scene = { projectPath: project, scenePath: 'res://signals.tscn' };
  await call('scene_create', { ...scene, rootNodeType: 'HBoxContainer' });
  await call('scene_node', { ...scene, op: 'add', nodeType: 'Button', nodeName: 'Go' });
  await call('scene_node', { ...scene, op: 'add', nodeType: 'Node', nodeName: 'Sink' });
  const listed = await call('scene_signal', { ...scene, op: 'list' });
  assert.deepEqual(get(listed, 'connections'), [], `nothing is connected yet: ${JSON.stringify(listed)}`);

  const ends = { ...scene, sourceNodePath: 'Go', signalName: 'pressed', targetNodePath: 'Sink' };
  const made = await call('scene_signal', { ...ends, op: 'connect', methodName: 'queue_free' });
  assert.equal(get(made, 'flags'), 2, 'a connection a scene holds is a persistent one');
  assert.equal(get(made, 'methodFound'), true);
  const deferred = await call('scene_signal', { ...ends, op: 'connect', methodName: 'queue_free', flags: 1 });
  assert.equal(get(deferred, 'flags'), 3, 'and connecting it again with new flags gives it those');
  assert.deepEqual(get(deferred, 'flagNames'), ['deferred', 'persist'], JSON.stringify(deferred));
  assert.match(
    fileText(project, 'signals.tscn'),
    /\[connection signal="pressed" from="Go" to="Sink" method="queue_free" flags=3\]/,
  );
  const typo = await call('scene_signal', { ...ends, op: 'connect', methodName: 'queue_frees' });
  assert.equal(get(typo, 'methodFound'), false, 'a method the target lacks is said to be missing');
  const removed = await call('scene_signal', { ...ends, op: 'disconnect', methodName: 'queue_frees' });
  assert.equal(get(removed, 'removed'), true, `a disconnect says it removed one: ${JSON.stringify(removed)}`);

  assert.match(
    await refusal('scene_signal', { ...ends, signalName: 'presed', op: 'connect', methodName: 'queue_free' }),
    /Go has no signal presed\. The nearest it has (?:is|are) pressed\b/,
  );
  const every = await refusal('scene_signal', {
    ...ends,
    signalName: 'qwxz',
    op: 'connect',
    methodName: 'queue_free',
  });
  assert.match(every, /Go has no signal qwxz\. It has /, every);
  const offered = (every.split('. It has ')[1] ?? '').replace(/\.$/, '').split(', ');
  assert.ok(
    ['toggled', 'resized', 'tree_entered'].every((name) => offered.includes(name)),
    `every signal is offered: ${every}`,
  );
  assert.ok(
    offered.indexOf('toggled') < offered.indexOf('resized'),
    `a BaseButton's signals come before a Control's: ${every}`,
  );
  assert.ok(
    offered.indexOf('resized') < offered.indexOf('tree_entered'),
    `and a Control's before a Node's: ${every}`,
  );

  const involving = await call('scene_signal', { ...scene, op: 'list', nodePath: 'Sink' });
  const reaching = asArray(get(involving, 'connections'));
  assert.equal(reaching.length, 1, 'a node is involved in what reaches it');
  assert.deepEqual(
    get(reaching[0], 'flagNames'),
    ['deferred', 'persist'],
    'a list names the flags as a connect does',
  );
  assert.match(
    await refusal('scene_signal', { ...scene, op: 'list', nodePath: 'Nobody' }),
    /Node not found: Nobody/,
  );
  assert.match(
    await refusal('scene_signal', { ...ends, op: 'disconnect', methodName: 'missing' }),
    /has no connection from Go\.pressed to Sink\.missing/,
  );
  assert.match(
    await refusal('scene_signal', { ...ends, op: 'disconnect', targetNodePath: '.', methodName: 'missing' }),
    /has no connection from Go\.pressed to [A-Za-z]\w*\.missing\.$/,
  );
  assert.match(
    await refusal('scene_signal', {
      ...ends,
      op: 'disconnect',
      sourceNodePath: '.',
      signalName: 'resized',
      methodName: 'missing',
    }),
    /has no connection from [A-Za-z]\w*\.resized to Sink\.missing\.$/,
  );
  await call('scene_node', { ...scene, op: 'duplicate', nodePath: 'Go', newName: 'Again' });
  assert.match(
    fileText(project, 'signals.tscn'),
    /\[connection signal="pressed" from="Again" to="Sink" method="queue_free" flags=3\]/,
  );
  await call('scene_signal', {
    ...ends,
    sourceNodePath: 'Again',
    op: 'disconnect',
    methodName: 'queue_free',
  });
  await call('scene_signal', { ...ends, op: 'disconnect', methodName: 'queue_free' });
  assert.doesNotMatch(fileText(project, 'signals.tscn'), /\[connection/, 'and a disconnect removes it');

  assert.match(
    await refusal('scene_signal', { ...ends, op: 'connect', methodName: 'queue_free', flags: 1024 }),
    /flags 1024 holds bits no flag a scene connects with has: they are deferred 1, persist 2, /,
  );
  assert.doesNotMatch(fileText(project, 'signals.tscn'), /\[connection/, 'and the scene is left as it was');
}
