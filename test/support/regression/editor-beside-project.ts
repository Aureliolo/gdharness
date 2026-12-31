import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { HELPER_COMPILE_MS } from '../../../src/compiled-helper.js';
import { ASK_TIMEOUT_MS } from '../../../src/process-children.js';
import { portKeyHeaders } from '../bridge-key.js';
import { greeting } from '../greeting.js';
import { get, text } from '../json.js';
import { isRecord, parseTextContent, textOf } from '../json-rpc.js';
import { reservePort, ServerProcess } from '../server.js';
import { sweep } from '../sweep.js';
import { frameJsonRpc, withFramedPeer } from './fake-language-server.js';
import { ENGINE_CALL_TIMEOUT_MS } from './played-games.js';
import { FAKE_EDITOR_PID } from './playing-editor.js';
import { resolveGodotPath } from './scene-projects.js';
import { delay } from './waiting.js';

export function writeSpinningProject(prefix: string): string {
  const path = mkdtempSync(join(realpathSync(tmpdir()), prefix));
  writeFileSync(
    join(path, 'project.godot'),
    '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Beside"\nrun/main_scene="res://main.tscn"\n',
  );
  writeFileSync(
    join(path, 'main.gd'),
    'extends Node\n\n\nfunc _ready() -> void:\n\tvar spent: int = 0\n\twhile true:\n\t\tspent += 1\n\t\tOS.delay_usec(1000)\n',
  );
  writeFileSync(
    join(path, 'main.tscn'),
    '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n' +
      '[node name="Main" type="Node"]\nscript = ExtResource("1")\n',
  );
  return path;
}

export interface AdapterTraffic {
  connections: number;
  sent: string;
}

export interface EditorBesideStage {
  readonly otherProject: string;
  readonly editorProject: string;
  readonly traffic: AdapterTraffic;
  readonly toolsAsked: string[];
  readonly call: (name: string, args: Record<string, unknown>) => Promise<{ said: string; answer: unknown }>;
  readonly openEditor: () => Promise<void>;
}

export async function withAnEngineBesideAnEditorOfAnotherProject(
  body: (stage: EditorBesideStage) => Promise<void>,
): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('breakpoint beside an editor regression skipped (Godot not found)');
    return;
  }
  const editorProject = writeSpinningProject('gdharness-beside-editor-');
  const otherProject = writeSpinningProject('gdharness-beside-game-');
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-beside-rt-'));
  const port = await reservePort();
  const traffic: AdapterTraffic = { connections: 0, sent: '' };
  const toolsAsked: string[] = [];
  const server = new ServerProcess({
    env: { GODOT_PATH: engine, GDHARNESS_RUNTIME_DIR: runtimeDir, GDHARNESS_BRIDGE_PORT: String(port) },
  });
  const call = async (
    name: string,
    args: Record<string, unknown>,
  ): Promise<{ said: string; answer: unknown }> => {
    const answered = await server.request('tools/call', { name, arguments: args }, ENGINE_CALL_TIMEOUT_MS);
    return {
      said: textOf(answered) ?? JSON.stringify(answered),
      answer: get(answered, 'result', 'isError') === true ? null : parseTextContent(answered),
    };
  };
  const editor: { socket: WebSocket | null } = { socket: null };
  try {
    await server.initialize('regression-test');
    await withFramedPeer(
      (message, socket) => {
        socket.write(
          frameJsonRpc({
            seq: Number(message['seq']) + 1000,
            type: 'response',
            request_seq: message['seq'],
            command: String(message['command']),
            success: true,
            body: message['command'] === 'threads' ? { threads: [] } : {},
          }),
        );
      },
      async (adapter) => {
        const openEditor = async (): Promise<void> => {
          const socket = new WebSocket(`ws://127.0.0.1:${port}/godot`, portKeyHeaders(port));
          editor.socket = socket;
          socket.on('error', () => undefined);
          await new Promise<void>((settle, reject) => {
            socket.once('open', () => {
              settle();
            });
            socket.once('error', reject);
          });
          socket.on('message', (raw: Buffer) => {
            const message: unknown = JSON.parse(String(raw));
            if (isRecord(message) && message['type'] === 'tool_invoke') {
              toolsAsked.push(String(message['tool']));
              socket.send(
                JSON.stringify({
                  type: 'tool_result',
                  id: message['id'],
                  success: true,
                  result: { ok: true },
                }),
              );
            }
          });
          socket.send(
            JSON.stringify(greeting(editorProject, { dap_port: adapter, editor_pid: FAKE_EDITOR_PID })),
          );
          let greeted = false;
          let seen: unknown = null;
          const identifiedBy = Date.now() + HELPER_COMPILE_MS + ASK_TIMEOUT_MS;
          while (Date.now() < identifiedBy && !greeted) {
            await delay(100);
            seen = parseTextContent(
              await server.request('tools/call', { name: 'editor_status', arguments: {} }),
            );
            greeted = text(get(seen, 'editor', 'projectPath')) === editorProject;
          }
          assert.ok(
            greeted,
            `the fake editor should have been greeted: ${JSON.stringify(seen)}\n${server.stderr
              .split('\n')
              .filter((line) => !line.includes(':DEBUG]'))
              .slice(-40)
              .join('\n')}`,
          );
          toolsAsked.length = 0;
        };
        await body({ otherProject, editorProject, traffic, toolsAsked, call, openEditor });
      },
      (socket) => {
        traffic.connections += 1;
        socket.on('data', (chunk: Buffer) => {
          traffic.sent += chunk.toString('latin1');
        });
      },
    );
  } finally {
    editor.socket?.terminate();
    await server.request(
      'tools/call',
      { name: 'editor_run', arguments: { projectPath: otherProject, op: 'stop' } },
      ENGINE_CALL_TIMEOUT_MS,
    );
    await server.stop();
    sweep(editorProject, otherProject, runtimeDir);
  }
}
