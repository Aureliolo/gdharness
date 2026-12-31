import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { alive } from '../../src/alive.js';
import { withoutTrailingSeparator } from '../../src/bridge-messages.js';
import { editorOpenOptionsOf, openTheEditor } from '../../src/editor-open.js';
import { freePort } from '../../src/ports.js';
import { noteRestartBegun, restartNotePath } from '../../src/restart-note.js';
import { ownLine } from '../../src/server-version.js';
import { installAddons } from '../../src/setup.js';
import { spawnHidden, spawnSyncHidden } from '../../src/spawn.js';
import { bridgeKeyHeaders, portKeyHeaders } from '../support/bridge-key.js';
import { greeting } from '../support/greeting.js';
import { asArray, get } from '../support/json.js';
import { isRecord, parseTextContent, textOf } from '../support/json-rpc.js';
import { delay } from '../support/regression/waiting.js';
import { listenOnAReservedPort, reservePort, ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';
import { UNLISTED_OPEN_STAND_IN } from '../support/unlisted-open-stand-in.js';

const SHUTDOWN_LIMIT_MS = 15_000;

export async function testEditorOpenRefusesAnAddonThatCannotConnect(): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-open-'));
  try {
    writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
    const start = { hidden: true, silent: true, until: null };
    const bare = await openTheEditor({ projectPath: project, start }, 'unused-engine', 'unused-holder');
    assert.ok('refused' in bare, JSON.stringify(bare));
    assert.match('refused' in bare ? bare.refused : '', /addon is not installed/);

    installAddons(project);
    writeFileSync(
      join(project, 'project.godot'),
      'config_version=5\n\n[editor_plugins]\n\nenabled=PackedStringArray("res://addons/gdharness_editor/plugin.cfg")\n',
    );
    writeFileSync(join(project, 'addons', 'gdharness_editor', '.gdharness-digest'), 'another\n');
    const another = await openTheEditor({ projectPath: project, start }, 'unused-engine', 'unused-holder');
    assert.ok('refused' in another, JSON.stringify(another));
    assert.match('refused' in another ? another.refused : '', /would be asked nothing but to quit/);
  } finally {
    sweep(project);
  }
}

export async function testEditorOpenRefusesAnOpenUnderWayAndAnEngineThatWillNotStart(): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-open-'));
  try {
    installAddons(project);
    writeFileSync(
      join(project, 'project.godot'),
      'config_version=5\n\n[editor_plugins]\n\nenabled=PackedStringArray("res://addons/gdharness_editor/plugin.cfg")\n',
    );
    const options = { projectPath: project, start: { hidden: false, silent: true, until: null } };
    await noteRestartBegun({
      projectPath: project,
      editorPid: null,
      ports: { lsp: 6005, dap: 6006 },
      quitAt: new Date().toISOString(),
      byPid: process.pid,
    });
    const underway = await openTheEditor(options, 'unused-engine', 'unused-holder');
    assert.ok('refused' in underway, JSON.stringify(underway));
    assert.match(
      'refused' in underway ? underway.refused : '',
      /A restart of this project's editor is under way/,
    );
    rmSync(restartNotePath(project), { force: true });
    const unstarted = await openTheEditor(options, join(project, 'no-such-engine'), 'unused-holder');
    assert.ok('refused' in unstarted, JSON.stringify(unstarted));
    assert.match('refused' in unstarted ? unstarted.refused : '', /^Could not start the editor: .+/);
  } finally {
    sweep(project);
  }
}

export function testEditorOpenWaitsForASlowListingAndSaysWhyNoneCame(): void {
  if (process.platform !== 'win32') {
    console.log('slow listing editor open regression skipped (the stand-in is for the Windows table)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-open-'));
  try {
    installAddons(project);
    writeFileSync(
      join(project, 'project.godot'),
      'config_version=5\n\n[editor_plugins]\n\nenabled=PackedStringArray("res://addons/gdharness_editor/plugin.cfg")\n',
    );
    const opened = (listingMs: number): unknown => {
      const run = spawnSyncHidden(process.execPath, [UNLISTED_OPEN_STAND_IN, project, String(listingMs)], {
        encoding: 'utf8',
        timeout: 30_000,
      });
      assert.equal(run.status, 0, run.stderr);
      return JSON.parse(run.stdout);
    };
    for (const one of asArray(opened(20_000))) {
      assert.match(String(get(one, 'refused')), /^Could not start the editor: /);
    }
    const refused =
      'The operating system would not list its processes, so whether an editor of this project runs cannot be told. The listing failed: PowerShell did not answer within 45000ms.';
    assert.deepEqual(opened(Number.MAX_SAFE_INTEGER), [{ refused }, { refused }]);
  } finally {
    sweep(project);
  }
}

