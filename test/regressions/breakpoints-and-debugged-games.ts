import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import type { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { WebSocket } from 'ws';
import { breakpointNotePath, readBreakpointNote, writeBreakpointNote } from '../../src/breakpoint-note.js';
import { readClassNote } from '../../src/class-note.js';
import type { HeldBreakpoint } from '../../src/dap_client.js';
import { GodotDAPClient, handleDAPTool } from '../../src/dap_client.js';
import { neverStopsOn } from '../../src/gdscript-source.js';
import { narrowedCompletions, typedBefore } from '../../src/lsp_client.js';
import { greeting } from '../support/greeting.js';
import { asArray, get, text } from '../support/json.js';
import { isRecord, parseTextContent, textOf } from '../support/json-rpc.js';
import {
  type FramedPeerHandler,
  frameJsonRpc,
  withFramedPeer,
} from '../support/regression/fake-language-server.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { FAKE_EDITOR_PID, withAPlayingEditor } from '../support/regression/playing-editor.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { cameTrue } from '../support/regression/stand-in-engines.js';
import { delay } from '../support/regression/waiting.js';
import { reservePort, ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

/** A project with a script that spins on line 7, which a breakpoint stops on. */
function writeSpinningProject(prefix: string): string {
  const path = mkdtempSync(join(realpathSync(tmpdir()), prefix));
  writeFileSync(
    join(path, 'project.godot'),
    '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Beside"\nrun/main_scene="res://main.tscn"\n',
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
}

/** The debug adapter connections a fixture's server made, and what it sent down them. */
interface AdapterTraffic {
  connections: number;
  sent: string;
}

/**
 * A fixture for breakpoints of a project beside an editor of another: the editor has project A open
 * and the calls name B. [param body] gets each call's parsed answer and the traffic the editor's
 * adapter saw.
 */
async function withAnEditorBesideABreakpointProject(
  body: (stage: {
    readonly editorProject: string;
    readonly otherProject: string;
    readonly traffic: AdapterTraffic;
    readonly toolsAsked: string[];
    readonly call: (
      name: string,
      args: Record<string, unknown>,
    ) => Promise<{ said: string; answer: unknown }>;
  }) => Promise<void>,
): Promise<void> {
  const traffic: AdapterTraffic = { connections: 0, sent: '' };
  const toolsAsked: string[] = [];
  const otherProject = writeSpinningProject('gdharness-beside-other-');
  try {
    await withAPlayingEditor(
      () => (tool) => {
        toolsAsked.push(tool);
        return { ok: true };
      },
      async ({ server, project }) => {
        writeFileSync(
          join(project, 'main.gd'),
          'extends Node\n\n\nfunc _ready() -> void:\n\tvar spent: int = 0\n\twhile true:\n\t\tspent += 1\n\t\tOS.delay_usec(1000)\n',
        );
        const call = async (
          name: string,
          args: Record<string, unknown>,
        ): Promise<{ said: string; answer: unknown }> => {
          const answered = await server.request(
            'tools/call',
            { name, arguments: args },
            ENGINE_CALL_TIMEOUT_MS,
          );
          return {
            said: textOf(answered) ?? JSON.stringify(answered),
            answer: get(answered, 'result', 'isError') === true ? null : parseTextContent(answered),
          };
        };
        toolsAsked.length = 0;
        await body({ editorProject: project, otherProject, traffic, toolsAsked, call });
      },
      {
        onAdapter: (socket) => {
          traffic.connections += 1;
          socket.on('data', (chunk: Buffer) => {
            traffic.sent += chunk.toString('latin1');
          });
        },
      },
    );
  } finally {
    sweep(otherProject);
  }
}

/**
 * A breakpoint naming a project other than the connected editor's is held here, as with no editor.
 * The editor refuses a path outside its own project with wrong_path, so it was asked and the set
 * was answered with that refusal.
 */
export async function testABreakpointOnAnotherProjectIsHeldBesideAnEditor(): Promise<void> {
  await withAnEditorBesideABreakpointProject(async ({ otherProject, traffic, toolsAsked, call }) => {
    const set = await call('debug_breakpoint', {
      projectPath: otherProject,
      op: 'set',
      scriptPath: 'main.gd',
      line: 7,
    });
    assert.equal(get(set.answer, 'set'), true, set.said);
    assert.deepEqual(get(set.answer, 'held'), [{ scriptPath: 'res://main.gd', lines: [7] }], set.said);
    assert.equal(get(set.answer, 'setInEditor'), undefined, set.said);
    assert.match(
      text(get(set.answer, 'note')),
      /^The connected editor has another project open \(.+\), so the breakpoints under held are kept here/,
      set.said,
    );
    assert.deepEqual(
      [traffic.connections, traffic.sent, toolsAsked],
      [0, '', []],
      'the editor was asked nothing',
    );
  });
}

/**
 * A class created in a project other than the connected editor's is not scanned for in that
 * editor. It was asked for its scan state and then to scan, which it cannot do for a project it
 * has not open, so the answer carried that refusal as a note on a create that had gone well.
 */
export async function testAClassCreatedBesideAnotherProjectsEditorIsNotScannedThere(): Promise<void> {
  await withAnEngineBesideAnEditorOfAnotherProject(async ({ otherProject, toolsAsked, call, openEditor }) => {
    await openEditor();
    const created = await call('script_edit', {
      projectPath: otherProject,
      op: 'create',
      scriptPath: 'res://beside_class.gd',
      className: 'BesideClass',
      extends: 'RefCounted',
    });
    assert.deepEqual(
      [
        get(created.answer, 'registered'),
        get(created.answer, 'editorRescanned'),
        get(created.answer, 'editorRescanNote'),
      ],
      [true, undefined, undefined],
      created.said,
    );
    assert.match(text(get(created.answer, 'classesUnchecked')), /open on .*not this one/, created.said);
    assert.deepEqual(toolsAsked, [], 'the editor was asked nothing');
  });
}

/**
 * A class renamed in a project other than the connected editor's is settled on disk, as with no
 * editor: its class list rebuilt and its changed scripts compiled. The editor was asked to scan
 * the files instead, refused, and the rename answered that nothing had been scanned or compiled.
 */
export async function testAClassRenamedBesideAnotherProjectsEditorIsSettledOnDisk(): Promise<void> {
  await withAnEngineBesideAnEditorOfAnotherProject(async ({ otherProject, toolsAsked, call, openEditor }) => {
    await openEditor();
    writeFileSync(
      join(otherProject, 'told.gd'),
      'class_name Told\nextends RefCounted\n\n\nfunc say() -> String:\n\treturn "told"\n',
    );
    writeFileSync(join(otherProject, 'teller.gd'), 'extends Node\n\nvar typed: Told = Told.new()\n');
    const renamed = await call('script_edit', {
      projectPath: otherProject,
      op: 'rename',
      scriptPath: 'res://told.gd',
      symbol: 'Told',
      newName: 'Phrasing',
    });
    assert.deepEqual(
      [
        get(renamed.answer, 'ok'),
        get(renamed.answer, 'editor'),
        get(renamed.answer, 'classCache', 'added'),
        get(renamed.answer, 'compiled', 'failed'),
      ],
      [true, undefined, ['Phrasing'], []],
      renamed.said,
    );
    assert.equal(
      readFileSync(join(otherProject, 'teller.gd'), 'utf8'),
      'extends Node\n\nvar typed: Phrasing = Phrasing.new()\n',
    );
    assert.deepEqual(toolsAsked, [], 'the editor was asked nothing');
  });
}

/**
 * A class that left the cache of a project other than the connected editor's is put back without
 * a word on that editor. The rebuild said the editor holding this project had written the cache
 * short and recorded its pid as the one to restart, of an editor that has another project open.
 */
export async function testAClassLostBesideAnotherProjectsEditorIsNotLaidOnThatEditor(): Promise<void> {
  await withAnEngineBesideAnEditorOfAnotherProject(async ({ otherProject, toolsAsked, call, openEditor }) => {
    await openEditor();
    const refresh = async (): Promise<{ said: string; answer: unknown }> =>
      await call('project_import', { projectPath: otherProject, op: 'refresh_classes' });
    const cache = join(otherProject, '.godot', 'global_script_class_cache.cfg');
    await refresh();
    const withoutSquire = readFileSync(cache, 'utf8');
    writeFileSync(join(otherProject, 'squire.gd'), 'class_name Squire\nextends RefCounted\n');
    const first = await refresh();
    assert.deepEqual(asArray(get(first.answer, 'added') ?? []).map(String), ['Squire'], first.said);

    writeFileSync(cache, withoutSquire);
    const second = await refresh();
    assert.deepEqual(asArray(get(second.answer, 'added') ?? []).map(String), ['Squire'], second.said);
    assert.deepEqual(
      [
        get(second.answer, 'lostSinceLastRebuild'),
        get(second.answer, 'note'),
        readClassNote(otherProject)?.shortListEditorPid,
      ],
      [undefined, undefined, undefined],
      second.said,
    );
    assert.deepEqual(toolsAsked, [], 'the editor was asked nothing');
  });
}

/**
 * A remove or a list naming a project other than the connected editor's acts on that project's
 * held set, and a list naming the editor's project still asks the editor.
 */
export async function testBreakpointRemoveAndListBesideAnEditorActOnTheNamedProject(): Promise<void> {
  await withAnEditorBesideABreakpointProject(async ({ editorProject, otherProject, traffic, call }) => {
    const on = (op: string, projectPath: string | undefined, extra: Record<string, unknown> = {}) =>
      call('debug_breakpoint', {
        ...(projectPath === undefined ? {} : { projectPath }),
        op,
        ...extra,
      });
    const line = { scriptPath: 'main.gd', line: 7 };
    await on('set', otherProject, line);
    const listed = await on('list', otherProject);
    assert.deepEqual(get(listed.answer, 'held'), [{ scriptPath: 'res://main.gd', lines: [7] }], listed.said);
    assert.equal(get(listed.answer, 'setInEditor'), undefined, listed.said);
    const removed = await on('remove', otherProject, line);
    assert.equal(get(removed.answer, 'removed'), true, removed.said);
    assert.deepEqual(get(removed.answer, 'held'), [], removed.said);
    const again = await on('remove', otherProject, line);
    assert.equal(get(again.answer, 'removed'), false, again.said);
    assert.match(
      text(get(again.answer, 'why')),
      /^No breakpoint was held on line 7 of res:\/\/main\.gd/,
      again.said,
    );
    assert.equal(traffic.connections, 0, 'none of those reached the editor');

    const mine = await on('list', editorProject);
    assert.deepEqual(get(mine.answer, 'held'), [], mine.said);
    assert.deepEqual(get(mine.answer, 'setInEditor'), [], `the editor's own set is listed: ${mine.said}`);
  });
}

/**
 * A set naming the editor's own project is handed to the editor's adapter, and so is a remove,
 * with the project spelt in every way that names the same folder.
 */
export async function testABreakpointOnTheEditorsProjectStillGoesToTheEditor(): Promise<void> {
  await withAnEditorBesideABreakpointProject(async ({ editorProject, traffic, call }) => {
    const spellings: string[] = [
      editorProject,
      editorProject.replaceAll('\\', '/'),
      `${editorProject}${sep}`,
    ];
    if (process.platform === 'win32') {
      spellings.push(editorProject.toUpperCase(), editorProject.toLowerCase());
    }
    for (const named of spellings) {
      const before = traffic.sent.split('setBreakpoints').length;
      const set = await call('debug_breakpoint', {
        projectPath: named,
        op: 'set',
        scriptPath: 'main.gd',
        line: 7,
      });
      const label = `${named}: ${set.said}`;
      assert.notEqual(set.answer, null, label);
      assert.ok(get(set.answer, 'setInEditor') !== undefined, label);
      assert.ok(traffic.sent.split('setBreakpoints').length > before, `the adapter was asked for ${label}`);
      const removed = await call('debug_breakpoint', {
        projectPath: named,
        op: 'remove',
        scriptPath: 'main.gd',
        line: 7,
      });
      assert.ok(get(removed.answer, 'setInEditor') !== undefined, `${named}: ${removed.said}`);
    }
  });
}

/**
 * What a fixture with a real engine and a fake editor of another project is handed. The editor can
 * be opened and closed while the server runs.
 */
interface EditorBesideStage {
  readonly otherProject: string;
  readonly editorProject: string;
  readonly traffic: AdapterTraffic;
  /** The tools the editor was asked for since it greeted. */
  readonly toolsAsked: string[];
  readonly call: (name: string, args: Record<string, unknown>) => Promise<{ said: string; answer: unknown }>;
  readonly openEditor: () => Promise<void>;
}

async function withAnEngineBesideAnEditorOfAnotherProject(
  body: (stage: EditorBesideStage) => Promise<void>,
): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('breakpoint beside an editor regression skipped (Godot not found)');
    return;
  }
  const editorProject = writeSpinningProject('gdharness-beside-editor-');
  const otherProject = writeSpinningProject('gdharness-beside-game-');
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-beside-rt-'));
  const port = await reservePort();
  const traffic: AdapterTraffic = { connections: 0, sent: '' };
  const toolsAsked: string[] = [];
  const server = new ServerProcess({
    env: { GODOT_PATH: engine, GDHARNESS_RUNTIME_DIR: runtimeDir, GDHARNESS_BRIDGE_PORT: String(port) },
  });
  const call = async (
    name: string,
    args: Record<string, unknown>,
  ): Promise<{ said: string; answer: unknown }> => {
    const answered = await server.request('tools/call', { name, arguments: args }, ENGINE_CALL_TIMEOUT_MS);
    return {
      said: textOf(answered) ?? JSON.stringify(answered),
      answer: get(answered, 'result', 'isError') === true ? null : parseTextContent(answered),
    };
  };
  const editor: { socket: WebSocket | null } = { socket: null };
  try {
    await server.initialize('regression-test');
    await withFramedPeer(
      (message, socket) => {
        socket.write(
          frameJsonRpc({
            seq: Number(message['seq']) + 1000,
            type: 'response',
            request_seq: message['seq'],
            command: String(message['command']),
            success: true,
            body: message['command'] === 'threads' ? { threads: [] } : {},
          }),
        );
      },
      async (adapter) => {
        const openEditor = async (): Promise<void> => {
          const socket = new WebSocket(`ws://127.0.0.1:${port}/godot`);
          editor.socket = socket;
          socket.on('error', () => undefined);
          await new Promise<void>((settle, reject) => {
            socket.once('open', () => {
              settle();
            });
            socket.once('error', reject);
          });
          socket.on('message', (raw: Buffer) => {
            const message: unknown = JSON.parse(String(raw));
            if (isRecord(message) && message['type'] === 'tool_invoke') {
              toolsAsked.push(String(message['tool']));
              socket.send(
                JSON.stringify({
                  type: 'tool_result',
                  id: message['id'],
                  success: true,
                  result: { ok: true },
                }),
              );
            }
          });
          socket.send(
            JSON.stringify(greeting(editorProject, { dap_port: adapter, editor_pid: FAKE_EDITOR_PID })),
          );
          let greeted = false;
          for (let waited = 0; waited < 10_000 && !greeted; waited += 100) {
            await delay(100);
            const seen = parseTextContent(
              await server.request('tools/call', { name: 'editor_status', arguments: {} }),
            );
            greeted = text(get(seen, 'editor', 'projectPath')) === editorProject;
          }
          assert.ok(greeted, 'the fake editor should have been greeted');
          toolsAsked.length = 0;
        };
        await body({ otherProject, editorProject, traffic, toolsAsked, call, openEditor });
      },
      (socket) => {
        traffic.connections += 1;
        socket.on('data', (chunk: Buffer) => {
          traffic.sent += chunk.toString('latin1');
        });
      },
    );
  } finally {
    editor.socket?.terminate();
    await server.request(
      'tools/call',
      { name: 'editor_run', arguments: { projectPath: otherProject, op: 'stop' } },
      ENGINE_CALL_TIMEOUT_MS,
    );
    await server.stop();
    sweep(editorProject, otherProject, runtimeDir);
  }
}

/** The stack of the held game, read until the game has stopped, or null. */
async function stackOfTheHeldGame(
  call: EditorBesideStage['call'],
): Promise<{ said: string; answer: unknown }> {
  let stopped = await call('debug_state', { op: 'stack' });
  for (let waited = 0; waited < 15_000 && stopped.answer === null; waited += 250) {
    await delay(250);
    stopped = await call('debug_state', { op: 'stack' });
  }
  return stopped;
}

/**
 * A breakpoint set on another project's script beside an editor is handed to the next game this
 * server starts on that project while the editor stays connected, and stops it on its line.
 */
export async function testABreakpointHeldBesideAnEditorStopsTheNextGameOfItsProject(): Promise<void> {
  await withAnEngineBesideAnEditorOfAnotherProject(async (stage) => {
    await stage.openEditor();
    const set = await stage.call('debug_breakpoint', {
      projectPath: stage.otherProject,
      op: 'set',
      scriptPath: 'main.gd',
      line: 7,
    });
    assert.equal(get(set.answer, 'set'), true, set.said);
    assert.equal(stage.traffic.connections, 0, 'the editor was asked nothing');
    const start = await stage.call('editor_run', {
      projectPath: stage.otherProject,
      op: 'start',
      headless: true,
      runtimeWaitMs: 1000,
    });
    assert.equal(get(start.answer, 'started'), true, start.said);
    assert.deepEqual(
      get(start.answer, 'breakpoints'),
      [{ scriptPath: 'res://main.gd', lines: [7] }],
      start.said,
    );
    const stopped = await stackOfTheHeldGame(stage.call);
    assert.deepEqual(
      [get(stopped.answer, 'stack', 0, 'line'), get(stopped.answer, 'stack', 0, 'script')],
      [7, 'res://main.gd'],
      stopped.said,
    );
  });
}

/**
 * A game of a project already running here through its keeper is told a breakpoint set on that
 * project beside an editor of another, and stops on it.
 */
export async function testABreakpointSetBesideAnEditorReachesTheRunningGameOfItsProject(): Promise<void> {
  await withAnEngineBesideAnEditorOfAnotherProject(async (stage) => {
    const start = await stage.call('editor_run', {
      projectPath: stage.otherProject,
      op: 'start',
      headless: true,
      runtimeWaitMs: 1000,
    });
    assert.equal(get(start.answer, 'started'), true, start.said);
    await stage.openEditor();
    const set = await stage.call('debug_breakpoint', {
      projectPath: stage.otherProject,
      op: 'set',
      scriptPath: 'main.gd',
      line: 7,
    });
    assert.equal(get(set.answer, 'set'), true, set.said);
    assert.match(text(get(set.answer, 'runningGame')), /^Told to the running game/, set.said);
    assert.equal(stage.traffic.connections, 0, 'the editor was asked nothing');
    const stopped = await stackOfTheHeldGame(stage.call);
    assert.deepEqual(
      [get(stopped.answer, 'stack', 0, 'line'), get(stopped.answer, 'stack', 0, 'script')],
      [7, 'res://main.gd'],
      stopped.said,
    );
  });
}

/**
 * A line clicked off in the editor's gutter leaves the editor project's note even after a
 * breakpoint call named another project, whose own note keeps its line. Before, the client held
 * the other project's set by then, and the line came back on the editor project's next play.
 */
export async function testAGutterRemovalAfterACallOnAnotherProjectLeavesTheEditorsNote(): Promise<void> {
  const other = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-gutter-other-'));
  writeFileSync(join(other, 'project.godot'), 'config_version=5\n\n[application]\nconfig/name="Other"\n');
  writeFileSync(
    join(other, 'main.gd'),
    'extends Node\n\n\nfunc _ready() -> void:\n\tpass\n\tpass\n\tpass\n\tpass\n',
  );
  const adapters: Socket[] = [];
  let sent = '';
  try {
    await withAPlayingEditor(
      () => () => ({ ok: true }),
      async ({ server, project }) => {
        writeFileSync(
          join(project, 'main.gd'),
          'extends Node\n\n\nfunc _ready() -> void:\n\tpass\n\tpass\n\tpass\n',
        );
        const call = async (args: Record<string, unknown>): Promise<unknown> => {
          const answered = await server.request(
            'tools/call',
            { name: 'debug_breakpoint', arguments: args },
            ENGINE_CALL_TIMEOUT_MS,
          );
          return JSON.parse(textOf(answered) ?? '{}') as unknown;
        };
        await call({ projectPath: project, op: 'set', scriptPath: 'main.gd', line: 7 });
        const spelled = /"source":\{"path":"((?:[^"\\]|\\.)*)"/.exec(sent)?.[1];
        assert.ok(spelled !== undefined, `the adapter was sent a path: ${sent}`);
        const path: unknown = JSON.parse(`"${spelled}"`);
        assert.equal(typeof path, 'string', spelled);
        await call({ projectPath: other, op: 'set', scriptPath: 'main.gd', line: 8 });
        adapters.at(-1)?.write(
          frameJsonRpc({
            seq: 1,
            type: 'event',
            event: 'breakpoint',
            body: {
              reason: 'removed',
              breakpoint: {
                id: 7,
                verified: true,
                line: 7,
                source: { path },
              },
            },
          }),
        );
        await delay(1000);
        assert.deepEqual(
          get(await call({ projectPath: project, op: 'list' }), 'held'),
          [],
          'the editor project',
        );
        assert.deepEqual(
          get(await call({ projectPath: other, op: 'list' }), 'held', 0, 'lines'),
          [8],
          'the other project keeps its line',
        );
      },
      {
        onAdapter: (socket) => {
          adapters.push(socket);
          socket.on('data', (chunk: Buffer) => {
            sent += chunk.toString('utf8');
          });
        },
      },
    );
  } finally {
    sweep(other);
  }
}

