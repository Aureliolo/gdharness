import assert from 'node:assert/strict';
import { hook } from '../support/editor/hook.js';
import { FIXTURE_ACTION } from '../support/editor/project.js';
import type { Editor } from '../support/editor/session.js';
import { asArray, asNumber, asObject, asString, get, text } from '../support/json.js';

const SPACE_KEYCODE = 32;

export async function testRuntime({
  call,
  refusal,
  attempt,
  project,
  lspPort,
  dapPort,
}: Editor): Promise<void> {
  const game = { projectPath: project };

  const reached = await attempt('runtime_inspect', { ...game, op: 'tree', nodePath: '/root' });
  assert.ok(reached.ok, `the game should be reachable over the runtime socket: ${reached.text}`);

  const tree = await call('runtime_inspect', { ...game, op: 'tree', nodePath: '/root', depth: 3 });
  const paths = JSON.stringify(tree);
  assert.match(paths, /Main/, 'the tree should carry the running scene');
  assert.match(paths, /Ticker/, 'and the nodes it made at runtime, which no .tscn has');

  const found = asArray(
    get(await call('runtime_inspect', { ...game, op: 'find', className: 'Timer' }), 'nodes'),
    'nodes',
  );
  assert.equal(found.length, 2, `find should answer with both timers: ${JSON.stringify(found)}`);

  const timed = asArray(
    get(
      await call('runtime_inspect', {
        ...game,
        op: 'find',
        className: 'Node',
        namePattern: '*e*',
        property: 'wait_time',
      }),
      'nodes',
    ),
    'nodes',
  );
  const waits = new Map(
    timed.map((node) => [
      text(get(node, 'name')),
      get(node, 'has_property') === true ? get(node, 'value') : null,
    ]),
  );
  assert.equal(
    waits.get('Ticker'),
    0.2,
    `Ticker's own wait should come back with it: ${JSON.stringify(timed)}`,
  );
  assert.equal(waits.get('Late'), 1, "and Late's, which is a different number on a node of the same class");
  assert.equal(waits.get('Panel'), null, 'a matched node without that property should not claim a value');
  assert.equal(
    get(
      timed.find((node) => text(get(node, 'name')) === 'Panel'),
      'has_property',
    ),
    false,
    'and should say plainly that it has not got it',
  );

  const rect = await call('runtime_inspect', { ...game, op: 'rect', nodePath: '/root/Main/Panel' });
  assert.equal(get(rect, 'canvas', 'size', 'x'), 320, 'rect should measure the control it was given');
  assert.equal(get(rect, 'canvas', 'position', 'y'), 20, 'and place it where the game put it');
  assert.equal(
    asString(get(rect, 'canvas', 'position', '_type')),
    'Vector2',
    `a vector off a running game is tagged: ${text(rect)}`,
  );

  const doubled = await call('runtime_inspect', {
    ...game,
    op: 'property',
    nodePath: '/root/Main',
    property: 'doubled',
  });
  assert.equal(get(doubled, 'value'), 8, 'property should read what _ready worked out');
  assert.equal(get(doubled, 'property'), 'doubled', 'and say which property it answered for');

  assert.match(
    await refusal('runtime_inspect', { ...game, op: 'property', nodePath: '/root/Main', property: 'nope' }),
    /has no property nope/,
    'a property that does not exist is refused',
  );

  const metrics = await call('runtime_inspect', { ...game, op: 'metrics', metrics: ['object_node_count'] });
  assert.deepEqual(
    Object.keys(asObject(get(metrics, 'data'))),
    ['object_node_count'],
    'metrics should answer with the ones named and no others',
  );
  assert.match(
    await refusal('runtime_inspect', { ...game, op: 'metrics', metrics: ['frames_per_second'] }),
    /Unknown metrics: frames_per_second/,
    'and refuse a name that is not one, rather than answering with everything',
  );

  assert.equal(
    get(
      await call('runtime_invoke', {
        ...game,
        op: 'call',
        nodePath: '/root/Main',
        method: 'stow',
        args: [7],
      }),
      'result',
    ),
    7,
    'a method should run in the game and answer with what it returned',
  );
  await call('runtime_invoke', { ...game, op: 'set', nodePath: '/root/Main', property: 'stash', value: 9 });
  assert.equal(
    get(
      await call('runtime_invoke', { ...game, op: 'call', nodePath: '/root/Main', method: 'peek' }),
      'result',
    ),
    9,
    'and the property set on it should be what the game reads back',
  );

  const frames = await call('runtime_wait', { ...game, op: 'frames', frames: 5 });
  assert.equal(get(frames, 'frames'), 5, 'waiting for frames should let that many pass');

  const signalled = await call('runtime_wait', {
    ...game,
    op: 'signal',
    nodePath: '/root/Main',
    signal: 'ticked',
    timeoutMs: 10_000,
  });
  assert.equal(get(signalled, 'fired'), true, 'waiting for a signal should catch it');
  assert.equal(typeof get(signalled, 'args', 0), 'number', 'and carry what it was emitted with');

  const until = await call('runtime_wait', {
    ...game,
    op: 'until',
    nodePath: '/root/Main',
    property: 'answer',
    value: 42,
    timeoutMs: 10_000,
  });
  assert.equal(get(until, 'met'), true, 'waiting for a property should answer when it reads that');
  assert.equal(get(until, 'value'), 42, 'and with what it read');

  const mismatched = await refusal('runtime_wait', {
    ...game,
    op: 'until',
    nodePath: '/root/Main',
    property: 'held',
    value: 'a timer is not a string',
    timeoutMs: 2000,
  });
  assert.match(mismatched, /cannot be compared/, `it says why it will not: ${mismatched}`);
  assert.match(mismatched, /Object/, `naming what the property holds: ${mismatched}`);
  assert.match(mismatched, /String/, `and what it was given: ${mismatched}`);

  assert.equal(
    get(await call('runtime_wait', { ...game, op: 'frames', frames: 2 }), 'frames'),
    2,
    'the game should still be drawing frames after a refused wait',
  );

  const unfittable = await refusal('runtime_invoke', {
    ...game,
    op: 'call',
    nodePath: '/root/Main',
    method: 'stow',
    args: [{ _type: 'Object', class: 'RefCounted' }],
  });
  assert.match(unfittable, /cannot be converted|takes int/, `a bad argument is refused: ${unfittable}`);

  const worded = await refusal('runtime_invoke', {
    ...game,
    op: 'call',
    nodePath: '/root/Main',
    method: 'get_child',
    args: ['not an index'],
  });
  assert.match(worded, /cannot be converted/, `a word where an index goes is refused: ${worded}`);
  assert.match(worded, /String/, `naming what arrived: ${worded}`);

  assert.equal(
    get(
      await call('runtime_invoke', {
        ...game,
        op: 'call',
        nodePath: '/root/Main',
        method: 'stow',
        args: ['7'],
      }),
      'result',
    ),
    7,
    'a number written as text is still a number',
  );

  const written = await refusal('runtime_invoke', {
    ...game,
    op: 'set',
    nodePath: '/root/Main',
    property: 'ticks',
    value: 'not a count',
  });
  assert.match(written, /cannot become one/, `a word where a count goes is refused: ${written}`);

  const impossible = await refusal('runtime_wait', {
    ...game,
    op: 'until',
    nodePath: '/root/Main',
    property: 'ticks',
    value: 'not a count',
    timeoutMs: 1500,
  });
  assert.match(impossible, /cannot become one/, `a wait that could never be met is refused: ${impossible}`);

  const mistyped = await refusal('runtime_wait', {
    ...game,
    op: 'until',
    nodePath: '/root/Main',
    property: 'tikcs',
    value: 1,
    timeoutMs: 1500,
  });
  assert.match(mistyped, /tikcs/, `the name nobody has is named: ${mistyped}`);
  assert.match(mistyped, /no property|has no/, `and said to be missing: ${mistyped}`);

  const both = await refusal('runtime_wait', {
    ...game,
    op: 'until',
    nodePath: '/root/Main',
    property: 'ticks',
    value: 1,
    says: 'Go',
    timeoutMs: 1500,
  });
  assert.match(both, /says or a property, not both/, `both at once is refused: ${both}`);
  assert.match(both, /ticks/, `naming the one that was going to be dropped: ${both}`);

  const said = await call('runtime_wait', {
    ...game,
    op: 'until',
    nodePath: '/root/Main',
    says: 'Go',
    timeoutMs: 1500,
  });
  assert.equal(get(said, 'met'), true, `the button's own text is on the screen: ${text(said)}`);

  const indexed = await call('runtime_invoke', {
    ...game,
    op: 'call',
    nodePath: '/root/Main',
    method: 'get_indexed',
    args: ['doubled'],
  });
  assert.equal(get(indexed, 'result'), 8, 'a string where a NodePath is wanted is still a NodePath');
  const numeric = await call('runtime_invoke', {
    ...game,
    op: 'call',
    nodePath: '/root/Main',
    method: 'stow',
    args: [3],
  });
  assert.equal(get(numeric, 'result'), 3, 'and a float where an int is wanted is still a number');

  const clicked = await call('runtime_input', { ...game, op: 'click', nodePath: '/root/Main/Press' });
  assert.equal(get(clicked, 'landed'), true, 'the click should reach the control it named');
  assert.equal(get(clicked, 'control_afterwards'), 'in_tree', 'which is still there afterwards');
  assert.equal(
    get(
      await call('runtime_invoke', { ...game, op: 'call', nodePath: '/root/Main', method: 'peek_clicks' }),
      'result',
    ),
    1,
    'and the game should have acted on it',
  );

  const where = await call('runtime_inspect', { ...game, op: 'rect', nodePath: '/root/Main/Press' });
  const centre = {
    x: asNumber(get(where, 'window', 'position', 'x')) + asNumber(get(where, 'window', 'size', 'x')) / 2,
    y: asNumber(get(where, 'window', 'position', 'y')) + asNumber(get(where, 'window', 'size', 'y')) / 2,
  };
  await call('runtime_input', { ...game, op: 'mouse_motion', ...centre });
  await call('runtime_input', { ...game, op: 'mouse_click', ...centre, pressed: true });
  await call('runtime_wait', { ...game, op: 'frames', frames: 1 });
  await call('runtime_input', { ...game, op: 'mouse_click', ...centre, pressed: false });
  await call('runtime_wait', { ...game, op: 'frames', frames: 2 });
  assert.equal(
    get(
      await call('runtime_invoke', { ...game, op: 'call', nodePath: '/root/Main', method: 'peek_clicks' }),
      'result',
    ),
    2,
    'a mouse button sent by position should press what is under it',
  );

  const injected = await call('runtime_input', {
    ...game,
    op: 'action',
    action: FIXTURE_ACTION,
    pressed: true,
  });
  assert.equal(get(injected, 'action'), FIXTURE_ACTION, 'an action should be injected by name');
  assert.equal(
    get(
      await call('runtime_invoke', { ...game, op: 'call', nodePath: '/root/Main', method: 'holding' }),
      'result',
    ),
    true,
    'and the game should read it as held',
  );
  await call('runtime_wait', { ...game, op: 'frames', frames: 2 });
  assert.equal(
    get(
      await call('runtime_invoke', { ...game, op: 'call', nodePath: '/root/Main', method: 'last_action' }),
      'result',
    ),
    FIXTURE_ACTION,
    'and the tree should have been handed the event',
  );
  await call('runtime_input', { ...game, op: 'action', action: FIXTURE_ACTION, pressed: false });

  const whole = await call('runtime_input', { ...game, op: 'action', action: FIXTURE_ACTION });
  assert.equal(get(whole, 'whole'), true, 'an action with no pressed should be the whole press');
  assert.equal(
    get(
      await call('runtime_invoke', { ...game, op: 'call', nodePath: '/root/Main', method: 'holding' }),
      'result',
    ),
    false,
    'and should leave nothing held',
  );
  await call('runtime_input', { ...game, op: 'key', keycode: 'Space' });
  await call('runtime_wait', { ...game, op: 'frames', frames: 2 });
  assert.equal(
    get(
      await call('runtime_invoke', { ...game, op: 'call', nodePath: '/root/Main', method: 'last_key' }),
      'result',
    ),
    SPACE_KEYCODE,
    'a key should arrive as the key it names',
  );

  assert.match(
    await refusal('runtime_input', { ...game, op: 'action', action: 'no_such_action' }),
    /Action not found/,
    'an action nothing declares should be refused rather than injected into nowhere',
  );
  assert.match(
    await refusal('runtime_input', { ...game, op: 'key', keycode: 'Ctrl-Alt-Nonsense' }),
    /^No key is called Ctrl-Alt-Nonsense\. .*such as "Space"/,
    'and so should a key name that is not one',
  );

  assert.match(
    await refusal('runtime_capture', game),
    /no window/,
    'a capture with nothing drawing should be refused, not answered with the last frame',
  );
  assert.match(
    await refusal('runtime_capture', { ...game, op: 'viewport', viewportPath: '/root/Main/Panel' }),
    /not a Viewport/,
    'and a viewport capture of something that is not one should say which mistake was made',
  );

  const status = await call('editor_status', {});
  assert.equal(get(status, 'editor', 'lspPort'), lspPort, 'the editor should say where it serves the LSP');
  assert.equal(get(status, 'editor', 'dapPort'), dapPort, 'and where its debug adapter is');
  assert.equal(
    get(status, 'game', 'playingInEditor', 'playing'),
    true,
    'the editor should say it is playing',
  );
  assert.match(
    text(get(status, 'game', 'playingInEditor', 'scene')),
    /main\.tscn/,
    'and which scene it has running',
  );

  await call('editor_run', { op: 'stop' });
}

