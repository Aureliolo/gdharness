import assert from 'node:assert/strict';
import { dictionary, emptyRecord } from '../../src/dictionary.js';
import { misshapen, outOfBounds } from '../../src/server/validation.js';
import { asObject } from '../support/json.js';
import { textOf } from '../support/json-rpc.js';
import { withStdioServer } from '../support/regression/stdio-server.js';
import { ServerProcess } from '../support/server.js';

export function testDictionariesHaveNothingBehindThem(): void {
  const table = dictionary({ real: 'yes' });
  const blank = emptyRecord<unknown>();

  assert.equal(table['real'], 'yes', 'a dictionary must still answer for its own keys');

  for (const inherited of ['constructor', 'toString', 'valueOf', 'hasOwnProperty', 'isPrototypeOf']) {
    assert.equal(table[inherited], undefined, `${inherited} must not resolve in a filled dictionary`);
    assert.equal(blank[inherited], undefined, `${inherited} must not resolve in an empty one`);
  }

  const hostile = asObject(JSON.parse('{"__proto__": {"injected": true}}'), 'the parsed JSON');
  for (const key of Object.keys(hostile)) {
    blank[key] = hostile[key];
  }

  assert.deepEqual(
    Object.getOwnPropertyDescriptor(blank, '__proto__')?.value,
    { injected: true },
    '__proto__ must land as an ordinary key',
  );
  assert.equal(blank['injected'], undefined, 'writing __proto__ must not re-parent the dictionary');
  assert.equal(Object.getPrototypeOf(blank), null, 'the dictionary must still have no prototype');
}

export async function testToolAndOpLookupsCannotReachThePrototype(): Promise<void> {
  await withStdioServer(async (call, request) => {
    for (const name of ['constructor', 'toString', 'hasOwnProperty', '__proto__']) {
      const unknownTool = await request('tools/call', { name, arguments: {} });
      assert.match(unknownTool.error?.message ?? '', /Unknown tool/, `${name} must not resolve to a tool`);

      const unknownOp = await call('scene_node', { projectPath: '/p', scenePath: 'a.tscn', op: name });
      assert.match(unknownOp, /has no op/, `${name} must not resolve to an op`);
      const elsewhere = await call('runtime_invoke', { op: name });
      assert.match(elsewhere, /^runtime_invoke has no op/, elsewhere);
      assert.doesNotMatch(elsewhere, /is read with/, `${name} is not an op answered elsewhere: ${elsewhere}`);

      const unknownSection = await call('project_info', { projectPath: process.cwd(), include: [name] });
      assert.match(
        unknownSection,
        /autoloads, classes, input_actions, plugins, export_presets, audio_buses, health, validation/,
        `${name} must not resolve to a section`,
      );
    }
    for (const asked of ['get', 'property']) {
      assert.match(
        await call('runtime_invoke', { op: asked }),
        new RegExp(
          `^runtime_invoke has no op "${asked}"\\. Valid ops: set, call, freeze, step, resume, run, commands, command, result\\. A value is read with runtime_inspect property\\.`,
        ),
      );
    }
    assert.doesNotMatch(await call('runtime_invoke', { op: 'destroy' }), /is read with/);
  });
}

export async function testArgumentsOfTheWrongTypeAreRefused(): Promise<void> {
  await withStdioServer(async (call) => {
    assert.match(
      await call('runtime_inspect', { op: 'tree', includeProperties: ['text'] }),
      /includeProperties as boolean, not a list/,
      'a boolean given a list should be refused',
    );
    assert.match(
      await call('scene_tree', { projectPath: '/p', scenePath: 'a.tscn', depth: '3' }),
      /depth as integer, not a string/,
      'a number given a string should be refused',
    );

    for (const keycode of ['Space', 32]) {
      assert.match(
        await call('runtime_input', { op: 'key', keycode }),
        /No game with the runtime addon is running/,
        `${JSON.stringify(keycode)} is a keycode the tool accepts`,
      );
    }
  });
}

