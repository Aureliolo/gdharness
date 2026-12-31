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
import { dirname, join, resolve } from 'node:path';
import { WebSocket } from 'ws';
import { announceBridge, announcementPath, readAnnouncement } from '../../src/bridge-announce.js';
import { editorLogPath } from '../../src/editor-log.js';
import { createBridge } from '../../src/godot-bridge.js';
import { projectInAnotherWorktree } from '../../src/repository.js';
import { noteRestartBegun, restartOwed } from '../../src/restart-note.js';
import { SERVER_VERSION } from '../../src/server-version.js';
import { spawnSyncHidden } from '../../src/spawn.js';
import { bridgeKeyHeaders } from '../support/bridge-key.js';
import { greeting } from '../support/greeting.js';
import { get } from '../support/json.js';
import { isRecord, parseTextContent, textOf } from '../support/json-rpc.js';
import {
  connectFake,
  FakeSocket,
  greetAsAStandInEditor,
  saysHello,
} from '../support/regression/fake-editor.js';
import { standInEngine } from '../support/regression/playing-editor.js';
import { delay } from '../support/regression/waiting.js';
import { reservePort, ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

interface Checkouts {
  readonly main: string;
  readonly worktree: string;
  readonly separate: string;
  readonly unrelated: string;
  readonly nowhere: string;
  readonly root: string;
}

function aRepositoryWithAWorktree(): Checkouts | null {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-worktrees-'));
  const env = { ...process.env };
  for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR']) {
    delete env[name];
  }
  const git = (where: string, ...gitArgs: string[]): number | null =>
    spawnSyncHidden('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.com', ...gitArgs], {
      cwd: where,
      encoding: 'utf8',
      timeout: 60_000,
      env,
    }).status;
  const repository = (name: string): string => {
    const folder = join(root, name);
    mkdirSync(folder);
    return folder;
  };
  const project = (folder: string): string => {
    const game = join(folder, 'game');
    mkdirSync(join(game, 'addons', 'gdharness_editor'), { recursive: true });
    writeFileSync(
      join(game, 'project.godot'),
      'config_version=5\n\n[application]\nconfig/name="Worktrees"\n\n[editor_plugins]\nenabled=PackedStringArray("res://addons/gdharness_editor/plugin.cfg")\n',
    );
    return game;
  };
  const main = repository('repo');
  const separate = repository('separate');
  if (git(main, 'init', '-q') !== 0 || git(separate, 'init', '-q') !== 0) {
    sweep(root);
    return null;
  }
  const worktreeFolder = join(root, 'repo-worktree');
  const unrelatedFolder = join(root, 'repo-unrelated');
  const added =
    git(main, 'commit', '--allow-empty', '-q', '-m', 'first') === 0 &&
    git(main, 'worktree', 'add', '-q', '-b', 'other', worktreeFolder) === 0 &&
    git(main, 'worktree', 'add', '-q', '-b', 'third', unrelatedFolder) === 0;
  if (!added) {
    sweep(root);
    return null;
  }
  return {
    root,
    main: project(main),
    worktree: project(worktreeFolder),
    unrelated: project(unrelatedFolder),
    separate: project(separate),
    nowhere: project(repository('nowhere')),
  };
}

async function greetAndSeeTheClose(port: number, project: string): Promise<number | null> {
  const socket = new WebSocket(`ws://127.0.0.1:${port}/godot`, bridgeKeyHeaders(project, port));
  try {
    await new Promise<void>((settle, reject) => {
      socket.once('open', () => {
        settle();
      });
      socket.once('error', reject);
    });
    const closed = new Promise<number | null>((settle) => {
      socket.once('close', (code: number) => {
        settle(code);
      });
    });
    socket.send(JSON.stringify(greeting(project)));
    return await Promise.race([closed, delay(3000).then(() => null)]);
  } finally {
    socket.terminate();
  }
}

async function editorStatusOf(server: ServerProcess): Promise<unknown> {
  return get(
    parseTextContent(await server.request('tools/call', { name: 'editor_status', arguments: {} })),
    'editor',
  );
}

