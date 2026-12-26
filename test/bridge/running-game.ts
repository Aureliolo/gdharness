import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { RUNTIME_PROTOCOL } from '../../src/runtime-announcements.js';
import { SERVER_VERSION } from '../../src/server-version.js';
import { spawnHidden } from '../../src/spawn.js';
import { get } from '../support/json.js';
import { contentOf, textOf } from '../support/json-rpc.js';
import { type MockRuntime, startMockRuntime } from './mock-runtime.js';
import type { BridgeRig } from './rig.js';

function deadProcessId(): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawnHidden(process.execPath, ['-e', '0'], { stdio: 'ignore' });
    child.once('error', reject);
    child.once('exit', () => {
      if (child.pid === undefined) {
        reject(new Error('the short-lived child had no pid'));
        return;
      }
      resolve(child.pid);
    });
  });
}

export async function checksNoGameRunning(rig: BridgeRig): Promise<void> {
  const { call, payload, runtimeDir } = rig;
  const notRunning = await payload('editor_status', {});
  assert.equal(
    get(notRunning, 'game', 'runtimeConnected'),
    false,
    'editor_status reports no runtime without an announcement',
  );
  assert.equal(get(notRunning, 'game', 'processActive'), false);
  assert.match(
    textOf(await call('runtime_inspect', {})) ?? '',
    /No game with the runtime addon is running/,
    'a runtime tool with no game says so',
  );

  const stale = join(runtimeDir, `runtime-${await deadProcessId()}.json`);
  writeFileSync(stale, JSON.stringify({ protocol: RUNTIME_PROTOCOL, pid: 0, port: 1, address: '127.0.0.1' }));
  assert.equal(get(await payload('editor_status', {}), 'game', 'runtimeConnected'), false);
  assert.ok(!existsSync(stale), 'a stale announcement is deleted when it is found');
}

export async function checksTheMockRuntime(rig: BridgeRig): Promise<void> {
  const { projectPath, runtimeDir } = rig;
  const runtime = await startMockRuntime(runtimeDir, {
    pid: process.pid,
    projectPath,
    name: 'fixture',
  });
  try {
    await checksTheRelay(rig, runtime);
    await checksFindAndClick(rig);
    await checksWaitsAndCapture(rig);
    await checksASecondGame(rig);
  } finally {
    await runtime.close();
  }
}

async function checksTheRelay(rig: BridgeRig, runtime: MockRuntime): Promise<void> {
  const { payload } = rig;
  const connected = await payload('editor_status', {});
  assert.equal(
    get(connected, 'game', 'runtimeConnected'),
    true,
    'editor_status reports the runtime once the addon answers a ping',
  );
  assert.equal(get(connected, 'game', 'runtimes', 0, 'pid'), process.pid, 'the game is named by pid');
  assert.equal(get(connected, 'game', 'runtimes', 0, 'port'), runtime.port);
  assert.equal(get(connected, 'game', 'runtimes', 0, 'addonVersion'), SERVER_VERSION);
  assert.equal(get(connected, 'game', 'runtimes', 0, 'addonIsStale'), false);

  const tree = await payload('runtime_inspect', { nodePath: '/root', depth: 2 });
  assert.equal(get(tree, 'type'), 'tree');
  assert.equal(get(tree, 'addonIsStale'), undefined, "a game on this server's addon is not marked");
  assert.equal(get(tree, 'root', 'path'), '/root', 'runtime_inspect relays the addon tree');
  assert.equal(get(tree, 'id'), undefined, 'the request id is the relay business, not the answer');

  const set = await payload('runtime_invoke', {
    op: 'set',
    nodePath: '/root/Player',
    property: 'visible',
    value: true,
  });
  assert.equal(get(set, 'type'), 'property_set');
  assert.equal(get(set, 'new_value'), true, 'runtime_invoke set relays the addon property update');

  const called = await payload('runtime_invoke', {
    op: 'call',
    nodePath: '/root/Player',
    method: 'jump',
    args: [1, 2],
  });
  assert.equal(get(called, 'type'), 'method_result');
  assert.deepEqual(
    get(called, 'result', 'echoed_args'),
    [1, 2],
    'runtime_invoke call relays the method result',
  );

  const metrics = await payload('runtime_inspect', { op: 'metrics', metrics: ['fps'] });
  assert.equal(get(metrics, 'type'), 'metrics');
  assert.equal(get(metrics, 'data', 'fps'), 60, 'runtime_inspect metrics relays the addon metrics');
}