/**
 * A breakpoint set on one project is not told to a running game of another, which has a script of
 * the same name and would stop on it.
 */
export async function testABreakpointIsNotToldToARunningGameOfAnotherProject(): Promise<void> {
  await withAnEngineBesideAnEditorOfAnotherProject(async (stage) => {
    const start = await stage.call('editor_run', {
      projectPath: stage.editorProject,
      op: 'start',
      headless: true,
      runtimeWaitMs: 1000,
    });
    assert.equal(get(start.answer, 'started'), true, start.said);
    await stage.openEditor();
    const set = await stage.call('debug_breakpoint', {
      projectPath: stage.otherProject,
      op: 'set',
      scriptPath: 'main.gd',
      line: 7,
    });
    assert.equal(get(set.answer, 'set'), true, set.said);
    assert.equal(get(set.answer, 'runningGame'), undefined, set.said);
    await delay(1500);
    const stack = await stage.call('debug_state', { op: 'stack', projectPath: stage.editorProject });
    assert.equal(stack.answer, null, `the game of the editor's project runs on: ${stack.said}`);
    const stopped = await stage.call('editor_run', { op: 'stop', projectPath: stage.editorProject });
    assert.equal(get(stopped.answer, 'stopped'), true, stopped.said);
  });
}

/**
 * Held breakpoints belong to the project that set them. A list or a game start naming another
 * project answers that project's own note, in either order, and the first project's lines come
 * back when it is named again.
 */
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
    // A game on the second project is handed the second project's lines and none of the first's.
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