export async function testAPlayIsItsOwn({ call, attempt, refusal, play, project }: Editor): Promise<void> {
  await attempt('editor_run', { op: 'stop' });
  await play();
  const first = await call('editor_output', {});
  const transcript = get(first, 'transcript');
  assert.equal(typeof transcript, 'string', `a played run writes a transcript: ${JSON.stringify(first)}`);
  await call('editor_run', { op: 'stop' });
  const after = await hook(project, { op: 'playing' });
  assert.equal(
    get(after, 'playing'),
    false,
    `the editor holds the play over once the stop has answered: ${JSON.stringify(after)}`,
  );

  const started = await hook(project, { op: 'play' });
  assert.equal(
    get(started, 'playing'),
    true,
    `the hook should have started a play: ${JSON.stringify(started)}`,
  );
  try {
    const picked = await call('editor_output', {});
    assert.equal(get(picked, 'through'), 'editor', JSON.stringify(picked));
    assert.notEqual(
      get(picked, 'transcript'),
      transcript,
      `the play picked up is not given the earlier play's transcript: ${JSON.stringify(picked)}`,
    );
  } finally {
    await attempt('editor_run', { op: 'stop' });
  }

  await play();
  const before = get(await call('editor_output', {}), 'transcript');
  const swapped = await hook(project, { op: 'stop_then_play' });
  assert.deepEqual(
    [get(swapped, 'stopped'), get(swapped, 'playing')],
    [true, true],
    `the hook should have stopped through the addon and played: ${JSON.stringify(swapped)}`,
  );
  assert.equal(
    get(swapped, 'playAfter'),
    Number(get(swapped, 'playBefore')) + 1,
    `the play begun in the same frame is numbered when asked: ${JSON.stringify(swapped)}`,
  );
  try {
    const next = await call('editor_output', {});
    assert.notEqual(
      get(next, 'transcript'),
      before,
      `a play begun in the frame the addon stopped the last one is its own: ${JSON.stringify(next)}`,
    );
  } finally {
    await attempt('editor_run', { op: 'stop' });
  }

  await call('project_settings', {
    projectPath: project,
    op: 'set',
    setting: 'application/run/main_scene',
    value: 'res://gone.tscn',
  });
  try {
    assert.match(
      await refusal('editor_run', { projectPath: project }),
      /The main scene, res:\/\/gone\.tscn, is not there/,
    );
  } finally {
    await call('project_settings', {
      projectPath: project,
      op: 'set',
      setting: 'application/run/main_scene',
      value: 'res://main.tscn',
    });
  }
}

export async function testNoDebuggerSessionIsActiveWithNoGame({ attempt, project }: Editor): Promise<void> {
  await attempt('editor_run', { op: 'stop' });
  const read = await hook(project, { op: 'active_session' });
  assert.equal(get(read, 'session'), -1, JSON.stringify(read));
}
