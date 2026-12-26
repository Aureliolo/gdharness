import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { GodotLSPClient } from '../../src/lsp_client.js';
import { get } from '../support/json.js';
import type { JsonRpcMessage } from '../support/json-rpc.js';
import { withFakeLanguageServer } from '../support/regression/fake-language-server.js';
import { cameTrue } from '../support/regression/stand-in-engines.js';
import { delay } from '../support/regression/waiting.js';
import { reservePort, ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

export async function testDiagnosticsSurviveTheEditorRestarting(): Promise<void> {
  await withFakeLanguageServer(
    (uri) => uri,
    async (port) => {
      const script = join(tmpdir(), 'gdharness-lsp-restart', 'player.gd');
      const client = new GodotLSPClient(port, '127.0.0.1');

      const first = await client.getDiagnostics(script, 'extends Node\n');
      assert.equal(first.length, 1, 'the first ask opens the document and is published to');

      await client.disconnect();

      const afterwards = await client.getDiagnostics(script, 'extends Node\n');
      assert.equal(afterwards.length, 1, 'and so is the ask after the connection was replaced');
      await client.disconnect();
    },
  );
}

export async function testACancelledFolderStopsAsking(): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-diagnose-cancelled-'));
  try {
    writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
    mkdirSync(join(project, 'slow'));
    for (let at = 0; at < 5; at += 1) {
      writeFileSync(join(project, 'slow', `s${String(at)}.gd`), 'extends Node\n');
    }
    const seen: JsonRpcMessage[] = [];
    const opened = (): number => seen.filter((message) => message.method === 'textDocument/didOpen').length;
    await withFakeLanguageServer(
      () => null,
      async (lspPort) => {
        const server = new ServerProcess({
          env: {
            GDHARNESS_BRIDGE_PORT: String(await reservePort()),
            GDHARNESS_LSP_PORT: String(lspPort),
            GODOT_PATH: join(tmpdir(), 'gdharness-no-such-godot'),
          },
        });
        try {
          await server.initialize('regression-test');
          const id = server.nextRequestId;
          void server
            .request(
              'tools/call',
              { name: 'script_diagnostics', arguments: { projectPath: project, scriptPath: 'slow' } },
              60_000,
            )
            .catch(() => {
              // A cancelled request is not answered.
            });
          assert.ok(
            await cameTrue(() => opened() >= 1, 10_000),
            'the call should ask about the first script',
          );
          server.notify('notifications/cancelled', { requestId: id, reason: 'the caller stopped waiting' });
          await delay(12_000);
          assert.equal(opened(), 1, `the call should stop asking once cancelled: ${String(opened())} opened`);
        } finally {
          await server.stop();
        }
      },
      seen,
    );
  } finally {
    sweep(project);
  }
}

export async function testDiagnosticsLeaveNoDocumentOpen(): Promise<void> {
  const seen: JsonRpcMessage[] = [];
  await withFakeLanguageServer(
    (uri) => uri,
    async (port) => {
      const script = join(tmpdir(), 'gdharness-lsp-close', 'set_test.gd');
      const client = new GodotLSPClient(port, '127.0.0.1');

      await client.getDiagnostics(script, 'extends Node\n');
      await client.getDiagnostics(script, 'extends Node\n');
      await client.disconnect();
    },
    seen,
  );

  const documentMethods = seen
    .map((message) => message.method)
    .filter((method) => typeof method === 'string' && method.startsWith('textDocument/'));

  assert.deepEqual(
    documentMethods,
    ['textDocument/didOpen', 'textDocument/didClose', 'textDocument/didOpen', 'textDocument/didClose'],
    'each ask opens the document and gives it back, so the server owns none between asks',
  );

  const opened = seen.find((message) => message.method === 'textDocument/didOpen');
  const closed = seen.find((message) => message.method === 'textDocument/didClose');
  assert.equal(
    get(closed?.params, 'textDocument', 'uri'),
    get(opened?.params, 'textDocument', 'uri'),
    'the close names the document that was opened',
  );
}

export async function testDiagnosticsSurviveUriReEncoding(): Promise<void> {
  const reEncodeFirstLetter = (uri: string): string => {
    const at = uri.lastIndexOf('/') + 1;
    const code = uri.charCodeAt(at).toString(16).toUpperCase();
    return `${uri.slice(0, at)}%${code}${uri.slice(at + 1)}`;
  };

  await withFakeLanguageServer(reEncodeFirstLetter, async (port) => {
    const client = new GodotLSPClient(port, '127.0.0.1');
    const diagnostics = await client.getDiagnostics(
      join(tmpdir(), 'gdharness-lsp-regression', 'player.gd'),
      'extends Node\n',
    );

    assert.equal(
      diagnostics.length,
      1,
      'diagnostics published under a differently encoded but identical URI should still reach the caller',
    );
    await client.disconnect();
  });
}

export async function testDiagnosticsSurviveAnotherSpellingOfTheSamePath(): Promise<void> {
  if (process.platform !== 'win32') {
    console.log('path spelling diagnostics regression skipped (one spelling off Windows)');
    return;
  }

  const root = mkdtempSync(join(tmpdir(), 'gdharness-spelling-'));
  try {
    const scriptPath = join(root, 'player.gd');
    writeFileSync(scriptPath, 'extends Node\n');

    await withFakeLanguageServer(
      () => pathToFileURL(join(root, 'player.gd').toUpperCase()).href,
      async (port) => {
        const client = new GodotLSPClient(port, '127.0.0.1');
        const diagnostics = await client.getDiagnostics(scriptPath, 'extends Node\n');
        assert.equal(
          diagnostics.length,
          1,
          'diagnostics published under another spelling of the same path should still arrive',
        );
        await client.disconnect();
      },
    );
  } finally {
    sweep(root);
  }
}

export async function testDiagnosticsTimeoutIsNotAnEmptyResult(): Promise<void> {
  await withFakeLanguageServer(
    () => null,
    async (port) => {
      const client = new GodotLSPClient(port, '127.0.0.1');
      await assert.rejects(
        () =>
          client.getDiagnostics(join(tmpdir(), 'gdharness-lsp-regression', 'silent.gd'), 'extends Node\n'),
        /published no diagnostics/,
        'a diagnostics wait that times out should fail rather than report an empty result',
      );
      await client.disconnect();
    },
  );
}

export async function testTwoAsksAboutOneFileAreBothAnswered(): Promise<void> {
  const seen: JsonRpcMessage[] = [];
  await withFakeLanguageServer(
    (uri) => uri,
    async (port) => {
      const client = new GodotLSPClient(port, '127.0.0.1');
      const script = join(tmpdir(), 'gdharness-lsp-twice', 'twice.gd');
      const both = Promise.allSettled([
        client.getDiagnostics(script, 'extends Node\n'),
        client.getDiagnostics(script, 'extends Node\n'),
      ]);
      const settled = await Promise.race([both, delay(8000).then(() => 'still waiting' as const)]);
      await client.disconnect();
      if (settled === 'still waiting') {
        assert.fail('both asks are answered, and one was still waiting');
      }
      assert.deepEqual(
        settled.map((ask) => (ask.status === 'fulfilled' ? ask.value.length : String(ask.reason))),
        [1, 1],
        'both asks are answered, each with the diagnostics published for it',
      );
    },
    seen,
  );
  assert.deepEqual(
    seen.map((message) => message.method).filter((method) => String(method).startsWith('textDocument/')),
    ['textDocument/didOpen', 'textDocument/didClose', 'textDocument/didOpen', 'textDocument/didClose'],
    'one after the other, each opening the file and giving it back',
  );
}
