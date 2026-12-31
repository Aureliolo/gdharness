import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { alive } from '../../src/alive.js';
import { noteRestartBegun, restartNotePath, restartOwed } from '../../src/restart-note.js';
import { spawnSyncHidden } from '../../src/spawn.js';
import { bridgeKeyHeaders } from '../support/bridge-key.js';
import { greeting } from '../support/greeting.js';
import { get, text } from '../support/json.js';
import { isRecord, parseTextContent, textOf } from '../support/json-rpc.js';
import { standInEngine } from '../support/regression/playing-editor.js';
import { delay } from '../support/regression/waiting.js';
import { reservePort, ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

export async function testARestartLeftHalfDoneIsSaid(): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-half-restart-'));
  const port = await reservePort();
  let editor: WebSocket | null = null;
  const server = new ServerProcess({
    env: { GDHARNESS_PROJECT: project, GDHARNESS_BRIDGE_PORT: String(port), GODOT_PATH: standInEngine() },
  });
  let uninformed: ServerProcess | null = null;
  const settings =
    '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="HalfRestart"\n';
  const enabled = `${settings}\n[editor_plugins]\nenabled=PackedStringArray("res://addons/gdharness_editor/plugin.cfg")\n`;
  const addon = join(project, 'addons', 'gdharness_editor');
  try {
    mkdirSync(addon, { recursive: true });
    writeFileSync(join(project, 'project.godot'), enabled);
    await noteRestartBegun({
      projectPath: project,
      editorPid: 27040,
      ports: { lsp: 6005, dap: 6006 },
      quitAt: '2026-09-20T19:39:30.000Z',
      byPid: 4242,
    });
    assert.deepEqual(restartOwed(project)?.editorPid, 27040, 'the note reads back');

    await server.initialize('regression-test');
    const status = parseTextContent(
      await server.request('tools/call', { name: 'editor_status', arguments: {} }),
    );
    assert.equal(get(status, 'editor', 'connected'), false, 'nothing is connected');
    assert.equal(
      get(status, 'editor', 'mayYetConnect'),
      false,
      `a server that knows the launch never ran says nothing is coming: ${JSON.stringify(get(status, 'editor'))}`,
    );
    const interrupted = get(status, 'editor', 'restartInterrupted');
    assert.equal(get(interrupted, 'quitEditorPid'), 27040, 'and names the editor that was quit');
    assert.equal(get(interrupted, 'quitAt'), '2026-09-20T19:39:30.000Z', 'and when');
    assert.equal(get(interrupted, 'byServerPid'), 4242, 'and which server began it');
    assert.match(text(get(interrupted, 'note')), /editor_launch open/, 'and what finishes it');

    const editorOf = async (): Promise<unknown> =>
      get(
        parseTextContent(await server.request('tools/call', { name: 'editor_status', arguments: {} })),
        'editor',
      );
    const launch = async (projectPath: string): Promise<string> =>
      textOf(
        await server.request('tools/call', { name: 'editor_launch', arguments: { op: 'open', projectPath } }),
      ) ?? '';
    const begun = async (byPid: number, quitAt: string): Promise<void> => {
      await noteRestartBegun({
        projectPath: project,
        editorPid: 27040,
        ports: { lsp: 6005, dap: 6006 },
        quitAt,
        byPid,
      });
    };

    await begun(process.pid, '2026-09-20T19:39:30.000Z');
    const reused = await editorOf();
    assert.equal(get(reused, 'restartInterrupted', 'byServerPid'), process.pid, JSON.stringify(reused));
    assert.equal(get(reused, 'restartUnderway'), undefined, JSON.stringify(reused));
    assert.equal(get(reused, 'mayYetConnect'), false, JSON.stringify(reused));

    const ended = spawnSyncHidden(process.execPath, ['-e', ''], { encoding: 'utf8' }).pid;
    assert.ok(ended > 0 && !alive(ended), 'the fixture needs a pid that has gone');
    await begun(ended, new Date().toISOString());
    const orphaned = await editorOf();
    assert.equal(get(orphaned, 'restartInterrupted', 'byServerPid'), ended, JSON.stringify(orphaned));
    assert.equal(get(orphaned, 'restartUnderway'), undefined, JSON.stringify(orphaned));
    assert.equal(get(orphaned, 'mayYetConnect'), false, JSON.stringify(orphaned));

    await begun(process.pid, new Date().toISOString());
    const coming = await editorOf();
    assert.equal(
      get(coming, 'restartInterrupted'),
      undefined,
      `nothing was interrupted: ${JSON.stringify(coming)}`,
    );
    assert.equal(get(coming, 'mayYetConnect'), true, `an editor is coming: ${JSON.stringify(coming)}`);
    assert.equal(get(coming, 'restartUnderway', 'byServerPid'), process.pid, JSON.stringify(coming));
    assert.match(
      text(get(coming, 'restartUnderway', 'note')),
      /under way.*Wait for it/s,
      JSON.stringify(coming),
    );

    rmSync(join(project, 'addons'), { recursive: true });
    assert.match(
      await launch(project),
      /gdharness editor addon is not installed/,
      'enabled and not installed',
    );
    writeFileSync(join(project, 'project.godot'), settings);
    mkdirSync(addon, { recursive: true });
    assert.match(await launch(project), /gdharness editor addon is not enabled/, 'installed and not enabled');
    writeFileSync(join(project, 'project.godot'), enabled);
    assert.match(
      await launch(project),
      /restart of this project's editor is under way/,
      'a restart under way',
    );
    assert.ok(existsSync(restartNotePath(project)), 'and the refused launch leaves the restart note alone');
    const other = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-other-project-'));
    try {
      mkdirSync(join(other, 'addons', 'gdharness_editor'), { recursive: true });
      writeFileSync(join(other, 'project.godot'), readFileSync(join(project, 'project.godot'), 'utf8'));
      const elsewhere = await launch(other);
      assert.match(elsewhere, /This server serves .*would dial that project's own server/s, elsewhere);
      assert.match(
        elsewhere,
        /with GDHARNESS_PROJECT set to .*editor_launch there/s,
        'names the server to start',
      );
    } finally {
      sweep(other);
    }

    await noteRestartBegun({
      projectPath: project,
      editorPid: 27040,
      ports: { lsp: 6005, dap: 6006 },
      quitAt: '2026-09-20T19:39:30.000Z',
      byPid: 4242,
    });
    const socket = new WebSocket(`ws://127.0.0.1:${port}/godot`, bridgeKeyHeaders(project, port));
    editor = socket;
    await new Promise<void>((settle, reject) => {
      socket.once('open', () => {
        settle();
      });
      socket.once('error', reject);
    });
    socket.on('message', (raw: Buffer) => {
      const message: unknown = JSON.parse(String(raw));
      if (isRecord(message) && message['type'] === 'tool_invoke') {
        socket.send(
          JSON.stringify({ type: 'tool_result', id: message['id'], success: true, result: { ok: true } }),
        );
      }
    });
    socket.send(JSON.stringify(greeting(project, { dap_port: 6006 })));
    let connected = false;
    for (let waited = 0; waited < 10_000 && !connected; waited += 100) {
      await delay(100);
      const now = parseTextContent(
        await server.request('tools/call', { name: 'editor_status', arguments: {} }),
      );
      connected = get(now, 'editor', 'connected') === true;
    }
    assert.ok(connected, 'the fake editor should have been greeted');
    const settled = parseTextContent(
      await server.request('tools/call', { name: 'editor_status', arguments: {} }),
    );
    assert.equal(get(settled, 'editor', 'restartInterrupted'), undefined, 'an editor being there settles it');
    assert.equal(
      existsSync(restartNotePath(project)),
      false,
      'and the note is taken down, not just unreported',
    );

    uninformed = new ServerProcess({ env: { GDHARNESS_PROJECT: project } });
    await uninformed.initialize('regression-test');
    const plain = parseTextContent(
      await uninformed.request('tools/call', { name: 'editor_status', arguments: {} }),
    );
    assert.equal(
      get(plain, 'editor', 'mayYetConnect'),
      true,
      'without the note a young server may yet be reached',
    );
    assert.equal(get(plain, 'editor', 'restartInterrupted'), undefined, 'and reports no restart');
  } finally {
    editor?.close();
    await server.stop();
    await uninformed?.stop();
    sweep(project);
  }
}
