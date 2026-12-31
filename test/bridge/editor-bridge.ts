import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, type Socket } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { type RawData, WebSocket } from 'ws';
import { EDITOR_REQUEST_BYTES } from '../../src/bridge-messages.js';
import { portKeyHeaders } from '../support/bridge-key.js';
import { greeting } from '../support/greeting.js';
import { get } from '../support/json.js';
import { isRecord, textOf } from '../support/json-rpc.js';
import { reservePort } from '../support/server.js';
import { BRIDGE_HOST, type BridgeRig } from './rig.js';

async function connect(url: string, headers: Record<string, string> = {}): Promise<WebSocket> {
  return await new Promise<WebSocket>((resolve, reject) => {
    const socket = new WebSocket(url, { headers });
    const timer = setTimeout(() => {
      reject(new Error(`${url}: connect timeout`));
    }, 3000);
    socket.on('open', () => {
      clearTimeout(timer);
      resolve(socket);
    });
    socket.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

function parseFrame(data: RawData): Record<string, unknown> | null {
  try {
    const raw = Array.isArray(data) ? Buffer.concat(data) : Buffer.isBuffer(data) ? data : Buffer.from(data);
    const parsed: unknown = JSON.parse(raw.toString('utf8'));
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export async function checksTheEditorBridge(rig: BridgeRig): Promise<void> {
  const { call, payload, projectPath, bridgePort } = rig;
  const disconnected = await payload('editor_status', {});
  assert.equal(
    get(disconnected, 'editor', 'connected'),
    false,
    'editor_status reports disconnected before any editor connects',
  );

  const noEditor =
    textOf(
      await call('project_settings', {
        op: 'get',
        projectPath,
        setting: 'application/config/name',
        from: 'editor',
      }),
    ) ?? '';
  assert.match(
    noEditor,
    /Editor not connected/,
    'a read asked of the editor refuses when no editor is connected',
  );

  await assert.rejects(
    connect(`ws://${BRIDGE_HOST}:${bridgePort}/visualizer`),
    'a socket to another path is closed',
  );
  const page = await fetch(`http://${BRIDGE_HOST}:${bridgePort}/`);
  assert.equal(page.status, 404, 'a plain request gets nothing');
  assert.equal(page.headers.get('access-control-allow-origin'), null, 'and no CORS header inviting one');

  const lspPort = await reservePort();
  const dropping = createServer((socket: Socket) => {
    socket.destroy();
  });
  await once(dropping.listen(lspPort, '127.0.0.1'), 'listening');
  const godot = await connect(`ws://${BRIDGE_HOST}:${bridgePort}/godot`, portKeyHeaders(bridgePort).headers);
  try {
    godot.send(JSON.stringify(greeting(projectPath, { lsp_port: lspPort, dap_port: 6106, debug_port: 0 })));
    const settled = (status: unknown): boolean =>
      get(status, 'editor', 'connected') === true && get(status, 'editor', 'greeting') === undefined;
    let afterReady = await payload('editor_status', {});
    for (let waited = 0; waited < 15_000 && !settled(afterReady); waited += 200) {
      await delay(200);
      afterReady = await payload('editor_status', {});
    }
    assert.equal(
      get(afterReady, 'editor', 'connected'),
      true,
      'editor_status reports connected after godot_ready',
    );
    assert.equal(get(afterReady, 'editor', 'lspPort'), lspPort, 'and where that editor serves the LSP');
    assert.equal(get(afterReady, 'editor', 'dapPort'), 6106, 'and its debug adapter');
    assert.equal(
      get(afterReady, 'editor', 'debugPort'),
      undefined,
      'and nothing at all for a port it could not answer',
    );

    assert.match(
      textOf(await call('script_diagnostics', { projectPath, scriptPath: 'res://player.gd' })) ?? '',
      new RegExp(`port ${lspPort}\\b`),
      'script_diagnostics asks on the port the editor reported',
    );

    const invoked = new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error('No tool_invoke received within 5 s'));
      }, 5000);
      godot.on('message', (data) => {
        const frame = parseFrame(data);
        if (frame?.['type'] === 'tool_invoke') {
          clearTimeout(timer);
          resolve(frame);
        }
      });
    });
    const pendingCreate = call('scene_create', {
      projectPath,
      scenePath: 'res://test_bridge.tscn',
      rootNodeType: 'Node2D',
    });
    const invoke = await invoked;
    assert.equal(invoke['tool'], 'create_scene', 'the tool is routed to the editor command it stands for');
    assert.deepEqual(
      {
        projectPath: get(invoke, 'args', 'projectPath'),
        scenePath: get(invoke, 'args', 'scenePath'),
        rootNodeType: get(invoke, 'args', 'rootNodeType'),
      },
      { projectPath, scenePath: 'res://test_bridge.tscn', rootNodeType: 'Node2D' },
      'bridge arguments reach the editor under the names the tool takes',
    );

    godot.send(
      JSON.stringify({
        type: 'tool_result',
        id: invoke['id'],
        success: true,
        result: {
          message: 'Scene created successfully',
          scene_path: 'res://test_bridge.tscn',
          root_type: 'Node2D',
        },
      }),
    );
    const created = textOf(await pendingCreate) ?? '';
    assert.ok(created.includes('test_bridge'), `the editor's result reaches the MCP caller, got ${created}`);

    const unexpected: Record<string, unknown>[] = [];
    const capture = (data: RawData): void => {
      const frame = parseFrame(data);
      if (frame?.['type'] === 'tool_invoke') unexpected.push(frame);
    };
    godot.on('message', capture);
    const startedAt = Date.now();
    const bare = await call('scene_create', {});
    const elapsed = Date.now() - startedAt;
    godot.off('message', capture);
    assert.match(
      textOf(bare) ?? '',
      /scene_create create needs projectPath, scenePath/,
      `scene_create with no arguments is refused, got ${JSON.stringify(bare)}`,
    );
    assert.ok(elapsed < 1000, `the refusal is immediate rather than a timeout (${elapsed} ms)`);
    assert.deepEqual(unexpected, [], 'a refused call emits no tool_invoke');
    await checksARequestTooLargeForTheEditor(rig, godot);
  } finally {
    godot.close();
    dropping.close();
  }
}

async function checksARequestTooLargeForTheEditor(rig: BridgeRig, godot: WebSocket): Promise<void> {
  const { call, projectPath } = rig;
  const sent: unknown[] = [];
  const capture = (data: RawData): void => {
    const frame = parseFrame(data);
    if (frame?.['type'] === 'tool_invoke') sent.push(frame['tool']);
  };
  godot.on('message', capture);
  const startedAt = Date.now();
  const large = await call('scene_node', {
    op: 'set',
    projectPath,
    scenePath: 'res://test_bridge.tscn',
    nodePath: '.',
    properties: { editor_description: 'x'.repeat(EDITOR_REQUEST_BYTES) },
  });
  const elapsed = Date.now() - startedAt;
  godot.off('message', capture);
  const said = textOf(large) ?? '';
  assert.match(
    said,
    new RegExp(`more than the ${String(EDITOR_REQUEST_BYTES)} one message to the editor carries`),
    `a request past the editor's socket is refused with its size, got ${said.slice(0, 300)}`,
  );
  assert.ok(elapsed < 5000, `the refusal is immediate rather than a timeout (${elapsed} ms)`);
  assert.deepEqual(sent, [], 'and nothing reaches the editor');
}