export async function testAWorktreesEditorIsOpenedAndServed(): Promise<void> {
  const checkouts = aRepositoryWithAWorktree();
  if (checkouts === null) {
    console.log('worktree regression skipped (no git)');
    return;
  }
  const port = await reservePort();
  const server = new ServerProcess({
    env: {
      GDHARNESS_PROJECT: checkouts.main,
      GDHARNESS_BRIDGE_PORT: String(port),
      GODOT_PATH: standInEngine(),
    },
  });
  let editor: WebSocket | null = null;
  try {
    await server.initialize('regression-test');
    assert.equal(
      await greetAndSeeTheClose(port, checkouts.worktree),
      4001,
      'an editor of a worktree nobody opened is turned away',
    );
    const answer = await server.request('tools/call', {
      name: 'editor_launch',
      arguments: { op: 'open', projectPath: checkouts.worktree },
    });
    const opened = parseTextContent(answer);
    assert.equal(get(opened, 'launched'), true, JSON.stringify(answer));
    assert.equal(get(opened, 'projectPath'), checkouts.worktree);
    const announced = readAnnouncement(announcementPath(checkouts.worktree));
    assert.equal(announced?.pid, server.child.pid, 'the worktree names this server');
    assert.equal(announced?.port, port, 'and its port');

    const invoked: string[] = [];
    editor = await greetAsAStandInEditor(server, port, checkouts.worktree, (socket, id) => {
      socket.send(JSON.stringify({ type: 'tool_result', id, success: true, result: { ok: true } }));
    });
    editor.on('message', (raw: Buffer) => {
      const message: unknown = JSON.parse(String(raw));
      if (isRecord(message) && message['type'] === 'tool_invoke') {
        invoked.push(String(message['tool']));
      }
    });
    const status = await editorStatusOf(server);
    assert.equal(get(status, 'connected'), true, JSON.stringify(status));
    assert.equal(get(status, 'projectPath'), checkouts.worktree, JSON.stringify(status));
    await server.request('tools/call', {
      name: 'resource_edit',
      arguments: {
        projectPath: checkouts.worktree,
        resourcePath: 'res://ui.tres',
        op: 'modify',
        properties: {},
      },
    });
    assert.ok(
      invoked.includes('modify_resource'),
      `the editor of the worktree was asked: ${invoked.join(',')}`,
    );
  } finally {
    editor?.terminate();
    await server.stop();
    sweep(checkouts.root);
  }
}

export async function testTwoCheckoutsTakeTurnsOnOneServer(): Promise<void> {
  const checkouts = aRepositoryWithAWorktree();
  if (checkouts === null) {
    console.log('worktree regression skipped (no git)');
    return;
  }
  const { main, worktree } = checkouts;
  const port = await reservePort();
  const server = new ServerProcess({
    env: { GDHARNESS_PROJECT: main, GDHARNESS_BRIDGE_PORT: String(port), GODOT_PATH: standInEngine() },
  });
  const editors: WebSocket[] = [];
  try {
    await server.initialize('regression-test');
    await noteRestartBegun({
      projectPath: main,
      editorPid: 27040,
      ports: { lsp: 6005, dap: 6006 },
      quitAt: '2026-09-20T19:39:30.000Z',
      byPid: 4242,
    });
    mkdirSync(dirname(editorLogPath(main)), { recursive: true });
    writeFileSync(editorLogPath(main), 'a line of the main editor\n');
    const opened = parseTextContent(
      await server.request('tools/call', {
        name: 'editor_launch',
        arguments: { op: 'open', projectPath: worktree },
      }),
    );
    assert.equal(get(opened, 'launched'), true, JSON.stringify(opened));
    editors.push(await greetAsAStandInEditor(server, port, worktree));
    const first = await editorStatusOf(server);
    assert.equal(get(first, 'projectPath'), worktree, JSON.stringify(first));
    assert.ok(restartOwed(main), "the worktree's editor does not settle the main project's restart");
    assert.match(readFileSync(editorLogPath(main), 'utf8'), /a line of the main editor/);
    assert.equal(readAnnouncement(announcementPath(main))?.pid, server.child.pid);

    editors[0]?.close();
    let gone = false;
    for (let waited = 0; waited < 10_000 && !gone; waited += 100) {
      await delay(100);
      gone = get(await editorStatusOf(server), 'connected') === false;
    }
    assert.ok(gone, "the worktree's editor leaves");
    editors.push(await greetAsAStandInEditor(server, port, main));
    const second = await editorStatusOf(server);
    assert.equal(get(second, 'projectPath'), main, JSON.stringify(second));
    assert.equal(
      await greetAndSeeTheClose(port, worktree),
      4000,
      'a second editor waits for the first, even from an admitted worktree',
    );
  } finally {
    for (const editor of editors) {
      editor.terminate();
    }
    const ended = new Promise<void>((done) => {
      server.child.once('exit', () => {
        done();
      });
    });
    server.child.stdin?.end();
    await Promise.race([ended, delay(10_000)]);
    await server.stop();
  }
  try {
    assert.equal(
      existsSync(announcementPath(main)),
      false,
      'the server ending withdraws its own announcement',
    );
    assert.equal(existsSync(announcementPath(worktree)), false, "and the worktree's");
  } finally {
    sweep(checkouts.root);
  }
}

