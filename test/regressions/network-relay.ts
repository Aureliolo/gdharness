import assert from 'node:assert/strict';
import { createSocket } from 'node:dgram';
import { once } from 'node:events';
import { mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { openRelay } from '../../src/netplay/relay.js';
import { spawnSyncHidden } from '../../src/spawn.js';
import { asArray, asNumber, get, text } from '../support/json.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { writeTree } from '../support/regression/scene-trees.js';
import { withStdioServer } from '../support/regression/stdio-server.js';
import { delay } from '../support/regression/waiting.js';
import { sweep } from '../support/sweep.js';

const HERE = '127.0.0.1';

function waitingEngine(directory: string): string {
  const source = join(directory, 'waiting.ts');
  const program = join(directory, process.platform === 'win32' ? 'godot-waiting.exe' : 'godot-waiting');
  writeFileSync(
    source,
    [
      'const args = process.argv.slice(2);',
      "if (args.includes('--version')) {",
      "  process.stdout.write('4.7.2.stable.custom_build\\n');",
      '  process.exit(0);',
      '}',
      "if (!args.includes('--')) {",
      '  process.exit(0);',
      '}',
      "process.stdout.write('env port ' + process.env['GAME_PORT'] + '\\n');",
      "setTimeout(() => process.exit(0), args.includes('quits') ? 1500 : 60_000);",
      '',
    ].join('\n'),
  );
  const built = spawnSyncHidden(process.execPath, ['build', '--compile', source, '--outfile', program], {
    encoding: 'utf8',
  });
  assert.equal(built.status, 0, `the waiting engine is compiled: ${built.stdout}${built.stderr}`);
  return program;
}

async function echoingHost(): Promise<{ port: number; close: () => void }> {
  const host = createSocket('udp4');
  host.on('message', (datagram, from) => {
    host.send(datagram, from.port, from.address);
  });
  host.bind(0, HERE);
  await once(host, 'listening');
  return {
    port: host.address().port,
    close: () => {
      host.close();
    },
  };
}

async function roundTripMs(port: number): Promise<number> {
  const client = createSocket('udp4');
  try {
    const answered = once(client, 'message', { signal: AbortSignal.timeout(5000) });
    const sent = performance.now();
    client.send('ping', port, HERE);
    await answered;
    return performance.now() - sent;
  } finally {
    client.close();
  }
}

export async function testAClientStartedWithANetworkReachesItsHostThroughTheRelay(): Promise<void> {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-network-'));
  const project = join(root, 'game');
  writeTree(project, {
    'project.godot':
      '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Net"\nrun/main_scene="res://main.tscn"\n',
    'main.tscn': '[gd_scene format=3]\n\n[node name="Main" type="Node"]\n',
  });
  const host = await echoingHost();
  try {
    await withStdioServer(
      async (call) => {
        const asked = {
          projectPath: project,
          op: 'start',
          headless: true,
          runtimeWaitMs: 0,
          network: { hostPort: host.port, delayMs: 100 },
        };
        const refused = await call('editor_run', asked, ENGINE_CALL_TIMEOUT_MS);
        assert.match(refused, /write \{relayPort\} in args or env/);

        const started: unknown = JSON.parse(
          await call(
            'editor_run',
            { ...asked, args: ['--port={relayPort}'], env: { GAME_PORT: '{relayPort}' } },
            ENGINE_CALL_TIMEOUT_MS,
          ),
        );
        const port = asNumber(get(started, 'network', 'relayPort'));
        assert.ok(asArray(get(started, 'arguments')).map(text).includes(`--port=${port}`));
        const took = await roundTripMs(port);
        assert.ok(took >= 199, `100ms each way, and the answer took ${took}ms`);

        const printed = await call('editor_output', {});
        assert.ok(printed.includes(`env port ${port}`), `env names it too: ${printed}`);

        const read: unknown = JSON.parse(await call('editor_run', { op: 'stop' }, ENGINE_CALL_TIMEOUT_MS));
        const one = { passed: 1, held: 0, dropped: 0 };
        assert.deepEqual(
          [
            get(read, 'network', 'toHost'),
            get(read, 'network', 'toClient'),
            get(read, 'network', 'listening'),
          ],
          [one, one, false],
          JSON.stringify(read),
        );

        await call('editor_run', { ...asked, args: ['--port={relayPort}', 'quits'] }, ENGINE_CALL_TIMEOUT_MS);
        let listening: unknown = true;
        for (let waited = 0; waited < 20_000 && listening !== false; waited += 250) {
          await delay(250);
          listening = get(JSON.parse(await call('editor_output', {})), 'network', 'listening');
        }
        assert.equal(listening, false, 'the relay goes when the game quits by itself');
      },
      { GODOT_PATH: waitingEngine(root), GDHARNESS_RUNTIME_DIR: join(root, 'runtime') },
    );
  } finally {
    host.close();
    sweep(root);
  }
}

export async function testALossDropsADatagramAndIsCounted(): Promise<void> {
  const host = await echoingHost();
  const relay = await openRelay({ hostPort: host.port, protocol: 'udp', delayMs: 0, loss: 1 });
  try {
    const client = createSocket('udp4');
    client.send('ping', relay.port, HERE);
    await delay(200);
    client.close();
    assert.deepEqual(
      [relay.toHost, relay.toClient],
      [
        { passed: 0, held: 0, dropped: 1 },
        { passed: 0, held: 0, dropped: 0 },
      ],
    );
  } finally {
    relay.close();
    host.close();
  }
}

export async function testALossOverTcpHoldsTheStreamBackInOrder(): Promise<void> {
  let heard = '';
  const host = createServer((socket) => {
    socket.on('data', (chunk) => {
      heard += String(chunk);
    });
    socket.on('error', () => undefined);
  });
  host.listen(0, HERE);
  await once(host, 'listening');
  const address = host.address();
  assert.ok(typeof address === 'object' && address !== null);
  const relay = await openRelay({
    hostPort: address.port,
    protocol: 'tcp',
    delayMs: 0,
    loss: 1,
  });
  const client = connect(relay.port, HERE);
  try {
    await once(client, 'connect');
    client.write('first ');
    await delay(100);
    client.write('second');
    assert.equal(heard, '', 'a resend takes 200ms');
    await delay(500);
    assert.deepEqual([heard, relay.toHost], ['first second', { passed: 2, held: 0, dropped: 0, resent: 2 }]);
  } finally {
    client.destroy();
    relay.close();
    host.close();
  }
}
