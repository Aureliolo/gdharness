import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { WebSocket } from 'ws';
import { greetingFaults } from '../../src/bridge-messages.js';
import { SERVER_VERSION } from '../../src/server-version.js';
import { bridgeKeyHeaders, portKeyHeaders } from '../support/bridge-key.js';
import { greeting } from '../support/greeting.js';
import { asArray, get, text } from '../support/json.js';
import { isRecord, parseTextContent, textOf } from '../support/json-rpc.js';
import { runnerPrefix } from '../support/regression/played-games.js';
import { writeTree } from '../support/regression/scene-trees.js';
import { delay } from '../support/regression/waiting.js';
import { reservePort, ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

export async function testACallWaitsForAnArrivingEditor(): Promise<void> {
  const port = await reservePort();
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-arriving-'));
  writeFileSync(
    join(project, 'project.godot'),
    'config_version=5\n\n[application]\n\nconfig/name="Arriving"\n',
  );
  writeFileSync(join(project, 'main.tscn'), '[gd_scene format=3]\n\n[node name="Main" type="Node"]\n');
  const server = new ServerProcess({
    env: { GDHARNESS_BRIDGE_PORT: String(port), GODOT_PATH: join(tmpdir(), 'gdharness-no-such-engine') },
  });
  let editor: WebSocket | null = null;
  try {
    await server.initialize('regression-test');
    const socket = new WebSocket(`ws://127.0.0.1:${port}/godot`, portKeyHeaders(port));
    editor = socket;
    await new Promise<void>((settle, reject) => {
      socket.once('open', () => {
        settle();
      });
      socket.once('error', reject);
    });
    const times: { asked: number | null } = { asked: null };
    socket.on('message', (data: Buffer) => {
      const message: unknown = JSON.parse(data.toString('utf8'));
      if (get(message, 'type') === 'tool_invoke' && get(message, 'tool') === 'list_scene_nodes') {
        times.asked = Date.now();
        socket.send(
          JSON.stringify({
            type: 'tool_result',
            id: get(message, 'id'),
            success: true,
            result: { nodes: ['Main'] },
          }),
        );
      }
    });
    let arriving: unknown = null;
    for (let waited = 0; waited < 10_000 && arriving === null; waited += 100) {
      const now = get(
        parseTextContent(await server.request('tools/call', { name: 'editor_status', arguments: {} })),
        'editor',
      );
      if (get(now, 'identifying') === true) {
        arriving = now;
      } else {
        await delay(100);
      }
    }
    assert.equal(
      get(arriving, 'connected'),
      false,
      `the socket is arriving, and not connected, before its greeting: ${JSON.stringify(arriving)}`,
    );
    const asked = server.request(
      'tools/call',
      { name: 'scene_tree', arguments: { projectPath: project, scenePath: 'res://main.tscn' } },
      30_000,
    );
    await delay(500);
    const greetedAt = Date.now();
    socket.send(JSON.stringify(greeting(project)));
    const answered = textOf(await asked) ?? '';
    assert.match(answered, /Main/, `the call is served once the editor has settled: ${answered}`);
    assert.ok(
      times.asked !== null && times.asked >= greetedAt,
      `and reached the editor only after it greeted: asked at ${String(times.asked)}, greeted at ${greetedAt}`,
    );
    assert.match(server.stderr, /Godot editor identified: pid \d+/, 'after it had been looked up');
  } finally {
    editor?.terminate();
    await server.stop();
    rmSync(project, { recursive: true, force: true });
  }
}

export async function testEditorStatusCountsOnlyOtherCallsInFlight(): Promise<void> {
  const port = await reservePort();
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-in-flight-'));
  writeFileSync(
    join(project, 'project.godot'),
    'config_version=5\n\n[application]\n\nconfig/name="InFlight"\n',
  );
  writeFileSync(join(project, 'main.tscn'), '[gd_scene format=3]\n\n[node name="Main" type="Node"]\n');
  const server = new ServerProcess({
    env: { GDHARNESS_BRIDGE_PORT: String(port), GODOT_PATH: join(tmpdir(), 'gdharness-no-such-engine') },
  });
  let editor: WebSocket | null = null;
  try {
    await server.initialize('regression-test');
    const socket = new WebSocket(`ws://127.0.0.1:${port}/godot`, portKeyHeaders(port));
    editor = socket;
    await new Promise<void>((settle, reject) => {
      socket.once('open', () => {
        settle();
      });
      socket.once('error', reject);
    });
    const held: { id: string | null } = { id: null };
    socket.on('message', (data: Buffer) => {
      const message: unknown = JSON.parse(data.toString('utf8'));
      const id = get(message, 'id');
      if (get(message, 'type') !== 'tool_invoke' || typeof id !== 'string') {
        return;
      }
      if (get(message, 'tool') === 'list_scene_nodes') {
        held.id = id;
        return;
      }
      setTimeout(() => {
        socket.send(JSON.stringify({ type: 'tool_result', id, success: true, result: { ok: true } }));
      }, 1500);
    });
    socket.send(JSON.stringify(greeting(project)));
    const status = async (): Promise<unknown> =>
      parseTextContent(await server.request('tools/call', { name: 'editor_status', arguments: {} }, 20_000));
    let idle: unknown = null;
    for (let waited = 0; waited < 10_000; waited += 100) {
      idle = await status();
      if (typeof get(idle, 'editor', 'projectPath') === 'string') {
        break;
      }
      await delay(100);
    }
    assert.equal(
      typeof get(idle, 'editor', 'projectPath'),
      'string',
      'the fake editor should have been greeted',
    );
    idle = await status();
    assert.deepEqual(
      { pending: get(idle, 'editor', 'pendingRequests'), tools: get(idle, 'editor', 'pendingRequestTools') },
      { pending: 0, tools: undefined },
      `an idle editor has nothing pending, whatever the status calls asked: ${JSON.stringify(get(idle, 'editor'))}`,
    );

    const asked = server.request(
      'tools/call',
      { name: 'scene_tree', arguments: { projectPath: project, scenePath: 'res://main.tscn' } },
      30_000,
    );
    for (let waited = 0; waited < 10_000 && held.id === null; waited += 50) {
      await delay(50);
    }
    assert.ok(held.id !== null, 'scene_tree should have reached the editor');
    const busy = await status();
    assert.equal(get(busy, 'editor', 'pendingRequests'), 1, JSON.stringify(get(busy, 'editor')));
    const tools = asArray(get(busy, 'editor', 'pendingRequestTools'));
    assert.deepEqual(
      tools.map((entry) => get(entry, 'tool')),
      ['list_scene_nodes'],
      `the one pending is the call that is waiting, named: ${JSON.stringify(tools)}`,
    );
    const waitedMs = get(tools[0], 'forMs');
    assert.ok(
      typeof waitedMs === 'number' && waitedMs >= 900,
      `with how long it has waited: ${String(waitedMs)}`,
    );

    socket.send(
      JSON.stringify({ type: 'tool_result', id: held.id, success: true, result: { nodes: ['Main'] } }),
    );
    const read = parseTextContent(await asked);
    assert.deepEqual(
      { nodes: get(read, 'nodes'), readBy: get(read, 'readBy') },
      { nodes: ['Main'], readBy: 'the editor' },
      `the held call is answered once the editor answers it, naming the editor as the reader: ${JSON.stringify(read)}`,
    );
    const after = await status();
    assert.equal(get(after, 'editor', 'pendingRequests'), 0, JSON.stringify(get(after, 'editor')));
    const written = parseTextContent(
      await server.request(
        'tools/call',
        {
          name: 'scene_node',
          arguments: { projectPath: project, scenePath: 'res://main.tscn', op: 'delete', nodePath: 'Gone' },
        },
        30_000,
      ),
    );
    assert.deepEqual(
      { ok: get(written, 'ok'), writtenBy: get(written, 'writtenBy') },
      { ok: true, writtenBy: 'the editor' },
      JSON.stringify(written),
    );
  } finally {
    editor?.terminate();
    await server.stop();
    rmSync(project, { recursive: true, force: true });
  }
}

export async function testAStatusDuringArrivalIsOfOneMoment(): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-status-arrival-'));
  writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
  const held = process.platform === 'win32' ? null : join(project, 'ps-held');
  const shimCalls = (): string => callsOfThePsShim(held);
  if (held !== null) {
    writeThePsShimThatHoldsTheFirstRead(held);
  }
  const port = await reservePort();
  const server = new ServerProcess({
    env: {
      GDHARNESS_BRIDGE_PORT: String(port),
      GDHARNESS_PROJECT: project,
      GDHARNESS_DEBUG: '1',
      GODOT_PATH: join(tmpdir(), 'gdharness-no-such-engine'),
      ...(held === null ? {} : { PATH: `${held}${delimiter}${process.env['PATH'] ?? ''}` }),
    },
  });
  const marker = 'editor_status: the editor connected during the call';
  const marked = (): number => server.stderr.split(marker).length - 1;
  const languageServer = createServer();
  const lspPort = await new Promise<number>((settle) => {
    languageServer.listen(0, '127.0.0.1', () => {
      const address = languageServer.address();
      settle(typeof address === 'object' && address !== null ? address.port : 0);
    });
  });
  const dapPort = await reservePort();
  let met = 0;
  let attempts = 0;
  const began = Date.now();
  const phases: string[] = [];
  const mark = (what: string): void => {
    phases.push(`${String(Date.now() - began)}ms ${what}`);
  };
  const watchdog = setTimeout(() => {
    console.error(
      `testAStatusDuringArrivalIsOfOneMoment is still running. Its phases:\n${phases.join('\n')}\nThe shim was called as:\n${shimCalls()}\n${server.stderr.slice(-4000)}`,
    );
  }, 120_000);
  watchdog.unref();
  try {
    await server.initialize('regression-test');
    mark('initialised');
    const arrival: StatusArrival = { project, port, held, server, lspPort, dapPort, mark, marked, shimCalls };
    for (; attempts < (held === null ? 20 : 1) && met === 0; attempts += 1) {
      if (await attemptAStatusDuringArrival(arrival, attempts)) {
        met += 1;
      }
    }
    assert.ok(
      met > 0,
      `the editor never connected during a status call in ${String(attempts)} tries. The shim was called as:\n${shimCalls()}\n${server.stderr}`,
    );
    if (held !== null) {
      assert.equal(attempts, 1, 'with the first read held, the first try meets the state');
    }
  } finally {
    clearTimeout(watchdog);
    await server.stop();
    languageServer.close();
    rmSync(project, { recursive: true, force: true });
  }
}