export function testEditorOpenOptionsRefuseEachMisuse(): void {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-open-'));
  try {
    writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
    const refusals: [string[], RegExp][] = [
      [[], /gdharness editor takes open, not nothing/],
      [['close'], /gdharness editor takes open, not close/],
      [['open', '--until'], /--until takes a process id, not nothing/],
      [['open', '--until', 'x'], /--until takes a process id, not x/],
      [['open', '--bogus'], /Unknown option --bogus/],
      [['open', 'one', 'two'], /takes one project, and was given one and two/],
      [['open', 'missing'], /Not a Godot project/],
      [['open', '--until', '2147483646'], /Process 2147483646 is not running/],
    ];
    for (const [args, message] of refusals) {
      assert.throws(() => editorOpenOptionsOf(args, project), message, args.join(' '));
    }
    assert.throws(() => editorOpenOptionsOf(['close'], project), {
      message: `gdharness editor takes open, not close. Usage: ${ownLine('editor open [project] [--hidden [--draws]] [--silent] [--until PID]')}`,
    });

    const hidden = editorOpenOptionsOf(['open', '--hidden'], project);
    assert.deepEqual(hidden.start, { hidden: true, silent: true, until: null, draws: false });
    assert.equal(hidden.projectPath, project);
  } finally {
    sweep(project);
  }
}