async function checksFindAndClick(rig: BridgeRig): Promise<void> {
  const { call, payload } = rig;
  const found = await payload('runtime_inspect', {
    op: 'find',
    className: 'CharacterBody2D',
    namePattern: 'Play*',
    says: 'Keep going',
    limit: 5,
  });
  assert.equal(get(found, 'nodes', 0, 'path'), '/root/Player', 'runtime_inspect find relays the paths');
  assert.deepEqual(
    get(found, 'asked'),
    { class: 'CharacterBody2D', name: 'Play*', says: 'Keep going', root: '/root', limit: 5 },
    'only the filters given are sent, under the addon names',
  );
  assert.match(
    textOf(await call('runtime_inspect', { op: 'find' })) ?? '',
    /needs at least one of className, script, namePattern, group, says/,
    'a find with nothing to find by is refused before the game is asked',
  );

  const clicked = await payload('runtime_input', { op: 'click', nodePath: '/root/Menu/Play' });
  assert.equal(get(clicked, 'landed'), true, 'runtime_input click relays the addon answer');
  assert.deepEqual(
    get(clicked, 'asked'),
    { path: '/root/Menu/Play', button: 'left', double: false },
    'click carries the path, the button and whether it is a double click',
  );
  const numbered = await payload('runtime_input', {
    op: 'click',
    nodePath: '/root/Menu/Play',
    button: 2,
  });
  assert.equal(get(numbered, 'asked', 'button'), 2, JSON.stringify(numbered));
  const byWords = await payload('runtime_input', { op: 'click', says: 'New shop', index: 1 });
  assert.deepEqual(
    get(byWords, 'asked'),
    { path: '', button: 'left', double: false, says: 'New shop', index: 1 },
    'a click by words carries them and the index, with no path to narrow the search',
  );
  assert.match(
    textOf(await call('runtime_input', { op: 'click' })) ?? '',
    /runtime_input click needs nodePath, or says with the words on the control to click/,
    'a click naming no control is refused before the game is asked',
  );
}

async function checksWaitsAndCapture(rig: BridgeRig): Promise<void> {
  const { call, payload } = rig;
  const waited = await payload('runtime_wait', {
    op: 'signal',
    nodePath: '/root/Player',
    signal: 'died',
    timeoutMs: 250,
  });
  assert.equal(get(waited, 'fired'), true, 'runtime_wait signal relays the addon answer');
  assert.deepEqual(
    get(waited, 'asked'),
    { path: '/root/Player', signal: 'died', timeout_ms: 250 },
    'the wait carries its timeout to the game',
  );
  const ordered = await payload('runtime_wait', {
    op: 'until',
    nodePath: '/root/Main',
    property: '_game:run:day',
    value: 32,
    compare: '>=',
    timeoutMs: 250,
  });
  assert.deepEqual(
    get(ordered, 'asked'),
    { path: '/root/Main', property: '_game:run:day', value: 32, compare: '>=', timeout_ms: 250 },
    'a property wait carries its comparison to the game',
  );
  const plain = await payload('runtime_wait', {
    op: 'until',
    nodePath: '/root/Main',
    property: 'day',
    value: 32,
    timeoutMs: 250,
  });
  assert.equal(
    get(plain, 'asked', 'compare'),
    undefined,
    `none is sent unless asked: ${JSON.stringify(plain)}`,
  );

  for (const args of [{}, { op: 'viewport', viewportPath: '/root' }] as const) {
    const label = `runtime_capture ${JSON.stringify(args)}`;
    const image = (contentOf(await call('runtime_capture', args)) ?? []).find(
      (chunk) => chunk.type === 'image',
    );
    assert.ok(image, `${label} answers with an image block`);
    assert.equal(image.mimeType, 'image/png');
    assert.ok(image.data, `${label} carries the image bytes`);
    assert.ok(!('text' in image), `${label} image block carries no text field, as the MCP schema requires`);
  }
}

async function checksASecondGame(rig: BridgeRig): Promise<void> {
  const { server, call, payload, projectPath, runtimeDir } = rig;
  const otherProject = join(tmpdir(), 'gdharness-other-project');
  const serverPid = server.child.pid ?? 0;
  assert.ok(serverPid > 0, 'the server child has a pid to announce under');
  const other = await startMockRuntime(runtimeDir, {
    pid: serverPid,
    projectPath: otherProject,
    name: 'other',
  });
  try {
    const both = textOf(await call('runtime_inspect', {})) ?? '';
    assert.match(both, /Several games are running: .*Pass pid to choose one/, both);
    assert.match(both, /or projectPath when the project you mean is running only one/, both);
    for (const named of [projectPath, otherProject]) {
      assert.ok(both.includes(named), `both games are named: ${both}`);
    }
    const chosen = await payload('runtime_inspect', { projectPath: otherProject });
    assert.equal(get(chosen, 'root', 'name'), 'other', 'projectPath picks the game running that project');
    const first = await payload('runtime_inspect', { projectPath });
    assert.equal(get(first, 'root', 'name'), 'fixture');
    assert.match(
      textOf(await call('runtime_inspect', { projectPath: join(tmpdir(), 'nowhere') })) ?? '',
      /No running game is from /,
      'a projectPath no game runs is refused with the games that are',
    );
  } finally {
    await other.close();
  }
}
