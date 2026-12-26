import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { greeting } from '../support/greeting.js';
import { asArray, get, text } from '../support/json.js';
import { isRecord, parseTextContent, textOf } from '../support/json-rpc.js';
import { reloadsAnswered, reloadsNamed } from '../support/regression/reload-replies.js';
import { delay } from '../support/regression/waiting.js';
import { reservePort, ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

export async function testARescanReloadsWhatNamesAClassItBroughtIn(): Promise<void> {
  const port = await reservePort();
  const server = new ServerProcess({
    env: { GDHARNESS_BRIDGE_PORT: String(port), GODOT_PATH: join(tmpdir(), 'gdharness-no-such-godot') },
  });
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-brought-in-'));
  let editor: WebSocket | null = null;
  try {
    writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
    mkdirSync(join(project, '.godot'), { recursive: true });
    writeFileSync(join(project, 'base.gd'), 'class_name PlannedRun\nextends Node\n');
    writeFileSync(join(project, 'planned_test.gd'), 'extends PlannedRun\n');
    writeFileSync(join(project, 'uses.gd'), 'extends Node\n\nvar run: PlannedRun\n');
    writeFileSync(join(project, 'refuses.gd'), 'extends Node\n\nvar run: PlannedRun\n');
    writeFileSync(join(project, 'other.gd'), 'extends Node\n\nvar planned := 1\n');
    writeFileSync(
      join(project, 'note.gd'),
      'extends Node\n# PlannedRun is described here\nvar label := "PlannedRun"\nvar doc := """\nPlannedRun\n"""\n',
    );
    writeFileSync(join(project, 'tooling.gd'), '@tool\nextends Node\n\nvar run: PlannedRun\n');
    writeFileSync(
      join(project, 'marked.gd'),
      '@icon("res://icon.svg") @tool\nextends Node\n\nvar run: PlannedRun\n',
    );
    const cache = join(project, '.godot', 'global_script_class_cache.cfg');
    const cached = 'list=[{\n"class": &"PlannedRun",\n"path": "res://base.gd"\n}]\n';
    writeFileSync(cache, cached);

    await server.initialize('regression-test');
    const socket = new WebSocket(`ws://127.0.0.1:${port}/godot`);
    editor = socket;
    await new Promise<void>((settle, reject) => {
      socket.once('open', () => {
        settle();
      });
      socket.once('error', reject);
    });

    let holds: string[] = [];
    const reloadsAskedFor: string[] = [];
    socket.on('message', (raw: Buffer) => {
      const message: unknown = JSON.parse(String(raw));
      if (!isRecord(message) || message['type'] !== 'tool_invoke') {
        return;
      }
      const tool = String(message['tool']);
      const args = isRecord(message['args']) ? message['args'] : {};
      if (tool === 'rescan_filesystem' && args['statusOnly'] !== true) {
        holds = ['PlannedRun'];
        writeFileSync(cache, cached);
      }
      if (tool === 'reload_script') {
        reloadsAskedFor.push(...reloadsNamed(args));
        socket.send(JSON.stringify(reloadRequestReply(args, message['id'])));
        return;
      }
      const result =
        tool === 'rescan_filesystem'
          ? { ok: true, scanning: false, importing: false, pending: false }
          : tool === 'scripts_behind'
            ? { ok: true, behind: [], unsavedInEditor: [] }
            : { ok: true, classes: holds };
      socket.send(JSON.stringify({ type: 'tool_result', id: message['id'], success: true, result }));
    });
    socket.send(JSON.stringify(greeting(project)));
    let knows = false;
    for (let waited = 0; waited < 10_000 && !knows; waited += 100) {
      await delay(100);
      const status = await server.request('tools/call', { name: 'editor_status', arguments: {} });
      knows = text(get(parseTextContent(status), 'editor', 'projectPath')) === project;
    }
    assert.ok(knows, 'the fixture editor should have reached the server, or this proves nothing');

    const scanned = await server.request('tools/call', {
      name: 'editor_rescan',
      arguments: { projectPath: project },
    });
    const said = textOf(scanned) ?? JSON.stringify(scanned);
    const answer = parseTextContent(scanned);
    assert.deepEqual(asArray(get(answer, 'broughtIn') ?? []).map(String), ['PlannedRun'], said);
    assert.deepEqual(
      reloadsAskedFor,
      ['res://base.gd', 'res://planned_test.gd', 'res://refuses.gd', 'res://uses.gd'],
      `the script declaring the class, then the scripts naming it, and not one that does not name it: ${said}`,
    );
    assert.deepEqual(
      asArray(get(answer, 'dependentsReloaded') ?? []).map(String),
      ['res://planned_test.gd'],
      said,
    );
    const notReloaded = asArray(get(answer, 'dependentsNotReloaded') ?? []);
    const problemOf = (script: string): string =>
      text(get(notReloaded.find((one) => get(one, 'scriptPath') === script) ?? {}, 'problem'));
    assert.deepEqual(
      notReloaded.map((one) => [text(get(one, 'scriptPath')), get(one, 'tool') ?? false]),
      [
        ['res://marked.gd', true],
        ['res://refuses.gd', false],
        ['res://tooling.gd', true],
        ['res://uses.gd', false],
      ],
      said,
    );
    assert.equal(
      problemOf('res://refuses.gd'),
      'it did not compile: Godot answered error 43, Parse error. The editor holds none of what it is compiled against, PlannedRun (res://base.gd), behind its file, so no stale copy is what it fails on.',
      said,
    );
    for (const tool of ['res://marked.gd', 'res://tooling.gd']) {
      assert.match(problemOf(tool), /a @tool script, which runs inside the editor/, said);
    }
    assert.match(problemOf('res://uses.gd'), /the fixture editor refused it/, said);
    assert.equal(get(answer, 'ok'), false, `an editor still holding a stale compile is not ok: ${said}`);
    const note = text(get(answer, 'note'));
    assert.match(
      note,
      /res:\/\/refuses\.gd, res:\/\/uses\.gd, res:\/\/marked\.gd, res:\/\/tooling\.gd name them and could not be reloaded/,
      said,
    );
    assert.match(
      note,
      /For res:\/\/refuses\.gd, res:\/\/uses\.gd: editor_rescan with reloadScript on each, or editor_launch restart\./,
      said,
    );
    assert.match(
      note,
      /For res:\/\/marked\.gd, res:\/\/tooling\.gd, @tool scripts, which run inside the editor and are not reloaded from inside a call: editor_launch restart\./,
      said,
    );

    const asked = parseTextContent(
      await server.request('tools/call', {
        name: 'editor_rescan',
        arguments: { projectPath: project, reloadScript: 'res://refuses.gd', listMembers: true },
      }),
    );
    assert.equal(
      get(asked, 'reloadProblem'),
      'res://refuses.gd did not compile: Godot answered error 43, Parse error. The copy the editor holds was compiled again from the text it was built from, which puts it back as it was, with the members it held before, which listMembers lists. script_diagnostics on it gives the errors. The editor holds none of what it is compiled against, PlannedRun (res://base.gd), behind its file, so no stale copy is what it fails on.',
      JSON.stringify(asked),
    );
    assert.deepEqual(
      [
        get(asked, 'heldBeforeReload'),
        get(asked, 'heldConstantsBeforeReload'),
        get(asked, 'reloadedMethods'),
      ],
      [['run_once'], ['MAX'], undefined],
      `the readings of the copy it kept, and nothing claimed as reloaded: ${JSON.stringify(asked)}`,
    );
    assert.equal(
      get(asked, 'ok'),
      false,
      `a named reload that did not compile is not ok: ${JSON.stringify(asked)}`,
    );
    const refusedByName = parseTextContent(
      await server.request('tools/call', {
        name: 'editor_rescan',
        arguments: { projectPath: project, reloadScript: 'res://uses.gd' },
      }),
    );
    assert.match(
      String(get(refusedByName, 'reloadProblem')),
      /the fixture editor refused it/,
      JSON.stringify(refusedByName),
    );
    assert.equal(
      get(refusedByName, 'ok'),
      false,
      `nor is one the editor refused: ${JSON.stringify(refusedByName)}`,
    );
    const reloadedByName = parseTextContent(
      await server.request('tools/call', {
        name: 'editor_rescan',
        arguments: { projectPath: project, reloadScript: 'res://planned_test.gd' },
      }),
    );
    assert.deepEqual(
      [get(reloadedByName, 'ok'), get(reloadedByName, 'reloadProblem')],
      [true, undefined],
      `and one that reloaded is ok: ${JSON.stringify(reloadedByName)}`,
    );
    assert.equal(get(reloadedByName, 'reloadedAs'), undefined, JSON.stringify(reloadedByName));
    const recased = parseTextContent(
      await server.request('tools/call', {
        name: 'editor_rescan',
        arguments: { projectPath: project, reloadScript: 'res://Planned_Test.gd' },
      }),
    );
    assert.deepEqual(
      [get(recased, 'reloadedAs'), get(recased, 'methodsHeld')],
      ['res://planned_test.gd', 1],
      `a path in another case says which spelling was reloaded: ${JSON.stringify(recased)}`,
    );
    const grown = parseTextContent(
      await server.request('tools/call', {
        name: 'editor_rescan',
        arguments: { projectPath: project, reloadScript: 'res://grown.gd' },
      }),
    );
    assert.deepEqual(
      Object.fromEntries(
        [
          'methodsHeld',
          'methodsAdded',
          'methodsRemoved',
          'constantsHeld',
          'constantsAdded',
          'constantsRemoved',
          'reloadedMethods',
          'reloadedConstants',
          'heldBeforeReload',
          'heldConstantsBeforeReload',
        ].map((field) => [field, get(grown, field)]),
      ),
      {
        methodsHeld: 2,
        methodsAdded: ['sell'],
        methodsRemoved: [],
        constantsHeld: 3,
        constantsAdded: ['Effect.RESALE_GROWS'],
        constantsRemoved: [],
        reloadedMethods: undefined,
        reloadedConstants: undefined,
        heldBeforeReload: undefined,
        heldConstantsBeforeReload: undefined,
      },
      JSON.stringify(grown),
    );
    const listed = parseTextContent(
      await server.request('tools/call', {
        name: 'editor_rescan',
        arguments: { projectPath: project, reloadScript: 'res://grown.gd', listMembers: true },
      }),
    );
    assert.deepEqual(
      [get(listed, 'heldBeforeReload'), get(listed, 'reloadedConstants'), get(listed, 'constantsAdded')],
      [['run_once'], ['Effect.SPENDS', 'Effect.RESALE_GROWS', 'MAX'], ['Effect.RESALE_GROWS']],
      `and the whole lists when asked for, beside what changed: ${JSON.stringify(listed)}`,
    );
    const several = parseTextContent(
      await server.request('tools/call', {
        name: 'editor_rescan',
        arguments: { projectPath: project, reloadScript: ['res://grown.gd', 'base.gd'] },
      }),
    );
    const reloads = asArray(get(several, 'reloads'));
    assert.deepEqual(
      reloads.map((one) => [
        get(one, 'scriptPath'),
        get(one, 'ok'),
        get(one, 'methodsAdded'),
        get(one, 'constantsAdded'),
      ]),
      [
        ['res://grown.gd', true, ['sell'], ['Effect.RESALE_GROWS']],
        ['base.gd', false, undefined, undefined],
      ],
      JSON.stringify(several),
    );
    assert.match(
      String(get(reloads[1], 'reloadProblem')),
      /^res:\/\/base\.gd did not compile/,
      JSON.stringify(several),
    );
    assert.deepEqual(
      [get(several, 'ok'), get(several, 'methodsAdded'), get(several, 'reloadProblem')],
      [false, undefined, undefined],
      `one that failed fails the call, and nothing is answered beside the scan for a list: ${JSON.stringify(several)}`,
    );
    const ownClass = parseTextContent(
      await server.request('tools/call', {
        name: 'editor_rescan',
        arguments: { projectPath: project, reloadScript: 'base.gd' },
      }),
    );
    assert.match(
      String(get(ownClass, 'reloadProblem')),
      /^res:\/\/base\.gd did not compile/,
      JSON.stringify(ownClass),
    );
    assert.equal(
      get(ownClass, 'reloadedAs'),
      undefined,
      `a path given without res:// is not a different spelling: ${JSON.stringify(ownClass)}`,
    );

    for (const tool of ['res://tooling.gd', 'res://marked.gd']) {
      const before = reloadsAskedFor.length;
      const refusedTool = parseTextContent(
        await server.request('tools/call', {
          name: 'editor_rescan',
          arguments: { projectPath: project, reloadScript: tool },
        }),
      );
      assert.equal(
        get(refusedTool, 'reloadProblem'),
        `${tool} is a @tool script, which runs inside the editor, so it is not reloaded from inside a call: editor_launch restart recompiles it.`,
        JSON.stringify(refusedTool),
      );
      assert.equal(reloadsAskedFor.length, before, `and the editor is not asked to reload ${tool}`);
      assert.equal(get(refusedTool, 'ok'), false, JSON.stringify(refusedTool));
    }
    assert.doesNotMatch(
      String(get(ownClass, 'reloadProblem')),
      /If they deny a member of PlannedRun/,
      `a script is not told to reload its own class first: ${JSON.stringify(ownClass)}`,
    );

    const reloadsSoFar = reloadsAskedFor.length;
    const again = await server.request('tools/call', {
      name: 'editor_rescan',
      arguments: { projectPath: project },
    });
    const second = parseTextContent(again);
    assert.equal(
      reloadsAskedFor.length,
      reloadsSoFar,
      `a scan bringing nothing in reloads nothing: ${textOf(again)}`,
    );
    assert.equal(get(second, 'ok'), true, textOf(again) ?? '');
    assert.equal(get(second, 'broughtIn'), undefined, textOf(again) ?? '');
  } finally {
    editor?.terminate();
    await server.stop();
    sweep(project);
  }
}

function reloadRequestReply(args: Record<string, unknown>, id: unknown): Record<string, unknown> {
  const replies = reloadsNamed(args).map((scriptPath) => reloadScriptReply(scriptPath, id));
  if (!Array.isArray(args['scriptPaths'])) {
    return replies[0] ?? {};
  }
  const entries = replies.map((reply) =>
    reply['success'] === true && isRecord(reply['result'])
      ? reply['result']
      : { ok: false, error: reply['error'] },
  );
  return { type: 'tool_result', id, success: true, result: reloadsAnswered(args, entries) };
}

function reloadScriptReply(scriptPath: string, id: unknown): Record<string, unknown> {
  const uncompiled = {
    ok: true,
    failed: 43,
    failedAs: 'Parse error',
    restored: true,
    heldBefore: ['run_once'],
    methods: ['run_once'],
    heldConstantsBefore: ['MAX'],
    constants: ['MAX'],
  };
  if (scriptPath === 'res://uses.gd') {
    return { type: 'tool_result', id, success: false, error: 'the fixture editor refused it' };
  }
  let result: Record<string, unknown> = { ok: true, methods: [] };
  if (scriptPath === 'res://refuses.gd' || scriptPath === 'base.gd') {
    result = uncompiled;
  } else if (scriptPath === 'res://Planned_Test.gd') {
    result = { ok: true, script: 'res://planned_test.gd', methods: ['run_once'] };
  } else if (scriptPath === 'res://grown.gd') {
    result = {
      ok: true,
      heldBefore: ['run_once'],
      methods: ['run_once', 'sell'],
      heldConstantsBefore: ['Effect.SPENDS', 'MAX'],
      constants: ['Effect.SPENDS', 'Effect.RESALE_GROWS', 'MAX'],
    };
  }
  return { type: 'tool_result', id, success: true, result };
}

interface BatchedRescan {
  readonly answer: unknown;
  readonly said: string;
  readonly requests: string[][];
  readonly declaring: string[];
  readonly naming: string[];
}

async function aRescanBringingIn130Classes(costMs: number, answerWaitMs?: number): Promise<BatchedRescan> {
  const port = await reservePort();
  const server = new ServerProcess({
    env: {
      GDHARNESS_BRIDGE_PORT: String(port),
      GODOT_PATH: join(tmpdir(), 'gdharness-no-such-godot'),
      ...(answerWaitMs === undefined ? {} : { GDHARNESS_ANSWER_WAIT_MS: String(answerWaitMs) }),
    },
  });
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-batched-'));
  let editor: WebSocket | null = null;
  try {
    writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
    mkdirSync(join(project, '.godot'), { recursive: true });
    mkdirSync(join(project, 'kit'), { recursive: true });
    const names = Array.from({ length: 130 }, (_, index) => `Batched${String(index).padStart(3, '0')}`);
    for (const name of names) {
      writeFileSync(
        join(project, 'kit', `${name.toLowerCase()}.gd`),
        `class_name ${name}\nextends RefCounted\n`,
      );
    }
    const naming = ['res://u0.gd', 'res://u1.gd', 'res://u2.gd', 'res://u3.gd'];
    for (const script of naming) {
      writeFileSync(join(project, script.slice('res://'.length)), 'extends Node\n\nvar run: Batched000\n');
    }
    const cache = join(project, '.godot', 'global_script_class_cache.cfg');
    const cached = `list=[${names.map((name) => `{\n"class": &"${name}",\n"path": "res://kit/${name.toLowerCase()}.gd"\n}`).join(', ')}]\n`;
    writeFileSync(cache, cached);

    await server.initialize('regression-test');
    const socket = new WebSocket(`ws://127.0.0.1:${port}/godot`);
    editor = socket;
    await new Promise<void>((settle, reject) => {
      socket.once('open', () => {
        settle();
      });
      socket.once('error', reject);
    });

    let holds: string[] = [];
    const requests: string[][] = [];
    let serving = Promise.resolve();
    socket.on('message', (raw: Buffer) => {
      const message: unknown = JSON.parse(String(raw));
      if (!isRecord(message) || message['type'] !== 'tool_invoke') {
        return;
      }
      const tool = String(message['tool']);
      const args = isRecord(message['args']) ? message['args'] : {};
      const answer = async (): Promise<void> => {
        let result: Record<string, unknown> = { ok: true, classes: holds };
        if (tool === 'rescan_filesystem') {
          if (args['statusOnly'] !== true) {
            holds = names;
            writeFileSync(cache, cached);
          }
          result = { ok: true, scanning: false, importing: false, pending: false };
        } else if (tool === 'reload_script') {
          const asked = reloadsNamed(args);
          requests.push(asked);
          await delay(costMs * asked.length);
          result = reloadsAnswered(
            args,
            asked.map((script) => ({ ok: true, script, methods: [] })),
          );
        }
        socket.send(JSON.stringify({ type: 'tool_result', id: message['id'], success: true, result }));
      };
      serving = serving.then(answer);
    });
    socket.send(JSON.stringify(greeting(project)));
    let knows = false;
    for (let waited = 0; waited < 10_000 && !knows; waited += 100) {
      await delay(100);
      const status = await server.request('tools/call', { name: 'editor_status', arguments: {} });
      knows = text(get(parseTextContent(status), 'editor', 'projectPath')) === project;
    }
    assert.ok(knows, 'the fixture editor should have reached the server, or this proves nothing');

    const scanned = await server.request('tools/call', {
      name: 'editor_rescan',
      arguments: { projectPath: project },
    });
    const declaring = names.map((name) => `res://kit/${name.toLowerCase()}.gd`);
    const said = textOf(scanned) ?? JSON.stringify(scanned);
    return { answer: parseTextContent(scanned), said, requests, declaring, naming };
  } finally {
    editor?.terminate();
    await server.stop();
    sweep(project);
  }
}

export async function testARescanReloadsEveryDeclaringScriptOnceInOrder(): Promise<void> {
  const { answer, said, requests, declaring, naming } = await aRescanBringingIn130Classes(0);
  assert.deepEqual(requests.flat(), [...declaring, ...naming], said);
  assert.ok(
    requests.length > 2 && requests.every((asked) => asked.length <= 64),
    `130 scripts in requests of at most 64: ${JSON.stringify(requests.map((asked) => asked.length))}`,
  );
  assert.equal(get(answer, 'ok'), true, said);
}

export async function testAListOfSlowReloadsIsWaitedOut(): Promise<void> {
  const { answer, said, naming } = await aRescanBringingIn130Classes(40, 1000);
  assert.equal(get(answer, 'ok'), true, said);
  assert.deepEqual(asArray(get(answer, 'dependentsReloaded') ?? []).map(String), naming, said);
  assert.equal(get(answer, 'dependentsNotReloaded'), undefined, said);
}