function callsOfThePsShim(held: string | null): string {
  const calls = held === null ? '' : join(held, 'calls');
  return calls !== '' && existsSync(calls) ? readFileSync(calls, 'utf8') : '(none)';
}

function writeThePsShimThatHoldsTheFirstRead(held: string): void {
  mkdirSync(held);
  writeTree(held, {
    ps: [
      '#!/bin/sh',
      `held='${held}'`,
      'echo "$$ armed=$([ -f "$held/armed" ] && echo yes || echo no) $*" >> "$held/calls"',
      'if [ -f "$held/armed" ] && mkdir "$held/first" 2>/dev/null; then',
      '  until [ -f "$held/released" ]; do sleep 0.01; done',
      '  sleep 0.2',
      '  exec /bin/ps "$@"',
      'fi',
      '/bin/ps "$@"',
      'said=$?',
      '[ -f "$held/armed" ] && touch "$held/released"',
      'exit $said',
      '',
    ].join('\n'),
  });
  chmodSync(join(held, 'ps'), 0o755);
}

interface StatusArrival {
  readonly project: string;
  readonly port: number;
  readonly held: string | null;
  readonly server: ServerProcess;
  readonly lspPort: number;
  readonly dapPort: number;
  readonly mark: (what: string) => void;
  readonly marked: () => number;
  readonly shimCalls: () => string;
}