export async function testAFolderThatIsNoWorktreeIsStillRefused(): Promise<void> {
  const checkouts = aRepositoryWithAWorktree();
  if (checkouts === null) {
    console.log('worktree regression skipped (no git)');
    return;
  }
  const { main, separate, nowhere, unrelated } = checkouts;
  const port = await reservePort();
  const server = new ServerProcess({
    env: { GDHARNESS_PROJECT: main, GDHARNESS_BRIDGE_PORT: String(port), GODOT_PATH: standInEngine() },
  });
  const launch = async (projectPath: string): Promise<string> =>
    textOf(
      await server.request('tools/call', { name: 'editor_launch', arguments: { op: 'open', projectPath } }),
    ) ?? '';
  const first = (own: string, path: string): string =>
    `This server serves ${own}, and an editor of ${path} would dial that project's own server rather than this one.`;
  try {
    await server.initialize('regression-test');
    assert.match(
      await launch(separate),
      new RegExp(
        `^${escapeForPattern(first(main, separate))} Git does not show ${escapeForPattern(separate)} as this server's project in another worktree of the same repository, which is the one other folder an editor is opened on from here\\.`,
      ),
    );
    const git = spawnSyncHidden(
      'git',
      [
        '-C',
        nowhere,
        'rev-parse',
        '--path-format=absolute',
        '--git-common-dir',
        '--show-toplevel',
        '--show-prefix',
      ],
      { encoding: 'utf8', timeout: 60_000 },
    );
    const said = git.stderr.split(/\r?\n/).find((line) => line.trim() !== '');
    assert.ok(said, 'git says why the folder is not a repository');
    assert.ok(
      (await launch(nowhere)).startsWith(
        `${first(main, nowhere)} A git worktree of this server's project is opened from here, and git could not say whether ${nowhere} is one: ${nowhere}: ${said}.`,
      ),
    );
    assert.deepEqual(await projectInAnotherWorktree(main, unrelated, 'gdharness-no-such-git'), {
      answer: 'unknown',
      why: 'git is not on PATH',
    });

    await announceBridge(unrelated, { host: '127.0.0.1', port: 1, version: SERVER_VERSION });
    const held = await launch(unrelated);
    assert.match(
      held,
      new RegExp(
        `^${escapeForPattern(unrelated)} is a worktree of this server's project, and gdharness server pid ${process.pid} already serves it`,
      ),
    );
    assert.equal(
      readAnnouncement(announcementPath(unrelated))?.pid,
      process.pid,
      'and its announcement stays',
    );
    rmSync(announcementPath(unrelated));

    assert.equal(await greetAndSeeTheClose(port, separate), 4001, 'a separate repository is turned away');
    assert.equal(await greetAndSeeTheClose(port, unrelated), 4001, 'and a worktree no open has named');
  } finally {
    await server.stop();
  }
  try {
    const mine = resolve('/gdharness-worktree-mine');
    const theirs = resolve('/gdharness-worktree-theirs');
    const bridge = createBridge(0, 1000, '127.0.0.1', mine);
    const before = new FakeSocket('before');
    connectFake(bridge, before);
    saysHello(before, theirs);
    assert.equal(before.closedWith?.code, 4001, 'a folder the bridge was not told of is turned away');
    bridge.alsoServe(theirs);
    const after = new FakeSocket('after');
    connectFake(bridge, after);
    saysHello(after, theirs);
    assert.equal(bridge.getStatus().connected, true, 'and one it was told of connects');
    assert.equal(bridge.getStatus().projectPath, theirs);
  } finally {
    sweep(checkouts.root);
  }
}

function escapeForPattern(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
