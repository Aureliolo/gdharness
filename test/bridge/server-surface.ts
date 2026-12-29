import assert from 'node:assert/strict';
import { asArray, asObject, get, text } from '../support/json.js';
import { isRecord, textOf } from '../support/json-rpc.js';
import { serverIdentity } from '../support/server.js';
import type { BridgeRig } from './rig.js';

const TOOL_NAME_PATTERN = /^[a-z][a-z0-9_]{1,63}$/;

const TOOL_COUNT = 32;

export async function checksTheHandshake(rig: BridgeRig): Promise<void> {
  const { server } = rig;
  const init = await server.initialize('bridge-test');
  assert.equal(serverIdentity(init)['name'], 'gdharness', 'the opening names the server');
  const capabilities = get(init.result, 'capabilities');
  assert.deepEqual(
    Object.keys(asObject(capabilities, 'capabilities')).toSorted(),
    ['completions', 'prompts', 'resources', 'tools'],
    `the server advertises what it serves and nothing else: ${JSON.stringify(capabilities)}`,
  );
  for (const method of ['tools/list', 'resources/list', 'prompts/list']) {
    const listed = await server.request(method);
    assert.ok(
      listed.error === undefined && isRecord(listed.result),
      `${method} is answered: ${JSON.stringify(listed)}`,
    );
  }
  const completed = await server.request('completion/complete', {
    ref: { type: 'ref/resource', uri: 'godot://scene/{path}' },
    argument: { name: 'path', value: '' },
  });
  assert.ok(
    Array.isArray(get(completed.result, 'completion', 'values')),
    `completion/complete is answered: ${JSON.stringify(completed)}`,
  );
}

export async function checksTheToolList(rig: BridgeRig): Promise<void> {
  const { server } = rig;
  const tools = asArray(get((await server.request('tools/list')).result, 'tools'), 'tools/list');
  const names = tools.map((tool) => String(get(tool, 'name')));
  assert.equal(names.length, TOOL_COUNT, `tools/list carries the whole surface: ${names.join(', ')}`);
  assert.deepEqual(
    names.filter((name) => !TOOL_NAME_PATTERN.test(name)),
    [],
    'every name is domain_verb',
  );
  assert.equal(new Set(names).size, names.length, 'no name is listed twice');
  for (const tool of tools) {
    assert.equal(
      get(tool, 'inputSchema', 'additionalProperties'),
      false,
      `${text(get(tool, 'name'))} is closed`,
    );
  }
  const described = (tool: string, argument: string) =>
    text(
      get(
        tools.find((listed) => get(listed, 'name') === tool),
        'inputSchema',
        'properties',
        argument,
        'description',
      ),
    );
  assert.match(described('editor_launch', 'discardUnsaved'), /\. Op close_scene\.$/, 'one op is named');
  assert.match(
    described('scene_node', 'index'),
    /\. Ops add, duplicate, reparent\.$/,
    'several ops are named',
  );
  assert.match(described('editor_launch', 'hidden'), /\. Ops open, restart\.$/, 'two of many ops');
  assert.match(
    described('scene_node', 'nodePath'),
    /\. Not for ops add, batch, run\.$/,
    'every op but three',
  );
  assert.match(
    described('scene_animation', 'animationName'),
    /\. Not for ops read_states, connect_blend, remove_state, connect_states, disconnect_states\.$/,
    'the fewer ops are named, whichever way round',
  );
  assert.doesNotMatch(
    described('scene_node', 'scenePath'),
    /(?:^|\. )(?:Ops?|Not for ops?) /,
    'an argument every op reads names none',
  );
}

export async function checksTheRefusals(rig: BridgeRig): Promise<void> {
  const { call, projectPath } = rig;
  const unknownTool = await call('scene_nodes', {});
  assert.match(
    unknownTool.error?.message ?? '',
    /Unknown tool: scene_nodes\. Tools: /,
    'an unknown tool is named with the list',
  );
  const unknownOp = textOf(await call('scene_node', { projectPath, scenePath: 'a.tscn', op: 'paint' })) ?? '';
  assert.match(
    unknownOp,
    /has no op "paint"\. Valid ops: add, get, set/,
    'an unknown op is refused with the valid set',
  );
  const noOp = textOf(await call('scene_node', { projectPath, scenePath: 'a.tscn' })) ?? '';
  assert.match(noOp, /scene_node needs op, one of: add/, 'a tool with no default op says so');
  const stray = textOf(await call('project_search', { projectPath, query: 'x', depth: 2 })) ?? '';
  assert.match(stray, /project_search does not take depth\. It takes: /, 'a stray argument is refused');
  const takesNothing = textOf(await call('editor_status', { projectPath })) ?? '';
  assert.match(
    takesNothing,
    /editor_status does not take projectPath\. It takes no arguments\./,
    'a tool with no arguments says that rather than listing none',
  );
  const missing = textOf(await call('runtime_invoke', { op: 'set', nodePath: '/root' })) ?? '';
  assert.match(missing, /runtime_invoke set needs property, value/, 'a missing op argument is named');
  const blankName =
    textOf(await call('runtime_invoke', { op: 'set', nodePath: '/root', property: ' ', value: 1 })) ?? '';
  assert.match(blankName, /runtime_invoke set needs property/, 'a blank name is still somebody who forgot');
  const blankValue =
    textOf(await call('runtime_invoke', { op: 'set', nodePath: '/root', property: 'name', value: '' })) ?? '';
  assert.doesNotMatch(blankValue, /needs value/, 'a blank value is a value and reaches the game');
}