export async function testAWaitMissingWhatItNeedsIsRefusedWithTheWayOut(): Promise<void> {
  await withStdioServer(async (call) => {
    for (const until of [
      { op: 'until', property: 'hp', value: 1 },
      { op: 'until' },
      { op: 'until', says: '   ' },
    ]) {
      assert.equal(
        await call('runtime_wait', until),
        'runtime_wait until needs nodePath to wait for a property: the property belongs to that node.' +
          'Next:\n- With says instead of property, nodePath can be left out and the whole game is searched',
        JSON.stringify(until),
      );
    }
    for (const named of [
      { op: 'until', nodePath: '/root/Main', property: 'hp' },
      { op: 'until', nodePath: '/root/Main', says: '' },
    ]) {
      assert.doesNotMatch(
        await call('runtime_wait', named),
        /^runtime_wait until needs/,
        JSON.stringify(named),
      );
    }
    for (const signal of [
      { op: 'signal', signal: 'pressed' },
      { op: 'signal', nodePath: '/root/Main' },
    ]) {
      assert.equal(
        await call('runtime_wait', signal),
        'runtime_wait signal needs nodePath and signal, or the watch an earlier runtime_wait watch answered.',
        JSON.stringify(signal),
      );
    }
  });
}

export async function testAnArgumentMeantForAnotherOpIsRefused(): Promise<void> {
  await withStdioServer(async (call) => {
    assert.match(
      await call('runtime_inspect', { op: 'text', includeProperties: true }),
      /runtime_inspect text does not take includeProperties/,
      'an argument named for tree should be refused on text',
    );
    assert.match(
      await call('runtime_inspect', { op: 'text', depth: 2 }),
      /text takes: projectPath, pid, nodePath, limit, includeHidden/,
      'and should say what text takes instead',
    );
    assert.match(
      await call('editor_run', { op: 'check', projectPath: '/p', headless: true }),
      /editor_run check does not take headless/,
      'an argument only a start reads should be refused on check',
    );
    assert.match(
      await call('editor_run', { op: 'start', projectPath: '/p', frames: 3 }),
      /start takes: projectPath, scene, suites, args, engineArgs, headless, visible, silent, executable, godot, savesIn, env, network, runtimeWaitMs/,
      'and the refusal says what start takes instead',
    );
    assert.match(
      await call('editor_run', { op: 'start', projectPath: '/p', runtimeWaitMs: 30_000 }),
      /Not a Godot project/,
      'while the argument start does read reaches the project check',
    );

    const additions = [{ type: 'add_signal', name: 'died', params: 'points: int' }];
    assert.match(
      await call('script_edit', {
        op: 'create',
        projectPath: '/p',
        scriptPath: 'a.gd',
        modifications: additions,
      }),
      /script_edit create does not take modifications\. create takes: projectPath, scriptPath, className, extends, content, template\./,
      'additions are refused on create, naming what create takes',
    );
    assert.match(
      await call('script_edit', { op: 'modify', projectPath: '/p', scriptPath: 'a.gd', className: 'Enemy' }),
      /script_edit modify does not take className/,
      'and what only create reads is refused on modify',
    );
    assert.match(
      await call('script_edit', {
        op: 'modify',
        projectPath: '/p',
        scriptPath: 'a.gd',
        modifications: additions,
      }),
      /Not a Godot project/,
      'while modify with its additions reaches the project check',
    );
    const nested = async (modification: Record<string, unknown>): Promise<string> =>
      await call('script_edit', {
        op: 'modify',
        projectPath: '/p',
        scriptPath: 'a.gd',
        modifications: [modification],
      });
    assert.equal(
      await nested({ type: 'add_signal', name: 'changed', params: [] }),
      'script_edit takes modifications[0].params as string, not a list.',
    );
    assert.equal(
      await nested({ type: 'add_variable', name: 'x', vartype: 'int' }),
      'script_edit takes modifications[0] with only the fields type, name, values, params, returnType, body, varType, defaultValue, isExport, exportHint, exportGroup, isOnready, isStatic, position, and vartype is none of them (the nearest is varType).',
    );
    assert.equal(
      await call('scene_animation', {
        op: 'add_track',
        projectPath: '/p',
        scenePath: 'a.tscn',
        playerNodePath: 'Player',
        animationName: 'spin',
        track: {
          type: 'property',
          nodePath: '.',
          property: 'rotation',
          keyframes: [{ time: '1', value: 1 }],
        },
      }),
      'scene_animation takes track.keyframes[0].time as number, not a string.',
    );
    const open = { type: 'object', properties: { x: { type: 'number' } } };
    assert.deepEqual(misshapen(open, { x: 1, extra: true }, 'point'), []);
    assert.deepEqual(misshapen({ ...open, additionalProperties: false }, { x: 1, extra: true }, 'point'), [
      'point with only the fields x, and extra is none of them',
    ]);
    assert.deepEqual(misshapen(open, { x: 'one' }, 'point'), ['point.x as number, not a string']);

    assert.equal(
      await call('scene_animation', {
        op: 'add_track',
        projectPath: '/p',
        scenePath: 'a.tscn',
        playerNodePath: 'Player',
        animationName: 'spin',
        track: { type: 'property', nodePath: '.', property: 'rotation', keyframes: [{ value: 1 }] },
      }),
      'scene_animation takes track.keyframes[0] with its time, which is missing.',
    );
    const pair = { ...open, required: ['x', 'y'] };
    assert.deepEqual(misshapen(pair, {}, 'point'), ['point with its x, y, which are missing']);
    assert.deepEqual(misshapen(pair, { x: 1, y: null }, 'point'), ['point with its y, which is missing']);
    assert.deepEqual(misshapen(pair, { x: 1, y: 2 }, 'point'), []);
    assert.deepEqual(misshapen({ type: ['object', 'string'], required: ['x'] }, 'red', 'point'), []);
    assert.deepEqual(misshapen({ type: 'object', required: ['x'] }, {}, 'point'), [
      'point with its x, which is missing',
    ]);
    assert.equal(
      await call('scene_animation', {
        op: 'add_track',
        projectPath: '/p',
        scenePath: 'a.tscn',
        playerNodePath: 'Player',
        animationName: 'spin',
        track: { property: 'rotation', keyframes: [{ time: 0, value: 1 }] },
      }),
      'scene_animation takes track with its type (one of property, method, position_3d, rotation_3d, scale_3d, blend_shape, bezier, audio, animation), nodePath, which are missing.',
    );
    assert.equal(
      await call('project_settings', {
        op: 'add_input_action',
        projectPath: '/p',
        actionName: 'jump',
        events: [{ keycode: 'Space' }],
      }),
      'project_settings takes events[0] with its type (one of key, mouse_button, joypad_button, joypad_motion), which is missing.',
    );
    assert.equal(
      await call('project_settings', { op: 'get', projectPath: '/p', setting: 'a/b', events: [{}] }),
      'project_settings get does not take events. get takes: projectPath, setting, scope, from, prefix.',
    );
    assert.match(
      await call('scene_animation', {
        op: 'read',
        projectPath: '/p',
        scenePath: 'a.tscn',
        playerNodePath: 'Player',
        animationName: 'spin',
        track: {},
      }),
      /^scene_animation read does not take track\. /,
    );
    assert.match(
      await call('project_settings', { op: 'nope', projectPath: '/p', events: [{}] }),
      /^project_settings has no op "nope"\. /,
    );
    assert.deepEqual(misshapen(pair, { x: 'one' }, 'point', false), ['point.x as number, not a string']);
    assert.deepEqual(misshapen({ type: 'array', items: pair }, [{}], 'points', false), []);
    assert.deepEqual(
      [Number.NEGATIVE_INFINITY, Number.POSITIVE_INFINITY, Number.NaN, -1].map((held) =>
        outOfBounds({ type: 'number', exclusiveMinimum: 0, maximum: 120 }, held, 'seconds'),
      ),
      [[], [], [], ['seconds above 0, not -1']],
    );
    assert.deepEqual(
      [
        outOfBounds({ maximum: 120 }, Number.POSITIVE_INFINITY, 'seconds'),
        outOfBounds({ minimum: 0 }, Number.NEGATIVE_INFINITY, 'seconds'),
        outOfBounds({ type: ['number', 'null'], maximum: 120 }, Number.POSITIVE_INFINITY, 'seconds'),
        outOfBounds({ type: 'integer', maximum: 120 }, Number.POSITIVE_INFINITY, 'seconds'),
      ],
      [
        ['seconds of 120 or less, not Infinity'],
        ['seconds of 0 or more, not -Infinity'],
        ['seconds of 120 or less, not Infinity'],
        [],
      ],
    );

    const numbers = { type: 'array', items: { type: 'number', minimum: 0 } };
    assert.deepEqual(outOfBounds({ ...numbers, minItems: 2 }, [1], 'list'), [
      'list with 2 items or more, not 1',
    ]);
    assert.deepEqual(outOfBounds({ ...numbers, maxItems: 2 }, [1, 2, 3], 'list'), [
      'list with 2 items or fewer, not 3',
    ]);
    assert.deepEqual(outOfBounds({ ...numbers, minItems: 2, maxItems: 3 }, [], 'list'), [
      'list with 2 to 3 items, not 0',
    ]);
    assert.deepEqual(outOfBounds({ ...numbers, minItems: 2, maxItems: 3 }, [1, 2, 3], 'list'), []);
    assert.deepEqual(
      [
        outOfBounds({ ...numbers, minItems: 1 }, [], 'list'),
        outOfBounds({ ...numbers, maxItems: 1 }, [1, 2], 'list'),
        outOfBounds({ ...numbers, minItems: 1, maxItems: 1 }, [1, 2], 'list'),
      ],
      [
        ['list with 1 item or more, not 0'],
        ['list with 1 item or fewer, not 2'],
        ['list with 1 item, not 2'],
      ],
    );
    assert.deepEqual(outOfBounds(numbers, [1, -1], 'list'), ['list[1] of 0 or more, not -1']);
    assert.deepEqual(
      outOfBounds(
        { type: 'object', properties: { x: { type: 'number', maximum: 4 } } },
        { x: 5, y: 9 },
        'point',
      ),
      ['point.x of 4 or less, not 5'],
    );

    assert.match(
      await call('project_info', { projectPath: '/p', preset: 'Windows' }),
      /^preset is read only by the validation section, which this call does not include: add "validation" to include, or leave it out\./,
      'a preset is refused without the section that reads it',
    );
    assert.match(
      await call('project_info', {
        projectPath: '/p',
        include: ['health'],
        preset: 'Windows',
        detail: 'full',
      }),
      /^preset and detail are read only by the validation section, .* or leave them out\./,
      'and so are both, beside another section',
    );
    assert.match(
      await call('project_info', {
        projectPath: '/p',
        include: ['validation'],
        preset: 'Windows',
        detail: 'full',
      }),
      /Not a Godot project/,
      'while with validation included they reach the project check',
    );
    assert.match(
      await call('project_info', { projectPath: '/p', include: ['autoloads'], addonClasses: ['kit'] }),
      /^addonClasses is read only by the classes section, which this call does not include: add "classes" to include, or leave it out\./,
      'addonClasses is refused without the section that reads it',
    );
    assert.match(
      await call('project_info', { projectPath: '/p', include: ['classes'], addonClasses: ['kit'] }),
      /Not a Godot project/,
      'while with classes included it reaches the project check',
    );

    assert.match(
      await call('editor_output', { op: 'editor', sinceLastCall: true }),
      /editor_output editor does not take sinceLastCall/,
      'a mark the editor console cannot keep is refused rather than ignored',
    );
    assert.match(
      await call('editor_output', { op: 'editor', cpu: true }),
      /editor takes: projectPath, severity, contains, limit, before/,
      'and the refusal says what the editor op does take',
    );
    assert.match(
      await call('editor_output', { op: 'run', before: 3 }),
      /editor_output run does not take before/,
      'and the grouping argument is refused on the run the other way round',
    );

    for (const [tool, op] of [['editor_launch', 'restart']]) {
      assert.match(
        await call(String(tool), { op, projectPath: '/p' }),
        new RegExp(`${tool} ${op} does not take projectPath`),
        `${tool} ${op} is about what is already connected, so it should refuse being told the project`,
      );
    }
    for (const [tool, op] of [
      ['editor_run', 'start'],
      ['editor_run', 'check'],
      ['editor_launch', 'open'],
    ]) {
      assert.match(
        await call(String(tool), { op }),
        new RegExp(`${tool} ${op} needs projectPath`),
        `${tool} ${op} is being told which project, so it should ask for one`,
      );
    }
    assert.equal(
      await call('project_settings', {
        op: 'add_input_action',
        projectPath: '/p',
        actionName: ' ',
        events: [],
      }),
      'project_settings add_input_action needs actionName, which was given empty.',
    );
    assert.equal(
      await call('project_settings', { op: 'add_input_action', actionName: '' }),
      'project_settings add_input_action needs projectPath; actionName, which was given empty; events.',
    );
    for (const call_ of [
      { op: 'until', says: 'Start' },
      { op: 'until', nodePath: '/root/Main', property: 'target', value: null },
      { op: 'until', nodePath: '/root/Main', property: 'label', value: '' },
      { op: 'signal', watch: 1 },
    ]) {
      assert.match(
        await call('runtime_wait', call_),
        /No game with the runtime addon is running/,
        `${JSON.stringify(call_)} gives one whole set`,
      );
    }

    for (const call_ of [
      { op: 'text', limit: 3 },
      { op: 'find', className: 'Label', limit: 3 },
      { op: 'tree', depth: 2, includeProperties: true },
    ]) {
      assert.match(
        await call('runtime_inspect', call_),
        /No game with the runtime addon is running/,
        `${JSON.stringify(call_)} is a call the op understands`,
      );
    }

    const outside: [string, Record<string, unknown>, string][] = [
      ['runtime_inspect', { op: 'tree', depth: -1 }, 'depth of 0 or more, not -1'],
      ['runtime_inspect', { op: 'tree', depth: 1.5 }, 'depth as integer, not 1.5'],
      ['runtime_inspect', { op: 'find', className: 'Label', limit: 0 }, 'limit from 1 to 5000, not 0'],
      ['runtime_inspect', { op: 'text', limit: 5001 }, 'limit from 1 to 5000, not 5001'],
      ['runtime_wait', { op: 'frames', frames: 601 }, 'frames from 1 to 600, not 601'],
      ['runtime_input', { op: 'action', action: 'jump', strength: 1.5 }, 'strength from 0 to 1, not 1.5'],
      ['project_dependencies', { resourcePath: 'res://a.gd', depth: 0 }, 'depth of 1 or more, not 0'],
      ['project_search', { query: 'extends', maxResults: -1 }, 'maxResults of 1 or more, not -1'],
      ['scene_tree', { scenePath: 'a.tscn', depth: -1 }, 'depth of 0 or more, not -1'],
      ['scene_tree', { scenePath: 'a.tscn', depth: 1.5 }, 'depth as integer, not 1.5'],
      ['runtime_wait', { op: 'seconds', seconds: 0 }, 'seconds above 0, not 0'],
      ['runtime_wait', { op: 'seconds', seconds: -5 }, 'seconds above 0, not -5'],
      ['runtime_wait', { op: 'seconds', seconds: 200 }, 'seconds of 120 or less, not 200'],
      ['runtime_input', { op: 'mouse_drag', via: [[1, 2, 3]] }, 'via[0] with 2 items, not 3'],
      ['runtime_input', { op: 'mouse_drag', via: [[1, 2], [1]] }, 'via[1] with 2 items, not 1'],
    ];
    for (const [tool, args, said] of outside) {
      const answer = await call(tool, args);
      assert.ok(answer.includes(`${tool} takes ${said}.`), `${tool} ${JSON.stringify(args)}: ${answer}`);
    }
    for (const [tool, args] of [
      ['runtime_inspect', { op: 'tree', depth: 0 }],
      ['runtime_inspect', { op: 'text', limit: 5000 }],
      ['runtime_wait', { op: 'frames', frames: 600 }],
      ['runtime_input', { op: 'action', action: 'jump', strength: 0 }],
      ['runtime_wait', { op: 'seconds', seconds: 0.001 }],
      ['runtime_input', { op: 'mouse_drag', x: 1, y: 1, toX: 9, toY: 9, frames: 2, via: [[1, 2]] }],
    ] as const) {
      const answer = await call(tool, args);
      assert.match(
        answer,
        /No game with the runtime addon is running/,
        `${tool} ${JSON.stringify(args)} is inside its range: ${answer}`,
      );
    }
  });
}