async function dialAsAnEditorThatAnswersStatus(project: string, port: number): Promise<WebSocket> {
  const socket = new WebSocket(`ws://127.0.0.1:${port}/godot`, bridgeKeyHeaders(project, port));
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
      message['tool'] === 'scan_status'
        ? {
            ok: true,
            openScenes: ['res://shown.tscn'],
            editedScene: 'res://shown.tscn',
            unsavedScenes: [],
            scanning: false,
            importing: false,
            sinceScanFinishedMs: 5,
          }
        : message['tool'] === 'playing_status'
          ? { ok: true, playing: false, scenePath: '', debugPort: 0 }
          : { ok: true };
    socket.send(JSON.stringify({ type: 'tool_result', id: message['id'], success: true, result }));
  });
  return socket;
}

async function waitForTheFirstReadToBeHeld(held: string): Promise<boolean> {
  const first = join(held, 'first');
  for (let waited = 0; !existsSync(first) && waited < 10_000; waited += 10) {
    await delay(10);
  }
  return existsSync(first);
}

async function waitForTheEditorToReadAsGone(server: ServerProcess): Promise<void> {
  for (const until = Date.now() + 5000; Date.now() < until; ) {
    const now = get(
      parseTextContent(await server.request('tools/call', { name: 'editor_status', arguments: {} })),
      'editor',
    );
    if (get(now, 'connected') === false && get(now, 'identifying') !== true) {
      break;
    }
    await delay(50);
  }
}

