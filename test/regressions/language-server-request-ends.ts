import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import type { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { GodotDAPClient } from '../../src/dap-client.js';
import { errorMessage } from '../../src/errors.js';
import { GodotLSPClient } from '../../src/lsp_client.js';
import { LSPTimeout, normalizeLSPError } from '../../src/lsp-errors.js';
import { runHidden } from '../../src/spawn.js';
import { get } from '../support/json.js';
import { isRecord } from '../support/json-rpc.js';
import {
  askedBy,
  askedOf,
  breakTheWrites,
  endedWith,
  heardOnStderr,
  languageServerPeer,
  recordingPeer,
} from '../support/regression/client-requests.js';
import {
  type LanguageServerEnd,
  withALanguageServerThatEnds,
} from '../support/regression/ending-language-server.js';
import { frameJsonRpc, withFramedPeer } from '../support/regression/fake-language-server.js';
import { cameTrue } from '../support/regression/stand-in-engines.js';
import { delay } from '../support/regression/waiting.js';

export async function testEveryEndOfALanguageServerRequestIsSaid(): Promise<void> {
  await heardOnStderr(async (stderr) => {
    const publishing = { onOpen: 'publish' as 'publish' | 'close' | 'late' };
    let holding = false;
    const peer = languageServerPeer(publishing, () => holding);
    await withFramedPeer(
      peer.onMessage,
      async (port) => {
        const idle = new GodotLSPClient(port, '127.0.0.1');
        Reflect.set(idle, 'ensureConnected', () => Promise.resolve());
        await assert.rejects(askedBy(idle, 'ok', 1000), /Not connected to Godot LSP/);
        assert.equal(peer.sockets.length, 0, 'a request before any connection dials nothing');

        const client = new GodotLSPClient(port, '127.0.0.1');
        assert.deepEqual(get(await askedBy(client, 'ok', 5000), 'answered'), 'ok');
        await assert.rejects(
          askedBy(client, 'notFound', 5000),
          /^Error: LSP error \(-32601\): Method not found$/,
        );
        await assert.rejects(
          askedBy(client, 'bare', 5000),
          /^Error: LSP error \(unknown\): Unknown LSP error$/,
        );

        await assert.rejects(
          askedBy(client, 'hold', 200),
          (error: unknown) => error instanceof LSPTimeout && error.method === 'hold' && error.seconds === 0.2,
        );
        const gone = askedOf(peer, 'hold');
        gone.socket.write(frameJsonRpc({ jsonrpc: '2.0', id: gone.message['id'], result: 1 }));
        const goneLine = `Discarding an answer to request ${String(gone.message['id'])}, which nothing waits for`;
        assert.equal(
          await cameTrue(() => stderr.some((line) => line.includes(goneLine))),
          true,
          'a late answer is said once',
        );
        assert.equal(
          get(await askedBy(client, 'ok', 5000), 'answered'),
          'ok',
          'the next request is answered',
        );

        let settled = false;
        const waiting = askedBy(client, 'wait', 10_000).finally(() => {
          settled = true;
        });
        assert.equal(
          await cameTrue(() => peer.heard.some((one) => one.message['method'] === 'wait')),
          true,
          'the peer hears the request',
        );
        const held = askedOf(peer, 'wait');
        held.socket.write(frameJsonRpc({ jsonrpc: '2.0', id: 9999, result: 1 }));
        assert.equal(
          await cameTrue(() => stderr.some((line) => line.includes('request 9999,'))),
          true,
          'a stray answer is said',
        );
        assert.equal(settled, false, 'and settles nothing');
        const before = stderr.length;
        held.socket.write(
          frameJsonRpc({ jsonrpc: '2.0', id: held.message['id'], method: 'workspace/applyEdit', params: {} }),
        );
        await delay(100);
        assert.equal(settled, false, "the server's own request carrying this id settles nothing");
        assert.equal(stderr.length, before, 'and is not said');
        held.socket.write(
          frameJsonRpc({
            jsonrpc: '2.0',
            method: 'textDocument/publishDiagnostics',
            params: { uri: 'file:///nobody-asked.gd', diagnostics: [] },
          }),
        );
        await delay(100);
        assert.equal(settled, false, 'a list nobody asked for settles nothing');
        assert.equal(stderr.length, before, 'and is not said');
        held.socket.write(frameJsonRpc({ jsonrpc: '2.0', id: held.message['id'], result: { own: true } }));
        assert.deepEqual(await waiting, { own: true }, 'its own answer settles it');

        const mend = breakTheWrites(client);
        await assert.rejects(askedBy(client, 'ok', 5000), /^Error: Failed to send LSP request ok: EPIPE$/);
        mend();
        const connectionsBefore = peer.sockets.length;
        assert.equal(get(await askedBy(client, 'ok', 5000), 'answered'), 'ok');
        assert.equal(peer.sockets.length, connectionsBefore, 'on the same connection');

        const closedOn = await endedWith(askedBy(client, 'close', 5000));
        assert.equal(errorMessage(closedOn), 'Godot LSP socket closed');
        assert.match(normalizeLSPError(closedOn, port), /^Godot LSP is unavailable on port/);
        await assert.rejects(askedBy(client, 'reset', 5000), /^Error: Godot LSP connection error: /);

        const script = join(tmpdir(), 'gdharness-lsp-ends', 'ends.gd');
        const remembered: unknown = Reflect.get(client, 'documentVersions');
        assert.ok(remembered instanceof Map, 'the client remembers its open documents in a map');
        const versions: Map<unknown, unknown> = remembered;
        versions.set(pathToFileURL(resolve(script)).href, 1);
        await assert.rejects(
          askedBy(client, 'oversize', 5000),
          /^Error: Godot LSP stream exceeded the 33554432 byte ceiling.* The connection was dropped\.$/,
        );
        assert.equal(versions.size, 0, 'a dropped connection leaves no document remembered as open');
        assert.equal((await client.getDiagnostics(script, 'extends Node\n')).length, 1);
        assert.equal(
          askedOf(peer, 'textDocument/didOpen').message['method'],
          'textDocument/didOpen',
          'the first ask on a new connection opens the document',
        );

        publishing.onOpen = 'close';
        await assert.rejects(
          client.getDiagnostics(script, 'extends Node\n'),
          /^Error: Godot LSP socket closed$/,
        );
        publishing.onOpen = 'publish';

        const heldCount = (name: string): number =>
          peer.heard.filter((one) => one.message['method'] === name).length;
        await client.connect();
        const disconnectedWith = endedWith(askedBy(client, 'hold', 5000));
        await cameTrue(() => heldCount('hold') === 2);
        await client.disconnect();
        assert.equal(errorMessage(await disconnectedWith), 'Godot LSP socket closed');

        holding = true;
        const dialled = peer.sockets.length;
        const kept = endedWith(askedBy(client, 'hold-open', 5000));
        await cameTrue(() => peer.sockets.length > dialled);
        await delay(100);
        await client.disconnect();
        assert.equal(errorMessage(await kept), 'Disconnected from Godot LSP');
        holding = false;
      },
      peer.onConnect,
    );
  });
}

export async function testARequestBelongsToTheConnectionItWentOutOn(): Promise<void> {
  const script = join(tmpdir(), 'gdharness-lsp-belongs', 'belongs.gd');
  const afterTheFirstClose = new Map<Socket, ReturnType<typeof setTimeout>>();
  const later = languageServerPeer({ onOpen: 'publish' });
  await withFramedPeer(
    (message, socket) => {
      if (message['method'] === 'initialize' && later.sockets.indexOf(socket) > 0) {
        afterTheFirstClose.set(
          socket,
          setTimeout(() => {
            socket.write(
              frameJsonRpc({
                jsonrpc: '2.0',
                id: message['id'],
                result: { capabilities: {}, answeredOn: 2 },
              }),
            );
          }, 400),
        );
        return;
      }
      later.onMessage(message, socket);
    },
    async (port) => {
      const client = new GodotLSPClient(port, '127.0.0.1');
      await client.connect();
      const closing = client.disconnect();
      const result = await client.initialize(tmpdir());
      assert.equal(get(result, 'answeredOn'), 2, 'the second connection answers its own request');
      await closing;
      assert.equal((await client.getDiagnostics(script, 'extends Node\n')).length, 1);
      assert.equal(
        askedOf(later, 'textDocument/didOpen').connection,
        1,
        'and the next ask goes out on it too',
      );
      await client.disconnect();
    },
    later.onConnect,
  );

  const publishing = { onOpen: 'late' as const };
  const slow = languageServerPeer(publishing, (connection) => connection === 0);
  await withFramedPeer(
    slow.onMessage,
    async (port) => {
      const client = new GodotLSPClient(port, '127.0.0.1');
      await client.connect();
      const closing = client.disconnect();
      const published = await client.getDiagnostics(script, 'extends Node\n');
      assert.equal(
        published.length,
        1,
        'a diagnostics ask on the second connection outlives the first one closing',
      );
      await closing;
      await client.disconnect();
    },
    slow.onConnect,
  );

  let connections = 0;
  const adapter = recordingPeer((one) => {
    const { message, socket } = one;
    if (one.connection === 0) {
      socket.write(Buffer.from('Content-Length: 999999999\r\n\r\n', 'ascii'));
      return;
    }
    socket.write(
      frameJsonRpc({
        seq: 1,
        type: 'response',
        request_seq: message['seq'],
        command: message['command'],
        success: true,
        body: { answeredOn: one.connection + 1 },
      }),
    );
  });
  await withFramedPeer(
    adapter.onMessage,
    async (port) => {
      const client = new GodotDAPClient(port, '127.0.0.1');
      await assert.rejects(client.initialize(), /exceeded the 33554432 byte ceiling/);
      const second = await client.initialize();
      assert.equal(
        get(second, 'answeredOn'),
        2,
        'a call straight after the dropped stream is answered on a new connection',
      );
      await delay(300);
      assert.equal(client.isConnected(), true, 'the first connection closing late leaves the second held');
      connections = adapter.sockets.length;
      await client.abandon();
    },
    adapter.onConnect,
  );
  assert.equal(connections, 2, 'the third call used the second connection');
  for (const timer of afterTheFirstClose.values()) {
    clearTimeout(timer);
  }
}

export async function testALanguageServerConnectNobodyAnswersIsGivenUp(): Promise<void> {
  const client = new GodotLSPClient(6005, '192.0.2.1');
  const started = Date.now();
  const said = await client.connect().then(
    () => 'connected',
    (error: unknown) => errorMessage(error),
  );
  const took = Date.now() - started;
  await client.disconnect();
  assert.ok(took < 5000, `given up in ${took} ms: ${said}`);
  if (took >= 2900) {
    assert.match(said, /: nothing answered the connection in 3s$/);
  }
}

function probeRunFailure(error: unknown, bareStartMs: number): string {
  const run = isRecord(error) ? error : {};
  const fields = ['code', 'signal', 'killed'].map((name) => `${name} ${String(run[name])}`);
  const steps = (typeof run['stderr'] === 'string' ? run['stderr'] : '')
    .split('\n')
    .filter((line) => /^\d+ ms (started|loaded|connected|disconnected)$/.test(line.trim()));
  const last = steps.at(-1) ?? 'none, not even started';
  const slow = bareStartMs >= 15_000 ? ' Node itself started slowly on this runner.' : '';
  return [
    fields.join(', '),
    `last step reached: ${last}`,
    `bare Node start (node -e 0): ${bareStartMs} ms.${slow}`,
    `stdout: ${JSON.stringify(run['stdout'])}`,
    `stderr: ${JSON.stringify(run['stderr'])}`,
  ].join('\n');
}

export async function testALanguageServerRequestLetGoEndsAsItsServerDoes(): Promise<void> {
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-lsp-let-go-'));
  try {
    const probe = join(scratch, 'let-go.mjs');
    const reached = (step: string): string =>
      `process.stderr.write(\`\${Math.round(performance.now())} ms ${step}\\n\`);`;
    writeFileSync(
      probe,
      [
        reached('started'),
        `const { GodotLSPClient } = await import(${JSON.stringify(pathToFileURL(resolve('build', 'lsp_client.js')).href)});`,
        reached('loaded'),
        `const client = new GodotLSPClient(Number(process.argv[2]), '127.0.0.1');`,
        'await client.connect();',
        reached('connected'),
        `const asked = client.sendRequest('ask', {}, 5000).then(`,
        `  (answer) => 'answered: ' + JSON.stringify(answer),`,
        `  (error) => 'ended: ' + error.message,`,
        ');',
        'await new Promise((written) => setTimeout(written, 50));',
        'await client.disconnect();',
        reached('disconnected'),
        'console.log(await asked);',
        'setTimeout(() => {',
        `  process.stderr.write(Math.round(performance.now()) + ' ms still running, held by ' + JSON.stringify(process.getActiveResourcesInfo()) + '\\n');`,
        '}, 2000).unref();',
      ].join('\n'),
    );
    const bareStarted = Date.now();
    await runHidden('node', ['-e', '0'], { timeout: 30_000 });
    const bareStartMs = Date.now() - bareStarted;
    const ends: [LanguageServerEnd, string][] = [
      ['closes', 'ended: Godot LSP socket closed'],
      ['answers', 'answered: {"answered":"as it closed"}'],
      ['stays silent', 'ended: Disconnected from Godot LSP'],
    ];
    for (const [end, expected] of ends) {
      for (const [runtime, program] of [
        ['Bun', process.execPath],
        ['Node', 'node'],
      ] as const) {
        await withALanguageServerThatEnds(end, async (port) => {
          const run = `${runtime}, with a server that ${end} on port ${port}`;
          const { stdout, stderr } = await runHidden(program, [probe, String(port)], {
            timeout: 30_000,
          }).catch((error: unknown) =>
            assert.fail(`${run}, the probe failed:\n${probeRunFailure(error, bareStartMs)}`),
          );
          assert.equal(stdout.trim(), expected, `${run}. The probe's stderr:\n${stderr}`);
        });
      }
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
