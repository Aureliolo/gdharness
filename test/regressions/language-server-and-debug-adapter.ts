import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import type { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { GodotDAPClient, handleDAPTool } from '../../src/dap_client.js';
import { GodotLSPClient, handleLSPTool, LSPTimeout } from '../../src/lsp_client.js';
import { asArray, get, text } from '../support/json.js';
import type { JsonRpcMessage } from '../support/json-rpc.js';
import { isRecord, parseTextContent, textOf } from '../support/json-rpc.js';
import {
  type FramedPeerHandler,
  frameJsonRpc,
  withFakeLanguageServer,
  withFramedPeer,
} from '../support/regression/fake-language-server.js';
import { cameTrue } from '../support/regression/stand-in-engines.js';
import { delay } from '../support/regression/waiting.js';
import { reservePort, ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

/**
 * An editor that restarts is a language server with no record of what this client opened. Godot
 * publishes diagnostics only on didOpen or didChange, so the client must forget its opened documents
 * when the connection ends, or the next ask sends a didChange the new server ignores and times out.
 */
export async function testDiagnosticsSurviveTheEditorRestarting(): Promise<void> {
  await withFakeLanguageServer(
    (uri) => uri,
    async (port) => {
      const script = join(tmpdir(), 'gdharness-lsp-restart', 'player.gd');
      const client = new GodotLSPClient(port, '127.0.0.1');

      const first = await client.getDiagnostics(script, 'extends Node\n');
      assert.equal(first.length, 1, 'the first ask opens the document and is published to');

      // The socket ends, and the next call connects again to something with no memory of the document.
      await client.disconnect();

      const afterwards = await client.getDiagnostics(script, 'extends Node\n');
      assert.equal(afterwards.length, 1, 'and so is the ask after the connection was replaced');
      await client.disconnect();
    },
  );
}

/** A references request has its own, longer time: Godot walks every script for the name, which outran the ten seconds other requests get. */
export async function testAReferencesRequestIsGivenItsOwnTime(): Promise<void> {
  await withFakeLanguageServer(
    (uri) => uri,
    async (port) => {
      const script = join(tmpdir(), 'gdharness-lsp-references', 'houses.gd');
      const client = new GodotLSPClient(port, '127.0.0.1', {
        requestMs: 200,
        referencesMs: 1500,
        initializeMs: 1500,
        listenMs: 0,
      });
      const outcome = async (asked: Promise<unknown>): Promise<{ error: unknown; ms: number }> => {
        const started = performance.now();
        const error = await asked.then(
          () => null,
          (error_: unknown) => error_,
        );
        return { error, ms: performance.now() - started };
      };
      try {
        const definitions = await outcome(client.getDefinitions(script, 'extends Node\n', 0, 0));
        assert.ok(definitions.error instanceof LSPTimeout, String(definitions.error));
        assert.equal(definitions.error.method, 'textDocument/definition');
        assert.equal(definitions.error.seconds, 0.2);
        const references = await outcome(client.getReferences(script, 'extends Node\n', 0, 0));
        assert.ok(references.error instanceof LSPTimeout, String(references.error));
        assert.equal(references.error.method, 'textDocument/references');
        assert.equal(references.error.seconds, 1.5, 'the references request ran to its own limit');
        assert.ok(references.ms >= 1400, `and was waited on that long: ${String(references.ms)}ms`);
      } finally {
        await client.disconnect();
      }
    },
  );
}

/**
 * A script_diagnostics call over a folder stops asking once it is cancelled, rather than asking the
 * language server about every script still to go. The stand-in never publishes, so each script
 * waits out its five seconds.
 */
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

function lspPayload(answer: { content: { text?: string }[] }): unknown {
  return JSON.parse(answer.content[0]?.text ?? '{}') as unknown;
}

/**
 * A language server the connected editor names is waited for while it starts, since the bridge is up
 * a few seconds before the server listens. Without a named port the refusal is immediate.
 */
export async function testALanguageServerStillStartingIsWaitedFor(): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-lsp-starting-'));
  try {
    writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
    writeFileSync(join(project, 'player.gd'), 'extends Node\n');
    const ask = { projectPath: project, scriptPath: 'player.gd' };
    const port = await reservePort();
    const timeouts = (listenMs: number) => ({
      requestMs: 3000,
      referencesMs: 3000,
      initializeMs: 3000,
      listenMs,
    });

    const unnamed = new GodotLSPClient(port, '127.0.0.1', timeouts(20_000), () => false);
    const refused = lspPayload(await handleLSPTool(unnamed, 'lsp_get_diagnostics', ask));
    assert.match(text(get(refused, 'error')), /^Godot LSP is unavailable on port/, JSON.stringify(refused));
    await unnamed.disconnect();

    const never = new GodotLSPClient(port, '127.0.0.1', timeouts(1000), () => true);
    const starting = lspPayload(await handleLSPTool(never, 'lsp_get_diagnostics', ask));
    assert.match(
      text(get(starting, 'error')),
      new RegExp(
        `^The editor on the bridge says its language server is on port ${port}, and nothing accepted a connection there in 1s\\. An editor starts it a few seconds after it reaches the bridge`,
      ),
      JSON.stringify(starting),
    );
    assert.equal(get(starting, 'stillReading'), true, 'and is not sent to the settings or the port');
    await never.disconnect();

    const late = new GodotLSPClient(port, '127.0.0.1', timeouts(20_000), () => true);
    const asked = handleLSPTool(late, 'lsp_get_diagnostics', ask);
    await delay(1500);
    const answered = await withFakeLanguageServer(
      (uri) => uri,
      async () => lspPayload(await asked),
      undefined,
      undefined,
      undefined,
      0,
      port,
    );
    assert.equal(get(answered, 'error'), undefined, JSON.stringify(answered));
    assert.equal(asArray(get(answered, 'diagnostics')).length, 1, JSON.stringify(answered));
    await late.disconnect();
  } finally {
    sweep(project);
  }
}

/**
 * Initialize has a time of its own: Godot reads every script before answering the first one after
 * its editor starts. One that still runs past it is said to be the server reading, not a port to check.
 */
export async function testTheFirstInitializeIsGivenItsOwnTime(): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-lsp-initialize-'));
  try {
    writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
    writeFileSync(join(project, 'player.gd'), 'extends Node\n');
    const ask = { projectPath: project, scriptPath: 'player.gd' };
    await withFakeLanguageServer(
      (uri) => uri,
      async (port) => {
        const patient = new GodotLSPClient(port, '127.0.0.1', {
          requestMs: 200,
          referencesMs: 200,
          initializeMs: 3000,
          listenMs: 0,
        });
        try {
          const answered = lspPayload(await handleLSPTool(patient, 'lsp_get_diagnostics', ask));
          assert.equal(get(answered, 'error'), undefined, JSON.stringify(answered));
          assert.equal(asArray(get(answered, 'diagnostics')).length, 1, JSON.stringify(answered));
        } finally {
          await patient.disconnect();
        }

        const hurried = new GodotLSPClient(port, '127.0.0.1', {
          requestMs: 3000,
          referencesMs: 3000,
          initializeMs: 200,
          listenMs: 0,
        });
        try {
          const refused = lspPayload(await handleLSPTool(hurried, 'lsp_get_diagnostics', ask));
          assert.equal(
            get(refused, 'error'),
            `The language server on port ${port} took the connection and did not answer initialize within 0.2s. Godot reads every script in the project before it answers the first initialize after its editor starts, and goes on reading after this call stops waiting, so call again once the editor has settled.`,
            JSON.stringify(refused),
          );
          assert.equal(get(refused, 'stillReading'), true, JSON.stringify(refused));
        } finally {
          await hurried.disconnect();
        }

        // A server answering on the right port is not sent to check the port, and the env variable moves the time.
        const server = new ServerProcess({
          env: {
            GDHARNESS_BRIDGE_PORT: String(await reservePort()),
            GDHARNESS_LSP_PORT: String(port),
            GDHARNESS_LSP_INITIALIZE_TIMEOUT_MS: '200',
            GODOT_PATH: join(tmpdir(), 'gdharness-no-such-godot'),
          },
        });
        try {
          await server.initialize('regression-test');
          const said =
            textOf(await server.request('tools/call', { name: 'script_diagnostics', arguments: ask })) ?? '';
          assert.equal(
            said,
            `Diagnostics unavailable: The language server on port ${port} took the connection and did not answer initialize within 0.2s. Godot reads every script in the project before it answers the first initialize after its editor starts, and goes on reading after this call stops waiting, so call again once the editor has settled.`,
          );
        } finally {
          await server.stop();
        }
      },
      undefined,
      undefined,
      undefined,
      600,
    );
  } finally {
    sweep(project);
  }
}