export async function testAnEditorCloseWaitsForItToGo(): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-close-'));
  const spelled = project.replaceAll('\\', '/');
  const settings =
    '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Close"\n\n[editor_plugins]\nenabled=PackedStringArray("res://addons/gdharness_editor/plugin.cfg")\n';
  mkdirSync(join(project, 'addons', 'gdharness_editor'), { recursive: true });
  writeFileSync(
    join(project, 'project.godot'),
    `${settings}\n[debug]\n\ngdscript/warnings/unused_variable=0\n`,
  );
  const standIn = () =>
    spawnHidden(process.execPath, ['-e', 'setTimeout(() => {}, 120000)'], {
      detached: true,
      stdio: 'ignore',
    });
  const stays = standIn();
  const goes = standIn();

  const closeWith = async (
    pid: number,
    onQuit: (socket: WebSocket) => void,
  ): Promise<{ answer: string; asked: string[]; after: unknown; rebind: string }> => {
    const port = await reservePort();
    const server = new ServerProcess({
      env: {
        GDHARNESS_BRIDGE_PORT: String(port),
        GDHARNESS_PROJECT: project,
        GDHARNESS_EDITOR_RESTART_TIMEOUT_MS: '2000',
      },
    });
    let editor: WebSocket | null = null;
    try {
      await server.initialize('regression-test');
      const socket = new WebSocket(`ws://127.0.0.1:${port}/godot`, bridgeKeyHeaders(project, port));
      editor = socket;
      await new Promise<void>((settle, reject) => {
        socket.once('open', () => {
          settle();
        });
        socket.once('error', reject);
      });
      const asked: string[] = [];
      socket.on('message', (raw: Buffer) => {
        const message: unknown = JSON.parse(String(raw));
        if (isRecord(message) && message['type'] === 'tool_invoke') {
          asked.push(String(message['tool']));
          const result =
            message['tool'] === 'quit_editor'
              ? { ok: true, quitting: true, saved: ['res://main.tscn', 'res://level.tscn'] }
              : { ok: true };
          socket.send(JSON.stringify({ type: 'tool_result', id: message['id'], success: true, result }));
          if (message['tool'] === 'quit_editor') {
            onQuit(socket);
          }
        }
      });
      socket.send(JSON.stringify(greeting(`${spelled}/`, { editor_pid: pid, opened_by_a_server: true })));
      let greeted = false;
      for (let waited = 0; waited < 10_000 && !greeted; waited += 100) {
        await delay(100);
        const now = parseTextContent(
          await server.request('tools/call', { name: 'editor_status', arguments: {} }),
        );
        greeted = get(now, 'editor', 'editorPid') === pid;
      }
      assert.ok(greeted, 'the fake editor should have been greeted');
      const answer =
        textOf(
          await server
            .request('tools/call', { name: 'editor_launch', arguments: { op: 'close' } }, 30_000)
            .catch(() => null),
        ) ?? 'no answer';
      socket.terminate();
      let after: unknown = null;
      for (let waited = 0; waited < 5000; waited += 100) {
        after = get(
          parseTextContent(await server.request('tools/call', { name: 'editor_status', arguments: {} })),
          'editor',
        );
        if (get(after, 'connected') === false) {
          break;
        }
        await delay(100);
      }
      const rebind =
        textOf(await server.request('tools/call', { name: 'editor_launch', arguments: { op: 'rebind' } })) ??
        'no answer';
      return { answer, asked, after, rebind };
    } finally {
      editor?.terminate();
      await server.stop();
    }
  };

  try {
    const lingering = stays.pid ?? 0;
    const leaving = goes.pid ?? 0;
    assert.ok(alive(lingering) && alive(leaving), 'the fixture needs two live stand-ins');

    const refused = await closeWith(lingering, () => undefined);
    assert.ok(
      refused.asked.includes('quit_editor'),
      `the editor was asked to go: ${refused.asked.join(', ')}`,
    );
    assert.match(
      refused.answer,
      new RegExp(`pid ${lingering} is still running after 2s`),
      `an editor that stays is not answered as closed: ${refused.answer}`,
    );

    const closed = await closeWith(leaving, (socket) => {
      writeFileSync(join(project, 'project.godot'), settings);
      goes.kill();
      socket.terminate();
    });
    const answered: unknown = JSON.parse(closed.answer);
    assert.equal(get(answered, 'closed'), true, closed.answer);
    assert.equal(get(answered, 'editorPid'), leaving, closed.answer);
    assert.equal(
      get(answered, 'projectPath'),
      spelled,
      'the project as a path, without the slash the editor ends it in',
    );
    assert.deepEqual(['C:/', 'C:\\', '/', 'D:/game/', '/home/game/'].map(withoutTrailingSeparator), [
      'C:/',
      'C:\\',
      '/',
      'D:/game',
      '/home/game',
    ]);
    assert.equal(alive(leaving), false, 'and it had gone by the time it was answered');
    assert.match(
      JSON.stringify(get(answered, 'settingsDropped')),
      /gdscript\/warnings\/unused_variable/,
      `the save on its way out is reported with what it dropped: ${closed.answer}`,
    );
    assert.equal(get(closed.after, 'connected'), false, JSON.stringify(closed.after));
    assert.equal(get(closed.after, 'mayYetConnect'), false, JSON.stringify(closed.after));
    assert.equal(get(closed.after, 'closedHere', 'editorPid'), leaving, JSON.stringify(closed.after));
    assert.equal(get(refused.after, 'closedHere'), undefined, JSON.stringify(refused.after));
    assert.deepEqual(
      get(answered, 'savedScenes'),
      ['res://main.tscn', 'res://level.tscn'],
      `the close names the scenes it saved: ${closed.answer}`,
    );
    assert.ok(
      closed.rebind.startsWith(
        `Editor not connected: this server closed the editor, pid ${leaving}, on request at `,
      ),
      closed.rebind,
    );
    assert.match(closed.rebind, /editor_launch open starts one on the project/, closed.rebind);
    assert.ok(
      refused.rebind.startsWith(
        'Editor not connected: no Godot editor with the gdharness editor addon has reached this server.',
      ),
      `while a server that closed nothing says only that none has reached it: ${refused.rebind}`,
    );

    const nobody = new ServerProcess({ env: { GDHARNESS_BRIDGE_PORT: String(await reservePort()) } });
    try {
      await nobody.initialize('regression-test');
      assert.match(
        textOf(await nobody.request('tools/call', { name: 'editor_launch', arguments: { op: 'close' } })) ??
          '',
        /No editor is connected, so there is nothing to close/,
      );
    } finally {
      await nobody.stop();
    }
  } finally {
    stays.kill();
    goes.kill();
    sweep(project);
  }
}

