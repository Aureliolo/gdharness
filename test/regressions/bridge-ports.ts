import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:net';
import { createConnection, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { WebSocket } from 'ws';
import { announcementPath, BRIDGE_ANNOUNCE_PROTOCOL, readAnnouncement } from '../../src/bridge-announce.js';
import { SLOTS_VARIABLE } from '../../src/engine-slots.js';
import { createBridge, GodotBridge } from '../../src/godot-bridge.js';
import { acceptsConnections, notListeningNote } from '../../src/port-probe.js';
import { settingKeys } from '../../src/resources.js';
import { listeningPid, listeningPidInNetstat } from '../../src/run-record.js';
import { spawnSyncHidden } from '../../src/spawn.js';
import { LAYOUTS, listenerAmong, rowsOf } from '../../src/tcp-listeners.js';
import { greeting } from '../support/greeting.js';
import { asNumber, asString, get, text } from '../support/json.js';
import { isRecord, parseTextContent } from '../support/json-rpc.js';
import { connectFake, FakeSocket, saysHello } from '../support/regression/fake-editor.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { memoryEngine, memoryProject, untilTrue } from '../support/regression/stand-in-engines.js';
import { delay } from '../support/regression/waiting.js';
import {
  bandWalk,
  listenOnAReservedPort,
  PORT_BAND,
  reservePort,
  ServerProcess,
  unheldPort,
} from '../support/server.js';
import { leftInSlots } from '../support/slots.js';
import { sweep } from '../support/sweep.js';

/**
 * The status counts the resources with a call waiting or running, one for each resource however
 * many calls it has, and none once every call is answered.
 */
export async function testTheStatusCountsTheResourcesWithCallsQueued(): Promise<void> {
  const bridge = createBridge(0, 20_000, '127.0.0.1');
  const socket = new FakeSocket('editor');
  connectFake(bridge, socket);
  saysHello(socket, process.cwd());
  const settled = [
    bridge.invokeTool('scene_tree', { scenePath: 'res://a.tscn' }),
    bridge.invokeTool('scene_tree', { scenePath: 'res://a.tscn' }),
    bridge.invokeTool('scene_tree', { resourcePath: 'res://b.tres' }),
  ];
  assert.equal(bridge.getStatus().queuedResources, 2, 'two resources, three calls');
  const invoked = (): string[] =>
    socket.sent
      .map((payload) => JSON.parse(String(payload)) as unknown)
      .filter((payload) => get(payload, 'type') === 'tool_invoke')
      .map((payload) => asString(get(payload, 'id')));
  const answered = new Set<string>();
  const answerWhatWasAsked = async (): Promise<void> => {
    for (const id of invoked()) {
      if (!answered.has(id)) {
        answered.add(id);
        socket.emit(
          'message',
          Buffer.from(JSON.stringify({ type: 'tool_result', id, success: true, result: { ok: true } })),
        );
      }
    }
    await delay(20);
  };
  for (let round = 0; round < 3; round += 1) {
    await answerWhatWasAsked();
  }
  await Promise.all(settled);
  assert.equal(bridge.getStatus().queuedResources, 0, 'nothing is queued once every call is answered');
}

export async function testABridgeOnNoPortSaysSo(): Promise<void> {
  const port = await reservePort();
  const holder = createServer();
  await once(holder.listen(port, '127.0.0.1'), 'listening');
  const project = mkdtempSync(join(tmpdir(), 'gdharness-no-port-'));
  const bridge = new GodotBridge(port, '127.0.0.1', 1000, project);
  try {
    assert.equal(bridge.getStatus().port, null, 'before it binds');
    await assert.rejects(bridge.start(false), (error: unknown) => get(error, 'code') === 'EADDRINUSE');
    assert.equal(bridge.getStatus().port, null, 'when the held port refused it');
    await bridge.start();
    const moved = bridge.getStatus();
    assert.ok(moved.port !== null && moved.port !== port, `then on a free one: ${JSON.stringify(moved)}`);
    assert.equal(moved.portWanted, port, JSON.stringify(moved));
    await bridge.stop();
    assert.equal(bridge.getStatus().port, null, 'and once it has stopped');
  } finally {
    await bridge.stop();
    await new Promise<void>((settle) => {
      holder.close(() => {
        settle();
      });
    });
    sweep(project);
  }
}

/**
 * A predecessor that does not let go of the configured port is not waited on for ever.
 *
 * A wedged server never stands down. The replacement waits the handover out, then takes a free port, announces it, and
 * says in portNote which process kept the configured one. The holder stands in as a listener on the
 * port and an announcement naming this live process, which is what a predecessor looks like.
 */
export async function testAPredecessorThatKeepsThePortIsNotWaitedOnForEver(): Promise<void> {
  const project = mkdtempSync(join(tmpdir(), 'gdharness-held-over-'));
  const port = await reservePort();
  const holder = createServer();
  await once(holder.listen(port, '127.0.0.1'), 'listening');
  mkdirSync(dirname(announcementPath(project)), { recursive: true });
  writeFileSync(
    announcementPath(project),
    JSON.stringify({
      protocol: BRIDGE_ANNOUNCE_PROTOCOL,
      host: '127.0.0.1',
      port,
      pid: process.pid,
      version: '1.0.0',
      startedAt: new Date().toISOString(),
    }),
  );
  const server = new ServerProcess({
    env: { GDHARNESS_PROJECT: project, GDHARNESS_BRIDGE_PORT: String(port) },
  });
  try {
    await server.initialize('regression-test');
    const editorOf = async (): Promise<unknown> =>
      get(
        parseTextContent(await server.request('tools/call', { name: 'editor_status', arguments: {} })),
        'editor',
      );
    const waiting = await editorOf();
    assert.equal(
      get(waiting, 'bridgeHandover', 'fromPid'),
      process.pid,
      `while it waits, it says for whom: ${JSON.stringify(waiting)}`,
    );
    let status = waiting;
    for (let waited = 0; get(status, 'bridgeHandover') !== undefined && waited < 30_000; waited += 500) {
      await delay(500);
      status = await editorOf();
    }
    const took = asNumber(get(status, 'port'), `it is listening somewhere: ${JSON.stringify(status)}`);
    assert.notEqual(took, port, `it moved off the held port: ${JSON.stringify(status)}`);
    assert.equal(get(status, 'portWanted'), port, JSON.stringify(status));
    assert.match(
      text(get(status, 'portNote')),
      new RegExp(
        `was held by pid ${process.pid}, the gdharness server this one replaced, which had not let go of it`,
      ),
      JSON.stringify(status),
    );
    assert.equal(readAnnouncement(announcementPath(project))?.port, took, 'and announces where it went');
  } finally {
    await server.stop();
    await new Promise<void>((settle) => {
      holder.close(() => {
        settle();
      });
    });
    sweep(project);
  }
}

/**
 * Who is listening on a port, which is what says a debug adapter is the connected editor's.
 *
 * Godot gives every editor the same debug adapter port by default, and the addon reports the port
 * its editor's settings name rather than the one it managed to bind. Two editors opened by hand
 * both answer 6006, one of them holds it, and nothing in the answer says which. A server that
 * connects on that number reads a console belonging to another project, with every field of the
 * reply well-formed. That is not a worry: a fixture in this file did it, to a real editor of
 * another project on this machine, and read its game's output.
 *
 * What is asserted here is the reading itself, because the refusal built on it is only as good as
 * this is, and because the answer that matters most is the one meaning "I cannot tell". Not knowing
 * who holds a port has to stay distinct from knowing it is somebody else: the first is no grounds
 * to refuse anything and the second is.
 */
export async function testWhoIsHoldingAPortIsAskable(): Promise<void> {
  // The Windows table as netstat prints it, with the header, both address families, a
  // connection that is not listening on the port asked about, and a UDP line with no state.
  const table = [
    '',
    'Active Connections',
    '',
    '  Proto  Local Address          Foreign Address        State           PID',
    '  TCP    0.0.0.0:135            0.0.0.0:0              LISTENING       1234',
    '  TCP    127.0.0.1:6006         127.0.0.1:51000        ESTABLISHED     4321',
    '  TCP    127.0.0.1:6006         0.0.0.0:0              LISTENING       4321',
    '  TCP    [::]:16006             [::]:0                 LISTENING       5555',
    '  UDP    0.0.0.0:6006           *:*                                    7777',
  ].join('\r\n');
  assert.equal(
    listeningPidInNetstat(table, 6006),
    4321,
    'the listener on the port, not the connection on it',
  );
  assert.equal(listeningPidInNetstat(table, 16006), 5555, 'an IPv6 listener reads the same way');
  assert.equal(listeningPidInNetstat(table, 135), 1234);
  assert.equal(listeningPidInNetstat(table, 6007), null, 'a port nobody listens on names nobody');
  assert.equal(listeningPidInNetstat(table, 600), null, 'and a port that is a prefix of one is not it');
  const holders = (...listeners: (readonly [string, number])[]): number | null =>
    listeningPidInNetstat(
      listeners
        .map(
          ([address, pid]) => `  TCP    ${address.padEnd(23)}0.0.0.0:0              LISTENING       ${pid}`,
        )
        .join('\r\n'),
      6006,
    );
  assert.equal(
    holders(['192.168.1.5:6006', 1111], ['127.0.0.1:6006', 2222]),
    2222,
    'a listener on another network address is not the one a loopback client reaches',
  );
  assert.equal(holders(['[::1]:6006', 3333]), 3333, 'IPv6 loopback is reached');
  assert.equal(holders(['192.168.1.5:6006', 1111]), null, 'and nothing else on that port is');
  assert.equal(
    holders(['127.0.0.1:6006', 2222], ['[::1]:6006', 3333]),
    null,
    'two loopback holders are not told apart',
  );
  assert.equal(
    holders(['127.0.0.1:6006', 2222], ['[::]:6006', 2222]),
    2222,
    'one process on two addresses is still one holder',
  );
  // A Windows 11 preview build gives some listeners the state 0, which netstat leaves out.
  const rows = [
    { state: 5, localPort: 6006, remotePort: 51000, pid: 4321 },
    { state: 0, localPort: 6006, remotePort: 0, pid: 4321 },
    { state: 0, localPort: 7007, remotePort: 52000, pid: 9999 },
    { state: 2, localPort: 8008, remotePort: 0, pid: 1234 },
    { state: 0, localPort: 8008, remotePort: 0, pid: 5678 },
  ];
  assert.equal(listenerAmong(rows, 6006), 4321, 'a row with no state and no remote end is the listener');
  assert.equal(listenerAmong(rows, 7007), null, 'one with a remote end is a connection');
  assert.equal(listenerAmong(rows, 8008), 1234, 'and a row in the listening state comes first');
  assert.equal(
    listenerAmong(
      [
        { state: 2, localPort: 9009, remotePort: 0, pid: 111 },
        { state: 2, localPort: 9009, remotePort: 0, pid: 222 },
        { state: 2, localPort: 9009, remotePort: 0, pid: 111 },
      ],
      9009,
    ),
    null,
    'two processes listening on one port are not told apart, and one process on two addresses is one',
  );
  assert.equal(
    listenerAmong(
      [
        { state: 2, localPort: 9010, remotePort: 0, pid: 111 },
        { state: 2, localPort: 9010, remotePort: 0, pid: 111 },
      ],
      9010,
    ),
    111,
  );
  // The table as Windows lays it out: a count, then rows of six DWORDs for IPv4 and fourteen for
  // IPv6. A port is stored in network byte order in the low two bytes.
  const stored = (port: number): number => ((port & 0xff) << 8) | (port >>> 8);
  const [v4, v6] = LAYOUTS;
  const v4Table = new Uint32Array(1 + v4.width);
  v4Table[0] = 1;
  v4Table[1 + v4.at.state] = 2;
  v4Table[1 + v4.at.localPort] = stored(6006);
  v4Table[1 + v4.at.remotePort] = stored(0);
  v4Table[1 + v4.at.pid] = 4321;
  assert.deepEqual(rowsOf(v4Table, v4.width, v4.at), [
    { state: 2, localPort: 6006, remotePort: 0, pid: 4321 },
  ]);
  const v6Table = new Uint32Array(1 + 2 * v6.width);
  v6Table[0] = 2;
  for (const [row, [state, port, remote, pid]] of [
    [2, 16006, 0, 5555],
    [5, 16007, 443, 6666],
  ].entries()) {
    const base = 1 + row * v6.width;
    // The address and scope fill the DWORDs between the fields, so a wrong index reads them.
    v6Table.fill(0xdeadbeef, base, base + v6.width);
    v6Table[base + v6.at.state] = state ?? 0;
    v6Table[base + v6.at.localPort] = stored(port ?? 0);
    v6Table[base + v6.at.remotePort] = stored(remote ?? 0);
    v6Table[base + v6.at.pid] = pid ?? 0;
  }
  assert.deepEqual(rowsOf(v6Table, v6.width, v6.at), [
    { state: 2, localPort: 16006, remotePort: 0, pid: 5555 },
    { state: 5, localPort: 16007, remotePort: 443, pid: 6666 },
  ]);
  assert.deepEqual(rowsOf(v6Table.subarray(0, 1 + v6.width + 3), v6.width, v6.at).length, 1, 'a cut table');

  const port = await reservePort();
  assert.equal(await listeningPid(port), null, 'a port nobody is listening on has no holder to name');

  const held = createServer();
  try {
    await once(held.listen(port, '127.0.0.1'), 'listening');
    const askedAt = Date.now();
    const holder = await listeningPid(port);
    const took = Date.now() - askedAt;
    // Null is allowed: a platform that will not say is a case this has to have, and reading it as
    // "somebody else" would refuse every working setup on that platform. Windows says, through its
    // TCP table or netstat, and the time it takes is printed, since the ask sits on the first play
    // through each adapter connection: PowerShell's answer took a second here and nine on a runner.
    if (process.platform === 'win32') {
      assert.equal(holder, process.pid, `Windows names the holder of a port: ${holder}`);
    } else if (holder !== null) {
      assert.equal(holder, process.pid, 'and the holder of one this process took is this process');
    } else {
      console.log('port holder regression: this platform would not say who is listening');
    }
    console.log(`port holder regression: the platform answered in ${took}ms`);
  } finally {
    await new Promise<void>((settle) => {
      held.close(() => {
        settle();
      });
    });
  }
}

/**
 * A setting the editor dropped on its way out is one the answer names.
 *
 * Godot writes only what differs from its own defaults, so a key a project names deliberately at
 * its default value is redundant to the editor and is stripped the next time it saves. A project
 * names one there to keep "off by decision" and "not set" apart, and losing it hands the choice
 * back to the engine. Downstream, one `editor_launch restart` took
 * `gdscript/warnings/return_value_discarded=0` out of project.godot and changed nothing else. Their
 * own gate caught it, which is not something this tool can rely on.
 *
 * The comparison rather than the restart, because an editor with no window refuses to restart at
 * all: the engine hands back none of the arguments it consumed, so the tier's headless editor is
 * the one case that cannot drive this end to end. What can go wrong here is the reading of the
 * file, so that is what is asked.
 */
export function testASettingTheEditorDroppedIsNamed(): void {
  const named = [
    'config_version=5',
    '',
    '[debug]',
    '',
    'gdscript/warnings/return_value_discarded=0',
    'gdscript/warnings/unsafe_call_argument=2',
  ].join('\n');
  const saved = ['config_version=5', '', '[debug]', '', 'gdscript/warnings/unsafe_call_argument=2'].join(
    '\n',
  );

  const before = settingKeys(named);
  const after = settingKeys(saved);
  assert.deepEqual(
    [...before].filter(([key]) => !after.has(key)),
    [['debug/gdscript/warnings/return_value_discarded', 0]],
    'the key that went is named, with the section it was in and the value it held',
  );
  assert.ok(before.has('config_version'), 'a key outside any section is read as one too, by its name alone');
  assert.deepEqual(
    [...after].filter(([key]) => !before.has(key)),
    [],
    'and a save that only drops things adds nothing',
  );
  // The same file twice is the ordinary case and must name nothing, or every restart would report
  // a loss and the field would stop being read.
  assert.deepEqual(
    [...before].filter(([key]) => !settingKeys(named).has(key)),
    [],
    'a file that did not change reports no loss',
  );
}

/**
 * Whether the editor's language server and debug adapter are listening is asked of their ports, not
 * read off the editor's greeting.
 *
 * Reported in #987: a restarted editor came back with its language server up and nothing on its
 * debug adapter port. Godot reports a failed bind only in the editor's own log panel, so the played
 * start was refused with ECONNREFUSED while editor_status went on naming the port. Here a fake editor
 * names two ports, one with a listener behind it and one with none, and then the second gets one.
 */
export async function testAnEditorsServersAreAskedOfTheirPorts(): Promise<void> {
  // The note's branches, rendered: one down, both down, an editor still starting, and a port that
  // neither accepted nor refused, which is not reported as down.
  const up = { port: 6005, listening: true };
  assert.equal(notListeningNote({ lsp: up, dap: { port: 6006, listening: true } }, 60_000), undefined);
  assert.equal(notListeningNote({ lsp: up, dap: { port: 6006, listening: null } }, 60_000), undefined);
  assert.equal(
    notListeningNote({ lsp: up, dap: { port: 6006, listening: false } }, 60_000),
    "The editor names its debug adapter on port 6006, and nothing accepts connections there. Godot binds each once, as the editor starts, and reports a failure only in the editor's own log panel. Played runs and the debug tools need the debug adapter. editor_launch rebind binds the debug adapter again in place.",
  );
  assert.match(
    String(
      notListeningNote(
        { lsp: { port: 6005, listening: false }, dap: { port: 6006, listening: false } },
        60_000,
      ),
    ),
    /^The editor names its language server on port 6005 and its debug adapter on port 6006, .*log panel\. Diagnostics, symbols and renames need the language server, and played runs and the debug tools need the debug adapter\. editor_launch rebind binds the debug adapter again in place, and editor_launch restart binds the language server again\.$/,
  );
  assert.match(
    String(notListeningNote({ lsp: { port: 6005, listening: false }, dap: up }, 3_000)),
    /editor_launch restart binds the language server again\. The editor greeted 3s ago, so it may still be starting: ask again in a few seconds\.$/,
  );

  const project = mkdtempSync(join(tmpdir(), 'gdharness-served-'));
  const port = await reservePort();
  const [lspPort, dapPort] = [await reservePort(), await reservePort()];
  const listener = async (on: number): Promise<Server> => {
    const made = createServer((socket) => {
      socket.destroy();
    });
    await once(made.listen(on, '127.0.0.1'), 'listening');
    return made;
  };
  const listeners: Server[] = [await listener(lspPort)];
  const server = new ServerProcess({ env: { GDHARNESS_BRIDGE_PORT: String(port) } });
  let socket: WebSocket | null = null;
  try {
    writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
    await server.initialize('regression-test');
    const status = async (): Promise<unknown> =>
      get(
        parseTextContent(await server.request('tools/call', { name: 'editor_status', arguments: {} })),
        'editor',
      );
    const opened = new WebSocket(`ws://127.0.0.1:${port}/godot`);
    socket = opened;
    await new Promise<void>((settle, reject) => {
      opened.once('open', () => {
        settle();
      });
      opened.once('error', reject);
    });
    opened.on('message', (raw: Buffer) => {
      const message: unknown = JSON.parse(String(raw));
      if (isRecord(message) && message['type'] === 'tool_invoke') {
        opened.send(
          JSON.stringify({ type: 'tool_result', id: message['id'], success: true, result: { ok: true } }),
        );
      }
    });
    opened.send(JSON.stringify(greeting(project, { lsp_port: lspPort, dap_port: dapPort })));
    let seen: unknown = null;
    for (let waited = 0; waited < 10_000 && get(seen, 'projectPath') !== project; waited += 100) {
      await delay(100);
      seen = await status();
    }
    const said = JSON.stringify(seen);
    assert.deepEqual(
      [get(seen, 'lspPort'), get(seen, 'lspListening'), get(seen, 'dapPort'), get(seen, 'dapListening')],
      [lspPort, true, dapPort, false],
      `the language server answers and the debug adapter does not: ${said}`,
    );
    assert.match(
      text(get(seen, 'serversNote')),
      new RegExp(
        `^The editor names its debug adapter on port ${dapPort}, and nothing accepts connections there\\..*editor_launch rebind binds the debug adapter again in place\\. The editor greeted \\d+s ago, so it may still be starting`,
      ),
      said,
    );

    listeners.push(await listener(dapPort));
    const both = await status();
    assert.deepEqual(
      [get(both, 'lspListening'), get(both, 'dapListening'), get(both, 'serversNote')],
      [true, true, undefined],
      `and once the adapter is listening, nothing is said: ${JSON.stringify(both)}`,
    );
    assert.equal(await acceptsConnections(dapPort), true, 'the probe reaches a listener');
  } finally {
    socket?.close();
    await server.stop();
    for (const one of listeners) {
      one.close();
    }
    sweep(project);
  }
}

/**
 * A server a newer server of its project replaced lets go of its bridge port at once, so the newer
 * one takes the configured port, and answers its call still running, and a call made after, with
 * the one sentence saying so.
 */
export async function testAReplacedServerAnswersEveryCallAndLetsGoOfItsPort(): Promise<void> {
  const project = memoryProject();
  const runtime = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-memory-runtime-'));
  const slots = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-memory-slots-'));
  const port = await reservePort();
  const env = {
    GODOT_PATH: memoryEngine(),
    GDHARNESS_RUNTIME_DIR: runtime,
    GDHARNESS_PROJECT: project,
    GDHARNESS_BRIDGE_PORT: String(port),
    [SLOTS_VARIABLE]: slots,
    GDH_HOLD_MB: '50',
    GDH_STAY_MS: '40000',
  };
  const first = new ServerProcess({ env });
  let second: ServerProcess | null = null;
  let game = 0;
  const toolCall = (
    server: ServerProcess,
    name: string,
    args: Record<string, unknown>,
  ): ReturnType<ServerProcess['request']> =>
    server.request(
      'tools/call',
      { name, arguments: { projectPath: project, ...args } },
      ENGINE_CALL_TIMEOUT_MS,
    );
  try {
    await first.initialize('regression-test');
    const started = parseTextContent(await toolCall(first, 'editor_run', { op: 'start', headless: true }));
    game = asNumber(get(started, 'pid'));
    const waited = toolCall(first, 'editor_run', { op: 'wait', timeoutMs: 60_000 });
    second = new ServerProcess({ env });
    await second.initialize('regression-test');
    const answer = {
      content: [
        {
          type: 'text',
          text: `This gdharness server was replaced by a newer one on the same project, pid ${String(second.child.pid)}, so call again.`,
        },
      ],
      isError: true,
    };
    const said = async (call: ReturnType<ServerProcess['request']>): Promise<unknown> => {
      const result = get(await call, 'result');
      return { content: get(result, 'content'), isError: get(result, 'isError') };
    };
    assert.deepEqual(await said(waited), answer, 'the call still running is answered');
    assert.deepEqual(
      await said(toolCall(first, 'editor_run', { op: 'start', headless: true })),
      answer,
      'and so is a call made after',
    );
    const replacement = second;
    const status = async (): Promise<unknown> =>
      get(
        parseTextContent(
          await replacement.request(
            'tools/call',
            { name: 'editor_status', arguments: {} },
            ENGINE_CALL_TIMEOUT_MS,
          ),
        ),
        'editor',
      );
    // The replaced server stays up three seconds after it stands down, and lets go of the port first.
    assert.ok(
      await untilTrue(async () => get(await status(), 'bridgeHandover') === undefined, 2500),
      'the newer server takes the port over within moments of the stand-down',
    );
    assert.equal(first.exited, false, 'while the replaced server is still up');
    const editor = await status();
    assert.equal(get(editor, 'port'), port, `on the configured port: ${JSON.stringify(editor)}`);
    await delay(1000);
    assert.deepEqual(
      leftInSlots(slots),
      ['0.held'],
      'the call made after starts no game, so the first runs on in its slot',
    );
    assert.equal(await untilTrue(() => first.exited, 15_000), true, 'and the replaced server exits');
  } finally {
    await first.stop();
    await second?.stop();
    try {
      process.kill(game, 'SIGKILL');
    } catch {
      // Gone already.
    }
    sweep(project, runtime, slots);
  }
}

/**
 * Two reservations are two ports.
 *
 * A source that offers one number twice gives a fixture two of something, and the failure shows far
 * away, in the check on who holds the debug adapter port.
 *
 * Forty ports drawn from the band differ whether or not anything deduplicates, so the repeating
 * source is written down. A stand-in number no socket binds sits below the band, and a number this case binds comes from the walk.
 *
 * The band is checked against each platform's range for port zero, since a kernel pick inside it
 * could be a reserved number.
 */
export async function testEveryReservedPortIsItsOwn(): Promise<void> {
  const offers = [1100, 1100, 1101];
  let asked = 0;
  const repeating = (): Promise<number> => Promise.resolve(offers[Math.min(asked++, offers.length - 1)] ?? 0);

  assert.equal(await reservePort(repeating), 1100, 'the first reservation takes what it is offered');
  assert.equal(await reservePort(repeating), 1101, 'and the second is offered 1100 again and declines it');

  // A pool with nothing else to give is an error rather than a duplicate, because handing the same
  // number to two callers is the outcome this exists to prevent.
  await assert.rejects(
    async () => await reservePort(() => Promise.resolve(1101)),
    /already offered/,
    'a pool that only repeats should fail rather than hand out a duplicate',
  );

  await theRealReservationsComeFromTheBandAlongTheWalk();
  await aListenerDeclinesAPortAlreadyHandedOut();
  await unheldPortProvesFreeTheNumberItReturns();
  await thePortWalkWrapsAndEachProcessStartsItsOwn();
  await aProcessDrawsOnlyFromBlocksItHolds();
}

/** The real reservations are in the band and a few steps along the walk from the one before. */
async function theRealReservationsComeFromTheBandAlongTheWalk(): Promise<void> {
  // The real one still answers, so what is asserted above is not the only thing that runs. Each
  // number is in the band and a few steps along the walk from the one before.
  followsAlongTheWalk([await reservePort(), await reservePort(), await reservePort()]);
}

/** Each number is in the band and ahead of the one before along the walk, however many blocks lie between. */
function followsAlongTheWalk(walked: number[]): void {
  for (const [index, port] of walked.entries()) {
    assert.ok(
      port >= PORT_BAND.first && port <= PORT_BAND.last,
      `a reservation comes from the band: ${walked.join(', ')}`,
    );
    const before = walked[index - 1];
    if (before !== undefined) {
      const span = PORT_BAND.last - PORT_BAND.first + 1;
      const step = (port - before + span) % span;
      assert.ok(step >= 1, `each follows the one before along the walk: ${walked.join(', ')}`);
    }
  }
}

/** A listener takes its port the same way, so it never sits on one a server has been given. */
async function aListenerDeclinesAPortAlreadyHandedOut(): Promise<void> {
  // A listener takes its port the same way, so it never sits on one a server has been given: the
  // fake debug adapter on port zero took a reserved bridge port, and the fake editor dialling the
  // bridge reached the adapter and timed out. 1100 is handed out above, so it is declined here.
  const fresh = await unheldPort();
  const held = await unheldPort();
  const next = await unheldPort();
  const offered = [1100, fresh];
  let asked = 0;
  const pool = (): Promise<number> => Promise.resolve(offered[Math.min(asked++, offered.length - 1)] ?? 0);
  const listeners = [createServer(), createServer(), createServer()];
  try {
    assert.equal(
      await listenOnAReservedPort(listeners[0] ?? createServer(), '127.0.0.1', pool),
      fresh,
      'a listener declines a port already handed out',
    );
    // A number held by something that took it before the listener could, as another process can take
    // a reserved port before it is bound: given up for the next one offered.
    await new Promise<void>((ready) => {
      listeners[1]?.listen(held, '127.0.0.1', ready);
    });
    const taken = [held, next];
    let offeredNext = 0;
    assert.equal(
      await listenOnAReservedPort(listeners[2] ?? createServer(), '127.0.0.1', () =>
        Promise.resolve(taken[Math.min(offeredNext++, taken.length - 1)] ?? 0),
      ),
      next,
      'and takes the next port when one it reserved is in use',
    );
  } finally {
    for (const listener of listeners) {
      listener.close();
    }
  }
}

/** The proof binds the number itself, passes over what a bind or a dial refuses, and gives up on a band that gives nothing. */
async function unheldPortProvesFreeTheNumberItReturns(): Promise<void> {
  const draws = (...numbers: number[]): (() => number) => {
    let position = 0;
    return () => numbers[Math.min(position++, numbers.length - 1)] ?? 0;
  };
  const dialAnswers = (...answers: (boolean | null)[]): ((port: number) => Promise<boolean | null>) => {
    let position = 0;
    return () => {
      const answer = answers[Math.min(position++, answers.length - 1)];
      return Promise.resolve(answer === undefined ? false : answer);
    };
  };
  const holders: Server[] = [];
  const hold = async (port: number, host: string): Promise<void> => {
    const holder = createServer();
    holders.push(holder);
    await once(holder.listen(port, host), 'listening');
  };
  try {
    // The proof binds the number itself, so a number a holder has is passed over even when no dial sees it.
    const heldNumber = await reservePort();
    const nextNumber = await reservePort();
    await hold(heldNumber, '127.0.0.1');
    assert.equal(
      await unheldPort(draws(heldNumber, nextNumber), undefined, dialAnswers(false)),
      nextNumber,
      'a number a listener holds is not proved free',
    );

    // A bind refused as a Windows excluded range is, moves on, and a band where every bind is
    // refused gives up, naming the band and the code.
    const refuseFirst = (port: number): Promise<NodeJS.ErrnoException | null> =>
      Promise.resolve(port === 1115 ? Object.assign(new Error('excluded'), { code: 'EACCES' }) : null);
    assert.equal(
      await unheldPort(draws(1115, 1116), refuseFirst, dialAnswers(false)),
      1116,
      'a bind that fails for any reason takes the next draw',
    );
    let drawn = 0;
    await assert.rejects(
      async () =>
        await unheldPort(
          () => {
            drawn += 1;
            return 1115;
          },
          () => Promise.resolve(Object.assign(new Error('excluded'), { code: 'EACCES' })),
          dialAnswers(false),
        ),
      new RegExp(`${PORT_BAND.first}.*${PORT_BAND.last}.*2000 draws.*EACCES`),
      'a band that gives nothing is an error naming the band and the last code',
    );
    assert.equal(drawn, 2000, 'after 2,000 draws');

    // A holder on every interface binds beside the proof's own bind on Windows, so the dial is what
    // sees it.
    const wildHeld = await reservePort();
    const wildNext = await reservePort();
    await hold(wildHeld, '0.0.0.0');
    assert.equal(
      await unheldPort(draws(wildHeld, wildNext)),
      wildNext,
      'a number held on every interface is not proved free',
    );

    // A dial that neither answers nor refuses leaves the number unproven, and only the third in one
    // call is an error.
    const bindTakes = (): Promise<null> => Promise.resolve(null);
    let tried = 0;
    const counting = (...numbers: number[]): (() => number) => {
      const draw = draws(...numbers);
      return () => {
        tried += 1;
        return draw();
      };
    };
    assert.equal(
      await unheldPort(counting(1117, 1118), bindTakes, dialAnswers(null, false)),
      1118,
      'one unanswered dial draws the next number',
    );
    assert.equal(tried, 2, 'and draws exactly twice');
    tried = 0;
    let counted = 1117;
    await assert.rejects(
      async () =>
        await unheldPort(
          () => {
            tried += 1;
            return counted++;
          },
          bindTakes,
          dialAnswers(null),
        ),
      /port 1119 /,
      'the third unanswered dial rejects, naming its port',
    );
    assert.equal(tried, 3, 'after exactly three draws');
  } finally {
    for (const holder of holders) {
      holder.close();
    }
  }
}

/** The walk wraps inside the band, a port zero starts above it, and each process starts its walk somewhere of its own. */
async function thePortWalkWrapsAndEachProcessStartsItsOwn(): Promise<void> {
  const asked: number[] = [];
  const walk = bandWalk(29_998, (first) => {
    asked.push(first);
    return Promise.resolve(true);
  });
  assert.deepEqual(
    [await walk(), await walk(), await walk()],
    [29_998, 29_999, 10_001],
    'the walk wraps inside the band and gives no first number',
  );
  assert.deepEqual(asked, [29_900, 10_000], 'each block is asked for once, as the walk enters it');

  const kernelStarts: number[] = [];
  if (process.platform === 'win32') {
    for (const family of ['ipv4', 'ipv6']) {
      const shown = spawnSyncHidden('netsh', ['int', family, 'show', 'dynamicport', 'tcp'], {
        encoding: 'utf8',
      });
      kernelStarts.push(Number(/Start Port\s*:\s*(\d+)/.exec(shown.stdout)?.[1]));
    }
  } else if (process.platform === 'linux') {
    kernelStarts.push(Number(readFileSync('/proc/sys/net/ipv4/ip_local_port_range', 'utf8').split(/\s+/)[0]));
  } else {
    const shown = spawnSyncHidden('sysctl', ['-n', 'net.inet.ip.portrange.first'], { encoding: 'utf8' });
    kernelStarts.push(Number(shown.stdout.trim()));
  }
  for (const start of kernelStarts) {
    assert.ok(start > PORT_BAND.last, `port zero starts above the band: ${kernelStarts.join(', ')}`);
  }

  // Each process starts its walk somewhere of its own, so a run seldom lands on a number an earlier run left dialled.
  const firsts = new Set<string>();
  for (let count = 0; count < 3; count += 1) {
    const printed = childPrints(
      "import { reservePort } from './test/support/server.js'; console.log(await reservePort());",
    );
    const first = Number(printed);
    assert.ok(first >= PORT_BAND.first && first <= PORT_BAND.last, `from the band: ${printed}`);
    firsts.add(printed);
  }
  assert.ok(firsts.size > 1, `three processes do not all start at one number: ${[...firsts].join(', ')}`);

  // A second process meets the blocks this one holds, so its walk begins in a block of its own.
  const other = await bandWalk(await reservePort())();
  const second = Number(
    childPrints(
      `import { bandWalk } from './test/support/server.js'; console.log(await bandWalk(${other})());`,
    ),
  );
  assert.ok(second >= PORT_BAND.first && second <= PORT_BAND.last, `from the band: ${second}`);
  assert.notEqual(blockOf(second), blockOf(other), `another process leaves the block of ${other}: ${second}`);

  // A number a fixture shut after listening on it is still in a block this process holds.
  const game = createServer();
  const shut = await listenOnAReservedPort(game);
  game.close();
  const drawn = Number(
    childPrints(
      `import { bandWalk, unheldPort } from './test/support/server.js'; console.log(await unheldPort(bandWalk(${shut})));`,
    ),
  );
  assert.notEqual(blockOf(drawn), blockOf(shut), `a shut number's block is not handed on: ${drawn}`);
}

const blockOf = (port: number): number =>
  PORT_BAND.first + Math.floor((port - PORT_BAND.first) / PORT_BAND.block) * PORT_BAND.block;

/** What a Bun child running [param script] from the repository root prints, which it must leave by itself. */
function childPrints(script: string): string {
  const printed = spawnSyncHidden(process.execPath, ['-e', script], { encoding: 'utf8', timeout: 30_000 });
  assert.equal(printed.status, 0, `a process prints its port: ${printed.stderr}`);
  assert.equal(printed.signal, null, 'and leaves without being stopped');
  return printed.stdout.trim();
}

/** The walk asks a block once, gives only blocks it holds, settles calls made together and gives up on a band that holds nothing. */
async function aProcessDrawsOnlyFromBlocksItHolds(): Promise<void> {
  const recording = (answer: (first: number) => boolean, after = 0) => {
    const asked: number[] = [];
    const hold = async (first: number): Promise<boolean> => {
      asked.push(first);
      if (after > 0) {
        await delay(after);
      }
      return answer(first);
    };
    return { asked, hold };
  };

  const refusing = recording((first) => first !== 12_000);
  assert.equal(await bandWalk(12_050, refusing.hold)(), 12_101, 'a block that cannot be held is passed over');
  assert.deepEqual(refusing.asked, [12_000, 12_100], 'and is asked for once');

  const refusingAll = recording(() => false);
  const empty = bandWalk(10_000, refusingAll.hold);
  const none = /none of the 200 blocks from 10000 to 29999 could be held/;
  await assert.rejects(empty, none, 'a band no block of which can be held is refused');
  assert.equal(refusingAll.asked.length, 200, 'after every block was asked for');
  await assert.rejects(empty, none, 'and the next call does the same');
  assert.equal(refusingAll.asked.length, 400, 'asking every block again');

  const slow = recording(() => true, 20);
  const together = bandWalk(12_098, slow.hold);
  assert.deepEqual(
    await Promise.all([together(), together(), together()]),
    [12_098, 12_099, 12_101],
    'calls made together take their turns',
  );
  assert.deepEqual(slow.asked, [12_000, 12_100], 'and each block is asked for once');

  const onlyOne = recording((first) => first === 12_000);
  const lone = bandWalk(12_098, onlyOne.hold);
  assert.deepEqual(
    [await lone(), await lone(), await lone()],
    [12_098, 12_099, 12_001],
    'a block held stays held',
  );
  assert.equal(onlyOne.asked.length, 200, 'and is not asked for again');

  const gaps = recording((first) => first !== 12_100 && first !== 12_200);
  const across = bandWalk(12_098, gaps.hold);
  followsAlongTheWalk([await across(), await across(), await across()]);
  assert.deepEqual(
    gaps.asked,
    [12_000, 12_100, 12_200, 12_300],
    'two blocks in a row that cannot be held are passed over',
  );

  const plain = recording(() => true);
  assert.equal(await bandWalk(12_000, plain.hold)(), 12_001, 'a start that is a first number is not given');
  assert.deepEqual(plain.asked, [12_000], 'though its block is asked for');

  const port = await reservePort();
  const away = await bandWalk(port)();
  assert.ok(away >= PORT_BAND.first && away <= PORT_BAND.last, `from the band: ${away}`);
  assert.notEqual(blockOf(away), blockOf(port), 'the real hold keeps the block of a reserved port');
  const first = blockOf(away);
  const probe = createServer();
  try {
    await assert.rejects(
      async () => {
        await once(probe.listen(first, '127.0.0.1'), 'listening');
      },
      { code: 'EADDRINUSE' },
      'the first number of a block the walk entered is held',
    );
  } finally {
    probe.close();
  }
  const dialled = createConnection({ port: first, host: '127.0.0.1' });
  dialled.on('error', () => undefined);
  const closed = await once(dialled, 'close', { signal: AbortSignal.timeout(10_000) }).then(
    () => true,
    () => false,
  );
  dialled.destroy();
  assert.ok(closed, `the hold on ${first} lets a dial go at once rather than keeping it open`);
}