async function attemptAStatusDuringArrival(arrival: StatusArrival, attempts: number): Promise<boolean> {
  const { project, port, held, server, lspPort, dapPort, mark, marked, shimCalls } = arrival;
  mark(`attempt ${String(attempts + 1)}`);
  const socket = await dialAsAnEditorThatAnswersStatus(project, port);
  const before = marked();
  if (held !== null) {
    rmSync(join(held, 'first'), { recursive: true, force: true });
    rmSync(join(held, 'released'), { force: true });
    writeFileSync(join(held, 'armed'), '');
  }
  const asking = server.request('tools/call', { name: 'editor_status', arguments: {} });
  const askedAt = Date.now();
  const holding = held !== null && (await waitForTheFirstReadToBeHeld(held));
  const greetedAfter = Date.now() - askedAt;
  mark(holding ? 'first read held, greeting' : 'greeting');
  socket.send(JSON.stringify(greeting(project, { lsp_port: lspPort, dap_port: dapPort })));
  const answer = parseTextContent(await asking);
  mark('status answered');
  const editor = get(answer, 'editor');
  if (held !== null) {
    rmSync(join(held, 'armed'));
    assert.ok(
      holding,
      `the status call ran no ps in ${String(greetedAfter)} ms, so the hold never took. The shim was called as:\n${shimCalls()}\nThe call answered: ${JSON.stringify(answer)}\n${server.stderr}`,
    );
  }
  const met = marked() > before;
  if (met) {
    assert.deepEqual(
      [
        get(editor, 'connected'),
        get(editor, 'scan', 'finishedMsAgo'),
        get(editor, 'openScenes'),
        get(editor, 'lspListening'),
        get(editor, 'dapListening'),
      ],
      [true, 5, ['res://shown.tscn'], true, false],
      `connected during the call, and asked: ${JSON.stringify(editor)}`,
    );
  }
  socket.close();
  await waitForTheEditorToReadAsGone(server);
  mark('closed');
  return met;
}