export async function testAServerEndsWithAnEditorStillOnTheBridge(): Promise<void> {
  const port = await reservePort();
  const server = new ServerProcess({ env: { GDHARNESS_BRIDGE_PORT: String(port) } });
  let editor: WebSocket | null = null;
  try {
    await server.initialize('regression-test');

    const opened = new WebSocket(`ws://127.0.0.1:${port}/godot`, portKeyHeaders(port));
    editor = opened;
    await new Promise<void>((settle, reject) => {
      opened.once('open', () => {
        settle();
      });
      opened.once('error', reject);
    });
    opened.send(JSON.stringify(greeting(process.cwd(), { opened_by_a_server: true })));

    let connected: unknown = false;
    for (let waited = 0; waited < 10_000 && connected !== true; waited += 100) {
      const status = await server.request('tools/call', { name: 'editor_status', arguments: {} });
      connected = get(parseTextContent(status), 'editor', 'connected');
      if (connected !== true) {
        await delay(100);
      }
    }
    assert.equal(connected, true, 'the fixture editor should be on the bridge, or this proves nothing');

    server.child.stdin?.end();

    let ended = false;
    for (let waited = 0; waited < SHUTDOWN_LIMIT_MS && !ended; waited += 250) {
      await delay(250);
      ended = server.exited;
    }
    assert.ok(ended, `the server should have ended within ${SHUTDOWN_LIMIT_MS}ms of its stdin closing`);
  } finally {
    editor?.terminate();
    await server.stop();
  }
}

export async function testABadPortIsReported(): Promise<void> {
  const server = new ServerProcess({ env: { GDHARNESS_LSP_PORT: 'banana' } });
  try {
    await server.initialize('regression-test');
    const response = await server.request('tools/call', {
      name: 'script_diagnostics',
      arguments: { projectPath: process.cwd(), scriptPath: 'src/godot/operations/logger.gd' },
    });
    assert.equal(get(response, 'error'), undefined, `not a protocol error: ${JSON.stringify(response)}`);
    assert.equal(get(response, 'result', 'isError'), true, JSON.stringify(response));
    assert.match(
      textOf(response) ?? '',
      /GDHARNESS_LSP_PORT is "banana"/,
      'the answer should name the variable and what is wrong with it',
    );
    assert.equal(server.exited, false, 'and the server should still be serving everything else');
  } finally {
    await server.stop();
  }
}

export async function testAnEditorPortMovesOnlyWhenItIsHeld(): Promise<void> {
  const holder = createServer();
  const held = await listenOnAReservedPort(holder);
  try {
    const moved = await freePort(held);
    assert.notEqual(moved, held, 'a port somebody is holding is not the one handed back');
    assert.ok(moved > 0 && moved <= 65535, `and what is handed back is a port: ${moved}`);
  } finally {
    await new Promise<void>((settle) => {
      holder.close(() => {
        settle();
      });
    });
  }
  assert.equal(await freePort(held), held, 'and the port asked for is kept once nobody holds it');
}

export function testAHeadlessHiddenEditorRefusesACaptureNamingTheCall(): void {
  const addon = readFileSync(
    join(
      import.meta.dirname,
      '..',
      '..',
      'src',
      'godot',
      'addons',
      'gdharness_editor',
      'tools',
      'view_tools.gd',
    ),
    'utf8',
  );
  assert.match(addon, /editor_launch open with hidden: true and draws: true/);
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-draws-'));
  try {
    writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
    assert.throws(() => editorOpenOptionsOf(['open', '--draws'], project), /--draws is for a hidden editor/);
    assert.equal(editorOpenOptionsOf(['open', '--hidden', '--draws'], project).start.draws, true);
  } finally {
    sweep(project);
  }
}