/**
 * The language server's answers count lines and columns from one, as the editor and the engine's
 * errors do, and name kinds and severities in words. The protocol counts from zero.
 */
export async function testLanguageServerAnswersCountFromOne(): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-lsp-from-one-'));
  try {
    writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
    // The thirteen lines the captured symbols describe, so a symbol's last line is held to the file.
    writeFileSync(
      join(project, 'probe.gd'),
      [
        'class_name Probe',
        'extends Node',
        '',
        'signal told(amount)',
        'var count: int = 0',
        '',
        '',
        'func _ready() -> void:',
        '\tpass',
        '',
        'class Inner:',
        '\tfunc deep() -> void:',
        '\t\tprint(1)',
        '',
      ].join('\n'),
    );
    const undeclared = 'Identifier "no_such_name" not declared in the current scope.';
    const unused = '(UNUSED_VARIABLE): The local variable "unused" is declared but never used in the block.';
    const unusedBare = 'The local variable "unused" is declared but never used in the block.';
    const seen: JsonRpcMessage[] = [];
    await withFakeLanguageServer(
      (uri) => uri,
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
          const call = async (name: string, args: Record<string, unknown>): Promise<JsonRpcMessage> =>
            await server.request('tools/call', {
              name,
              arguments: { projectPath: project, scriptPath: 'probe.gd', ...args },
            });

          const diagnosed = parseTextContent(await call('script_diagnostics', {}));
          assert.deepEqual(
            {
              errors: get(diagnosed, 'errors'),
              warnings: get(diagnosed, 'warnings'),
              diagnostics: get(diagnosed, 'diagnostics'),
            },
            {
              errors: 2,
              warnings: 2,
              diagnostics: [
                { line: 6, column: 9, endLine: 6, endColumn: 21, severity: 'error', message: undeclared },
                { line: 5, column: 2, endLine: 5, endColumn: 17, severity: 'warning', message: unused },
                { line: 5, column: 2, endLine: 5, endColumn: 17, severity: 'warning', message: unused },
                { line: 6, column: 9, endLine: 6, endColumn: 21, severity: 'error', message: undeclared },
              ],
            },
            JSON.stringify(diagnosed),
          );

          assert.deepEqual(get(parseTextContent(await call('script_info', { op: 'symbols' })), 'symbols'), [
            {
              name: 'Probe',
              kind: 'class',
              detail: 'class Probe',
              line: 1,
              column: 12,
              lastLine: 13,
              children: [
                {
                  name: 'told',
                  kind: 'event',
                  detail: 'signal told(amount)',
                  line: 4,
                  column: 8,
                  lastLine: 4,
                },
                {
                  name: 'count',
                  kind: 'variable',
                  detail: 'var count: int = 0',
                  line: 5,
                  column: 5,
                  lastLine: 5,
                },
                {
                  name: 'Inner',
                  kind: 'class',
                  detail: 'class Inner',
                  line: 11,
                  column: 7,
                  lastLine: 13,
                  children: [
                    {
                      name: 'deep',
                      kind: 'method',
                      detail: 'func deep() -> void',
                      line: 12,
                      column: 7,
                      lastLine: 13,
                    },
                  ],
                },
              ],
            },
          ]);

          const hover = parseTextContent(await call('script_info', { op: 'hover', line: 5, character: 5 }));
          assert.deepEqual(
            get(hover, 'hover'),
            {
              contents: { kind: 'markdown', value: '\tvar count: int = 0' },
              line: 5,
              column: 5,
              endLine: 5,
              endColumn: 5,
            },
            JSON.stringify(hover),
          );
          const completed = parseTextContent(
            await call('script_info', { op: 'completion', line: 5, character: 5 }),
          );
          assert.deepEqual(
            get(completed, 'completions'),
            [{ insertText: 'count', kind: 'property', label: 'count' }],
            JSON.stringify(completed),
          );
          assert.deepEqual(
            seen
              .filter(
                (message) =>
                  message.method === 'textDocument/hover' || message.method === 'textDocument/completion',
              )
              .map((message) => get(message.params, 'position')),
            [
              { line: 4, character: 4 },
              { line: 4, character: 4 },
            ],
            'and the position asked about is sent on as the protocol counts it',
          );

          const zero = textOf(await call('script_info', { op: 'hover', line: 0, character: 5 })) ?? '';
          assert.match(zero, /^script_info takes line of 1 or more, not 0\./, zero);
        } finally {
          await server.stop();
        }
      },
      seen,
      [
        { message: undeclared, line: 5, character: 8, endCharacter: 20, severity: 1 },
        { message: unused, line: 4, character: 1, endCharacter: 16, severity: 2 },
        {
          message: unusedBare,
          code: 'UNUSED_VARIABLE',
          line: 4,
          character: 1,
          endCharacter: 16,
          severity: 2,
        },
        { message: undeclared, code: 0, line: 5, character: 8, endCharacter: 20, severity: 1 },
      ],
    );
  } finally {
    sweep(project);
  }
}

/**
 * A symbol's lastLine is the last line its range covers. A protocol range's end is exclusive, so one
 * ending at the start of a line ends on the line before it.
 */
