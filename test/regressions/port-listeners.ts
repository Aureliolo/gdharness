import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:net';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { acceptsConnections, notListeningNote } from '../../src/port-probe.js';
import { listeningPid, listeningPidInNetstat } from '../../src/run-record.js';
import { LAYOUTS, listenerAmong, rowsOf } from '../../src/tcp-listeners.js';
import { portKeyHeaders } from '../support/bridge-key.js';
import { greeting } from '../support/greeting.js';
import { get, text } from '../support/json.js';
import { isRecord, parseTextContent } from '../support/json-rpc.js';
import { delay } from '../support/regression/waiting.js';
import { reservePort, ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

export async function testWhoIsHoldingAPortIsAskable(): Promise<void> {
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

export async function testAnEditorsServersAreAskedOfTheirPorts(): Promise<void> {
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
    const opened = new WebSocket(`ws://127.0.0.1:${port}/godot`, portKeyHeaders(port));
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
