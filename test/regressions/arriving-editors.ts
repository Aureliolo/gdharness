import assert from 'node:assert/strict';
import { cpSync, linkSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { alive } from '../../src/alive.js';
import { anEditorIsStillComing, CONNECT_WINDOW_MS, mayYetConnect } from '../../src/bridge-status.js';
import type { ProcessTree } from '../../src/process-children.js';
import { editorsOfProjectIn } from '../../src/process-children.js';
import { noteRestartBegun, restartNotePath, restartOwed } from '../../src/restart-note.js';
import type { ChildProcess } from '../../src/spawn.js';
import { spawnHidden, spawnSyncHidden } from '../../src/spawn.js';
import { asArray, get, text } from '../support/json.js';
import { parseTextContent, textOf } from '../support/json-rpc.js';
import { standInEngine } from '../support/regression/playing-editor.js';
import { delay } from '../support/regression/waiting.js';
import { reservePort, ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

export async function testAnEditorNotReachedYetIsNotAnEditorThatIsGone(): Promise<void> {
  const started = new Date(1_000_000);
  assert.equal(
    mayYetConnect(undefined, started.getTime()),
    true,
    'a bridge on no port has had no chance yet',
  );
  assert.equal(
    mayYetConnect(started, started.getTime() + 1_000),
    true,
    'a second in, an editor is still coming',
  );
  assert.equal(
    mayYetConnect(started, started.getTime() + CONNECT_WINDOW_MS - 1),
    true,
    'and up to the window, because the addon doubles its wait to thirty seconds',
  );
  assert.equal(
    mayYetConnect(started, started.getTime() + CONNECT_WINDOW_MS),
    false,
    'past it, nothing having connected is an editor that is not there',
  );

  const longAfter = started.getTime() + CONNECT_WINDOW_MS * 20;
  assert.equal(
    anEditorIsStillComing(started, true, longAfter),
    true,
    'a launched editor still alive is coming, however long the import takes',
  );
  assert.equal(
    anEditorIsStillComing(started, false, longAfter),
    false,
    'and with nothing launched and the window closed, the answer is still final',
  );
  assert.equal(
    anEditorIsStillComing(started, false, started.getTime() + 1_000),
    true,
    'inside the window it answers as the window does, with nothing launched',
  );

  const server = new ServerProcess({
    env: { GDHARNESS_BRIDGE_PORT: String(await reservePort()) },
  });
  try {
    await server.initialize('regression-test');
    const payload = get(
      parseTextContent(await server.request('tools/call', { name: 'editor_status', arguments: {} })),
      'editor',
    );
    assert.equal(get(payload, 'connected'), false, 'no editor is running against this fixture');
    assert.equal(
      get(payload, 'mayYetConnect'),
      true,
      `a bridge this new cannot say otherwise: ${text(payload)}`,
    );
    assert.match(
      text(get(payload, 'listeningSince')),
      /^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/,
      `and says when the bridge took the port: ${text(payload)}`,
    );
  } finally {
    await server.stop();
  }
}

export async function testTheRestartNoteIsReplacedWholeOrNotAtAll(): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-restart-note-'));
  const note = (editorPid: number): Parameters<typeof noteRestartBegun>[0] => ({
    projectPath: project,
    editorPid,
    ports: { lsp: 6005, dap: 6006 },
    quitAt: '2026-10-08T11:42:49.000Z',
    byPid: 1,
  });
  try {
    await noteRestartBegun(note(111));
    assert.equal(restartOwed(project)?.editorPid, 111);
    await noteRestartBegun(note(222));
    assert.equal(restartOwed(project)?.editorPid, 222, 'a second note replaces the first');
    assert.deepEqual(
      readdirSync(dirname(restartNotePath(project))),
      [basename(restartNotePath(project))],
      'and leaves no temporary file',
    );

    mkdirSync(`${restartNotePath(project)}.${process.pid}.partial`);
    const logged: unknown[][] = [];
    const error = console.error;
    console.error = (...said: unknown[]): void => {
      logged.push(said);
    };
    try {
      await noteRestartBegun(note(333));
    } finally {
      console.error = error;
    }
    assert.equal(restartOwed(project)?.editorPid, 222, 'a write that fails leaves the note as it was');
    assert.match(String(logged[0]?.[0]), /Could not record the restart at /, 'and says so');
  } finally {
    sweep(project);
  }
}

export async function testAnEditorStillArrivingIsNotOpenedBeside(): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-arriving-editor-'));
  const godot =
    process.platform === 'win32' ? 'C:\\godot\\Godot_v4.7.2-stable_win64.exe' : '/opt/godot/godot';
  const tree: ProcessTree = new Map([
    [10, { parent: 1, command: `${godot} --path ${project} --editor --lsp-port 6005` }],
    [11, { parent: 1, command: `${godot.replace(/(\.exe)?$/, '_console$1')} --path ${project} --editor` }],
    [12, { parent: 1, command: `${godot} --path ${join(project, 'elsewhere')} --editor` }],
    [13, { parent: 1, command: `${godot} --path ${project}` }],
    [14, { parent: 1, command: `${godot} --headless --path ${project} --editor --import` }],
    [15, { parent: 1, command: `node hold.js --path ${project} --editor` }],
    [16, { parent: 1, command: `${godot} -e --path ${project}` }],
  ]);
  assert.deepEqual(
    editorsOfProjectIn(tree, project),
    [10, 16],
    "this project's editors, not the console wrapper, another project's, a game, a one-shot run or another program",
  );

  const port = await reservePort();
  const server = new ServerProcess({
    env: { GDHARNESS_PROJECT: project, GDHARNESS_BRIDGE_PORT: String(port), GODOT_PATH: standInEngine() },
  });
  let standIn: ChildProcess | null = null;
  try {
    writeFileSync(
      join(project, 'project.godot'),
      'config_version=5\n\n[application]\nconfig/name="Arriving"\n\n[editor_plugins]\nenabled=PackedStringArray("res://addons/gdharness_editor/plugin.cfg")\n',
    );
    mkdirSync(join(project, 'addons', 'gdharness_editor'), { recursive: true });
    const ended = spawnSyncHidden(process.execPath, ['-e', '0']).pid;
    await noteRestartBegun({
      projectPath: project,
      editorPid: 27040,
      ports: { lsp: 6005, dap: 6006 },
      quitAt: '2026-10-08T11:42:49.000Z',
      byPid: ended,
    });

    const runtime = join(project, `godot-standin${process.platform === 'win32' ? '.exe' : ''}`);
    try {
      linkSync(process.execPath, runtime);
    } catch {
      cpSync(process.execPath, runtime);
    }
    writeFileSync(join(project, 'hold.js'), 'setTimeout(() => {}, 120000);\n');
    standIn = spawnHidden(runtime, [join(project, 'hold.js'), '--path', project, '--editor'], {
      detached: true,
      stdio: 'ignore',
    });
    const pid = standIn.pid;
    assert.ok(pid !== undefined, 'the stand-in editor starts');

    await server.initialize('regression-test');
    const status = (): Promise<unknown> =>
      server.request('tools/call', { name: 'editor_status', arguments: {} }).then(parseTextContent);
    const arriving = get(await status(), 'editor');
    assert.deepEqual(
      {
        mayYetConnect: get(arriving, 'mayYetConnect'),
        pids: asArray(get(arriving, 'editorsNotYetConnected')).map((one) => get(one, 'pid')),
        restartInterrupted: get(arriving, 'restartInterrupted'),
      },
      { mayYetConnect: true, pids: [pid], restartInterrupted: undefined },
      `the editor still arriving is named, and a restart note saying none is coming is not repeated: ${JSON.stringify(arriving)}`,
    );
    assert.match(
      text(get(asArray(get(arriving, 'editorsNotYetConnected'))[0], 'startedAt')),
      /^\d{4}-\d\d-\d\dT/,
      JSON.stringify(arriving),
    );

    const refused =
      textOf(
        await server.request('tools/call', {
          name: 'editor_launch',
          arguments: { projectPath: project, op: 'open', hidden: true },
        }),
      ) ?? '';
    assert.match(
      refused,
      new RegExp(
        `An editor of this project is already running \\(pid ${pid}, started [^)]+\\) and has not reached this server yet`,
      ),
      refused,
    );

    standIn.kill();
    for (let waited = 0; waited < 10_000 && alive(pid); waited += 100) {
      await delay(100);
    }
    const after = get(await status(), 'editor');
    assert.equal(get(after, 'editorsNotYetConnected'), undefined, JSON.stringify(after));
    assert.equal(get(after, 'restartInterrupted', 'quitEditorPid'), 27040, JSON.stringify(after));
    const opened = parseTextContent(
      await server.request('tools/call', {
        name: 'editor_launch',
        arguments: { projectPath: project, op: 'open', hidden: true },
      }),
    );
    assert.equal(get(opened, 'launched'), true, JSON.stringify(opened));
  } finally {
    if (standIn?.pid !== undefined && alive(standIn.pid)) {
      standIn.kill();
    }
    await server.stop();
    sweep(project);
  }
}