/**
 * Setting a breakpoint here never takes away the ones set in the editor by hand, and a breakpoint
 * of this side's clicked off there is not held here either.
 *
 * The adapter takes a file's whole list and removes what is not in it, so a list carrying only
 * this side's lines cleared the user's own breakpoints in that file. With breakpoint syncing on,
 * the editor names every breakpoint to a session as it opens and echoes every toggle after, as
 * `breakpoint` events, so what is sent is the union of the two, less the one being removed, and
 * removing a line here clears it whoever set it. What the editor said is learned per connection,
 * and a removal it reports takes the line out of what is held and tells the note.
 */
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
    // Echoed the way Godot echoes a toggle, after the answer.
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

      // The user clicks this side's breakpoint off in the gutter: the editor says so, and it is
      // not held here any more, which the note is told.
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

/**
 * A breakpoint the adapter refuses is refused about the editor and the file, not about a game.
 *
 * Every debug tool's failure closed with "start one with editor_run", and a breakpoint is set on
 * the editor's adapter with no game running: a caller whose script the adapter could not find was
 * sent to start a game that would not have helped. The stack tools keep the sentence, since a
 * session is what they need.
 */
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

/**
 * The breakpoint note round-trips through the project and refuses what is not the project's.
 *
 * Kept relative so the note is the project's rather than this machine's, read back resolved the
 * way the adapter wants it, taken down when nothing is held, and a script written into it from
 * outside the project, or by a hand editing the file, is not one a play is told to stop on.
 */
