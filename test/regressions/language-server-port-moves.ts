import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WebSocket } from 'ws';
import { get } from '../support/json.js';
import { type JsonRpcMessage, parseTextContent, textOf } from '../support/json-rpc.js';
import { languageServerPeer } from '../support/regression/client-requests.js';
import {
  type LanguageServerEnd,
  withALanguageServerThatEnds,
} from '../support/regression/ending-language-server.js';
import { greetAsAStandInEditor, untilTheEditorIsGone } from '../support/regression/fake-editor.js';
import { withFramedPeer } from '../support/regression/fake-language-server.js';
import { cameTrue } from '../support/regression/stand-in-engines.js';
import { reservePort, ServerProcess } from '../support/server.js';

export async function testTwoCallsOverAPortMoveEndWithOneLiveClient(): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-port-move-'));
  const before = languageServerPeer({ onOpen: 'publish' });
  const after = languageServerPeer({ onOpen: 'publish' });
  const editors: WebSocket[] = [];
  try {
    writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
    writeFileSync(join(project, 'probe.gd'), 'class_name Probe\nextends Node\n');
    await withFramedPeer(
      before.onMessage,
      async (beforePort) => {
        await withFramedPeer(
          after.onMessage,
          async (afterPort) => {
            const bridgePort = await reservePort();
            const server = new ServerProcess({
              env: {
                GDHARNESS_BRIDGE_PORT: String(bridgePort),
                GODOT_PATH: join(tmpdir(), 'gdharness-no-such-godot'),
              },
            });
            try {
              await server.initialize('regression-test');
              const diagnosed = async (): Promise<unknown> =>
                parseTextContent(
                  await server.request(
                    'tools/call',
                    {
                      name: 'script_diagnostics',
                      arguments: { projectPath: project, scriptPath: 'probe.gd' },
                    },
                    30_000,
                  ),
                );
              const first = await greetAsAStandInEditor(server, bridgePort, project, undefined, {
                lsp_port: beforePort,
              });
              editors.push(first);
              assert.equal(get(await diagnosed(), 'errors'), 1, 'the first port answers');
              assert.equal(before.sockets.length, 1);
              await untilTheEditorIsGone(server, first);
              editors.push(
                await greetAsAStandInEditor(server, bridgePort, project, undefined, { lsp_port: afterPort }),
              );
              const answers = await Promise.all([diagnosed(), diagnosed()]);
              assert.deepEqual(
                answers.map((answer) => get(answer, 'errors')),
                [1, 1],
                `both calls are answered on the moved port: ${JSON.stringify(answers)}`,
              );
              assert.equal(after.sockets.length, 1, 'over one connection to the moved port');
            } finally {
              await server.stop();
            }
          },
          after.onConnect,
        );
      },
      before.onConnect,
    );
  } finally {
    for (const editor of editors) {
      editor.terminate();
    }
    rmSync(project, { recursive: true, force: true });
  }
}

async function aCallInFlightWhenItsEditorGoes(
  atItsEnd: LanguageServerEnd,
  moves: boolean,
): Promise<{ readonly said: string; readonly port: number; readonly again: string }> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-editor-goes-in-flight-'));
  const after = languageServerPeer({ onOpen: 'publish' });
  const editors: WebSocket[] = [];
  try {
    writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
    writeFileSync(join(project, 'probe.gd'), 'class_name Probe\nextends Node\n');
    return await withALanguageServerThatEnds(
      atItsEnd,
      async (beforePort, heardAnOpen) =>
        await withFramedPeer(
          after.onMessage,
          async (afterPort) => {
            const bridgePort = await reservePort();
            const server = new ServerProcess({
              env: {
                GDHARNESS_BRIDGE_PORT: String(bridgePort),
                GODOT_PATH: join(tmpdir(), 'gdharness-no-such-godot'),
              },
            });
            try {
              await server.initialize('regression-test');
              const diagnosed = (): Promise<JsonRpcMessage> =>
                server.request(
                  'tools/call',
                  { name: 'script_diagnostics', arguments: { projectPath: project, scriptPath: 'probe.gd' } },
                  30_000,
                );
              const first = await greetAsAStandInEditor(server, bridgePort, project, undefined, {
                lsp_port: beforePort,
              });
              editors.push(first);
              const inFlight = diagnosed();
              assert.equal(await cameTrue(heardAnOpen, 10_000), true, "the call waits on the editor's port");
              await untilTheEditorIsGone(server, first);
              let again = '';
              if (moves) {
                editors.push(
                  await greetAsAStandInEditor(server, bridgePort, project, undefined, {
                    lsp_port: afterPort,
                  }),
                );
                again = textOf(await diagnosed()) ?? '';
              } else {
                const moving =
                  textOf(
                    await server.request(
                      'tools/call',
                      {
                        name: 'script_info',
                        arguments: { op: 'symbols', projectPath: project, scriptPath: 'absent.gd' },
                      },
                      30_000,
                    ),
                  ) ?? '';
                assert.match(moving, /^Script file does not exist: res:\/\/absent\.gd/u, moving);
              }
              return { said: textOf(await inFlight) ?? '', port: beforePort, again };
            } finally {
              await server.stop();
            }
          },
          after.onConnect,
        ),
    );
  } finally {
    for (const editor of editors) {
      editor.terminate();
    }
    rmSync(project, { recursive: true, force: true });
  }
}

const CALLS_IN_FLIGHT_END: readonly [LanguageServerEnd, (port: number) => RegExp][] = [
  [
    'closes',
    (port) =>
      new RegExp(
        `^Diagnostics unavailable: Godot LSP is unavailable on port ${String(port)}\\. Start the Godot editor`,
        'u',
      ),
  ],
  ['answers', () => /^\{[\s\S]*"errors": 2,[\s\S]*"checkedBy": "language server"/u],
  ['stays silent', () => /^Diagnostics unavailable: Disconnected from Godot LSP(?! )/u],
];

export async function testACallInFlightOverAPortMoveEndsAsTheOldServerDoes(): Promise<void> {
  for (const [end, expected] of CALLS_IN_FLIGHT_END) {
    const { said, port, again } = await aCallInFlightWhenItsEditorGoes(end, true);
    assert.match(said, expected(port), `with an old server that ${end}: ${said}`);
    assert.match(again, /"errors": 1,/u, `calling again is answered on the moved port: ${again}`);
  }
}

export async function testACallInFlightWhenTheEditorLeavesEndsAsItsServerDoes(): Promise<void> {
  for (const [end, expected] of CALLS_IN_FLIGHT_END) {
    const { said, port } = await aCallInFlightWhenItsEditorGoes(end, false);
    assert.match(said, expected(port), `with a server that ${end}: ${said}`);
  }
}