export async function testAnEditorIsReadOnceItHasSaidWhoItIs(): Promise<void> {
  const port = await reservePort();
  const server = new ServerProcess({
    env: { GDHARNESS_BRIDGE_PORT: String(port), GODOT_PATH: join(tmpdir(), 'gdharness-no-such-engine') },
  });
  let editor: WebSocket | null = null;
  try {
    await server.initialize('regression-test');
    const socket = new WebSocket(`ws://127.0.0.1:${port}/godot`, portKeyHeaders(port));
    editor = socket;
    await new Promise<void>((settle, reject) => {
      socket.once('open', () => {
        settle();
      });
      socket.once('error', reject);
    });
    const asked: string[] = [];
    socket.on('message', (data: Buffer) => {
      const message: unknown = JSON.parse(data.toString('utf8'));
      const tool = get(message, 'tool');
      if (get(message, 'type') === 'tool_invoke' && typeof tool === 'string') {
        asked.push(tool);
      }
    });
    const call = async (name: string, args: Record<string, unknown>, ms = 20_000): Promise<string> =>
      textOf(await server.request('tools/call', { name, arguments: args }, ms)) ?? '';

    let gap: unknown = null;
    for (let waited = 0; waited < 10_000; waited += 100) {
      const now = get(
        parseTextContent(await server.request('tools/call', { name: 'editor_status', arguments: {} })),
        'editor',
      );
      if (get(now, 'identifying') === true) {
        gap = now;
        break;
      }
      await delay(100);
    }
    assert.ok(gap !== null, 'the socket should be read as arriving before any greeting');
    assert.equal(get(gap, 'connected'), false, `and not as connected: ${JSON.stringify(gap)}`);
    assert.match(text(get(gap, 'greeting')), /has not yet said who it is/, JSON.stringify(gap));
    assert.equal(
      get(gap, 'addonIsStale'),
      undefined,
      `nothing is said about its addon yet: ${JSON.stringify(gap)}`,
    );
    assert.equal(get(gap, 'staleNote'), undefined, JSON.stringify(gap));
    assert.equal(get(gap, 'breakpointsAtRisk'), undefined, JSON.stringify(gap));
    assert.match(
      await call('editor_output', { op: 'editor' }),
      /has opened the bridge and has not yet said who it is/,
      'the console is not refused as another',
    );

    const restart = call('editor_launch', { op: 'restart' }).catch(
      () => 'no answer: it waited for a comeback',
    );
    await delay(500);
    socket.send(JSON.stringify(greeting(process.cwd(), { opened_by_a_server: true })));
    const answered = await restart;
    assert.match(
      answered,
      /GODOT_PATH is set to .*gdharness-no-such-engine, which does not exist/,
      `the restart waited for the greeting and took the server's path: ${answered}`,
    );
    assert.equal(asked.includes('restart_editor'), false, 'and the editor was not asked to restart itself');

    const greeted = get(
      parseTextContent(await server.request('tools/call', { name: 'editor_status', arguments: {} })),
      'editor',
    );
    assert.equal(get(greeted, 'greeting'), undefined, `greeted, the note goes: ${JSON.stringify(greeted)}`);
    assert.equal(get(greeted, 'addonIsStale'), false, `and the addon is judged: ${JSON.stringify(greeted)}`);
  } finally {
    editor?.terminate();
    await server.stop();
  }

  const silentPort = await reservePort();
  const silentServer = new ServerProcess({
    env: {
      GDHARNESS_BRIDGE_PORT: String(silentPort),
      GODOT_PATH: join(tmpdir(), 'gdharness-no-such-engine'),
      GDHARNESS_GREETING_WAIT_MS: '2000',
    },
  });
  let silent: WebSocket | null = null;
  try {
    await silentServer.initialize('regression-test');
    const socket = new WebSocket(`ws://127.0.0.1:${silentPort}/godot`, portKeyHeaders(silentPort));
    silent = socket;
    await new Promise<void>((settle, reject) => {
      socket.once('open', () => {
        settle();
      });
      socket.once('error', reject);
    });
    const asked: string[] = [];
    socket.on('message', (data: Buffer) => {
      const message: unknown = JSON.parse(data.toString('utf8'));
      const tool = get(message, 'tool');
      if (get(message, 'type') === 'tool_invoke' && typeof tool === 'string') {
        asked.push(tool);
      }
    });
    let arriving = false;
    for (let waited = 0; waited < 10_000 && !arriving; waited += 100) {
      await delay(100);
      const now = parseTextContent(
        await silentServer.request('tools/call', { name: 'editor_status', arguments: {} }),
      );
      arriving = get(now, 'editor', 'identifying') === true;
    }
    assert.ok(arriving, 'the silent editor should be read as arriving');
    const refused =
      textOf(
        await silentServer
          .request('tools/call', { name: 'editor_launch', arguments: { op: 'restart' } }, 30_000)
          .catch(() => null),
      ) ?? 'no answer: it waited for a comeback';
    assert.match(refused, /has not said who it is within 2s/, refused);
    assert.deepEqual(
      asked.filter((tool) => tool === 'restart_editor' || tool === 'quit_editor'),
      [],
      `and the editor was neither asked to restart nor to go: ${asked.join(', ')}`,
    );
  } finally {
    silent?.terminate();
    await silentServer.stop();
  }
}

export function testEveryGreetingFieldIsRequired(): void {
  const full = greeting('/p');
  assert.deepEqual(greetingFaults(full), [], `the full greeting is this release's: ${JSON.stringify(full)}`);
  const fields = Object.keys(full).filter((field) => field !== 'type');
  assert.equal(fields.length, 11, `every field the addon sends: ${fields.join(', ')}`);
  for (const field of fields) {
    assert.deepEqual(greetingFaults(greeting('/p', { [field]: undefined })), [field], `${field} left out`);
    const wrong = typeof full[field] === 'string' ? 7 : 'seven';
    assert.deepEqual(greetingFaults(greeting('/p', { [field]: wrong })), [field], `${field} mistyped`);
  }
}