export async function testAnUnlistedValueIsRefusedRatherThanDefaulted(): Promise<void> {
  const server = new ServerProcess();
  try {
    await server.initialize('regression-test');
    const misspelled = await server.request('tools/call', {
      name: 'project_dependencies',
      arguments: { projectPath: '/p', resourcePath: 'res://a.tscn', direction: 'reversed' },
    });
    const refused = textOf(misspelled) ?? JSON.stringify(misspelled);
    assert.match(refused, /direction as one of forward, reverse/, `the refusal lists the set: ${refused}`);
    assert.match(refused, /not "reversed"/, `and quotes what arrived: ${refused}`);

    const spelled = await server.request('tools/call', {
      name: 'project_dependencies',
      arguments: { projectPath: '/p', resourcePath: 'res://a.tscn', direction: 'reverse' },
    });
    const reached = textOf(spelled) ?? JSON.stringify(spelled);
    assert.match(reached, /Not a Godot project: \/p/, `a listed value is not refused: ${reached}`);

    const sections = await server.request('tools/call', {
      name: 'project_info',
      arguments: { projectPath: '/p', include: ['plugins', 'plugin'] },
    });
    const named = textOf(sections) ?? JSON.stringify(sections);
    assert.match(named, /include\[1\] as one of/, `the stray element is named by position: ${named}`);
    assert.doesNotMatch(named, /include\[0\]/, `and the good one is not: ${named}`);

    const single = await server.request('tools/call', {
      name: 'editor_run',
      arguments: { op: 'profile', since: 'later' },
    });
    const only = textOf(single) ?? JSON.stringify(single);
    assert.match(
      only,
      /^editor_run takes since only as mark, not "later"\./,
      `a set of one is named as such: ${only}`,
    );
  } finally {
    await server.stop();
  }
}
