import assert from 'node:assert/strict';
import { asObject } from '../support/json.js';
import { textOf } from '../support/json-rpc.js';
import { type RawRequest, withStdioServer } from '../support/regression/stdio-server.js';
import { ServerProcess } from '../support/server.js';

async function listedNames(request: RawRequest): Promise<string[]> {
  const { result } = await request('tools/list', {});
  const tools = asObject(result, 'the list')['tools'];
  assert.ok(Array.isArray(tools), 'tools/list answers with a list');
  return tools.map((tool) => String(asObject(tool, 'a tool')['name']));
}

export async function testNamedFamiliesAreAllThatIsListed(): Promise<void> {
  await withStdioServer(
    async (call, request) => {
      assert.deepEqual(await listedNames(request), [
        'debug_breakpoint',
        'debug_control',
        'debug_state',
        'debug_objects',
      ]);
      assert.match(await call('editor_status', {}), /GDHARNESS_TOOLS=debug,editor .*lists it/);
      assert.match(await call('tool_call', { tool: 'editor_status' }), /GDHARNESS_TOOLS=lean .*lists it/);
    },
    { GDHARNESS_TOOLS: 'debug' },
  );
}

export async function testALeanListStillFindsAndRunsEveryTool(): Promise<void> {
  await withStdioServer(
    async (call, request) => {
      assert.deepEqual(await listedNames(request), ['tool_help', 'tool_call']);
      assert.match(await call('tool_help', {}), /scene_node: .*Ops: add, get, set/);
      assert.match(await call('tool_help', { tool: 'scene_node' }), /"inputSchema".*"nodePath"/);
      assert.match(
        await call('tool_call', { tool: 'scene_node', arguments: { op: 'paint' } }),
        /scene_node has no op "paint"/,
      );
      assert.match(await call('tool_call', { tool: 'editor_status' }), /"connected": ?false/);
      assert.match(await call('editor_status', {}), /Run it with tool_call \{"tool": "editor_status"/);
    },
    { GDHARNESS_TOOLS: 'lean' },
  );
}

export async function testTheToolsFlagWinsAndAWrongNameIsRefused(): Promise<void> {
  const flagged = new ServerProcess({ args: ['--tools', 'lean'], env: { GDHARNESS_TOOLS: 'debug' } });
  try {
    await flagged.initialize('regression-test');
    const answered = await flagged.request('tools/call', { name: 'tool_help', arguments: {} });
    assert.match(textOf(answered) ?? '', /debug_state/);
  } finally {
    await flagged.stop();
  }
  const wrong = new ServerProcess({ env: { GDHARNESS_TOOLS: 'scen' } });
  try {
    await assert.rejects(
      wrong.initialize('regression-test'),
      /families from project, scene.*Did you mean scene\?/s,
    );
  } finally {
    await wrong.stop();
  }
}