export async function testEditorStatusOnAProjectWithNoAddonIsFinal(): Promise<void> {
  const projectPath = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-no-addon-'));
  const status = async (): Promise<unknown> => {
    const server = new ServerProcess({ env: { GDHARNESS_PROJECT: projectPath } });
    try {
      await server.initialize('regression-test');
      return parseTextContent(await server.request('tools/call', { name: 'editor_status', arguments: {} }));
    } finally {
      await server.stop();
    }
  };
  try {
    const settings = 'config_version=5\n';
    writeFileSync(join(projectPath, 'project.godot'), settings);
    const bare = await status();
    assert.equal(get(bare, 'editor', 'connected'), false, JSON.stringify(bare));
    assert.equal(
      get(bare, 'editor', 'mayYetConnect'),
      false,
      `no addon, so nothing can come: ${JSON.stringify(bare)}`,
    );
    assert.equal(
      get(bare, 'editor', 'editorCannotConnect', 'note'),
      `No editor of this project can connect: the gdharness editor addon is not installed in ${projectPath}.`,
      JSON.stringify(bare),
    );
    assert.match(
      String(asArray(get(bare, 'editor', 'editorCannotConnect', 'remedies'))[0]),
      new RegExp(`^No gdharness tool installs the addon: run {2}${runnerPrefix()} gdharness@`),
      JSON.stringify(bare),
    );

    mkdirSync(join(projectPath, 'addons', 'gdharness_editor'), { recursive: true });
    writeFileSync(
      join(projectPath, 'project.godot'),
      `${settings}\n[editor_plugins]\nenabled=PackedStringArray("res://addons/gdharness_editor/plugin.cfg")\n`,
    );
    const ready = await status();
    assert.equal(
      get(ready, 'editor', 'mayYetConnect'),
      true,
      `a project an editor could connect from: ${JSON.stringify(ready)}`,
    );
    assert.equal(get(ready, 'editor', 'editorCannotConnect'), undefined, JSON.stringify(ready));
  } finally {
    sweep(projectPath);
  }
}

export async function testAConfigNamingAnotherVersionIsSaid(): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-pinned-'));
  try {
    writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
    const named = (version: string): void => {
      writeFileSync(
        join(project, '.mcp.json'),
        JSON.stringify({
          mcpServers: { gdharness: { command: 'npx', args: ['-y', `gdharness@${version}`] } },
        }),
      );
    };

    named('0.0.1');
    const stale = new ServerProcess({ env: { GDHARNESS_PROJECT: project } });
    try {
      await stale.initialize('regression-test');
      const asked = await stale.request('tools/call', { name: 'editor_status', arguments: {} });
      const reported = text(get(parseTextContent(asked), 'editor', 'configIs'));
      assert.match(
        reported,
        /gdharness@0\.0\.1/,
        `the status should name what the config asks for: ${reported}`,
      );
      assert.match(
        reported,
        new RegExp(SERVER_VERSION.replaceAll('.', '\\.')),
        `beside the one that is answering: ${reported}`,
      );
      assert.match(reported, /reconnected/, `and what closes the gap: ${reported}`);
      const said = textOf(asked) ?? '';
      assert.match(said, /config_names_another_version/, `and the notice should carry it too: ${said}`);
    } finally {
      await stale.stop();
    }

    named(SERVER_VERSION);
    const agreed = new ServerProcess({ env: { GDHARNESS_PROJECT: project } });
    try {
      await agreed.initialize('regression-test');
      const settled = await agreed.request('tools/call', { name: 'editor_status', arguments: {} });
      const quiet = textOf(settled) ?? '';
      assert.equal(
        get(parseTextContent(settled), 'editor', 'configIs'),
        undefined,
        `nothing to say when the two agree: ${quiet}`,
      );
      assert.doesNotMatch(quiet, /config_names_another_version/, `and no notice either: ${quiet}`);
      assert.equal(
        text(get(parseTextContent(settled), 'editor', 'serverVersion')),
        SERVER_VERSION,
        `and it is still the whole status answer: ${quiet}`,
      );
    } finally {
      await agreed.stop();
    }
  } finally {
    sweep(project);
  }
}