export function testTheBreakpointNoteIsTheProjects(): void {
  // Spelt the way the adapter spells them, with every symlink and short name resolved, which on a
  // Windows runner turns RUNNER~1 into the account's name: the note compares against that spelling
  // and hands it back, and a fixture comparing against the other one is testing its own temp dir.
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

    // Hand-written, or written by something else: a path that leaves the project is dropped, and
    // so is a line that is not one.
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

/**
 * Completions are narrowed to the part of a name written before the position, and capped.
 *
 * Godot's language server offers the whole scope and leaves narrowing to the editor, so passed
 * through, a completion after "pow" was the entire global list, 239 thousand characters. The
 * branches a live editor case does not reach: an entry narrowed by its filterText rather than its
 * label, a name in letters outside ASCII, case, and more matches than one answer carries.
 */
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

/**
 * A breakpoint line is one Godot's compiler marks: a statement's first line, a match branch, or a
 * member variable with a type or a value.
 *
 * Found by a probe session: a set on a func line was answered set, and the game ran through the
 * function without stopping, as the engine stops only on marked lines.
 */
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
  // The class's own line is marked for a call of _static_init.
  const initialised = 'extends Node\n\n\nstatic func _static_init() -> void:\n\tpass\n';
  assert.equal(neverStopsOn(initialised, 1), null, 'extends with a _static_init');
  assert.equal(neverStopsOn(initialised, 4)?.kind, 'declaration', 'and its header still never stops');
}

