import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { portKeyHeaders } from '../support/bridge-key.js';
import { greeting } from '../support/greeting.js';
import { get, text } from '../support/json.js';
import { isRecord, parseTextContent } from '../support/json-rpc.js';
import { delay } from '../support/regression/waiting.js';
import { reservePort, ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

export async function testAnEditorThatClearsBreakpointsIsSaidSo(): Promise<void> {
  const project = mkdtempSync(join(tmpdir(), 'gdharness-sync-'));
  const port = await reservePort();
  const server = new ServerProcess({ env: { GDHARNESS_BRIDGE_PORT: String(port) } });
  const editor: { socket: WebSocket | null } = { socket: null };
  try {
    writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
    await server.initialize('regression-test');
    const status = async (): Promise<unknown> =>
      parseTextContent(await server.request('tools/call', { name: 'editor_status', arguments: {} }));
    let greetedAt = '';
    const greet = async (saying: Record<string, unknown>): Promise<unknown> => {
      if (editor.socket !== null) {
        editor.socket.close();
        let gone = false;
        for (let waited = 0; waited < 10_000 && !gone; waited += 100) {
          await delay(100);
          gone = get(await status(), 'editor', 'connected') === false;
        }
        assert.ok(gone, 'the previous fixture editor should have been seen leaving');
      }
      const socket = new WebSocket(`ws://127.0.0.1:${port}/godot`, portKeyHeaders(port));
      editor.socket = socket;
      await new Promise<void>((settle, reject) => {
        socket.once('open', () => {
          settle();
        });
        socket.once('error', reject);
      });
      socket.on('message', (raw: Buffer) => {
        const message: unknown = JSON.parse(String(raw));
        if (isRecord(message) && message['type'] === 'tool_invoke') {
          socket.send(
            JSON.stringify({ type: 'tool_result', id: message['id'], success: true, result: { ok: true } }),
          );
        }
      });
      socket.send(JSON.stringify(greeting(project, saying)));
      let seen: unknown = null;
      for (let waited = 0; waited < 10_000; waited += 100) {
        await delay(100);
        seen = await status();
        if (
          get(seen, 'editor', 'connected') === true &&
          text(get(seen, 'editor', 'connectedAt')) !== greetedAt
        ) {
          break;
        }
      }
      assert.equal(get(seen, 'editor', 'connected'), true, 'the fixture editor should be greeted');
      greetedAt = text(get(seen, 'editor', 'connectedAt'));
      return seen;
    };

    const clearing = await greet({ syncs_breakpoints: false });
    assert.equal(get(clearing, 'editor', 'syncsBreakpoints'), false, JSON.stringify(clearing));
    assert.match(
      text(get(clearing, 'editor', 'breakpointsAtRisk')),
      /clears every breakpoint .*sync_breakpoints is off.*editor_launch restart/s,
      `an editor with syncing off is said to clear breakpoints, with the restart as the remedy: ${JSON.stringify(clearing)}`,
    );

    const keeping = await greet({ syncs_breakpoints: true });
    assert.equal(get(keeping, 'editor', 'syncsBreakpoints'), true, JSON.stringify(keeping));
    assert.equal(get(keeping, 'editor', 'hidden'), true, JSON.stringify(keeping));
    const windowed = await greet({ hidden: false });
    assert.equal(get(windowed, 'editor', 'hidden'), false, JSON.stringify(windowed));
    assert.equal(
      get(keeping, 'editor', 'breakpointsAtRisk'),
      undefined,
      `an editor that keeps its breakpoints has nothing said about them: ${JSON.stringify(keeping)}`,
    );
  } finally {
    editor.socket?.terminate();
    await server.stop();
    sweep(project);
  }
}
