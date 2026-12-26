import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { announcementPath, BRIDGE_ANNOUNCE_PROTOCOL, readAnnouncement } from '../../src/bridge-announce.js';
import { createBridge, GodotBridge } from '../../src/godot-bridge.js';
import { asNumber, asString, get, text } from '../support/json.js';
import { parseTextContent } from '../support/json-rpc.js';
import { connectFake, FakeSocket, saysHello } from '../support/regression/fake-editor.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { memoryEngine, memoryProject, untilTrue } from '../support/regression/stand-in-engines.js';
import { delay } from '../support/regression/waiting.js';
import { reservePort, ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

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

export async function testAStoodDownServerKeepsServingAndTakesTheBridgeBackWhenTheHolderEnds(): Promise<void> {
  const project = memoryProject();
  const runtime = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-memory-runtime-'));
  const port = await reservePort();
  const env = {
    GODOT_PATH: memoryEngine(),
    GDHARNESS_RUNTIME_DIR: runtime,
    GDHARNESS_PROJECT: project,
    GDHARNESS_BRIDGE_PORT: String(port),
    GDH_OPERATION_HOLD_MB: '1',
    GDH_STAY_MS: '15000',
  };
  const first = new ServerProcess({ env });
  let second: ServerProcess | null = null;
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
  const said = async (call: ReturnType<ServerProcess['request']>): Promise<unknown> => {
    const result = get(await call, 'result');
    return { text: get(result, 'content', 0, 'text'), isError: get(result, 'isError') };
  };
  const editorOf = async (server: ServerProcess): Promise<unknown> =>
    get(
      parseTextContent(
        await server.request('tools/call', { name: 'editor_status', arguments: {} }, ENGINE_CALL_TIMEOUT_MS),
      ),
      'editor',
    );
  const headless = { op: 'refresh_classes' };
  try {
    await first.initialize('regression-test');
    const inFlight = said(toolCall(first, 'project_import', headless));
    second = new ServerProcess({ env });
    await second.initialize('regression-test');
    const holder = second;
    const refusal = {
      text: `This gdharness server gave the editor bridge to pid ${String(holder.child.pid)}, a newer server on the same project, so this call cannot reach the editor from here. Reconnecting this server takes the bridge back.`,
      isError: true,
    };

    const answered = await inFlight;
    assert.equal(
      get(answered, 'isError'),
      undefined,
      `the call in flight answers for real: ${JSON.stringify(answered)}`,
    );
    assert.doesNotMatch(String(get(answered, 'text')), /gave the editor bridge/, 'and not with a refusal');
    assert.equal(first.exited, false, 'and the server that answered it is still up');

    assert.deepEqual(
      await said(toolCall(first, 'editor_rescan', {})),
      refusal,
      'an editor tool on the stood-down server names the holder',
    );
    const needingNoBridge = await said(toolCall(first, 'editor_output', { op: 'run' }));
    assert.ok(
      String(get(needingNoBridge, 'text')) !== '' &&
        !String(get(needingNoBridge, 'text')).includes('gave the editor bridge'),
      `a call that needs no bridge is not refused for it: ${JSON.stringify(needingNoBridge)}`,
    );
    await delay(2 * 10_000);
    assert.equal(first.exited, false, 'two successor checks later it is still up');
    assert.deepEqual(
      await said(toolCall(first, 'project_import', headless)),
      answered,
      'and a call needing no editor answers as before',
    );
    assert.equal(get(await editorOf(holder), 'port'), port, 'while the newer server holds the bridge');
    assert.equal(readAnnouncement(announcementPath(project))?.pid, holder.child.pid, 'and the announcement');

    const lines = readFileSync(join(runtime, 'servers.log'), 'utf8')
      .split('\n')
      .filter((line) => line !== '')
      .map((line): unknown => JSON.parse(line));
    const stoodDown = lines.filter(
      (line) => get(line, 'event') === 'stoodDown' && get(line, 'pid') === first.child.pid,
    );
    assert.deepEqual(
      stoodDown.map((line) => get(line, 'successor')),
      [holder.child.pid],
      'the log says the first stood down for the second, once',
    );
    assert.deepEqual(
      lines.filter((line) => get(line, 'event') === 'ended' && get(line, 'pid') === first.child.pid),
      [],
      'and does not say it ended',
    );

    await holder.stop();
    second = null;
    assert.equal(
      await untilTrue(() => readAnnouncement(announcementPath(project))?.pid === first.child.pid, 20_000),
      true,
      'once the holder ends, the stood-down server announces itself within a check',
    );
    const editor = await editorOf(first);
    assert.equal(get(editor, 'port'), port, `and holds the bridge on its port: ${JSON.stringify(editor)}`);
    assert.notDeepEqual(
      get(await said(toolCall(first, 'editor_rescan', {})), 'text'),
      refusal.text,
      'and editor tools are no longer refused for the holder',
    );
  } finally {
    await first.stop();
    await second?.stop();
    sweep(project, runtime);
  }
}
