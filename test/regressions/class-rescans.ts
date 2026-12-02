import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { readClassNote } from '../../src/class-note.js';
import { greeting } from '../support/greeting.js';
import { asArray, asNumber, get, text } from '../support/json.js';
import { isRecord, parseTextContent, textOf } from '../support/json-rpc.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { delay } from '../support/regression/waiting.js';
import { reservePort, ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

/**
 * A rescan that brings a class in reloads the scripts naming it.
 *
 * The scan updates what the editor knows about files, not what it has compiled from them, so a
 * script extending a new base class, compiled while the editor could not see the class, went on
 * reporting "Could not find base class" after the rescan answered clean. Measured downstream, where
 * reloading the one script by hand cleared it.
 *
 * The fixture editor cannot see the class until it scans. One script extends it and reloads, one
 * uses it as a type and refuses to reload, one declares it, one only carries a word like it, one
 * names it in a comment and in strings only, and a @tool script uses it. The reloads asked for are
 * exactly the two plain scripts using it in code, and the @tool one is named as left alone. A
 * comment naming a class once had the editor addon's own tool executor reloaded mid-call, and the
 * Linux editor died of it. A second scan brings nothing in and reloads nothing, so a server
 * reloading on every scan fails there.
 */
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
    // Refused the way the editor addon refuses one that does not compile: a call that ran, with
    // Godot's error and the readings of the copy it kept.
    writeFileSync(join(project, 'refuses.gd'), 'extends Node\n\nvar run: PlannedRun\n');
    writeFileSync(join(project, 'other.gd'), 'extends Node\n\nvar planned := 1\n');
    // The name in prose and in text only, which is not a use: reloading on a comment is how the
    // editor addon's own tool executor was reloaded mid-call and took a Linux editor down.
    writeFileSync(
      join(project, 'note.gd'),
      'extends Node\n# PlannedRun is described here\nvar label := "PlannedRun"\nvar doc := """\nPlannedRun\n"""\n',
    );
    // A use in a @tool script, which runs inside the editor and is left for a restart, and one whose
    // @tool shares its line with another annotation, which is a tool script all the same.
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

    // Blind to the new class until a scan, which is the state a class written while another engine
    // imported it leaves the editor in. The scan brings it in and writes the cache from the list.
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
      // Nothing held behind its file, as the editor addon answers for scripts it compiled from disk.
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
    // Answered as a call that ran, and still not a reload: the methods it carries are what the copy
    // kept, and counting them as reloaded is the mistake this guards.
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
    // Each with the remedy that fits it: reloadScript for the two it tried, which refuses a @tool
    // script and so is never offered for one.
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

    // The same refusal asked for by name: the readings of the copy it kept, and the class the file
    // names as the one to reload first.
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
    // #775: a reload asked for by name that did not happen is not ok, whichever way it failed, and
    // one that did happen still is. uses.gd is refused the way a script that is not there is: as a
    // failed call with its reason.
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
    // #947: a reload answers with what it changed, not with every member twice. A script's reload
    // answered two lists of about six hundred constants around the one enum member it added.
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
    // #1343: several at once, as a refresh note names them, each answered as one script is.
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
    // The declaring script asked for without res://. Its file names only its own class, which is not
    // one to reload first: spelled this way it passed for one, and the script was told to reload itself.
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

    // A @tool script asked for by name is refused before the editor is asked, as the dependents are,
    // the one-line annotation included.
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

    // Nothing brought in the second time, so nothing is reloaded and the scan is clean.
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

/** A rescan that brought 130 classes in: what it answered and the reloads each request named. */
interface BatchedRescan {
  readonly answer: unknown;
  readonly said: string;
  readonly requests: string[][];
  readonly declaring: string[];
  readonly naming: string[];
}

/**
 * A rescan bringing 130 classes in, more than one reload request carries, with four scripts naming
 * the first. The fixture editor serves one request at a time, as the editor's main thread does,
 * and spends [param costMs] on each script a reload names. [param answerWaitMs] sets the server's
 * answer wait.
 */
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

/**
 * A rescan bringing in more classes than one reload request carries sends every declaring script
 * once, in order, before the scripts naming them. A build leaving out the last script of every
 * request passed every other rescan regression, since each has a single declaring script.
 */
export async function testARescanReloadsEveryDeclaringScriptOnceInOrder(): Promise<void> {
  const { answer, said, requests, declaring, naming } = await aRescanBringingIn130Classes(0);
  assert.deepEqual(requests.flat(), [...declaring, ...naming], said);
  assert.ok(
    requests.length > 2 && requests.every((asked) => asked.length <= 64),
    `130 scripts in requests of at most 64: ${JSON.stringify(requests.map((asked) => asked.length))}`,
  );
  assert.equal(get(answer, 'ok'), true, said);
}

/**
 * A list of reloads gets the answer wait of each script in it. Waited for as one, a list of 64
 * scripts at 40 ms each ran past a one-second wait: the server sent the next list while the editor
 * was still on the first, and the scripts naming the classes timed out behind them, answered as
 * not reloaded though every one compiled.
 */
export async function testAListOfSlowReloadsIsWaitedOut(): Promise<void> {
  const { answer, said, naming } = await aRescanBringingIn130Classes(40, 1000);
  assert.equal(get(answer, 'ok'), true, said);
  assert.deepEqual(asArray(get(answer, 'dependentsReloaded') ?? []).map(String), naming, said);
  assert.equal(get(answer, 'dependentsNotReloaded'), undefined, said);
}

/** The scripts a reload_script request names, one under scriptPath or a list under scriptPaths. */
function reloadsNamed(args: Record<string, unknown>): string[] {
  const listed = args['scriptPaths'];
  return Array.isArray(listed) ? listed.map(String) : [String(args['scriptPath'])];
}

/** The result of a reload_script request from each script's own [param answers], in the form asked. */
function reloadsAnswered(
  args: Record<string, unknown>,
  answers: Record<string, unknown>[],
): Record<string, unknown> {
  return Array.isArray(args['scriptPaths']) ? { ok: true, reloads: answers } : (answers[0] ?? {});
}

/** The fixture editor's whole reply to a reload_script request, one script or a list. */
function reloadRequestReply(args: Record<string, unknown>, id: unknown): Record<string, unknown> {
  const replies = reloadsNamed(args).map((scriptPath) => reloadScriptReply(scriptPath, id));
  if (!Array.isArray(args['scriptPaths'])) {
    return replies[0] ?? {};
  }
  // A script the editor refuses alone is one refused entry in a list.
  const entries = replies.map((reply) =>
    reply['success'] === true && isRecord(reply['result'])
      ? reply['result']
      : { ok: false, error: reply['error'] },
  );
  return { type: 'tool_result', id, success: true, result: reloadsAnswered(args, entries) };
}

/** The fixture editor's answer to reload_script: refused, uncompiled, under the spelling on disk, grown or empty. */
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
  // base.gd refused as asked for without res://, the spelling reloadScript also takes.
  // And one in another case than the file, answered under the spelling on disk as
  // the editor addon answers it.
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

/**
 * A script that fails to compile against a class the editor holds behind its file has that class
 * reloaded first, and is tried again.
 *
 * Reported downstream: an addon update added a class, and gave another a constant and a static
 * method, both used by the loader. The rescan brought the new class in, and the loader would not
 * reload. The answer said the loader named the new classes and could not be reloaded, which sent
 * the caller after classes that were fine. The editor still held the changed class as it was before
 * the update. Reloading it and then the loader cleared it, four calls later.
 *
 * The fixture editor holds manifest.gd behind its file until it is reloaded, and fails the loader
 * while it does. A loader broken in itself is still refused, and its problem says no script it is
 * compiled against was held behind, so a pass that reloads nothing first and blames nothing fails.
 */
export async function testAScriptFailingOnAClassHeldBehindIsReloadedAfterIt(): Promise<void> {
  const port = await reservePort();
  const server = new ServerProcess({
    env: { GDHARNESS_BRIDGE_PORT: String(port), GODOT_PATH: join(tmpdir(), 'gdharness-no-such-godot') },
  });
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-held-behind-'));
  let editor: WebSocket | null = null;
  try {
    writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
    mkdirSync(join(project, '.godot'), { recursive: true });
    mkdirSync(join(project, 'kit'), { recursive: true });
    writeFileSync(
      join(project, 'kit', 'manifest.gd'),
      'class_name ToolManifest\nextends RefCounted\n\nconst REFUSED := 1\n\n\nstatic func who_of() -> int:\n\treturn 0\n',
    );
    writeFileSync(join(project, 'kit', 'menu.gd'), 'class_name ToolMenu\nextends RefCounted\n');
    writeFileSync(
      join(project, 'kit', 'loader.gd'),
      'extends Node\n\nvar menu: ToolMenu\n\n\nfunc _ready() -> void:\n\tprint(ToolManifest.REFUSED, ToolManifest.who_of())\n',
    );
    const cache = join(project, '.godot', 'global_script_class_cache.cfg');
    const entry = (name: string, path: string): string => `{\n"class": &"${name}",\n"path": "${path}"\n}`;
    writeFileSync(cache, `list=[${entry('ToolManifest', 'res://kit/manifest.gd')}]\n`);

    await server.initialize('regression-test');
    const socket = new WebSocket(`ws://127.0.0.1:${port}/godot`);
    editor = socket;
    await new Promise<void>((settle, reject) => {
      socket.once('open', () => {
        settle();
      });
      socket.once('error', reject);
    });

    let holds = ['ToolManifest'];
    let manifestBehind = true;
    let loaderBroken = false;
    let behindRefused = false;
    const reloadsAskedFor: string[] = [];
    const behindAskedOf: string[][] = [];
    /** The answer to a reload of one script, which the manifest's own reload ends the wait on. */
    const answerAReload = (scriptPath: string): Record<string, unknown> => {
      reloadsAskedFor.push(scriptPath);
      if (scriptPath === 'res://kit/manifest.gd') {
        manifestBehind = false;
        return {
          ok: true,
          script: scriptPath,
          heldBefore: [],
          methods: ['who_of'],
          heldConstantsBefore: [],
          constants: ['REFUSED'],
        };
      }
      if (manifestBehind || loaderBroken) {
        return {
          ok: true,
          script: scriptPath,
          failed: 43,
          failedAs: 'Parse error',
          restored: true,
          heldBefore: ['_ready'],
          methods: ['_ready'],
          heldConstantsBefore: [],
          constants: [],
        };
      }
      return { ok: true, script: scriptPath, heldBefore: ['_ready'], methods: ['_ready'] };
    };
    /** The answer to one call. A scan brings the menu class in and writes the cache from the list. */
    const answerACall = (tool: string, args: Record<string, unknown>): Record<string, unknown> => {
      if (tool === 'rescan_filesystem' && args['statusOnly'] !== true) {
        holds = ['ToolManifest', 'ToolMenu'];
        writeFileSync(
          cache,
          `list=[${entry('ToolManifest', 'res://kit/manifest.gd')}, ${entry('ToolMenu', 'res://kit/menu.gd')}]\n`,
        );
        return { ok: true, scanning: false, importing: false, pending: false };
      }
      if (tool === 'rescan_filesystem' || tool === 'scan_status') {
        return { ok: true, scanning: false, importing: false, pending: false };
      }
      if (tool === 'scripts_behind') {
        const asked = asArray(args['scriptPaths']).map(String);
        behindAskedOf.push(asked);
        return {
          ok: true,
          behind: manifestBehind ? asked.filter((path) => path === 'res://kit/manifest.gd') : [],
          unsavedInEditor: [],
        };
      }
      if (tool === 'reload_script') {
        return reloadsAnswered(args, reloadsNamed(args).map(answerAReload));
      }
      return { ok: true, classes: holds };
    };
    socket.on('message', (raw: Buffer) => {
      const message: unknown = JSON.parse(String(raw));
      if (!isRecord(message) || message['type'] !== 'tool_invoke') {
        return;
      }
      const tool = String(message['tool']);
      const args = isRecord(message['args']) ? message['args'] : {};
      const result = answerACall(tool, args);
      if (tool === 'scripts_behind' && behindRefused) {
        socket.send(
          JSON.stringify({
            type: 'tool_result',
            id: message['id'],
            success: false,
            error: 'a stand-in refusal',
          }),
        );
        return;
      }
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
    const rescan = async (more: Record<string, unknown> = {}): Promise<{ said: string; answer: unknown }> => {
      const response = await server.request('tools/call', {
        name: 'editor_rescan',
        arguments: { projectPath: project, ...more },
      });
      return { said: textOf(response) ?? JSON.stringify(response), answer: parseTextContent(response) };
    };
    const manifestFirst = {
      scriptPath: 'res://kit/manifest.gd',
      reloadedFor: 'res://kit/loader.gd',
      methodsAdded: ['who_of'],
      constantsAdded: ['REFUSED'],
    };

    const scanned = await rescan();
    assert.deepEqual(
      reloadsAskedFor,
      ['res://kit/menu.gd', 'res://kit/loader.gd', 'res://kit/manifest.gd', 'res://kit/loader.gd'],
      `the new class, the loader, then the class it is compiled against, then the loader again: ${scanned.said}`,
    );
    assert.deepEqual(
      behindAskedOf,
      [['res://kit/manifest.gd', 'res://kit/menu.gd']],
      `the editor is asked about every script the loader is compiled against: ${scanned.said}`,
    );
    assert.deepEqual(get(scanned.answer, 'reloadedFirst'), [manifestFirst], scanned.said);
    assert.deepEqual(get(scanned.answer, 'dependentsReloaded'), ['res://kit/loader.gd'], scanned.said);
    assert.equal(get(scanned.answer, 'dependentsNotReloaded'), undefined, scanned.said);
    assert.equal(get(scanned.answer, 'ok'), true, scanned.said);

    // A loader broken in itself, with nothing held behind: still refused, and nothing blamed.
    loaderBroken = true;
    reloadsAskedFor.length = 0;
    const broken = await rescan({ reloadScript: 'res://kit/loader.gd' });
    assert.deepEqual(reloadsAskedFor, ['res://kit/loader.gd'], broken.said);
    assert.match(
      text(get(broken.answer, 'reloadProblem')),
      / The editor holds none of what it is compiled against, ToolManifest \(res:\/\/kit\/manifest\.gd\), ToolMenu \(res:\/\/kit\/menu\.gd\), behind their files, so no stale copy is what it fails on\.$/,
      broken.said,
    );
    assert.equal(get(broken.answer, 'reloadedFirst'), undefined, broken.said);
    assert.equal(get(broken.answer, 'ok'), false, broken.said);

    // And by name, with the class behind again: reloaded first, then the loader.
    loaderBroken = false;
    manifestBehind = true;
    reloadsAskedFor.length = 0;
    const byName = await rescan({ reloadScript: 'res://kit/loader.gd' });
    assert.deepEqual(
      reloadsAskedFor,
      ['res://kit/loader.gd', 'res://kit/manifest.gd', 'res://kit/loader.gd'],
      byName.said,
    );
    assert.deepEqual(get(byName.answer, 'reloadedFirst'), [manifestFirst], byName.said);
    assert.deepEqual(
      [get(byName.answer, 'ok'), get(byName.answer, 'reloadProblem')],
      [true, undefined],
      byName.said,
    );

    // An editor that will not say what it holds behind is said to, rather than read as holding
    // nothing: the refusal left the problem with no word on the scripts the loader is built on. The
    // advice on order stays beside it, since reading the errors is then the one way to find such a
    // class.
    loaderBroken = true;
    behindRefused = true;
    reloadsAskedFor.length = 0;
    const unasked = await rescan({ reloadScript: 'res://kit/loader.gd' });
    assert.deepEqual(reloadsAskedFor, ['res://kit/loader.gd'], unasked.said);
    assert.match(
      text(get(unasked.answer, 'reloadProblem')),
      / Whether the editor holds the scripts it is compiled against behind their files could not be checked: the editor would not say: a stand-in refusal\. If they deny a member of \w+ .*that its file declares, the editor's copy of that class is behind: reload that class first with reloadScript and then this script, the order that cleared it in the one project that has met this\.$/,
      unasked.said,
    );
    assert.equal(get(unasked.answer, 'ok'), false, unasked.said);
  } finally {
    editor?.terminate();
    await server.stop();
    sweep(project);
  }
}

/**
 * project_import refresh_classes says what its own engine could not know, and what the editor holds
 * behind its files.
 *
 * Reported downstream: the rebuild's engine loaded the old class list when it started and compiled
 * the autoloads against it after answering, so an autoload depending on a class the rebuild had just
 * added failed there, and the answer said that correct autoload did not compile and every run would
 * start without it until it was fixed. A fresh engine compiled it cleanly. The same answer said
 * nothing of a changed class the editor still held in its old shape.
 *
 * guard.gd uses the class the rebuild adds and broken.gd names nothing that exists, so the second
 * engine has to clear the one and keep the other: a note that drops every "did not compile" passes
 * the first and fails the second.
 */
export async function testARebuildSaysWhatItsOwnEngineCouldNotKnow(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('rebuild engine staleness regression skipped (Godot not found)');
    return;
  }
  const port = await reservePort();
  const server = new ServerProcess({ env: { GDHARNESS_BRIDGE_PORT: String(port), GODOT_PATH: godotPath } });
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-rebuild-stale-'));
  let editor: WebSocket | null = null;
  try {
    writeFileSync(
      join(project, 'project.godot'),
      'config_version=5\n\n[autoload]\n\nGuard="*res://boot/guard.gd"\nBroken="*res://boot/broken.gd"\n',
    );
    mkdirSync(join(project, '.godot'), { recursive: true });
    mkdirSync(join(project, 'kit'), { recursive: true });
    mkdirSync(join(project, 'boot'), { recursive: true });
    writeFileSync(join(project, 'kit', 'manifest.gd'), 'class_name ToolManifest\nextends RefCounted\n');
    writeFileSync(join(project, 'kit', 'menu.gd'), 'class_name ToolMenu\nextends RefCounted\n');
    writeFileSync(
      join(project, 'boot', 'guard.gd'),
      'extends Node\n\n\nfunc _ready() -> void:\n\tprint(ToolMenu.new())\n',
    );
    writeFileSync(
      join(project, 'boot', 'broken.gd'),
      'extends Node\n\n\nfunc _ready() -> void:\n\tprint(NoSuchThing)\n',
    );
    writeFileSync(
      join(project, '.godot', 'global_script_class_cache.cfg'),
      'list=[{\n"base": &"RefCounted",\n"class": &"ToolManifest",\n"icon": "",\n"is_abstract": false,\n"is_tool": false,\n"language": &"GDScript",\n"path": "res://kit/manifest.gd"\n}]\n',
    );
    await server.initialize('regression-test');
    const refresh = async (): Promise<{ said: string; answer: unknown }> => {
      const response = await server.request(
        'tools/call',
        { name: 'project_import', arguments: { projectPath: project, op: 'refresh_classes' } },
        180_000,
      );
      return { said: textOf(response) ?? JSON.stringify(response), answer: parseTextContent(response) };
    };

    const rebuilt = await refresh();
    assert.deepEqual(get(rebuilt.answer, 'staleInThisEngine'), ['ToolMenu'], rebuilt.said);
    const note = text(get(rebuilt.answer, 'engine_messages_after_answer_note'));
    assert.match(
      note,
      /^The engine that rebuilt the class list loaded the old one when it started, which did not hold ToolMenu, and compiled the autoloads against it after answering, so its errors naming that class are its own and not the scripts'\. A second engine started on the rebuilt list ran the autoloads and reported what is under autoloadsOnTheRebuiltList\./,
      rebuilt.said,
    );
    assert.match(note, /res:\/\/boot\/broken\.gd did not compile/, rebuilt.said);
    assert.doesNotMatch(note, /res:\/\/boot\/guard\.gd did not compile/, rebuilt.said);
    const recompiled = asArray(get(rebuilt.answer, 'autoloadsOnTheRebuiltList')).map((one) =>
      text(get(one, 'text')),
    );
    assert.ok(
      recompiled.some((line) => line.includes('NoSuchThing')),
      `the second engine still reports what is broken: ${rebuilt.said}`,
    );
    assert.ok(
      !recompiled.some((line) => line.includes('ToolMenu')),
      `and not the class it now knows: ${rebuilt.said}`,
    );

    // With an editor holding ToolManifest compiled from an older text: no change to the list, and
    // named all the same.
    const socket = new WebSocket(`ws://127.0.0.1:${port}/godot`);
    editor = socket;
    await new Promise<void>((settle, reject) => {
      socket.once('open', () => {
        settle();
      });
      socket.once('error', reject);
    });
    let behindRefused = false;
    let menuBehind = false;
    socket.on('message', (raw: Buffer) => {
      const message: unknown = JSON.parse(String(raw));
      if (!isRecord(message) || message['type'] !== 'tool_invoke') {
        return;
      }
      const tool = String(message['tool']);
      const args = isRecord(message['args']) ? message['args'] : {};
      if (tool === 'scripts_behind' && behindRefused) {
        socket.send(
          JSON.stringify({
            type: 'tool_result',
            id: message['id'],
            success: false,
            error: 'a stand-in refusal',
          }),
        );
        return;
      }
      const result =
        tool === 'scripts_behind'
          ? {
              ok: true,
              behind: asArray(args['scriptPaths'])
                .map(String)
                .filter(
                  (path) => path === 'res://kit/manifest.gd' || (menuBehind && path === 'res://kit/menu.gd'),
                ),
              unsavedInEditor: [],
            }
          : tool === 'global_classes'
            ? { ok: true, classes: ['ToolManifest', 'ToolMenu'] }
            : { ok: true, scanning: false, importing: false, pending: false };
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
    const withEditor = await refresh();
    assert.deepEqual(
      get(withEditor.answer, 'heldBehindInEditor'),
      [{ className: 'ToolManifest', scriptPath: 'res://kit/manifest.gd' }],
      withEditor.said,
    );
    assert.match(
      text(get(withEditor.answer, 'note')),
      /The editor holds ToolManifest compiled from a text its file no longer has.*editor_rescan with reloadScript set to res:\/\/kit\/manifest\.gd reloads it/,
      withEditor.said,
    );
    // The list the second rebuild started with held ToolMenu, so nothing is its engine's own.
    assert.equal(get(withEditor.answer, 'staleInThisEngine'), undefined, withEditor.said);

    // An editor that will not say what it holds behind is said not to have, rather than answered
    // as holding nothing: a check that timed out read the same as a clean project.
    behindRefused = true;
    const unasked = await refresh();
    assert.deepEqual(
      [get(unasked.answer, 'heldBehindInEditor'), get(unasked.answer, 'heldBehindUnchecked')],
      [undefined, 'the editor would not say: a stand-in refusal'],
      unasked.said,
    );

    // #1343: two behind are one call, given as the list reloadScript takes.
    behindRefused = false;
    menuBehind = true;
    const twoBehind = await refresh();
    assert.match(
      text(get(twoBehind.answer, 'note')),
      /The editor holds ToolManifest, ToolMenu compiled from texts their files no longer have.*editor_rescan with reloadScript set to \["res:\/\/kit\/manifest\.gd","res:\/\/kit\/menu\.gd"\] reloads each,/,
      twoBehind.said,
    );
  } finally {
    editor?.terminate();
    await server.stop();
    sweep(project);
  }
}

/**
 * A rescan the editor does not answer in time is a busy editor, and what its scan brings in is
 * reloaded by the next rescan.
 *
 * Reported downstream: a kit install put a new class into an addon folder of a project whose hidden
 * editor had been up for eight hours, and editor_rescan came back as an error, "timed out after
 * 30000ms", with a scan ending a moment after the call was sent. A hidden editor imports what a
 * scan finds on the thread that answers, so nothing answers until the import is over. The scripts
 * naming the class were never reloaded, since the rescan had given up, and by the next rescan the
 * editor held the class and nothing marked it as new: diagnostics read it undeclared until a
 * restart.
 *
 * The fixture editor imports what a scan finds by holding every request until the import is over,
 * and holds a list without the class until then. The first import outlasts the rescan, and the
 * second rescan has to reload the script naming the class although its own scan brought nothing
 * in. A third reloads nothing, so a server reloading on every scan fails there. A fourth is given
 * room for an import longer than the wait for any one answer, so its start and its first look at
 * the scan both go unanswered, and it has to finish the job itself.
 */
export async function testARescanTheEditorDidNotAnswerIsFinishedByTheNext(): Promise<void> {
  const port = await reservePort();
  // Every wait below is set against the wait for one answer, shortened from its thirty seconds.
  const server = new ServerProcess({
    env: {
      GDHARNESS_BRIDGE_PORT: String(port),
      GODOT_PATH: join(tmpdir(), 'gdharness-no-such-godot'),
      GDHARNESS_ANSWER_WAIT_MS: '3000',
    },
  });
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-unanswered-scan-'));
  let editor: WebSocket | null = null;
  const editorPid = 424_242;
  try {
    writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
    mkdirSync(join(project, '.godot'), { recursive: true });
    mkdirSync(join(project, 'addons', 'kit', 'licences'), { recursive: true });
    writeFileSync(
      join(project, 'addons', 'kit', 'licences', 'licences.gd'),
      'class_name SharedLicences\nextends RefCounted\n',
    );
    writeFileSync(
      join(project, 'gate.gd'),
      'extends Node\n\n\nfunc _ready() -> void:\n\tprint(SharedLicences)\n',
    );

    await server.initialize('regression-test');
    const socket = new WebSocket(`ws://127.0.0.1:${port}/godot`);
    editor = socket;
    await new Promise<void>((settle, reject) => {
      socket.once('open', () => {
        settle();
      });
      socket.once('error', reject);
    });
    // The classes the editor holds, and what its next scan imports: a scan that finds something sets
    // off an import that holds every request until it is over, and the requests are then answered
    // in order, as an editor importing on the thread that answers answers them.
    let holds: string[] = [];
    let imports: { classes: string[]; ms: number } | null = null;
    let importing = false;
    const held: Array<() => void> = [];
    let completed = 1;
    let startsAskedFor = 0;
    const reloadsAskedFor: string[] = [];
    const finishImport = (brought: readonly string[]): void => {
      importing = false;
      holds = [...holds, ...brought];
      for (const answerHeld of held.splice(0)) {
        answerHeld();
      }
    };
    /** How to answer a call that is no scan asked for. */
    const respondToAnotherCall = (
      tool: string,
      args: Record<string, unknown>,
      answer: (result: Record<string, unknown>) => void,
    ): (() => void) => {
      if (tool === 'rescan_filesystem' || tool === 'scan_status') {
        return () => {
          answer({ ok: true, scanning: false, importing: false, scansCompleted: completed });
        };
      }
      if (tool === 'global_classes') {
        return () => {
          answer({ ok: true, classes: holds });
        };
      }
      return () => {
        if (tool === 'reload_script') {
          reloadsAskedFor.push(...reloadsNamed(args));
        }
        answer({ ok: true, methods: [] });
      };
    };
    /** Counts a scan asked for and returns how to answer it, or null after holding the answer for the import it begins. */
    const respondToAScanAsked = (answer: (result: Record<string, unknown>) => void): (() => void) | null => {
      startsAskedFor += 1;
      const before = completed;
      completed += 1;
      const respond = (): void => {
        answer({
          ok: true,
          started: true,
          scanning: false,
          importing: false,
          scansCompletedBefore: before,
          scansCompleted: before + 1,
        });
      };
      const found = imports;
      imports = null;
      if (found === null) {
        return respond;
      }
      importing = true;
      held.push(respond);
      if (Number.isFinite(found.ms)) {
        setTimeout(() => {
          finishImport(found.classes);
        }, found.ms);
      }
      return null;
    };
    socket.on('message', (raw: Buffer) => {
      const message: unknown = JSON.parse(String(raw));
      if (!isRecord(message) || message['type'] !== 'tool_invoke') {
        return;
      }
      const tool = String(message['tool']);
      const args = isRecord(message['args']) ? message['args'] : {};
      const answer = (result: Record<string, unknown>): void => {
        socket.send(JSON.stringify({ type: 'tool_result', id: message['id'], success: true, result }));
      };
      let respond: () => void;
      if (tool === 'rescan_filesystem' && args['statusOnly'] !== true) {
        const scanRespond = respondToAScanAsked(answer);
        if (scanRespond === null) {
          return;
        }
        respond = scanRespond;
      } else {
        respond = respondToAnotherCall(tool, args, answer);
      }
      if (importing) {
        held.push(respond);
      } else {
        respond();
      }
    });
    socket.send(JSON.stringify(greeting(project, { editor_pid: editorPid })));
    let knows = false;
    for (let waited = 0; waited < 10_000 && !knows; waited += 100) {
      await delay(100);
      const status = await server.request('tools/call', { name: 'editor_status', arguments: {} });
      knows = text(get(parseTextContent(status), 'editor', 'projectPath')) === project;
    }
    assert.ok(knows, 'the fixture editor should have reached the server, or this proves nothing');

    const rescan = async (budget?: number): Promise<{ said: string; answer: unknown }> => {
      const response = await server.request(
        'tools/call',
        {
          name: 'editor_rescan',
          arguments: { projectPath: project, ...(budget === undefined ? {} : { timeoutMs: budget }) },
        },
        (budget ?? 30_000) + 60_000,
      );
      return { said: textOf(response) ?? JSON.stringify(response), answer: parseTextContent(response) };
    };

    // An import longer than the whole wait.
    imports = { classes: ['SharedLicences'], ms: Number.POSITIVE_INFINITY };
    const unanswered = await rescan(5_000);
    assert.equal(startsAskedFor, 1, `the scan was asked for: ${unanswered.said}`);
    assert.equal(
      get(unanswered.answer, 'stillWorking'),
      true,
      `an unanswered start is a busy editor: ${unanswered.said}`,
    );
    assert.equal(get(unanswered.answer, 'ok'), false, unanswered.said);
    assert.match(
      text(get(unanswered.answer, 'note')),
      /took the rescan in and did not answer it.*Scripts naming SharedLicences, which the editor could not see before this scan/,
      unanswered.said,
    );
    assert.deepEqual(
      readClassNote(project)?.unseenBeforeAnUnfinishedScan,
      { editorPid, classes: ['SharedLicences'] },
      'and what the editor could not see is noted for the next server, against this editor',
    );
    assert.deepEqual(reloadsAskedFor, [], 'nothing is reloaded while the scan is not known to be over');

    // Asked again while that import is still going, so the question whether the editor is busy goes
    // unanswered as well: an editor importing, to be waited out rather than scanned over.
    setTimeout(() => {
      finishImport(['SharedLicences']);
    }, 8_000);
    const finished = await rescan(20_000);
    assert.ok(
      asNumber(get(finished.answer, 'waitedForEditorScanMs') ?? 0) >= 6_000,
      `the import is waited out before the scan is asked for: ${finished.said}`,
    );
    assert.deepEqual(
      asArray(get(finished.answer, 'broughtIn') ?? []).map(String),
      ['SharedLicences'],
      `the class the unanswered scan brought in is counted by the next: ${finished.said}`,
    );
    assert.deepEqual(
      reloadsAskedFor,
      ['res://addons/kit/licences/licences.gd', 'res://gate.gd'],
      `and the script declaring it is reloaded, then the script naming it: ${finished.said}`,
    );
    assert.equal(get(finished.answer, 'ok'), true, finished.said);
    assert.equal(
      readClassNote(project)?.unseenBeforeAnUnfinishedScan,
      undefined,
      'and the note is taken down once the scan is seen to be over',
    );

    const again = await rescan();
    assert.deepEqual(
      reloadsAskedFor,
      ['res://addons/kit/licences/licences.gd', 'res://gate.gd'],
      `a scan bringing nothing in reloads nothing: ${again.said}`,
    );
    assert.equal(get(again.answer, 'broughtIn'), undefined, again.said);

    // An import shorter than a wait given room for it, and longer than the wait for one answer:
    // the start and the first look at the scan both go unanswered, and the rescan finishes the job
    // itself once the editor is free.
    mkdirSync(join(project, 'addons', 'kit', 'spots'), { recursive: true });
    writeFileSync(
      join(project, 'addons', 'kit', 'spots', 'spots.gd'),
      'class_name SharedSpots\nextends RefCounted\n',
    );
    writeFileSync(
      join(project, 'board.gd'),
      'extends Node\n\n\nfunc _ready() -> void:\n\tprint(SharedSpots)\n',
    );
    imports = { classes: ['SharedSpots'], ms: 7_000 };
    const outlasted = await rescan(15_000);
    assert.equal(
      get(outlasted.answer, 'stillWorking'),
      false,
      `the wait outlasts the import: ${outlasted.said}`,
    );
    assert.deepEqual(
      asArray(get(outlasted.answer, 'broughtIn') ?? []).map(String),
      ['SharedSpots'],
      `and counts what the import brought in: ${outlasted.said}`,
    );
    assert.deepEqual(
      reloadsAskedFor,
      [
        'res://addons/kit/licences/licences.gd',
        'res://gate.gd',
        'res://addons/kit/spots/spots.gd',
        'res://board.gd',
      ],
      `and reloads the script declaring it, then the script naming it: ${outlasted.said}`,
    );
    assert.equal(get(outlasted.answer, 'ok'), true, outlasted.said);
  } finally {
    editor?.terminate();
    await server.stop();
    sweep(project);
  }
}

/**
 * A repair that could not run is not reported as one.
 *
 * The editor writes the class cache at the end of a scan from the list it is holding, not from the
 * files, so an editor blind to a class the cache holds writes a cache without it over the correct
 * one. Downstream, an editor that had been short of the file since it started lost six classes to
 * one rescan. The answer now rebuilds the cache from the files rather than telling the caller to,
 * and names what came back under `cacheRestored`.
 *
 * The rebuild is a headless engine, so it is a thing that can fail: no engine on the machine, a
 * project it will not open, a script that no longer declares the class. Claiming the repair anyway
 * would be the same fault this whole area keeps producing, an answer accurate enough to be believed
 * and not accurate enough to be right, and worse than the loss because a caller who reads
 * `cacheRestored` stops looking. This server has no engine, so the rebuild cannot run, and what is
 * asserted is that the loss is named, the repair is not claimed, and `ok` is false.
 *
 * A scan that loses nothing sits beside it, because a server that had stopped scanning at all would
 * satisfy the first half on its own.
 */
export async function testARepairThatCouldNotRunIsNotReported(): Promise<void> {
  const port = await reservePort();
  const server = new ServerProcess({
    // Named rather than left to the machine: with an engine on PATH the rebuild would run and the
    // case would be asserting the opposite of what it says, on some machines only.
    env: { GDHARNESS_BRIDGE_PORT: String(port), GODOT_PATH: join(tmpdir(), 'gdharness-no-such-godot') },
  });
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-shortening-'));
  let editor: WebSocket | null = null;
  try {
    writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
    mkdirSync(join(project, '.godot'), { recursive: true });
    writeFileSync(join(project, 'hero.gd'), 'class_name Hero\nextends Node\n');
    writeFileSync(join(project, 'squire.gd'), 'class_name Squire\nextends Node\n');
    writeFileSync(
      join(project, '.godot', 'global_script_class_cache.cfg'),
      'list=[{\n"class": &"Hero",\n"path": "res://hero.gd"\n}, {\n"class": &"Squire",\n"path": "res://squire.gd"\n}]\n',
    );

    await server.initialize('regression-test');
    const socket = new WebSocket(`ws://127.0.0.1:${port}/godot`);
    editor = socket;
    await new Promise<void>((settle, reject) => {
      socket.once('open', () => {
        settle();
      });
      socket.once('error', reject);
    });

    const cache = join(project, '.godot', 'global_script_class_cache.cfg');
    let scans = 0;
    // The editor is holding one of the two classes the cache holds, which is the state that costs
    // the other one. Told to hold both, the same editor is one a scan takes nothing from.
    let holds = ['Hero'];
    // What the editor holds once it has scanned, when the scan changes it: the engine registers a
    // script's class by removing whatever it held for that path first, so a renamed class_name is
    // replaced rather than kept.
    let holdsAfterScan: string[] | null = null;
    const declaredAt: Record<string, string> = { Page: 'res://squire.gd' };
    let stillScanning = false;
    socket.on('message', (raw: Buffer) => {
      const message: unknown = JSON.parse(String(raw));
      if (!isRecord(message) || message['type'] !== 'tool_invoke') {
        return;
      }
      const tool = String(message['tool']);
      const args = isRecord(message['args']) ? message['args'] : {};
      // The polls that follow a scan carry statusOnly and start nothing, so counting them would
      // say a scan happened when what happened was a look at one. The scan itself writes the cache
      // from the list this editor is holding, which is the whole of what the real one does to it.
      if (tool === 'rescan_filesystem' && args['statusOnly'] !== true) {
        scans += 1;
        holds = holdsAfterScan ?? holds;
        // At the path the script is at, as the editor writes it: an entry at a path that is not on
        // disk is a ghost the scan takes out, and a stand-in that spelt the path with a capital was
        // one on the Linux leg alone.
        const entries = holds.map(
          (name) =>
            `{\n"class": &"${name}",\n"path": "${declaredAt[name] ?? `res://${name.toLowerCase()}.gd`}"\n}`,
        );
        writeFileSync(cache, `list=[${entries.join(', ')}]\n`);
      }
      const result =
        tool === 'rescan_filesystem'
          ? {
              ok: true,
              scanning: stillScanning && args['statusOnly'] === true,
              importing: false,
              pending: false,
            }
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

    const shortened = await server.request('tools/call', {
      name: 'editor_rescan',
      arguments: { projectPath: project },
    });
    const said = textOf(shortened) ?? JSON.stringify(shortened);
    const lost = parseTextContent(shortened);
    assert.deepEqual(asArray(get(lost, 'cacheLost') ?? []).map(String), ['Squire'], said);
    assert.equal(get(lost, 'cacheRestored'), undefined, `with no repair claimed: ${said}`);
    assert.equal(get(lost, 'ok'), false, `and the call is not a success: ${said}`);
    assert.match(text(get(lost, 'note')), /editor_launch restart/, `saying what to do: ${said}`);
    assert.equal(scans, 1, `the scan itself did happen: ${said}`);

    // An editor holding everything the cache holds writes the same list back, so there is nothing
    // to lose and nothing to repair. Without this, a server that had stopped scanning would satisfy
    // every assertion above.
    holds = ['Hero', 'Squire'];
    writeFileSync(
      cache,
      'list=[{\n"class": &"Hero",\n"path": "res://hero.gd"\n}, {\n"class": &"Squire",\n"path": "res://squire.gd"\n}]\n',
    );
    const kept = await server.request('tools/call', {
      name: 'editor_rescan',
      arguments: { projectPath: project },
    });
    const answer = parseTextContent(kept);
    assert.equal(get(answer, 'ok'), true, `a scan that takes nothing is clean: ${textOf(kept)}`);
    assert.equal(get(answer, 'cacheLost'), undefined, `with nothing lost: ${textOf(kept)}`);
    assert.equal(scans, 2, `and it was asked for again: ${textOf(kept)}`);

    // A class the caller renamed on disk leaves the cache on the scan, which is the scan being
    // right. It was read as a loss: the call failed, the note said every engine would report the
    // class unknown, and the editor was marked as one whose scans lose classes, which turned the
    // later remedies into restarts for the rest of its life.
    writeFileSync(join(project, 'squire.gd'), 'class_name Page\nextends Node\n');
    holdsAfterScan = ['Hero', 'Page'];
    const renamed = await server.request('tools/call', {
      name: 'editor_rescan',
      arguments: { projectPath: project },
    });
    const afterRename = parseTextContent(renamed);
    assert.equal(scans, 3, `the scan ran: ${textOf(renamed)}`);
    assert.match(readFileSync(cache, 'utf8'), /&"Page"/, 'and wrote the renamed class');
    assert.equal(get(afterRename, 'cacheLost'), undefined, `a renamed class is not lost: ${textOf(renamed)}`);
    assert.equal(get(afterRename, 'ok'), true, `and the scan is clean: ${textOf(renamed)}`);
    assert.equal(get(afterRename, 'note'), undefined, `with nothing to tell: ${textOf(renamed)}`);

    // A scan still running when the budget ends has checked nothing afterwards, so it has brought
    // nothing in. Every class the editor could not see before was named as brought in, which a
    // caller reading that field alone takes for classes that now resolve.
    holdsAfterScan = null;
    holds = ['Hero'];
    stillScanning = true;
    const unfinished = await server.request('tools/call', {
      name: 'editor_rescan',
      arguments: { projectPath: project, timeoutMs: 1500 },
    });
    const cut = parseTextContent(unfinished);
    assert.equal(get(cut, 'stillWorking'), true, `the scan was still going: ${textOf(unfinished)}`);
    assert.equal(get(cut, 'broughtIn'), undefined, `and brought nothing in yet: ${textOf(unfinished)}`);
  } finally {
    editor?.terminate();
    await server.stop();
    sweep(project);
  }
}