export async function testASymbolEndingAtALinesStartEndsOnTheLineBefore(): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-lsp-last-line-'));
  try {
    writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
    writeFileSync(
      join(project, 'two.gd'),
      [
        'extends Node',
        '',
        '',
        'func first() -> void:',
        '\tpass',
        '',
        '',
        'func second() -> void:',
        '\tpass',
        '',
      ].join('\n'),
    );
    const method = (name: string, start: number, end: { line: number; character: number }) => ({
      kind: 6,
      name,
      detail: `func ${name}() -> void`,
      range: { start: { line: start, character: 0 }, end },
      selectionRange: {
        start: { line: start, character: 5 },
        end: { line: start, character: 5 + name.length },
      },
    });
    const symbols = [
      {
        kind: 5,
        name: 'two.gd',
        detail: 'class two.gd',
        range: { start: { line: 0, character: 0 }, end: { line: 9, character: 0 } },
        selectionRange: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
        children: [
          method('first', 3, { line: 5, character: 0 }),
          method('second', 7, { line: 8, character: 6 }),
        ],
      },
    ];
    const answer = await withFakeLanguageServer(
      (uri) => uri,
      async (port) => {
        const client = new GodotLSPClient(
          port,
          '127.0.0.1',
          { requestMs: 3000, referencesMs: 3000, initializeMs: 3000, listenMs: 3000 },
          () => true,
        );
        try {
          return lspPayload(
            await handleLSPTool(client, 'lsp_get_symbols', { projectPath: project, scriptPath: 'two.gd' }),
          );
        } finally {
          await client.disconnect();
        }
      },
      undefined,
      undefined,
      undefined,
      0,
      0,
      symbols,
    );
    const lastLines = (entries: unknown): unknown[] =>
      asArray(entries).flatMap((entry) => [
        [get(entry, 'name'), get(entry, 'lastLine')],
        ...lastLines(get(entry, 'children') ?? []),
      ]);
    assert.deepEqual(
      lastLines(get(answer, 'symbols')),
      [
        ['two.gd', 9],
        ['first', 5],
        ['second', 9],
      ],
      JSON.stringify(answer),
    );
  } finally {
    sweep(project);
  }
}

/**
 * A document left open is a dependency frozen at the version it had when opened, so a `class_name`
 * script edited outside the editor stays stale for every open file using it. Closing after each
 * answer releases it, asserted on the wire since the stub has no analyser.
 */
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

/**
 * Godot builds its own file URI and encodes per RFC 3986, so `file:///C:/` comes back as
 * `file:///C%3A/`. Re-encoding one character of the basename reproduces the mismatch on any platform.
 */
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

/**
 * Windows has two names for one directory: a runner's TEMP holds the 8.3 name, so Godot publishes
 * under one spelling while the client waits under the other and diagnostics never arrive.
 */
