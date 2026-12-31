import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { WebSocket } from 'ws';
import { HELPER_COMPILE_MS } from '../../../src/compiled-helper.js';
import type { createBridge } from '../../../src/godot-bridge.js';
import { ASK_TIMEOUT_MS } from '../../../src/process-children.js';
import { SERVER_VERSION } from '../../../src/server-version.js';
import { bridgeKeyHeaders } from '../bridge-key.js';
import { greeting } from '../greeting.js';
import { get } from '../json.js';
import { isRecord, parseTextContent } from '../json-rpc.js';
import type { ServerProcess } from '../server.js';
import { delay } from './waiting.js';

export class FakeSocket extends EventEmitter {
  readonly name: string;
  readyState = 1;
  readonly sent: unknown[] = [];
  closedWith: { code: number; reason: string } | null = null;
  private readonly afterClose: 2 | 3;

  constructor(name: string, afterClose: 2 | 3 = 3) {
    super();
    this.name = name;
    this.afterClose = afterClose;
  }

  terminate(): void {
    this.readyState = 3;
    this.emit('close', 1006, Buffer.from(''));
  }

  send(payload: unknown): void {
    this.sent.push(payload);
  }

  close(code = 1000, reason = ''): void {
    // ws throws on a close reason over 123 bytes.
    if (Buffer.byteLength(reason) > 123) {
      throw new RangeError('The message must not be greater than 123 bytes');
    }
    this.readyState = this.afterClose;
    this.closedWith = { code, reason };
    if (this.afterClose === 3) {
      this.emit('close', code, Buffer.from(reason));
    }
  }
}

export function connectFake(bridge: ReturnType<typeof createBridge>, socket: FakeSocket): void {
  const handleConnection: unknown = Reflect.get(bridge, 'handleConnection');
  assert.ok(typeof handleConnection === 'function', 'the bridge takes a connection through handleConnection');
  Reflect.apply(handleConnection, bridge, [socket, true]);
}

export async function greetAsAStandInEditor(
  server: ServerProcess,
  bridgePort: number,
  project: string,
  onInvoke: (editor: WebSocket, id: unknown) => void = (editor, id) => {
    editor.send(JSON.stringify({ type: 'tool_result', id, success: false, error: 'a stand-in' }));
  },
  greeted: Readonly<Record<string, unknown>> = {},
): Promise<WebSocket> {
  const editor = new WebSocket(`ws://127.0.0.1:${bridgePort}/godot`, bridgeKeyHeaders(project, bridgePort));
  await new Promise<void>((settle, reject) => {
    editor.once('open', () => {
      settle();
    });
    editor.once('error', reject);
  });
  editor.on('message', (raw: Buffer) => {
    const message: unknown = JSON.parse(String(raw));
    if (isRecord(message) && message['type'] === 'tool_invoke') {
      onInvoke(editor, message['id']);
    }
  });
  editor.send(JSON.stringify(greeting(project, greeted)));
  let status: unknown = null;
  const identifiedBy = Date.now() + HELPER_COMPILE_MS + ASK_TIMEOUT_MS;
  while (Date.now() < identifiedBy) {
    status = parseTextContent(await server.request('tools/call', { name: 'editor_status', arguments: {} }));
    if (get(status, 'editor', 'addonVersion') === SERVER_VERSION) {
      return editor;
    }
    await delay(100);
  }
  editor.close();
  throw new Error(`the stand-in editor never showed as greeted: ${JSON.stringify(status)}`);
}

export function saysHello(socket: FakeSocket, projectPath: string): void {
  socket.emit('message', Buffer.from(JSON.stringify(greeting(projectPath))));
}

export async function untilTheEditorIsGone(server: ServerProcess, editor: WebSocket): Promise<void> {
  editor.terminate();
  for (let waited = 0; waited < 10_000; waited += 100) {
    const status = parseTextContent(
      await server.request('tools/call', { name: 'editor_status', arguments: {} }),
    );
    if (get(status, 'editor', 'connected') === false) {
      return;
    }
    await delay(100);
  }
  throw new Error('the server still shows the editor connected');
}
