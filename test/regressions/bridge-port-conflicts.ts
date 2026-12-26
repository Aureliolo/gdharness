import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:net';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { announcementPath, BRIDGE_ANNOUNCE_PROTOCOL } from '../../src/bridge-announce.js';
import { createBridge } from '../../src/godot-bridge.js';
import { spawnSyncHidden } from '../../src/spawn.js';
import { asNumber, get, text } from '../support/json.js';
import { parseTextContent } from '../support/json-rpc.js';
import { delay } from '../support/regression/waiting.js';
import { reservePort, ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

async function withOccupiedBridgePort<T>(run: (port: number) => Promise<T>): Promise<T> {
  const port = await reservePort();
  const blocker = createServer();
  await once(blocker.listen(port, '127.0.0.1'), 'listening');
  try {
    return await run(port);
  } finally {
    await new Promise<void>((settle, reject) => {
      blocker.close((err) => {
        if (err) reject(err);
        else settle();
      });
    });
  }
}

export async function testEditorStatusPortConflict(): Promise<void> {
  await withOccupiedBridgePort(async (port) => {
    const server = new ServerProcess({ env: { GDHARNESS_BRIDGE_PORT: String(port) } });
    try {
      await delay(500);
      assert.equal(
        server.exited,
        false,
        `server should stay alive when the bridge port is occupied; it exited with ${String(server.child.exitCode ?? server.child.signalCode)} and said:\n${server.stderr}`,
      );
      await server.initialize('regression-test');

      const response = await server.request('tools/call', { name: 'editor_status', arguments: {} });
      const payload = get(parseTextContent(response), 'editor');
      assert.equal(get(payload, 'bridgeAvailable'), false);
      assert.match(text(get(payload, 'startupError')), /EADDRINUSE/i);
      assert.match(text(get(payload, 'note')), /Another gdharness instance owns the editor bridge/i);
    } finally {
      await server.stop();
    }
  });
}

export async function testTheBridgeTakesThePortWhenItIsFreed(): Promise<void> {
  const port = await reservePort();
  const blocker = createServer();
  await once(blocker.listen(port, '127.0.0.1'), 'listening');
  let holding = true;
  const letGo = async (): Promise<void> => {
    if (!holding) {
      return;
    }
    holding = false;
    await new Promise<void>((settle, reject) => {
      blocker.close((error) => {
        if (error) {
          reject(error);
          return;
        }
        settle();
      });
    });
  };

  const server = new ServerProcess({ env: { GDHARNESS_BRIDGE_PORT: String(port) } });
  const editorStatus = async (): Promise<unknown> => {
    const response = await server.request('tools/call', { name: 'editor_status', arguments: {} });
    return get(parseTextContent(response), 'editor');
  };
  try {
    await server.initialize('regression-test');

    const blocked = await editorStatus();
    assert.equal(get(blocked, 'bridgeAvailable'), false, 'the port is held, so the bridge is not up');
    assert.equal(get(blocked, 'retryingBridge'), true, 'and it should say it is still asking');
    assert.match(text(get(blocked, 'suggestion')), /on their own/i, 'and say so to whoever reads it');

    await letGo();

    let live = false;
    for (let attempt = 0; attempt < 15 && !live; attempt += 1) {
      await delay(1000);
      live = get(await editorStatus(), 'bridgeAvailable') === true;
    }
    assert.ok(live, 'the bridge should take the port once it is free, with nothing restarted');
  } finally {
    await server.stop();
    await letGo();
  }
}

export async function testABridgeThatMovedSaysFromWhere(): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-moved-bridge-'));
  const wanted = await reservePort();
  const holder = createServer();
  await once(holder.listen(wanted, '127.0.0.1'), 'listening');
  const servers: ServerProcess[] = [];
  const spawn = (bridgePort: number): ServerProcess => {
    const started = new ServerProcess({
      env: { GDHARNESS_PROJECT: project, GDHARNESS_BRIDGE_PORT: String(bridgePort) },
    });
    servers.push(started);
    return started;
  };
  const free = await reservePort();
  const letGo = (listener: Server): Promise<void> =>
    new Promise<void>((settle) => {
      listener.close(() => {
        settle();
      });
    });
  try {
    writeFileSync(
      join(project, 'project.godot'),
      '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="MovedBridge"\n',
    );
    const gone = spawnSyncHidden(process.execPath, ['-e', ''], { encoding: 'utf8' });
    mkdirSync(dirname(announcementPath(project)), { recursive: true });
    writeFileSync(
      announcementPath(project),
      JSON.stringify({
        protocol: BRIDGE_ANNOUNCE_PROTOCOL,
        host: '127.0.0.1',
        port: wanted,
        pid: gone.pid,
        version: '1.0.0',
        startedAt: new Date().toISOString(),
      }),
    );
    const moved = spawn(wanted);
    await moved.initialize('regression-test');
    const editor = get(
      parseTextContent(await moved.request('tools/call', { name: 'editor_status', arguments: {} })),
      'editor',
    );
    const said = JSON.stringify(editor);
    const took = asNumber(get(editor, 'port'), 'the bridge is on a port');
    assert.notEqual(took, wanted, `the held port was not taken: ${said}`);
    assert.equal(get(editor, 'portWanted'), wanted, `the configured port is named: ${said}`);
    assert.match(
      text(get(editor, 'portNote')),
      new RegExp(
        `^Port ${wanted}, the one this server was configured with, was held by another process when the bridge started, so it took ${took} and announced that where the editor looks for it`,
      ),
      said,
    );

    writeFileSync(
      announcementPath(project),
      JSON.stringify({
        protocol: BRIDGE_ANNOUNCE_PROTOCOL,
        host: '127.0.0.1',
        port: took,
        pid: process.pid,
        version: '1.0.0',
        startedAt: new Date().toISOString(),
      }),
    );
    const beside = spawn(wanted);
    await beside.initialize('regression-test');
    const other = get(
      parseTextContent(await beside.request('tools/call', { name: 'editor_status', arguments: {} })),
      'editor',
    );
    assert.equal(get(other, 'bridgeHandover'), undefined, JSON.stringify(other));
    assert.notEqual(get(other, 'port'), wanted, `it moved at once: ${JSON.stringify(other)}`);
    assert.match(text(get(other, 'portNote')), /was held by another process/, JSON.stringify(other));
    assert.notEqual(
      get(other, 'port'),
      free,
      `the next server's port was not offered: ${JSON.stringify(other)}`,
    );

    const settled = spawn(free);
    await settled.initialize('regression-test');
    const plain = get(
      parseTextContent(await settled.request('tools/call', { name: 'editor_status', arguments: {} })),
      'editor',
    );
    assert.equal(get(plain, 'port'), free, JSON.stringify(plain));
    assert.equal(
      get(plain, 'portWanted'),
      undefined,
      `a bridge on its own port names no other: ${JSON.stringify(plain)}`,
    );
    assert.equal(get(plain, 'portNote'), undefined, JSON.stringify(plain));

    const anyPort = createBridge(0, 1000, '127.0.0.1', project);
    await anyPort.start();
    try {
      assert.notEqual(anyPort.getStatus().port, 0, 'it is listening on a real port');
      assert.equal(anyPort.getStatus().portWanted, undefined, 'and names no port it moved from');
    } finally {
      await anyPort.stop();
    }
  } finally {
    for (const started of servers) {
      await started.stop();
    }
    await letGo(holder);
    sweep(project);
  }
}