export async function testAGameThisServerStartedIsDebugged(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('kept game debugger regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(tmpdir(), 'gdharness-kept-debugger-'));
  const runtimeDir = mkdtempSync(join(tmpdir(), 'gdharness-kept-debugger-rt-'));
  writeFileSync(
    join(project, 'project.godot'),
    '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Debugged"\nrun/main_scene="res://main.tscn"\n',
  );
  // Line 8 is the breakpoint, lines 9 to 11 the loop the game never leaves, and lines 2 and 4 hold no
  // code.
  writeFileSync(
    join(project, 'main.gd'),
    [
      'extends Node',
      '# Waits for a file nobody writes.',
      'var waited: int = 0',
      '',
      '',
      'func _ready() -> void:',
      '\tvar path: String = "res://never.tres"',
      '\tprint("waiting for ", path)',
      '\twhile true:',
      '\t\twaited += 1',
      '\t\tOS.delay_usec(1000)',
      '',
    ].join('\n'),
  );
  writeFileSync(
    join(project, 'main.tscn'),
    '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n' +
      '[node name="Main" type="Node"]\nscript = ExtResource("1")\n',
  );
  const server = new ServerProcess({
    env: { GODOT_PATH: engine, GDHARNESS_RUNTIME_DIR: runtimeDir, GDHARNESS_PROJECT: project },
  });
  const call = async (
    name: string,
    args: Record<string, unknown>,
  ): Promise<{ said: string; answer: unknown }> => {
    const answered = await server.request('tools/call', { name, arguments: args }, ENGINE_CALL_TIMEOUT_MS);
    const said = textOf(answered) ?? JSON.stringify(answered);
    return { said, answer: get(answered, 'result', 'isError') === true ? null : parseTextContent(answered) };
  };
  const lineOf = (answer: unknown): unknown => get(answer, 'stack', 0, 'line');
  let started = false;
  try {
    await server.initialize('regression-test');
    // A line past the end of the script, or a script that is not there, is held and kept in the
    // project's set without ever stopping anything, so it is refused. The last line is a line, and
    // a breakpoint on a script that has gone can still be taken off.
    const beyond = await call('debug_breakpoint', {
      projectPath: project,
      op: 'set',
      scriptPath: 'main.gd',
      line: 12,
    });
    assert.equal(beyond.said, 'res://main.gd has 11 lines, so there is no line 12 to stop on.');
    // A comment or a blank line has nothing the engine stops on, and was answered verified.
    for (const [line, next] of [
      [2, 3],
      [4, 7],
    ]) {
      const empty = await call('debug_breakpoint', {
        projectPath: project,
        op: 'set',
        scriptPath: 'main.gd',
        line,
      });
      assert.equal(
        empty.said,
        `res://main.gd line ${line} holds no code, so nothing stops there. The next line it stops on is ${next}.`,
      );
    }
    // Nor does the engine stop on a declaration: the func line was answered set, and the game ran
    // through the function.
    for (const [line, next] of [
      [1, 3],
      [6, 7],
    ]) {
      const declared = await call('debug_breakpoint', {
        projectPath: project,
        op: 'set',
        scriptPath: 'main.gd',
        line,
      });
      assert.equal(
        declared.said,
        `res://main.gd line ${line} declares rather than runs, and the engine stops only on statements and on member variables with a type or a value, so nothing stops there. The next line it stops on is ${next}.`,
      );
    }
    const nowhere = await call('debug_breakpoint', {
      projectPath: project,
      op: 'set',
      scriptPath: 'mian.gd',
      line: 5,
    });
    assert.equal(
      nowhere.said,
      "Script file does not exist: res://mian.gd. The project's .gd files are res://main.gd.",
    );
    const last = await call('debug_breakpoint', {
      projectPath: project,
      op: 'set',
      scriptPath: 'main.gd',
      line: 11,
    });
    assert.deepEqual(get(last.answer, 'held'), [{ scriptPath: 'res://main.gd', lines: [11] }], last.said);
    const listed = await call('debug_breakpoint', { projectPath: project, op: 'list' });
    assert.deepEqual(
      listed.answer,
      { held: [{ scriptPath: 'res://main.gd', lines: [11] }] },
      `a list reads the set without changing it: ${listed.said}`,
    );
    const taken = await call('debug_breakpoint', {
      projectPath: project,
      op: 'remove',
      scriptPath: 'main.gd',
      line: 11,
    });
    assert.deepEqual([get(taken.answer, 'removed'), get(taken.answer, 'held')], [true, []], taken.said);
    const again = await call('debug_breakpoint', {
      projectPath: project,
      op: 'remove',
      scriptPath: 'main.gd',
      line: 11,
    });
    assert.deepEqual(
      [get(again.answer, 'removed'), get(again.answer, 'why')],
      [
        false,
        'No breakpoint was held on line 11 of res://main.gd, so there was nothing to remove. held lists the ones that are.',
      ],
      `a second remove is not a second success: ${again.said}`,
    );
    // A script deleted since its breakpoint was set can still have the breakpoint taken off.
    writeFileSync(join(project, 'gone.gd'), 'extends Node\nvar kept: int = 0\n');
    const toGo = await call('debug_breakpoint', {
      projectPath: project,
      op: 'set',
      scriptPath: 'gone.gd',
      line: 2,
    });
    assert.deepEqual(get(toGo.answer, 'held'), [{ scriptPath: 'res://gone.gd', lines: [2] }], toGo.said);
    rmSync(join(project, 'gone.gd'));
    const deleted = await call('debug_breakpoint', {
      projectPath: project,
      op: 'remove',
      scriptPath: 'gone.gd',
      line: 2,
    });
    assert.deepEqual([get(deleted.answer, 'removed'), get(deleted.answer, 'held')], [true, []], deleted.said);
    assert.equal(
      get(deleted.answer, 'note'),
      'No editor is connected and no breakpoint is held here, so the next game this server starts and the next editor to connect are given none.',
      deleted.said,
    );

    const set = await call('debug_breakpoint', {
      projectPath: project,
      op: 'set',
      scriptPath: 'main.gd',
      line: 8,
    });
    assert.deepEqual(get(set.answer, 'held'), [{ scriptPath: 'res://main.gd', lines: [8] }], set.said);
    assert.match(
      text(get(set.answer, 'note')),
      /No editor is connected, so the breakpoints under held are kept here/,
      set.said,
    );

    const start = await call('editor_run', {
      projectPath: project,
      op: 'start',
      headless: true,
      runtimeWaitMs: 1000,
    });
    started = true;
    assert.equal(get(start.answer, 'started'), true, start.said);
    assert.deepEqual(
      get(start.answer, 'breakpoints'),
      [{ scriptPath: 'res://main.gd', lines: [8] }],
      `the start says what the game was handed to stop on: ${start.said}`,
    );
    let stopped = await call('debug_state', { op: 'stack' });
    for (let waited = 0; waited < 15_000 && stopped.answer === null; waited += 250) {
      await delay(250);
      stopped = await call('debug_state', { op: 'stack' });
    }
    assert.deepEqual(
      [
        lineOf(stopped.answer),
        get(stopped.answer, 'stack', 0, 'script'),
        get(stopped.answer, 'held', 'reason'),
      ],
      [8, 'res://main.gd', 'Breakpoint'],
      `the breakpoint set before the start stops the game on its line: ${stopped.said}`,
    );
    // A held game cannot end, so a wait answers where it is held rather than sitting out its time.
    const waitAsked = Date.now();
    const heldWait = await call('editor_run', { op: 'wait', timeoutMs: 60_000 });
    const heldWaitMs = Date.now() - waitAsked;
    assert.deepEqual(
      [get(heldWait.answer, 'running'), get(heldWait.answer, 'heldAt', 'reason')],
      [true, 'breakpoint'],
      heldWait.said,
    );
    assert.ok(heldWaitMs < 15_000, `the wait answered in ${heldWaitMs}ms: ${heldWait.said}`);
    assert.match(
      text(get(heldWait.answer, 'note')),
      /The wait answered after \d+ms because the game is held by its debugger/,
      heldWait.said,
    );
    // And the run's output says where it is held, as it does for a game the editor plays: it said
    // heldAt null while the stack above was read.
    const heldOutput = await call('editor_output', { projectPath: project, op: 'run' });
    assert.equal(get(heldOutput.answer, 'heldAt', 'reason'), 'breakpoint', heldOutput.said);
    assert.match(
      text(get(heldOutput.answer, 'heldAt', 'description')),
      /^held by its debugger at res:\/\/main\.gd:8 in _ready \(Breakpoint\)$/,
      heldOutput.said,
    );
    const scopes = await call('debug_state', { op: 'variables' });
    const locals = asArray(get(asArray(get(scopes.answer, 'scopes'))[0], 'variables'));
    assert.deepEqual(
      locals.map((one) => [get(one, 'name'), get(one, 'value'), get(one, 'type')]),
      [['path', 'res://never.tres', 'String']],
      `the frame's locals with their values: ${scopes.said}`,
    );
    // Values inside a container are shown as the engine prints them, and a typed array by the type
    // it was declared with: the engine sends both, and the text read the key "4" as the key 4.
    const shown = await call('debug_state', {
      op: 'evaluate',
      expression: '[1.0, StringName("sn"), NodePath("a/b"), "4", {"4": 2, 4: 3}]',
    });
    assert.equal(get(shown.answer, 'value'), '[1.0, &"sn", ^"a/b", "4", {"4": 2, 4: 3}]', shown.said);
    const typed = await call('debug_state', {
      op: 'evaluate',
      // 4 is TYPE_STRING, which an expression cannot name.
      expression: 'Array(["ash"], 4, StringName(), null)',
    });
    assert.deepEqual(
      [get(typed.answer, 'value'), get(typed.answer, 'type')],
      ['["ash"]', 'Array[String]'],
      typed.said,
    );

    const removed = await call('debug_breakpoint', {
      projectPath: project,
      op: 'remove',
      scriptPath: 'main.gd',
      line: 8,
    });
    assert.match(text(get(removed.answer, 'runningGame')), /^Told to the running game/, removed.said);
    const going = await call('debug_control', { op: 'continue' });
    assert.equal(get(going.answer, 'continued'), true, going.said);
    const running = await call('debug_state', { op: 'stack' });
    assert.match(
      running.said,
      /The game is running, not held/,
      `a game let go has no stack: ${running.said}`,
    );
    // Each refusal names what was asked for: a read of variables was refused as a read of the stack.
    const unheldReads = [
      await call('debug_state', { op: 'stack' }),
      await call('debug_state', { op: 'variables' }),
      await call('debug_state', { op: 'evaluate', expression: 'waited' }),
    ].map((one) => /^The game is running, not held, so it has no ([^:]+):/m.exec(one.said)?.[1] ?? one.said);
    assert.deepEqual(
      unheldReads,
      ['stack to read', 'frame whose variables could be read', 'frame to work an expression out in'],
      'each read of a running game is refused for what it asked',
    );
    const goingOutput = await call('editor_output', { projectPath: project, op: 'run' });
    assert.deepEqual(
      [get(goingOutput.answer, 'running'), get(goingOutput.answer, 'heldAt')],
      [true, null],
      goingOutput.said,
    );

    // The hang itself: a main thread that never returns from _ready, broken into where it spins.
    const paused = await call('debug_control', { op: 'pause' });
    assert.equal(get(paused.answer, 'paused'), true, paused.said);
    // The engine reports the stop after its step as a breakpoint, the one just removed.
    assert.equal(get(paused.answer, 'held', 'reason'), 'Paused', paused.said);
    assert.ok(
      [9, 10, 11].includes(Number(lineOf(paused.answer))) &&
        get(paused.answer, 'stack', 0, 'name') === '_ready',
      `paused on the loop it spins in: ${paused.said}`,
    );
    const stepped = await call('debug_control', { op: 'step_over' });
    assert.ok(
      get(stepped.answer, 'heldAgain') === true && [9, 10, 11].includes(Number(lineOf(stepped.answer))),
      `a step stops on the loop's next line: ${stepped.said}`,
    );
    assert.equal(get(stepped.answer, 'held', 'reason'), 'Stepped', stepped.said);
    const members = asArray(
      get(asArray(get((await call('debug_state', { op: 'variables' })).answer, 'scopes'))[1], 'variables'),
    );
    const waited = members.find((one) => get(one, 'name') === 'waited');
    assert.ok(
      Number(get(waited, 'value')) > 0,
      `the member the loop counts in has counted: ${JSON.stringify(members)}`,
    );

    // Set and removed while it runs, on a line the loop passes every millisecond. Set, it stops the
    // game there. Removed, the game runs on and stops nowhere.
    const live = await call('debug_breakpoint', {
      projectPath: project,
      op: 'set',
      scriptPath: 'main.gd',
      line: 10,
    });
    assert.match(text(get(live.answer, 'runningGame')), /^Told to the running game/, live.said);
    await call('debug_control', { op: 'continue' });
    let atLive = await call('debug_state', { op: 'stack' });
    for (let tries = 0; tries < 20 && atLive.answer === null; tries += 1) {
      await delay(250);
      atLive = await call('debug_state', { op: 'stack' });
    }
    assert.deepEqual(
      [lineOf(atLive.answer), get(atLive.answer, 'held', 'reason')],
      [10, 'Breakpoint'],
      `a breakpoint set while the game runs stops it: ${atLive.said}`,
    );
    await call('debug_breakpoint', { projectPath: project, op: 'remove', scriptPath: 'main.gd', line: 10 });
    await call('debug_control', { op: 'continue' });
    await delay(500);
    const free = await call('debug_state', { op: 'stack' });
    assert.match(
      free.said,
      /The game is running, not held/,
      `and removed, it lets the game run: ${free.said}`,
    );

    // The console lives in the game's debugger. Once the game has ended, the read fell through to
    // the editor's adapter, which held nothing of this run, and answered no lines as if none had
    // been printed.
    const kept = await call('debug_state', { op: 'output' });
    assert.ok(asArray(get(kept.answer, 'output')).includes('waiting for res://never.tres'), kept.said);
    const stop = await call('editor_run', { projectPath: project, op: 'stop' });
    started = false;
    assert.equal(get(stop.answer, 'stopped'), true, stop.said);
    const ended = await call('debug_state', { op: 'output' });
    assert.equal(ended.answer, null, ended.said);
    assert.match(
      ended.said,
      /^The game this server started has ended, and its debugger, which held its console output, ended with it\.[\s\S]*editor_output reads what the game printed/,
      ended.said,
    );
    const printed = await call('editor_output', { projectPath: project, op: 'run' });
    assert.match(printed.said, /waiting for res:\/\/never\.tres/, printed.said);
  } finally {
    if (started) {
      await server.request(
        'tools/call',
        { name: 'editor_run', arguments: { op: 'stop' } },
        ENGINE_CALL_TIMEOUT_MS,
      );
    }
    await server.stop();
    sweep(project, runtimeDir);
  }
}
