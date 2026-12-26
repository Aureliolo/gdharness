import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:net';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { settingsDroppedReport } from '../../src/resources.js';
import { greeting } from '../support/greeting.js';
import { asArray, asNumber, get, text } from '../support/json.js';
import { isRecord, parseTextContent, textOf } from '../support/json-rpc.js';
import { jsonOf } from '../support/regression/other-project-editor.js';
import { standInEngine } from '../support/regression/playing-editor.js';
import { delay } from '../support/regression/waiting.js';
import { reservePort, ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

export function testWhatTheEditorSavedAwayIsReportedTheSameWay(): void {
  const before = new Map<string, unknown>([
    ['debug/gdscript/warnings/return_value_discarded', 0],
    ['debug/gdscript/warnings/unsafe_call_argument', 2],
    ['application/config/name', 'Kept'],
  ]);
  const after = new Map<string, unknown>([
    ['debug/gdscript/warnings/unsafe_call_argument', 2],
    ['application/config/name', 'Kept'],
  ]);

  const said = settingsDroppedReport(before, after);
  assert.deepEqual(
    said.settingsDropped,
    [{ setting: 'debug/gdscript/warnings/return_value_discarded', was: 0 }],
    'the key that went is named, with the value it held',
  );
  assert.match(text(said.settingsNote), /project_settings set puts one back/, 'and the call to undo it');
  assert.match(
    text(said.settingsNote),
    /writes only what differs from its own defaults/,
    'with the mechanism, since the key going is not the editor misbehaving',
  );
  assert.match(
    text(said.settingsNote),
    /value 0/,
    'and the value inside the sentence, not only in the list beside it',
  );

  assert.deepEqual(settingsDroppedReport(after, after), {}, 'a save that took nothing says nothing');
  assert.deepEqual(
    settingsDroppedReport(new Map(), after),
    {},
    'and a project that named nothing cannot have lost anything',
  );

  for (const [what, gap] of [
    ['before', settingsDroppedReport(null, after)],
    ['after', settingsDroppedReport(before, null)],
  ] as const) {
    assert.equal(
      gap.settingsDropped,
      undefined,
      `nothing is claimed to have gone when the ${what} reading failed`,
    );
    assert.match(
      text(gap.settingsNote),
      /could not be read/,
      `and the answer says the comparison did not happen: ${text(gap.settingsNote)}`,
    );
    assert.match(
      text(gap.settingsNote),
      new RegExp(`could not be read ${what} this`),
      `naming which end could not be read, since that is what a caller would go and look at`,
    );
    assert.doesNotMatch(
      text(gap.settingsNote),
      /project_settings set puts one back/,
      'and does not offer the remedy for a key it cannot name',
    );
  }
}

export async function testWhatALaunchedEditorDroppedIsReadAsItArrives(): Promise<void> {
  for (const whose of ['launched', 'another'] as const) {
    const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-launch-dropped-'));
    const port = await reservePort();
    const server = new ServerProcess({
      env: { GDHARNESS_BRIDGE_PORT: String(port), GDHARNESS_PROJECT: project, GODOT_PATH: standInEngine() },
    });
    let editor: WebSocket | null = null;
    try {
      mkdirSync(join(project, 'addons', 'gdharness_editor'), { recursive: true });
      const settings = join(project, 'project.godot');
      const plugins =
        '[editor_plugins]\n\nenabled=PackedStringArray("res://addons/gdharness_editor/plugin.cfg")\n';
      writeFileSync(
        settings,
        `config_version=5\n\n[debug]\n\ngdscript/warnings/return_value_discarded=0\ngdscript/warnings/unsafe_call_argument=2\n\n${plugins}`,
      );
      await server.initialize('regression-test');
      const call = async (name: string, args: Record<string, unknown>): Promise<string> =>
        textOf(await server.request('tools/call', { name, arguments: args })) ?? '';
      const opened = await call('editor_launch', { op: 'open', projectPath: project });
      const pid = asNumber(get(jsonOf(opened, 'editor_launch open'), 'pid'));

      writeFileSync(
        settings,
        `config_version=5\n\n[debug]\n\ngdscript/warnings/unsafe_call_argument=2\n\n${plugins}`,
      );
      const socket = new WebSocket(`ws://127.0.0.1:${port}/godot`);
      editor = socket;
      await new Promise<void>((settle, reject) => {
        socket.once('open', () => {
          settle();
        });
        socket.once('error', reject);
      });
      socket.on('message', (raw: Buffer) => {
        const message: unknown = JSON.parse(String(raw));
        if (isRecord(message) && message['type'] === 'tool_invoke') {
          socket.send(JSON.stringify({ type: 'tool_result', id: message['id'], success: true, result: {} }));
        }
      });
      socket.send(
        JSON.stringify(
          greeting(project, {
            editor_pid: whose === 'launched' ? pid : process.pid,
            opened_by_a_server: whose === 'launched',
          }),
        ),
      );
      for (let waited = 0; waited < 10_000 && !server.stderr.includes('Godot ready:'); waited += 50) {
        await delay(50);
      }
      assert.ok(server.stderr.includes('Godot ready:'), 'the server should have taken the greeting');

      writeFileSync(settings, `config_version=5\n\n${plugins}`);
      const status = parseTextContent(
        await server.request('tools/call', { name: 'editor_status', arguments: {} }),
      );
      const said = JSON.stringify(get(status, 'editor'));
      const dropped = asArray(get(status, 'editor', 'settingsDropped') ?? []).map((one) =>
        get(one, 'setting'),
      );
      if (whose === 'another') {
        assert.equal(
          get(status, 'editor', 'editorPid'),
          process.pid,
          `the other editor is the one connected: ${said}`,
        );
        assert.deepEqual(
          dropped,
          [],
          `an editor the launch did not start saved nothing it knows of: ${said}`,
        );
        continue;
      }
      assert.deepEqual(
        dropped,
        ['debug/gdscript/warnings/return_value_discarded'],
        `the import's key is named and the later removal is not: ${said}`,
      );
      const again = parseTextContent(
        await server.request('tools/call', { name: 'editor_status', arguments: {} }),
      );
      assert.equal(get(again, 'editor', 'settingsDropped'), undefined, 'and it is said once');
    } finally {
      editor?.terminate();
      await server.stop();
      sweep(project);
    }
  }
}

export async function testARestartSaysWhatTheEditorDropped(): Promise<void> {
  const port = await reservePort();
  const server = new ServerProcess({ env: { GDHARNESS_BRIDGE_PORT: String(port) } });
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-restarting-'));
  let editor: WebSocket | null = null;
  let second: WebSocket | null = null;
  const servers: Server[] = [];
  try {
    const settings = join(project, 'project.godot');
    writeFileSync(
      settings,
      'config_version=5\n\n[debug]\n\ngdscript/warnings/return_value_discarded=0\ngdscript/warnings/unsafe_call_argument=2\n',
    );

    await server.initialize('regression-test');
    const greet = async (socket: WebSocket, saying: Record<string, unknown> = {}): Promise<void> => {
      await new Promise<void>((settle, reject) => {
        socket.once('open', () => {
          settle();
        });
        socket.once('error', reject);
      });
      socket.on('message', (raw: Buffer) => {
        const message: unknown = JSON.parse(String(raw));
        if (!isRecord(message) || message['type'] !== 'tool_invoke') {
          return;
        }
        const result =
          message['tool'] === 'restart_editor'
            ? { ok: true, restarting: true, saved: ['res://level.tscn'] }
            : message['tool'] === 'editor_servers'
              ? {
                  ok: true,
                  said: ['--- GDScript language server started ---'],
                  rebound: false,
                  saidSince: [],
                }
              : { ok: true };
        socket.send(JSON.stringify({ type: 'tool_result', id: message['id'], success: true, result }));
      });
      socket.send(JSON.stringify(greeting(project, saying)));
    };

    editor = new WebSocket(`ws://127.0.0.1:${port}/godot`);
    await greet(editor, { hidden: false });
    let knows = false;
    for (let waited = 0; waited < 10_000 && !knows; waited += 100) {
      await delay(100);
      const status = await server.request('tools/call', { name: 'editor_status', arguments: {} });
      knows = text(get(parseTextContent(status), 'editor', 'projectPath')) === project;
    }
    assert.ok(knows, 'the fixture editor should have reached the server, or this proves nothing');

    const restarting = server.request(
      'tools/call',
      { name: 'editor_launch', arguments: { op: 'restart' } },
      60_000,
    );
    await delay(500);
    writeFileSync(settings, 'config_version=5\n\n[debug]\n\ngdscript/warnings/unsafe_call_argument=2\n');
    editor.close();
    await delay(1100);
    const [lspPort, dapPort] = [await reservePort(), await reservePort()];
    const listen = async (on: number): Promise<Server> => {
      const made = createServer((socket) => {
        socket.destroy();
      });
      await once(made.listen(on, '127.0.0.1'), 'listening');
      return made;
    };
    servers.push(await listen(dapPort));
    second = new WebSocket(`ws://127.0.0.1:${port}/godot`);
    await greet(second, { lsp_port: lspPort, dap_port: dapPort });
    await delay(1000);
    servers.push(await listen(lspPort));

    const answer = parseTextContent(await restarting);
    const said = JSON.stringify(answer);
    assert.equal(get(answer, 'restarted'), true, said);
    assert.deepEqual(
      [get(answer, 'lspListening'), get(answer, 'dapListening'), get(answer, 'serversNote')],
      [true, true, undefined],
      `the restart waited for the adapter to start listening, and says both are: ${said}`,
    );
    assert.deepEqual(
      [get(answer, 'serversSaid'), get(answer, 'debugAdapterRebound')],
      [undefined, undefined],
      said,
    );
    assert.deepEqual(
      get(answer, 'savedScenes'),
      ['res://level.tscn'],
      `with what it saved on the way out: ${said}`,
    );
    const gone = asArray(get(answer, 'settingsDropped') ?? []);
    assert.equal(gone.length, 1, `the key the save took out is named: ${said}`);
    assert.equal(get(gone[0], 'setting'), 'debug/gdscript/warnings/return_value_discarded', said);
    assert.equal(get(gone[0], 'was'), 0, `with the value it held: ${said}`);
    assert.match(
      text(get(answer, 'settingsNote')),
      /project_settings set puts one back/,
      `and the call that puts it back: ${said}`,
    );
    assert.match(
      text(get(answer, 'settingsNote')),
      /writes only what differs from its own defaults/,
      `with the mechanism, since the key going is not the editor misbehaving: ${said}`,
    );
  } finally {
    editor?.terminate();
    second?.terminate();
    await server.stop();
    for (const one of servers) {
      one.close();
    }
    sweep(project);
  }
}

export async function testARestartBindsAnAdapterThatCameBackWithoutItsPort(): Promise<void> {
  const port = await reservePort();
  const server = new ServerProcess({ env: { GDHARNESS_BRIDGE_PORT: String(port) } });
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-rebinding-'));
  let editor: WebSocket | null = null;
  let second: WebSocket | null = null;
  const servers: Server[] = [];
  const failed = '--- Failed to start Debug adapter server on port %d: Already in use ---';
  try {
    writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
    await server.initialize('regression-test');
    const [lspPort, dapPort] = [await reservePort(), await reservePort()];
    const listen = async (on: number): Promise<Server> => {
      const made = createServer((socket) => {
        socket.destroy();
      });
      await once(made.listen(on, '127.0.0.1'), 'listening');
      return made;
    };
    const asked: unknown[] = [];
    const panel = [
      failed.replace('%d', String(dapPort)),
      `--- GDScript language server started on port ${lspPort} ---`,
    ];
    const fixture: RebindingEditor = { asked, panel, servers, dapPort, listen, adapter: null };
    const greet = async (socket: WebSocket, saying: Record<string, unknown> = {}): Promise<void> => {
      await new Promise<void>((settle, reject) => {
        socket.once('open', () => {
          settle();
        });
        socket.once('error', reject);
      });
      socket.on('message', (raw: Buffer) => {
        void (async (): Promise<void> => {
          const message: unknown = JSON.parse(String(raw));
          if (!isRecord(message) || message['type'] !== 'tool_invoke') {
            return;
          }
          let result: Record<string, unknown> = { ok: true };
          if (message['tool'] === 'editor_servers') {
            result = await answerTheServersOfAnEditorWhoseAdapterFailed(message['args'], fixture);
          }
          socket.send(JSON.stringify({ type: 'tool_result', id: message['id'], success: true, result }));
        })();
      });
      socket.send(JSON.stringify(greeting(project, saying)));
    };

    editor = new WebSocket(`ws://127.0.0.1:${port}/godot`);
    await greet(editor, { hidden: false });
    let knows = false;
    for (let waited = 0; waited < 10_000 && !knows; waited += 100) {
      await delay(100);
      const status = await server.request('tools/call', { name: 'editor_status', arguments: {} });
      knows = text(get(parseTextContent(status), 'editor', 'projectPath')) === project;
    }
    assert.ok(knows, 'the fixture editor should have reached the server, or this proves nothing');

    const restarting = server.request(
      'tools/call',
      { name: 'editor_launch', arguments: { op: 'restart' } },
      60_000,
    );
    await delay(500);
    editor.close();
    await delay(1100);
    servers.push(await listen(lspPort));
    second = new WebSocket(`ws://127.0.0.1:${port}/godot`);
    await greet(second, { lsp_port: lspPort, dap_port: dapPort });

    const answer = parseTextContent(await restarting);
    const said = JSON.stringify(answer);
    assert.equal(get(answer, 'restarted'), true, said);
    assert.deepEqual(
      [get(answer, 'lspListening'), get(answer, 'dapListening'), get(answer, 'debugAdapterRebound')],
      [true, true, true],
      `the adapter is bound again in the editor that came back: ${said}`,
    );
    assert.equal(get(answer, 'serversNote'), undefined, `and nothing is left to do: ${said}`);
    assert.deepEqual(
      asArray(get(answer, 'serversSaid')),
      [
        failed.replace('%d', String(dapPort)),
        `--- GDScript language server started on port ${lspPort} ---`,
        `--- Debug adapter server started on port ${dapPort} ---`,
      ],
      `with what Godot said the first time and the second: ${said}`,
    );
    assert.deepEqual(asked, [{ rebind: true }], `asked to bind it once: ${said}`);
    assert.ok(Number(get(answer, 'tookMs')) < 15_000, `without waiting for an adapter that failed: ${said}`);

    for (const time of ['first', 'second']) {
      const rebound = parseTextContent(
        await server.request('tools/call', { name: 'editor_launch', arguments: { op: 'rebind' } }),
      );
      assert.deepEqual(
        [get(rebound, 'rebound'), get(rebound, 'serversSaid')],
        [
          true,
          ['--- Debug adapter server stopped ---', `--- Debug adapter server started on port ${dapPort} ---`],
        ],
        `the ${time} rebind says what it made the panel print: ${JSON.stringify(rebound)}`,
      );
    }
  } finally {
    editor?.terminate();
    second?.terminate();
    await server.stop();
    for (const one of servers) {
      one.close();
    }
    sweep(project);
  }
}

interface RebindingEditor {
  readonly asked: unknown[];
  readonly panel: string[];
  readonly servers: Server[];
  readonly dapPort: number;
  readonly listen: (on: number) => Promise<Server>;
  adapter: Server | null;
}

async function answerTheServersOfAnEditorWhoseAdapterFailed(
  args: unknown,
  editor: RebindingEditor,
): Promise<Record<string, unknown>> {
  const { asked, panel, servers, dapPort, listen } = editor;
  asked.push(args);
  const rebind = isRecord(args) && args['rebind'] === true;
  const said = [...panel];
  if (rebind) {
    if (editor.adapter === null) {
      editor.adapter = await listen(dapPort);
      servers.push(editor.adapter);
    } else {
      panel.push('--- Debug adapter server stopped ---');
    }
    panel.push(`--- Debug adapter server started on port ${dapPort} ---`);
  }
  return { ok: true, said, rebound: rebind, saidSince: panel.slice(said.length) };
}
