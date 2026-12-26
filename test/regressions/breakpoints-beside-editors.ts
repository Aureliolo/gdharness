import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import type { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { get, text } from '../support/json.js';
import { parseTextContent, textOf } from '../support/json-rpc.js';
import {
  type AdapterTraffic,
  type EditorBesideStage,
  withAnEngineBesideAnEditorOfAnotherProject,
  writeSpinningProject,
} from '../support/regression/editor-beside-project.js';
import { frameJsonRpc } from '../support/regression/fake-language-server.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { withAPlayingEditor } from '../support/regression/playing-editor.js';
import { delay } from '../support/regression/waiting.js';
import { sweep } from '../support/sweep.js';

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