export async function testDiagnosticsSurviveAnotherSpellingOfTheSamePath(): Promise<void> {
  if (process.platform !== 'win32') {
    console.log('path spelling diagnostics regression skipped (one spelling off Windows)');
    return;
  }

  const root = mkdtempSync(join(tmpdir(), 'gdharness-spelling-'));
  try {
    const scriptPath = join(root, 'player.gd');
    writeFileSync(scriptPath, 'extends Node\n');

    // Upper case stands in for the 8.3 name: a second spelling of the same file.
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

/** A wait that gives up must not answer with an empty array, which Godot also publishes for a clean file. */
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

/**
 * Two asks about one file at once are two answers. The stand-in publishes on an open only, so the
 * asks must take turns. Raced against a deadline so a hang fails here rather than stalling the suite.
 */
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

/**
 * A language server belongs to one project, and an editor of another can hold the port. Godot answers
 * an initialize naming a foreign root by telling the client to change project, so the ask is refused.
 */
export async function testTheLanguageServerOfAnotherProjectIsRefused(): Promise<void> {
  // The long name, which the refusal gives: a runner's TEMP holds the 8.3 name.
  const root = mkdtempSync(join(realpathSync.native(tmpdir()), 'gdharness-lsp-project-'));
  const ours = join(root, 'ours');
  const theirs = join(root, 'theirs');
  const bare = join(root, 'bare');
  for (const directory of [ours, theirs, bare]) {
    mkdirSync(directory);
    writeFileSync(join(directory, 'hero.gd'), 'extends Node\n');
  }
  writeFileSync(join(ours, 'project.godot'), 'config_version=5\n');
  writeFileSync(join(theirs, 'project.godot'), 'config_version=5\n');
  const godotSpelling = (directory: string): string => directory.replaceAll('\\', '/');

  let serving = godotSpelling(theirs);
  const seen: JsonRpcMessage[] = [];
  try {
    await withFakeLanguageServer(
      (uri) => uri,
      async (lspPort) => {
        const server = new ServerProcess({
          env: {
            GDHARNESS_BRIDGE_PORT: String(await reservePort()),
            GDHARNESS_LSP_PORT: String(lspPort),
            GODOT_PATH: join(tmpdir(), 'gdharness-no-such-godot'),
          },
        });
        const diagnose = async (projectPath: string): Promise<JsonRpcMessage> =>
          await server.request('tools/call', {
            name: 'script_diagnostics',
            arguments: { projectPath, scriptPath: 'res://hero.gd' },
          });
        try {
          await server.initialize('regression-test');

          const refused = await diagnose(ours);
          const said = textOf(refused) ?? '';
          assert.equal(get(refused.result, 'isError'), true, `another project's server is refused: ${said}`);
          assert.ok(
            said.includes(`belongs to the editor of ${serving}. No editor of ${ours} answers there.`),
            `naming the project it serves and the one asked about: ${said}`,
          );
          assert.match(said, /editor_launch opens this project's own editor/, `with what to do: ${said}`);
          assert.doesNotMatch(
            said,
            /editor_status names the editor on the bridge/,
            `and not a status call, with no editor on the bridge for it to name: ${said}`,
          );
          assert.equal(
            seen.filter((message) => message.method === 'textDocument/didOpen').length,
            0,
            "and this project's script was not handed to it",
          );
          for (const [op, unavailable] of [
            ['symbols', 'Symbols'],
            ['hover', 'Hover'],
            ['completion', 'Completion'],
          ] as const) {
            const at = op === 'symbols' ? {} : { line: 1, character: 1 };
            const asked = await server.request('tools/call', {
              name: 'script_info',
              arguments: { projectPath: ours, scriptPath: 'res://hero.gd', op, ...at },
            });
            const told = textOf(asked) ?? '';
            assert.equal(get(asked.result, 'isError'), true, `script_info ${op} is refused as well: ${told}`);
            assert.ok(
              told.startsWith(
                `${unavailable} unavailable: The language server on port ${String(lspPort)} belongs to the editor of ${serving}`,
              ),
              `saying what was unavailable and whose server it asked: ${told}`,
            );
            assert.match(told, /editor_launch opens this project's own editor/, `with what to do: ${told}`);
          }

          // Straight after the refusal on the same connection, where Godot sends nothing at all.
          serving = godotSpelling(ours);
          const same = await diagnose(ours);
          assert.equal(
            get(parseTextContent(same), 'errors'),
            1,
            `this project's own server answers: ${textOf(same)}`,
          );

          serving = `${godotSpelling(ours)}/`;
          const answered = await diagnose(ours);
          assert.equal(
            get(parseTextContent(answered), 'errors'),
            1,
            `and does however it spells the path: ${textOf(answered)}`,
          );
          assert.ok(
            seen.some((message) => message.method === 'textDocument/didOpen'),
            'with the script handed to it',
          );

          const notAProject = textOf(await diagnose(bare)) ?? '';
          assert.match(
            notAProject,
            /Not a Godot project: .*bare/,
            `a directory with no project.godot: ${notAProject}`,
          );
          assert.doesNotMatch(
            notAProject,
            /Ensure the Godot editor/,
            `which no editor would change: ${notAProject}`,
          );
        } finally {
          await server.stop();
        }
      },
      seen,
      undefined,
      () => serving,
    );
  } finally {
    sweep(root);
  }
}

/** Characters whose byte count differs from their UTF-16 unit count: two bytes, three bytes and a surrogate pair. */
const MULTIBYTE = 'café 字幕 🎮 Ünterstützung';

/**
 * Content-Length counts bytes and JavaScript string indexes count UTF-16 units, so a client that
 * buffers decoded text desynchronises on one accent. The assertion is in the second message, found
 * only if the first was measured in bytes.
 */
export async function testLspFramesBodiesByBytes(): Promise<void> {
  const diagnosticMessage = `Could not find type "${MULTIBYTE}" in the current scope.`;

  const respond: FramedPeerHandler = (message, socket) => {
    if (message['method'] === 'initialize') {
      socket.write(frameJsonRpc({ jsonrpc: '2.0', id: message['id'], result: { capabilities: {} } }));
      return;
    }

    if (message['method'] === 'textDocument/didOpen') {
      socket.write(
        Buffer.concat([
          frameJsonRpc({
            jsonrpc: '2.0',
            method: 'window/logMessage',
            params: { type: 3, message: MULTIBYTE.repeat(8) },
          }),
          frameJsonRpc({
            jsonrpc: '2.0',
            method: 'textDocument/publishDiagnostics',
            params: {
              uri: get(message['params'], 'textDocument', 'uri'),
              diagnostics: [
                {
                  range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
                  message: diagnosticMessage,
                  severity: 1,
                  source: 'gdscript',
                },
              ],
            },
          }),
        ]),
      );
    }
  };

  await withFramedPeer(respond, async (port) => {
    const client = new GodotLSPClient(port, '127.0.0.1');
    const diagnostics = await client.getDiagnostics(
      join(tmpdir(), 'gdharness-lsp-framing', 'player.gd'),
      'extends Node\n',
    );

    assert.equal(
      diagnostics.length,
      1,
      'a message following a multi-byte one must still be found, or the stream has desynchronised',
    );
    assert.equal(
      get(diagnostics[0], 'message'),
      diagnosticMessage,
      'a diagnostic quoting non-ASCII text must arrive with that text intact',
    );
    await client.disconnect();
  });
}

/**
 * The same pair cut in two between the bytes of one character. A client holds bytes until the
 * announced count is complete, which fails on a misassembled body or a length read in code units.
 */
export async function testLspReassemblesBodySplitMidCharacter(): Promise<void> {
  const diagnosticMessage = `Invalid operand "${MULTIBYTE}"`;

  const respond: FramedPeerHandler = (message, socket) => {
    if (message['method'] === 'initialize') {
      socket.write(frameJsonRpc({ jsonrpc: '2.0', id: message['id'], result: { capabilities: {} } }));
      return;
    }

    if (message['method'] === 'textDocument/didOpen') {
      const log = frameJsonRpc({
        jsonrpc: '2.0',
        method: 'window/logMessage',
        params: { type: 3, message: MULTIBYTE.repeat(8) },
      });
      const framed = Buffer.concat([
        log,
        frameJsonRpc({
          jsonrpc: '2.0',
          method: 'textDocument/publishDiagnostics',
          params: {
            uri: get(message['params'], 'textDocument', 'uri'),
            diagnostics: [{ message: diagnosticMessage, severity: 1, source: 'gdscript' }],
          },
        }),
      ]);

      // Two bytes into the four the emoji is spelled with, so neither half is valid UTF-8.
      const split = framed.indexOf(Buffer.from('🎮', 'utf8'), log.length) + 2;
      socket.write(framed.subarray(0, split));
      setTimeout(() => socket.write(framed.subarray(split)), 20);
    }
  };

  await withFramedPeer(respond, async (port) => {
    const client = new GodotLSPClient(port, '127.0.0.1');
    const diagnostics = await client.getDiagnostics(
      join(tmpdir(), 'gdharness-lsp-framing', 'split.gd'),
      'extends Node\n',
    );

    assert.equal(diagnostics.length, 1, 'a body split across two reads must still be assembled');
    assert.equal(
      get(diagnostics[0], 'message'),
      diagnosticMessage,
      'a character split across two reads must decode to itself, not to replacement characters',
    );
    await client.disconnect();
  });
}

/** The debug adapter client frames identically, so an ordinary `print()` of a translated string covers it. */
export async function testDapFramesBodiesByBytes(): Promise<void> {
  const outputLine = `print: ${MULTIBYTE}`;
  const marker = MULTIBYTE.repeat(8);

  const respond: FramedPeerHandler = (message, socket) => {
    if (message['command'] === 'initialize') {
      socket.write(
        Buffer.concat([
          frameJsonRpc({
            seq: 1,
            type: 'response',
            request_seq: message['seq'],
            command: 'initialize',
            success: true,
            body: { marker },
          }),
          frameJsonRpc({
            seq: 2,
            type: 'event',
            event: 'output',
            body: { category: 'console', output: `${outputLine}\n` },
          }),
        ]),
      );
      return;
    }

    socket.write(
      frameJsonRpc({
        seq: 3,
        type: 'response',
        request_seq: message['seq'],
        command: message['command'],
        success: true,
        body: {},
      }),
    );
  };

  await withFramedPeer(respond, async (port) => {
    const client = new GodotDAPClient(port, '127.0.0.1');
    const body = await client.initialize();

    assert.equal(get(body, 'marker'), marker, 'a response body holding non-ASCII text must arrive intact');
    assert.deepEqual(
      client.getOutput(),
      [outputLine],
      'an event following a multi-byte response must still be found, or the stream has desynchronised',
    );
    await client.abandon();
  });
}

/** A peer that announces a body and never sends it: both clients cap what they hold and drop the connection naming the size. */
export async function testFramingCeilingFailsLoudly(): Promise<void> {
  const announceTooMuch: FramedPeerHandler = (_message, socket) => {
    socket.write(Buffer.from('Content-Length: 999999999\r\n\r\n', 'ascii'));
  };

  await withFramedPeer(announceTooMuch, async (port) => {
    const client = new GodotLSPClient(port, '127.0.0.1');
    await assert.rejects(
      () => client.initialize(tmpdir()),
      /exceeded the 33554432 byte ceiling/,
      'an LSP peer announcing more than the ceiling should fail the request, naming the size',
    );
    await client.disconnect();
  });

  await withFramedPeer(announceTooMuch, async (port) => {
    const client = new GodotDAPClient(port, '127.0.0.1');
    await assert.rejects(
      () => client.initialize(),
      /exceeded the 33554432 byte ceiling/,
      'a DAP adapter announcing more than the ceiling should fail the request, naming the size',
    );
  });
}

/**
 * A variables read says what it could not read, rather than answering empty. A wait that ran out
 * answered `[]`, and a frame id the stack no longer holds answered no scopes as a success.
 */
export async function testAVariablesReadSaysWhatItCouldNotRead(): Promise<void> {
  const adapter =
    (scopes: readonly Record<string, unknown>[]): FramedPeerHandler =>
    (message, socket) => {
      answerAVariablesReadRequest(message, socket, scopes);
    };

  const both = [
    { name: 'Locals', variablesReference: 1 },
    { name: 'Members', variablesReference: 2 },
  ];
  await withFramedPeer(adapter(both), async (port) => {
    const client = new GodotDAPClient(port, '127.0.0.1', { scopesMs: 1500 });
    try {
      const read = await handleDAPTool(client, 'dap_get_variables', {});
      const answer = JSON.parse(textOf({ jsonrpc: '2.0', result: read }) ?? '{}') as unknown;
      assert.deepEqual(
        get(answer, 'scopes'),
        [
          { name: 'Locals', variables: [{ name: 'health', value: '3' }] },
          { name: 'Members', variables: null },
        ],
        `the values that came are answered, and the ones that did not are not given as none: ${JSON.stringify(answer)}`,
      );
      assert.deepEqual(get(answer, 'valuesMissing'), ['Members'], 'naming the scope that went unanswered');
      assert.match(String(get(answer, 'note')), /unknown rather than empty/);

      const gone = await handleDAPTool(client, 'dap_get_variables', { frameId: 7 });
      const said = textOf({ jsonrpc: '2.0', result: gone }) ?? '';
      assert.equal(gone.isError, true, `a frame the stack does not hold is refused: ${said}`);
      assert.match(said, /has no frame 7\. Its frames are 0, 1\./, `naming the frames it does hold: ${said}`);
      assert.doesNotMatch(said, /editor_run/, `without sending the caller to start a game: ${said}`);
    } finally {
      await client.abandon();
    }
  });

  await withFramedPeer(adapter([]), async (port) => {
    const client = new GodotDAPClient(port, '127.0.0.1', { scopesMs: 1500 });
    try {
      const read = await handleDAPTool(client, 'dap_get_variables', {});
      const said = textOf({ jsonrpc: '2.0', result: read }) ?? '';
      assert.equal(read.isError, true, `scopes that never came are not an empty frame: ${said}`);
      assert.match(said, /The scopes of frame 0 did not arrive from the game within 1\.5s/, said);
    } finally {
      await client.abandon();
    }
  });
}

function answerAVariablesReadRequest(
  message: Record<string, unknown>,
  socket: Socket,
  scopes: readonly Record<string, unknown>[],
): void {
  const command = String(message['command']);
  const answer = (success: boolean, body: Record<string, unknown>): void => {
    writeAdapterResponse(socket, message, success, body);
  };
  const reference = get(message['arguments'], 'variablesReference');
  if (command === 'threads') {
    answer(true, { threads: [{ id: 1, name: 'Main' }] });
  } else if (command === 'stackTrace') {
    answer(true, {
      stackFrames: [
        { id: 0, name: '_ready', line: 3 },
        { id: 1, name: '_enter', line: 9 },
      ],
    });
  } else if (command === 'scopes') {
    answer(true, { scopes });
  } else if (command === 'variables') {
    answer(reference === 1, reference === 1 ? { variables: [{ name: 'health', value: '3' }] } : {});
  } else {
    answer(true, {});
  }
}

function writeAdapterResponse(
  socket: Socket,
  message: Record<string, unknown>,
  success: boolean,
  body: Record<string, unknown>,
): void {
  socket.write(
    frameJsonRpc({
      seq: 1,
      type: 'response',
      request_seq: message['seq'],
      command: String(message['command']),
      success,
      ...(success ? { body } : { message: 'unknown' }),
    }),
  );
}

/**
 * An evaluate through the editor's adapter is asked only of a frame with an instance, and is asked
 * again until the game's answer has come, on the evaluate's own budget since the first can be slow.
 */
export async function testAnEvaluateIsAskedOnlyWhereTheGameCanAnswer(): Promise<void> {
  const evaluated: number[] = [];
  const adapter: FramedPeerHandler = (message, socket) => {
    const command = String(message['command']);
    const answer = (body: Record<string, unknown>): void => {
      socket.write(
        frameJsonRpc({ seq: 1, type: 'response', request_seq: message['seq'], command, success: true, body }),
      );
    };
    const args = message['arguments'];
    if (command === 'threads') {
      answer({ threads: [{ id: 1, name: 'Main' }] });
    } else if (command === 'stackTrace') {
      answer({
        stackFrames: [
          { id: 0, name: 'add', line: 11 },
          { id: 1, name: 'tripled', line: 38 },
        ],
      });
    } else if (command === 'scopes') {
      const base = Number(get(args, 'frameId')) * 2;
      answer({
        scopes: [
          { name: 'Locals', variablesReference: base + 1 },
          { name: 'Members', variablesReference: base + 2 },
        ],
      });
    } else if (command === 'variables') {
      answer({ variables: variablesOfAFrameOfTheStandIn(Number(get(args, 'variablesReference'))) });
    } else if (command === 'evaluate') {
      evaluated.push(Number(get(args, 'frameId')));
      answerAnEvaluateOfTheStandIn(args, evaluated.length, answer, () => {
        socket.write(
          frameJsonRpc({
            seq: 1,
            type: 'response',
            request_seq: message['seq'],
            command,
            success: false,
            message: 'timeout',
          }),
        );
      });
    } else {
      answer({});
    }
  };
  await withFramedPeer(adapter, async (port) => {
    const client = new GodotDAPClient(port, '127.0.0.1', { scopesMs: 1500 });
    try {
      const read = await handleDAPTool(client, 'dap_get_variables', {});
      const scopes = get(JSON.parse(textOf({ jsonrpc: '2.0', result: read }) ?? '{}') as unknown, 'scopes');
      assert.deepEqual(
        get(scopes, 0, 'variables'),
        [{ name: 'amount', value: '5' }],
        `the compiler's own locals are left out: ${JSON.stringify(scopes)}`,
      );

      const worked = await handleDAPTool(client, 'dap_evaluate', { expression: 'amount * 3' });
      const workedSaid = textOf({ jsonrpc: '2.0', result: worked }) ?? '';
      assert.notEqual(worked.isError, true, workedSaid);
      assert.deepEqual(
        JSON.parse(workedSaid),
        { frame: 0, expression: 'amount * 3', value: '15', type: 'int' },
        'asked again once the game had answered',
      );
      assert.deepEqual(evaluated, [0, 0, 0], 'on the frame asked for');
      const nil = await handleDAPTool(client, 'dap_evaluate', { expression: 'missing' });
      assert.match(
        String(get(JSON.parse(textOf({ jsonrpc: '2.0', result: nil }) ?? '{}') as unknown, 'note')),
        /^null is also what an expression comes to when it does not parse or fails as it runs\. For a game the editor plays, why reaches only the editor's Debugger panel/,
        'a null through the adapter is not passed off as the value',
      );
      evaluated.pop();

      const static_ = await handleDAPTool(client, 'dap_evaluate', { expression: 'value', frameId: 1 });
      const said = textOf({ jsonrpc: '2.0', result: static_ }) ?? '';
      assert.equal(static_.isError, true, said);
      assert.match(
        said,
        /: Frame 1 has no instance of its script to evaluate on, as a static function called on its class has none/,
        said,
      );
      assert.deepEqual(evaluated, [0, 0, 0], `and the game is not asked there: ${said}`);
      client.engineVersion = '4.8.stable.official.test';
      const answered = await handleDAPTool(client, 'dap_evaluate', { expression: 'value', frameId: 1 });
      assert.notEqual(
        answered.isError,
        true,
        `4.8 is asked there: ${textOf({ jsonrpc: '2.0', result: answered })}`,
      );
      assert.equal(evaluated.length, 4, 'and the game is asked');
    } finally {
      await client.abandon();
    }
  });
}

function variablesOfAFrameOfTheStandIn(reference: number): readonly Record<string, unknown>[] {
  if (reference === 1) {
    return [
      { name: 'amount', value: '5' },
      { name: '@counter_pos', value: '0' },
    ];
  }
  return reference === 2 ? [{ name: 'self', value: 'Main' }] : [];
}

function answerAnEvaluateOfTheStandIn(
  args: unknown,
  asked: number,
  answer: (body: Record<string, unknown>) => void,
  timedOut: () => void,
): void {
  if (get(args, 'expression') === 'missing') {
    answer({ result: '<null>', type: 'Nil', variablesReference: 0 });
  } else if (asked > 2) {
    answer({ result: '15', type: 'int', variablesReference: 0 });
  } else {
    timedOut();
  }
}

/**
 * An evaluate whose value comes later than the old two-second poll is taken from the request that
 * sent it, so the game runs the expression once.
 */
export async function testAnEvaluateAnsweredLateRunsOnce(): Promise<void> {
  let runs = 0;
  const game: { pending: boolean; stored: string | null } = { pending: false, stored: null };
  let held: Promise<void> = Promise.resolve();
  const evaluateLikeTheAdapter = async (
    reply: (body: Record<string, unknown> | null) => void,
  ): Promise<void> => {
    if (game.stored === null && !game.pending) {
      runs += 1;
      game.pending = true;
      setTimeout(() => {
        game.pending = false;
        game.stored = '15';
      }, 2500);
    }
    const until = Date.now() + 5000;
    while (game.stored === null && Date.now() < until) {
      await delay(20);
    }
    const value = game.stored;
    game.stored = null;
    reply(value === null ? null : { result: value, type: 'int', variablesReference: 0 });
  };
  const adapter: FramedPeerHandler = (message, socket) => {
    const command = String(message['command']);
    const reply = (body: Record<string, unknown> | null): void => {
      socket.write(
        frameJsonRpc({
          seq: 1,
          type: 'response',
          request_seq: message['seq'],
          command,
          success: body !== null,
          ...(body === null ? { message: 'timeout' } : { body }),
        }),
      );
    };
    const args = message['arguments'];
    if (command === 'evaluate') {
      held = held.then(() => evaluateLikeTheAdapter(reply));
    } else if (command === 'threads') {
      reply({ threads: [{ id: 1, name: 'Main' }] });
    } else if (command === 'stackTrace') {
      reply({ stackFrames: [{ id: 0, name: 'add', line: 11 }] });
    } else if (command === 'scopes') {
      reply({
        scopes: [
          { name: 'Locals', variablesReference: 1 },
          { name: 'Members', variablesReference: 2 },
        ],
      });
    } else if (command === 'variables') {
      reply({ variables: variablesOfAFrameOfTheStandIn(Number(get(args, 'variablesReference'))) });
    } else {
      reply({});
    }
  };
  await withFramedPeer(adapter, async (port) => {
    const client = new GodotDAPClient(port, '127.0.0.1', { scopesMs: 1500, evaluateMs: 9000 });
    try {
      const worked = await handleDAPTool(client, 'dap_evaluate', { expression: 'amount * 3' });
      const said = textOf({ jsonrpc: '2.0', result: worked }) ?? '';
      assert.notEqual(worked.isError, true, said);
      assert.equal(get(JSON.parse(said) as unknown, 'value'), '15', said);
      assert.equal(runs, 1, 'the game ran the expression once');
    } finally {
      await client.abandon();
    }
  });
}

/**
 * A step answers where the game stopped after it, and says so when it has not stopped. Godot answers
 * `next` at once and the step lands later as a `stopped` event.
 */
export async function testAStepAnswersWhereItLanded(): Promise<void> {
  let line = 30;
  const adapter: FramedPeerHandler = (message, socket) => {
    const command = String(message['command']);
    const body =
      command === 'threads'
        ? { threads: [{ id: 1, name: 'Main' }] }
        : command === 'stackTrace'
          ? { stackFrames: [{ id: 0, name: '_ready', line }] }
          : {};
    const stop = (): void => {
      socket.write(
        frameJsonRpc({ seq: 2, type: 'event', event: 'stopped', body: { reason: 'step', threadId: 1 } }),
      );
    };
    // The first step stops after its answer. The second stops before it, which the protocol allows.
    if (command === 'next' && line === 31) {
      line = 32;
      stop();
    }
    socket.write(
      frameJsonRpc({ seq: 1, type: 'response', request_seq: message['seq'], command, success: true, body }),
    );
    if (command === 'next' && line === 30) {
      setTimeout(() => {
        line = 31;
        stop();
      }, 300);
    }
  };

  await withFramedPeer(adapter, async (port) => {
    const client = new GodotDAPClient(port, '127.0.0.1', { stepMs: 1000 });
    try {
      const over = await handleDAPTool(client, 'dap_step_over', {});
      const landed = JSON.parse(textOf({ jsonrpc: '2.0', result: over }) ?? '{}') as unknown;
      assert.equal(
        get(landed, 'heldAgain'),
        true,
        `the step stopped the game again: ${JSON.stringify(landed)}`,
      );
      assert.equal(
        get(landed, 'stack', 0, 'line'),
        31,
        `and its answer is the line it landed on: ${JSON.stringify(landed)}`,
      );

      const early = await handleDAPTool(client, 'dap_step_over', {});
      const ahead = JSON.parse(textOf({ jsonrpc: '2.0', result: early }) ?? '{}') as unknown;
      assert.equal(
        get(ahead, 'stack', 0, 'line'),
        32,
        `a stop told ahead of the step's answer is the step's: ${JSON.stringify(ahead)}`,
      );

      const into = await handleDAPTool(client, 'dap_step_into', {});
      const running = JSON.parse(textOf({ jsonrpc: '2.0', result: into }) ?? '{}') as unknown;
      assert.equal(
        get(running, 'heldAgain'),
        false,
        `a step with no stop after it: ${JSON.stringify(running)}`,
      );
      assert.equal(get(running, 'stack'), undefined, 'answers no stack, which would be the one from before');
      assert.match(String(get(running, 'note')), /had not stopped again 1s after the step/);
    } finally {
      await client.abandon();
    }
  });
}

/**
 * The adapter's console says what it no longer holds: the client keeps the last thousand lines, and
 * a read for editor_output empties them into the run's log.
 */
export async function testTheAdaptersConsoleSaysWhatItNoLongerHolds(): Promise<void> {
  let peer: Socket | null = null;
  const print = (lines: readonly string[]): void => {
    peer?.write(
      frameJsonRpc({
        seq: 1,
        type: 'event',
        event: 'output',
        body: { category: 'stdout', output: lines.join('\n') },
      }),
    );
  };
  const respond: FramedPeerHandler = (message, socket) => {
    socket.write(
      frameJsonRpc({
        seq: 2,
        type: 'response',
        request_seq: message['seq'],
        command: message['command'],
        success: true,
        body: {},
      }),
    );
  };
  const read = async (client: GodotDAPClient): Promise<unknown> =>
    JSON.parse(
      textOf({ jsonrpc: '2.0', result: await handleDAPTool(client, 'dap_get_output', {}) }) ?? '{}',
    ) as unknown;

  await withFramedPeer(
    respond,
    async (port) => {
      const client = new GodotDAPClient(port, '127.0.0.1');
      try {
        await client.initialize();
        const quiet = await read(client);
        assert.equal(
          get(quiet, 'notShown'),
          undefined,
          `nothing printed is nothing missing: ${JSON.stringify(quiet)}`,
        );

        print(Array.from({ length: 1005 }, (_, index) => `line ${index}`));
        assert.ok(await cameTrue(() => client.getOutput().length === 1000), 'the lines should arrive');
        const full = await read(client);
        assert.equal(get(full, 'lines'), 1000);
        assert.equal(get(full, 'output', 0), 'line 5', 'the buffer holds the newest lines');
        assert.equal(
          get(full, 'notShown'),
          5,
          `and counts the ones it dropped: ${String(get(full, 'note'))}`,
        );
        assert.match(String(get(full, 'note')), /5 fell out of this buffer, which keeps the last 1000\./);

        client.getOutput(true);
        print(['after']);
        assert.ok(await cameTrue(() => client.getOutput().length === 1), 'the next line should arrive');
        const drained = await read(client);
        assert.deepEqual(get(drained, 'output'), ['after']);
        assert.equal(get(drained, 'notShown'), 1005, `a drain is counted too: ${JSON.stringify(drained)}`);
        assert.match(String(get(drained, 'note')), /1000 were moved into the run's log by an earlier read/);
      } finally {
        await client.abandon();
      }
    },
    (socket) => {
      peer = socket;
    },
  );
}

/**
 * Letting go of the debug adapter sends it nothing: Godot stops the game on the protocol's
 * `disconnect` even with `terminateDebuggee: false`. The server's shutdown runs on every reconnect.
 * The editor tier holds the real claim.
 */
export async function testLettingGoOfTheAdapterSendsItNothing(): Promise<void> {
  const requests: Record<string, unknown>[] = [];
  const respond: FramedPeerHandler = (message, socket) => {
    requests.push(message);
    socket.write(
      frameJsonRpc({
        seq: requests.length + 100,
        type: 'response',
        request_seq: message['seq'],
        command: message['command'],
        success: true,
        body: {},
      }),
    );
  };

  await withFramedPeer(respond, async (port) => {
    const client = new GodotDAPClient(port, '127.0.0.1');
    await client.initialize();
    await client.abandon();
  });

  const commands = requests.map((request) => request['command']);
  // The positive first: a session that never opened would satisfy the absence below as well.
  assert.ok(commands.includes('initialize'), `the session should have opened: ${commands.join(', ')}`);
  assert.deepEqual(
    commands.filter((command) => command === 'disconnect'),
    [],
    `letting go should tell the adapter nothing: ${commands.join(', ')}`,
  );
}

/**
 * A stop is known to the connection it was sent on, attached or not, and its reason is the one an
 * attach afterwards keeps, since frames learned by asking say "attached" and not why. A connection
 * opened after the stop must ask, since the adapter repeats nothing.
 */
export async function testAStopIsKnownToTheConnectionItWasSentTo(): Promise<void> {
  const commands: string[] = [];
  let frames: unknown[] = [{ id: 0, name: 'main', line: 7 }];
  const respond: FramedPeerHandler = (message, socket) => {
    const command = String(message['command']);
    commands.push(command);
    const body =
      command === 'threads'
        ? { threads: [{ id: 1, name: 'main' }] }
        : command === 'stackTrace'
          ? { stackFrames: frames, totalFrames: frames.length }
          : {};
    socket.write(
      frameJsonRpc({
        seq: commands.length + 100,
        type: 'response',
        request_seq: message['seq'],
        command,
        success: true,
        body,
      }),
    );
  };
  const stopped = frameJsonRpc({
    seq: 1,
    type: 'event',
    event: 'stopped',
    body: { reason: 'exception', description: 'Division by zero', text: '', threadId: 1 },
  });
  let connections = 0;
  const tellTheFirst = (socket: Socket): void => {
    if (connections++ === 0) {
      socket.write(stopped);
    }
  };

  await withFramedPeer(
    respond,
    async (port) => {
      const told = new GodotDAPClient(port, '127.0.0.1');
      await told.connect();
      assert.ok(
        await cameTrue(() => told.holdIsKnown()),
        'a stop sent to a connection that never attached is known to it',
      );
      assert.equal(told.whereItStopped()?.reason, 'exception', 'with the reason it was sent with');

      await told.attach();
      assert.ok(commands.includes('attach'), `the session attached: ${commands.join(', ')}`);
      assert.equal(
        told.whereItStopped()?.reason,
        'exception',
        'and attaching kept what the connection was told rather than asking for what it could see',
      );
      assert.ok(
        !commands.includes('stackTrace'),
        `a connection that was told has nothing to ask: ${commands.join(', ')}`,
      );
      told.learnedRunning();
      assert.equal(
        told.whereItStopped()?.reason,
        'exception',
        'a ping answered before the stop arrived does not overrule the stop',
      );
      await told.abandon();
      assert.equal(told.holdIsKnown(), false, 'what a connection knew ends with the connection');

      const late = new GodotDAPClient(port, '127.0.0.1');
      await late.attach();
      assert.ok(commands.includes('stackTrace'), `a connection opened late asks: ${commands.join(', ')}`);
      assert.ok(late.holdIsKnown(), 'and frames are an answer');
      assert.equal(late.whereItStopped()?.reason, 'attached', 'which says how it came to know');
      await late.abandon();

      frames = [];
      const later = new GodotDAPClient(port, '127.0.0.1');
      await later.attach();
      assert.equal(later.holdIsKnown(), false, 'no frames for a late connection is not "running"');
      assert.equal(later.whereItStopped(), null, 'and nothing is claimed about where it stopped');
      later.learnedRunning();
      assert.ok(later.holdIsKnown(), 'the runtime answering is what settles it');
      assert.equal(later.whereItStopped(), null, 'as running');
      await later.abandon();
    },
    tellTheFirst,
  );
}

/**
 * A stop reported while the attach was asking about it is the answer, not the frames, so
 * `breakpoint` is not replaced by `attached`. The adapter here crosses them on purpose.
 */
export async function testAStopThatLandsWhileAttachAsksIsTheAnswer(): Promise<void> {
  const stopped = frameJsonRpc({
    seq: 1,
    type: 'event',
    event: 'stopped',
    body: { reason: 'breakpoint', description: 'Breakpoint', threadId: 1 },
  });
  const respond: FramedPeerHandler = (message, socket) => {
    const command = String(message['command']);
    if (command === 'stackTrace') {
      socket.write(stopped);
    }
    const body =
      command === 'threads'
        ? { threads: [{ id: 1, name: 'main' }] }
        : command === 'stackTrace'
          ? { stackFrames: [{ id: 0, name: '_ready', line: 7 }], totalFrames: 1 }
          : {};
    socket.write(
      frameJsonRpc({
        seq: Number(message['seq']) + 100,
        type: 'response',
        request_seq: message['seq'],
        command,
        success: true,
        body,
      }),
    );
  };

  await withFramedPeer(respond, async (port) => {
    const session = new GodotDAPClient(port, '127.0.0.1');
    await session.attach();
    assert.ok(session.holdIsKnown(), 'the session knows the game is held, or the rest is moot');
    assert.equal(
      session.whereItStopped()?.reason,
      'breakpoint',
      'and knows it from the event, which names the reason, rather than from the frames it asked for',
    );
    await session.abandon();
  });
}

/**
 * A game let go by somebody else is known here to be running: the adapter does send `continued`
 * when another client resumes the game.
 */
export async function testAContinueByAnotherClientIsKnownHere(): Promise<void> {
  const respond: FramedPeerHandler = (message, socket) => {
    socket.write(
      frameJsonRpc({
        seq: Number(message['seq']) + 100,
        type: 'response',
        request_seq: message['seq'],
        command: message['command'],
        success: true,
        body: {},
      }),
    );
  };
  const stopped = frameJsonRpc({
    seq: 1,
    type: 'event',
    event: 'stopped',
    body: { reason: 'breakpoint', description: 'Breakpoint', threadId: 1 },
  });
  const continued = frameJsonRpc({ seq: 2, type: 'event', event: 'continued', body: { threadId: 1 } });
  let peer: Socket | null = null;

  await withFramedPeer(
    respond,
    async (port) => {
      const told = new GodotDAPClient(port, '127.0.0.1');
      await told.connect();
      assert.ok(
        await cameTrue(() => told.isStopped()),
        'the stop reaches the session, or nothing below is a test',
      );
      assert.equal(told.whereItStopped()?.reason, 'breakpoint', 'and it knows why the game is held');

      assert.ok(peer !== null, 'the adapter holds the connection it will send the event on');
      peer.write(continued);
      assert.ok(
        await cameTrue(() => !told.isStopped()),
        'a continue by another client is a game this session knows is running',
      );
      assert.equal(told.whereItStopped(), null, 'so nothing is claimed about where it is held');
      assert.ok(told.holdIsKnown(), 'and that is an answer rather than a default');
      await told.abandon();
    },
    (socket) => {
      peer = socket;
      socket.write(stopped);
    },
  );
}

/**
 * Every breakpoint held is sent again before a play, whoever set it, because the adapter's stop only
 * the next play. A file it will not take back is dropped with its reason, not allowed to stop the play.
 */
export async function testBreakpointsAreSentAgainBeforeAPlay(): Promise<void> {
  const sent: { path: string; lines: number[] }[] = [];
  const respond: FramedPeerHandler = (message, socket) => {
    const command = String(message['command']);
    const arguments_ = isRecord(message['arguments']) ? message['arguments'] : {};
    const source = isRecord(arguments_['source']) ? arguments_['source'] : {};
    const path = text(source['path']);
    if (command === 'setBreakpoints') {
      sent.push({
        path,
        lines: asArray(arguments_['breakpoints']).map((one) => Number(get(one, 'line'))),
      });
    }
    const refused = command === 'setBreakpoints' && path.endsWith('gone.gd');
    socket.write(
      frameJsonRpc({
        seq: Number(message['seq']) + 100,
        type: 'response',
        request_seq: message['seq'],
        command,
        success: !refused,
        ...(refused ? { message: 'Unable to find file at: gone.gd' } : { body: { breakpoints: [] } }),
      }),
    );
  };

  await withFramedPeer(respond, async (port) => {
    const session = new GodotDAPClient(port, '127.0.0.1');
    await session.setBreakpoint('/game/main.gd', 12);
    await session.setBreakpoint('/game/main.gd', 30);
    await session.setBreakpoint('/game/other.gd', 4);
    session.holdBreakpoints([{ scriptPath: '/game/gone.gd', lines: [9] }]);
    const before = sent.length;
    assert.deepEqual(
      session.breakpointsHeld(),
      [
        { scriptPath: '/game/main.gd', lines: [12, 30] },
        { scriptPath: '/game/other.gd', lines: [4] },
        { scriptPath: '/game/gone.gd', lines: [9] },
      ],
      'the set holds what was set here and what was taken on',
    );
    assert.equal(sent.length, before, 'and taking a note on sends nothing until a play asks');

    const again = await session.reapplyBreakpoints();
    assert.deepEqual(
      sent.slice(before),
      [
        { path: '/game/main.gd', lines: [12, 30] },
        { path: '/game/other.gd', lines: [4] },
        { path: '/game/gone.gd', lines: [9] },
      ],
      `a play sends every file's whole list again: ${JSON.stringify(sent)}`,
    );
    assert.deepEqual(
      again.applied,
      [
        { scriptPath: '/game/main.gd', lines: [12, 30] },
        { scriptPath: '/game/other.gd', lines: [4] },
      ],
      'and answers with what the adapter took',
    );
    assert.deepEqual(
      again.refused.map((one) => one.scriptPath),
      ['/game/gone.gd'],
      `and names what it would not: ${JSON.stringify(again.refused)}`,
    );
    assert.match(text(again.refused[0]?.reason), /Unable to find file/, "with the adapter's own words");
    assert.deepEqual(
      session.breakpointsHeld().map((one) => one.scriptPath),
      ['/game/main.gd', '/game/other.gd'],
      'a file the adapter refused is not sent again before the next play',
    );

    const held = session.breakpointsHeld().length;
    await assert.rejects(() => session.setBreakpoint('/game/gone.gd', 2), /Unable to find file/);
    assert.equal(session.breakpointsHeld().length, held, 'a refused set leaves the set as it was');
    await session.abandon();
  });
}
