import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import type { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { breakpointNotePath, readBreakpointNote, writeBreakpointNote } from '../../src/breakpoint-note.js';
import type { HeldBreakpoint } from '../../src/dap-breakpoints.js';
import { GodotDAPClient } from '../../src/dap-client.js';
import { handleDAPTool } from '../../src/dap-tools.js';
import { neverStopsOn } from '../../src/gdscript-stops.js';
import { asArray, get, text } from '../support/json.js';
import { isRecord, parseTextContent, textOf } from '../support/json-rpc.js';
import {
  type FramedPeerHandler,
  frameJsonRpc,
  withFramedPeer,
} from '../support/regression/fake-language-server.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { cameTrue } from '../support/regression/stand-in-engines.js';
import { ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

export async function testHeldBreakpointsBelongToTheirProject(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('per-project breakpoint regression skipped (Godot not found)');
    return;
  }
  const runtimeDir = mkdtempSync(join(tmpdir(), 'gdharness-held-per-project-rt-'));
  const makeProject = (name: string): string => {
    const path = mkdtempSync(join(tmpdir(), `gdharness-held-${name}-`));
    writeFileSync(
      join(path, 'project.godot'),
      `; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Held${name}"\nrun/main_scene="res://main.tscn"\n`,
    );
    writeFileSync(
      join(path, 'main.gd'),
      'extends Node\n\n\nfunc _ready() -> void:\n\tvar spent: int = 0\n\twhile true:\n\t\tspent += 1\n\t\tOS.delay_usec(1000)\n',
    );
    writeFileSync(
      join(path, 'main.tscn'),
      '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n' +
        '[node name="Main" type="Node"]\nscript = ExtResource("1")\n',
    );
    return path;
  };
  const a = makeProject('a');
  const b = makeProject('b');
  const server = new ServerProcess({
    env: { GODOT_PATH: engine, GDHARNESS_RUNTIME_DIR: runtimeDir, GDHARNESS_PROJECT: a },
  });
  const call = async (
    name: string,
    args: Record<string, unknown>,
  ): Promise<{ said: string; answer: unknown }> => {
    const answered = await server.request('tools/call', { name, arguments: args }, ENGINE_CALL_TIMEOUT_MS);
    const said = textOf(answered) ?? JSON.stringify(answered);
    return { said, answer: get(answered, 'result', 'isError') === true ? null : parseTextContent(answered) };
  };
  const heldOn = async (projectPath: string): Promise<unknown> =>
    get((await call('debug_breakpoint', { projectPath, op: 'list' })).answer, 'held');
  let started = false;
  try {
    await server.initialize('regression-test');
    const set = await call('debug_breakpoint', { projectPath: a, op: 'set', scriptPath: 'main.gd', line: 5 });
    assert.deepEqual(get(set.answer, 'held'), [{ scriptPath: 'res://main.gd', lines: [5] }], set.said);
    assert.deepEqual(await heldOn(b), [], "another project's list does not answer the first project's lines");
    const second = await call('debug_breakpoint', {
      projectPath: b,
      op: 'set',
      scriptPath: 'main.gd',
      line: 7,
    });
    assert.deepEqual(get(second.answer, 'held'), [{ scriptPath: 'res://main.gd', lines: [7] }], second.said);
    assert.deepEqual(
      await heldOn(a),
      [{ scriptPath: 'res://main.gd', lines: [5] }],
      "the first project gets its own note back, not the second's",
    );
    assert.deepEqual(
      await heldOn(b),
      [{ scriptPath: 'res://main.gd', lines: [7] }],
      'and the second keeps its own in the other order',
    );
    const again = await call('debug_breakpoint', {
      projectPath: a,
      op: 'set',
      scriptPath: 'main.gd',
      line: 6,
    });
    assert.deepEqual(get(again.answer, 'held'), [{ scriptPath: 'res://main.gd', lines: [5, 6] }], again.said);
    const start = await call('editor_run', {
      projectPath: b,
      op: 'start',
      headless: true,
      runtimeWaitMs: 1000,
    });
    started = true;
    assert.equal(get(start.answer, 'started'), true, start.said);
    assert.deepEqual(
      get(start.answer, 'breakpoints'),
      [{ scriptPath: 'res://main.gd', lines: [7] }],
      `a game started on one project is handed its own lines and none of another's: ${start.said}`,
    );
  } finally {
    if (started) {
      await server.request(
        'tools/call',
        { name: 'editor_run', arguments: { op: 'stop' } },
        ENGINE_CALL_TIMEOUT_MS,
      );
    }
    await server.stop();
    sweep(a, b, runtimeDir);
  }
}

export async function testABreakpointSetHereKeepsTheEditorsOwn(): Promise<void> {
  const sent: { path: string; lines: number[] }[] = [];
  let peer: Socket | null = null;
  const toggled = (path: string, line: number, reason: 'new' | 'removed'): Buffer =>
    frameJsonRpc({
      seq: 1,
      type: 'event',
      event: 'breakpoint',
      body: { reason, breakpoint: { id: line, verified: true, line, source: { path } } },
    });
  const respond: FramedPeerHandler = (message, socket) => {
    const command = String(message['command']);
    const arguments_ = isRecord(message['arguments']) ? message['arguments'] : {};
    const source = isRecord(arguments_['source']) ? arguments_['source'] : {};
    const path = text(source['path']);
    const lines =
      command === 'setBreakpoints'
        ? asArray(arguments_['breakpoints']).map((one) => Number(get(one, 'line')))
        : [];
    if (command === 'setBreakpoints') {
      sent.push({ path, lines });
    }
    socket.write(
      frameJsonRpc({
        seq: Number(message['seq']) + 100,
        type: 'response',
        request_seq: message['seq'],
        command,
        success: true,
        body: {},
      }),
    );
    for (const line of lines) {
      socket.write(toggled(path, line, 'new'));
    }
  };

  await withFramedPeer(
    respond,
    async (port) => {
      const session = new GodotDAPClient(port, '127.0.0.1');
      const noted: HeldBreakpoint[][] = [];
      session.setBreakpointsSink((held) => {
        noted.push(held);
      });
      await session.connect();
      assert.ok(
        await cameTrue(() => session.breakpointsInEditor().length === 1),
        'the editor names its own breakpoints to a session as it opens',
      );
      assert.deepEqual(session.breakpointsInEditor(), [{ scriptPath: '/game/main.gd', lines: [5, 9] }]);

      await session.setBreakpoint('/game/main.gd', 12);
      assert.deepEqual(
        sent.at(-1),
        { path: '/game/main.gd', lines: [5, 9, 12] },
        `setting a line sends the editor's own lines with it: ${JSON.stringify(sent)}`,
      );
      assert.deepEqual(
        session.breakpointsHeld(),
        [{ scriptPath: '/game/main.gd', lines: [12] }],
        'held: mine',
      );
      assert.deepEqual(
        session.breakpointsInEditor(),
        [{ scriptPath: '/game/main.gd', lines: [5, 9] }],
        "and the editor's own stay the editor's, echo or no echo",
      );

      await session.removeBreakpoint('/game/main.gd', 9);
      assert.deepEqual(
        sent.at(-1),
        { path: '/game/main.gd', lines: [5, 12] },
        `removing a line clears it whoever set it: ${JSON.stringify(sent)}`,
      );
      assert.deepEqual(session.breakpointsInEditor(), [{ scriptPath: '/game/main.gd', lines: [5] }]);

      assert.ok(peer !== null, 'the adapter holds the connection it will send the event on');
      peer.write(toggled('/game/main.gd', 12, 'removed'));
      assert.ok(
        await cameTrue(() => session.breakpointsHeld().length === 0),
        'a breakpoint of this side clicked off in the editor is not held here',
      );
      assert.deepEqual(noted.at(-1), [], 'and the note is told the set is empty');
      const before = sent.length;
      const again = await session.reapplyBreakpoints();
      assert.equal(sent.length, before, 'so nothing is sent for it before the next play');
      assert.deepEqual(again.applied, []);

      await session.abandon();
      assert.deepEqual(session.breakpointsInEditor(), [], 'what the editor said ends with the connection');
    },
    (socket) => {
      peer = socket;
      socket.write(toggled('/game/main.gd', 5, 'new'));
      socket.write(toggled('/game/main.gd', 9, 'new'));
    },
  );
}

export async function testABreakpointRefusalNamesTheEditor(): Promise<void> {
  const respond: FramedPeerHandler = (message, socket) => {
    const command = String(message['command']);
    const refused = command === 'setBreakpoints' || command === 'attach';
    socket.write(
      frameJsonRpc({
        seq: Number(message['seq']) + 100,
        type: 'response',
        request_seq: message['seq'],
        command,
        success: !refused,
        ...(refused
          ? { message: command === 'attach' ? 'Not running' : 'Unable to find file at: gone.gd' }
          : { body: {} }),
      }),
    );
  };
  await withFramedPeer(respond, async (port) => {
    const client = new GodotDAPClient(port, '127.0.0.1');
    const missing = await handleDAPTool(client, 'dap_set_breakpoint', {
      scriptPath: '/game/gone.gd',
      line: 3,
    });
    assert.equal(missing.isError, true, JSON.stringify(missing));
    assert.match(
      text(missing.content[0]?.text),
      /Unable to find file at: gone\.gd/,
      "the adapter's own words",
    );
    assert.match(
      text(missing.content[0]?.text),
      /Breakpoints need the editor open, not a running game/,
      `and the cure is about the editor and the file: ${missing.content[0]?.text}`,
    );
    const noGame = await handleDAPTool(client, 'dap_get_stack_trace', {});
    assert.equal(noGame.isError, true, JSON.stringify(noGame));
    assert.match(
      text(noGame.content[0]?.text),
      /start one with editor_run/,
      `a stack read with no game is still sent to start one: ${noGame.content[0]?.text}`,
    );
    await client.abandon();
  });
}

export function testTheBreakpointNoteIsTheProjects(): void {
  const project = realpathSync.native(mkdtempSync(join(tmpdir(), 'gdharness-breakpoints-')));
  const elsewhere = realpathSync.native(mkdtempSync(join(tmpdir(), 'gdharness-elsewhere-')));
  try {
    writeBreakpointNote(project, [
      { scriptPath: join(project, 'scripts', 'main.gd'), lines: [30, 12] },
      { scriptPath: join(elsewhere, 'theirs.gd'), lines: [1] },
      { scriptPath: join(project, 'empty.gd'), lines: [] },
    ]);
    const written = JSON.parse(readFileSync(breakpointNotePath(project), 'utf8')) as unknown;
    assert.deepEqual(
      get(written, 'breakpoints'),
      [{ script: 'scripts/main.gd', lines: [30, 12] }],
      "the note holds the project's own files, relative and forward-slashed, and nothing outside",
    );
    assert.deepEqual(
      readBreakpointNote(project),
      [{ scriptPath: join(project, 'scripts', 'main.gd'), lines: [30, 12] }],
      'and reads back spelt for the adapter',
    );

    writeFileSync(
      breakpointNotePath(project),
      JSON.stringify({
        breakpoints: [
          { script: '../theirs.gd', lines: [1] },
          { script: '/abs/theirs.gd', lines: [1] },
          { script: 'main.gd', lines: [0, -1, 'seven', 7] },
          { script: 'none.gd', lines: [] },
        ],
      }),
    );
    assert.deepEqual(
      readBreakpointNote(project),
      [{ scriptPath: join(project, 'main.gd'), lines: [7] }],
      'only lines inside the project, on positive whole lines, are taken on',
    );
    writeFileSync(breakpointNotePath(project), 'not json');
    assert.deepEqual(readBreakpointNote(project), [], 'a note that cannot be read holds nothing');

    writeBreakpointNote(project, []);
    assert.equal(existsSync(breakpointNotePath(project)), false, 'nothing held takes the note down');
    assert.deepEqual(readBreakpointNote(project), [], 'and a missing note holds nothing');
  } finally {
    sweep(project);
    sweep(elsewhere);
  }
}

export function testABreakpointLineIsOneTheEngineMarks(): void {
  const source = [
    '@tool',
    'extends Node',
    'class_name Probe',
    'signal went(n: int)',
    'enum Mood { CALM, CROSS }',
    'const LIMIT := 3',
    'var bare',
    'var typed: int',
    'var valued = 4',
    '@export var shown: int = 2',
    '@onready var later = $A',
    '',
    'func walk(a: int,',
    '\t\tb: int) -> int:',
    '\tvar total := a + \\',
    '\t\tb',
    '\tif total > LIMIT:',
    '\t\treturn total',
    '\telif total < 0:',
    '\t\treturn 0',
    '\telse:',
    '\t\tpass',
    '\tvar f := func(x: int) -> int:',
    '\t\treturn x * 2',
    '\tcall_deferred("x", func():',
    '\t\tprint(1)',
    '\t)',
    '\tvar list := [',
    '\t\t1,',
    '\t\t2,',
    '\t]',
    '\tmatch total:',
    '\t\t1:',
    '\t\t\treturn 1',
    '\tconst LOCAL := 2',
    '\tvar local',
    '\treturn f.call(total) + LOCAL + list.size()',
    '',
    'func one() -> void: pass',
    '',
    'class Inner:',
    '\tvar inner_bare',
    '\tvar inner_typed: int',
    '\tfunc go() -> void:',
    '\t\tvar stays',
    '\t\tpass',
    '',
    'var prop: int:',
    '\tget:',
    '\t\tvar inside',
    '\t\treturn 1',
    '\tset(value):',
    '\t\tset_meta("p", value)',
  ].join('\n');
  const read = (line: number): string => {
    const never = neverStopsOn(source, line);
    return never === null ? 'stops' : never.kind === 'continuation' ? `continues ${never.of}` : never.kind;
  };
  const never = (kind: string, ...lines: number[]): Array<[number, string]> =>
    lines.map((line) => [line, kind]);
  const expected = new Map<number, string>([
    ...never('declaration', 1, 2, 3, 4, 5, 6, 7, 13, 41, 42, 44, 49, 52),
    [14, 'continues 13'],
    [16, 'continues 15'],
    [21, 'else'],
    [27, 'continues 25'],
    ...never('continues 28', 29, 30, 31),
    ...never(
      'stops',
      8,
      9,
      10,
      11,
      15,
      17,
      18,
      19,
      20,
      22,
      23,
      24,
      25,
      26,
      28,
      32,
      33,
      34,
      35,
      36,
      37,
      39,
      43,
      45,
      46,
      48,
      50,
      51,
      53,
    ),
  ]);
  const lines = source.split('\n').length;
  assert.deepEqual(
    [...expected.keys()].toSorted((a, b) => a - b),
    Array.from({ length: lines }, (_, at) => at + 1).filter((line) => source.split('\n')[line - 1] !== ''),
    'every line holding code is read',
  );
  for (const [line, kind] of expected) {
    assert.equal(read(line), kind, `line ${line}: ${source.split('\n')[line - 1]}`);
  }
  const initialised = 'extends Node\n\n\nstatic func _static_init() -> void:\n\tpass\n';
  assert.equal(neverStopsOn(initialised, 1), null, 'extends with a _static_init');
  assert.equal(neverStopsOn(initialised, 4)?.kind, 'declaration', 'and its header still never stops');
}
