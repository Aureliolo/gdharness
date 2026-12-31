import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GodotLSPClient } from '../../src/lsp_client.js';
import { narrowedCompletions, typedBefore } from '../../src/lsp-answers.js';
import { LSPTimeout } from '../../src/lsp-errors.js';
import { handleLSPTool } from '../../src/lsp-tools.js';
import { asArray, get, text } from '../support/json.js';
import { type JsonRpcMessage, parseTextContent, textOf } from '../support/json-rpc.js';
import { withFakeLanguageServer } from '../support/regression/fake-language-server.js';
import { withStdioServer } from '../support/regression/stdio-server.js';
import { delay } from '../support/regression/waiting.js';
import { reservePort, ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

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

function lspPayload(answer: { content: { text?: string }[] }): unknown {
  return JSON.parse(answer.content[0]?.text ?? '{}') as unknown;
}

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

export async function testLanguageServerAnswersCountFromOne(): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-lsp-from-one-'));
  try {
    writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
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

export async function testTheLanguageServerOfAnotherProjectIsRefused(): Promise<void> {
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
            /editor_launch opens the project's editor/,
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

export async function testAnUnreachableLanguageServerNamesEditorLaunchFirst(): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-lsp-away-'));
  try {
    writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
    writeFileSync(join(project, 'player.gd'), 'extends Node\n');
    const port = String(await reservePort());
    await withStdioServer(
      async (call) => {
        const said = await call('script_info', {
          op: 'symbols',
          projectPath: project,
          scriptPath: 'player.gd',
        });
        assert.ok(
          said.includes(
            `Godot LSP is unavailable on port ${port}. editor_launch opens the project's editor, which runs the language server. Ask the user to enable Language Server in Editor Settings, or to set GDHARNESS_LSP_PORT to the port it serves.`,
          ),
          said,
        );
        assert.match(
          said,
          /editor_launch opens[^\n]*\n[^\n]*Ask the user to enable Language Server[^\n]*\n[^\n]*Or ask the user to set GDHARNESS_LSP_PORT/,
          said,
        );
      },
      { GDHARNESS_LSP_PORT: port, GDHARNESS_BRIDGE_PORT: String(await reservePort()) },
    );
  } finally {
    sweep(project);
  }
}

export function testCompletionsAreNarrowedToWhatWasTyped(): void {
  const source = 'extends Node\n\nfunc go() -> void:\n\tvar größe := 1\n\tprint(grö\n\tPOW\n';
  assert.equal(typedBefore(source, 4, 10), 'grö', 'a name in any letters');
  assert.equal(typedBefore(source, 5, 4), 'POW');
  assert.equal(typedBefore(source, 3, 1), '', 'nothing typed just past the tab');
  assert.equal(typedBefore(source, 40, 3), '', 'and nothing on a line past the end');

  const offered = [
    { label: 'größe', kind: 6 },
    { label: 'grow()', filterText: 'grow', kind: 3 },
    { label: 'pow', kind: 3 },
    { label: 'power', kind: 10 },
    { label: 'print', kind: 3 },
  ];
  assert.deepEqual(narrowedCompletions(offered, 'gr'), {
    typed: 'gr',
    completions: [
      { label: 'größe', kind: 'variable' },
      { label: 'grow()', filterText: 'grow', kind: 'function' },
    ],
    total: 2,
  });
  assert.deepEqual(
    asArray(narrowedCompletions(offered, 'POW')['completions'], 'completions').map((one) =>
      get(one, 'label'),
    ),
    ['pow', 'power'],
    'regardless of case',
  );
  const many = Array.from({ length: 250 }, (_, at) => ({ label: `name${at}`, kind: 6 }));
  const capped = narrowedCompletions(many, '');
  assert.equal(asArray(capped['completions'], 'completions').length, 100);
  assert.equal(capped['total'], 250);
  assert.equal(capped['omitted'], 150);
  assert.match(String(capped['note']), /150 more are offered here/);
  assert.equal(capped['typed'], undefined, 'and nothing said to be typed when nothing was');
}
