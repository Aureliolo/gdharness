import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { WebSocket } from 'ws';
import type { createBridge } from '../../../src/godot-bridge.js';
import { SERVER_VERSION } from '../../../src/server-version.js';
import { greeting } from '../greeting.js';
import { get } from '../json.js';
import { isRecord, parseTextContent } from '../json-rpc.js';
import type { ServerProcess } from '../server.js';
import { delay } from './waiting.js';

/**
 * The slice of a ws WebSocket the bridge touches. The bridge's connection handler is private
 * and typed against the real class, so the fake is handed over through the seam below rather
 * than by pretending to be one.
 */
export class FakeSocket extends EventEmitter {
  readonly name: string;
  readyState = 1;
  readonly sent: unknown[] = [];
  /** What the bridge closed it with, for a refusal whose code and reason are the answer. */
  closedWith: { code: number; reason: string } | null = null;
  /** The state a close leaves it in: CLOSED at once, or CLOSING, as ws stays until the peer answers. */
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
    // What ws does with a reason a close frame cannot carry. Without it this stand-in took any
    // reason, and the one naming two project paths that ended real servers passed here (#941).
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
  // Private to the bridge and typed for a real WebSocket, so reached by name and checked to be there.
  const handleConnection: unknown = Reflect.get(bridge, 'handleConnection');
  assert.ok(typeof handleConnection === 'function', 'the bridge takes a connection through handleConnection');
  Reflect.apply(handleConnection, bridge, [socket]);
}

/**
 * A stand-in editor of [param project] on [param bridgePort] that refuses whatever it is asked,
 * once [param server] reports it as the editor on its bridge.
 */
export async function greetAsAStandInEditor(
  server: ServerProcess,
  bridgePort: number,
  project: string,
  onInvoke: (editor: WebSocket, id: unknown) => void = (editor, id) => {
    editor.send(JSON.stringify({ type: 'tool_result', id, success: false, error: 'a stand-in' }));
  },
  greeted: Readonly<Record<string, unknown>> = {},
): Promise<WebSocket> {
  const editor = new WebSocket(`ws://127.0.0.1:${bridgePort}/godot`);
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
  for (let waited = 0; waited < 10_000; waited += 100) {
    status = parseTextContent(await server.request('tools/call', { name: 'editor_status', arguments: {} }));
    if (get(status, 'editor', 'addonVersion') === SERVER_VERSION) {
      return editor;
    }
    await delay(100);
  }
  editor.close();
  throw new Error(`the stand-in editor never showed as greeted: ${JSON.stringify(status)}`);
}

/** The hello an editor sends once connected, which is where it says whose editor it is. */
export function saysHello(socket: FakeSocket, projectPath: string): void {
  socket.emit('message', Buffer.from(JSON.stringify(greeting(projectPath))));
}
