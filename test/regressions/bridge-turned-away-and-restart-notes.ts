import assert from 'node:assert/strict';
import { once } from 'node:events';
import {
  cpSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import type { Server } from 'node:net';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { alive, exitOf } from '../../src/alive.js';
import { announcementPath, BRIDGE_ANNOUNCE_PROTOCOL } from '../../src/bridge-announce.js';
import { closeReason } from '../../src/bridge-messages.js';
import { anEditorIsStillComing, CONNECT_WINDOW_MS, mayYetConnect } from '../../src/bridge-status.js';
import { createBridge } from '../../src/godot-bridge.js';
import type { ProcessTree } from '../../src/process-children.js';
import { editorsOfProjectIn } from '../../src/process-children.js';
import { noteRestartBegun, restartNotePath, restartOwed } from '../../src/restart-note.js';
import { currentRunner, runLine } from '../../src/runner.js';
import { addonMismatch, SERVER_VERSION } from '../../src/server-version.js';
import type { ChildProcess } from '../../src/spawn.js';
import { spawnHidden, spawnSyncHidden } from '../../src/spawn.js';
import { greeting } from '../support/greeting.js';
import { asArray, asNumber, get, text } from '../support/json.js';
import { parseTextContent, textOf } from '../support/json-rpc.js';
import { connectFake, FakeSocket, saysHello } from '../support/regression/fake-editor.js';
import { standInEngine } from '../support/regression/playing-editor.js';
import { delay } from '../support/regression/waiting.js';
import { reservePort, ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

async function withOccupiedBridgePort<T>(run: (port: number) => Promise<T>): Promise<T> {
  const port = await reservePort();
  const blocker = createServer();
  await once(blocker.listen(port, '127.0.0.1'), 'listening');
  try {
    return await run(port);
  } finally {
    await new Promise<void>((settle, reject) => {
      blocker.close((err) => {
        if (err) reject(err);
        else settle();
      });
    });
  }
}

export function testStaleDisconnectRegression(): void {
  const bridge = createBridge(0, 1000, '127.0.0.1');
  const first = new FakeSocket('first');
  const second = new FakeSocket('second');

  connectFake(bridge, first);
  saysHello(first, process.cwd());
  assert.equal(bridge.getStatus().connected, true, 'first socket should be connected');

  first.readyState = 3;
  connectFake(bridge, second);
  saysHello(second, process.cwd());
  assert.equal(bridge.getStatus().connected, true, 'second socket should be connected');

  first.emit('close', 1000, Buffer.from('late close from stale socket'));
  assert.equal(bridge.getStatus().connected, true, 'stale close must not disconnect the replacement socket');

  second.emit('close', 1000, Buffer.from('active socket closed'));
  assert.equal(bridge.getStatus().connected, false, 'active socket close should disconnect bridge');
}

export async function testAnOpenConnectionDoesNotHoldItsProcess(): Promise<void> {
  const scratch = mkdtempSync(join(tmpdir(), 'gdharness-held-open-'));
  try {
    const script = join(scratch, 'held.ts');
    writeFileSync(
      script,
      [
        `import { EventEmitter } from 'node:events';`,
        `import { createBridge } from ${JSON.stringify(pathToFileURL(resolve('src', 'godot-bridge.ts')).href)};`,
        `import { greeting } from ${JSON.stringify(pathToFileURL(resolve('test', 'support', 'greeting.ts')).href)};`,
        `const socket = Object.assign(new EventEmitter(), { readyState: 1, send() {}, close() {}, terminate() {} });`,
        `const bridge = createBridge(0, 1000, '127.0.0.1');`,
        `(bridge as unknown as { handleConnection: (socket: unknown) => void }).handleConnection(socket);`,
        `socket.emit('message', Buffer.from(JSON.stringify(greeting(process.cwd()))));`,
        `console.log('connected', bridge.isConnected());`,
      ].join('\n'),
    );
    const child = spawnHidden(process.execPath, [script], { stdio: ['ignore', 'pipe', 'pipe'] });
    let printed = '';
    child.stdout.on('data', (chunk: Buffer) => {
      printed += chunk.toString();
    });
    child.stderr.on('data', (chunk: Buffer) => {
      printed += chunk.toString();
    });
    const ended = await Promise.race([exitOf(child), delay(15_000).then(() => null)]);
    if (ended === null) {
      child.kill();
    }
    assert.match(
      printed,
      /connected true/,
      `the fake editor should be connected, or this proves nothing: ${printed}`,
    );
    assert.deepEqual(ended, { code: 0, signal: null }, `and the process should end on its own: ${printed}`);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

export function testOneServerOneProjectRegression(): void {
  const mine = resolve('/gdharness-one-server-mine');
  const theirs = resolve('/gdharness-one-server-theirs');

  const bridge = createBridge(0, 1000, '127.0.0.1', mine);
  const stranger = new FakeSocket('stranger');
  connectFake(bridge, stranger);
  saysHello(stranger, theirs);

  assert.equal(bridge.getStatus().connected, false, "another project's editor is not served");
  const turnedAway = stranger.closedWith;
  assert.ok(turnedAway, 'and is closed rather than left half connected');
  assert.equal(turnedAway.code, 4001, 'with its own close code, which the addon reads');
  assert.match(
    turnedAway.reason,
    /this server serves .*and that editor has .* open/,
    'and a reason naming both projects, since neither side can see the other',
  );

  const longMine = join(tmpdir(), `gdharness-one-server-${'mine'.repeat(30)}`);
  const long = createBridge(0, 1000, '127.0.0.1', longMine);
  const farAway = new FakeSocket('far away');
  connectFake(long, farAway);
  saysHello(farAway, join(tmpdir(), `gdharness-one-server-${'theirs'.repeat(20)}`));
  assert.equal(farAway.closedWith?.code, 4001, 'a long pair of paths is still turned away');
  const reason = farAway.closedWith.reason;
  assert.ok(Buffer.byteLength(reason) <= 123, `in a reason a close frame carries: ${reason}`);
  assert.match(
    reason,
    new RegExp(`^\\.\\.\\..*${'mine'.repeat(10)}$`),
    'cut from the front, so the folder is kept',
  );
  assert.equal(closeReason('short enough', 'start'), 'short enough', 'and a short reason goes as it is');
  const astral = closeReason('\u{1F3B2}'.repeat(40), 'start');
  assert.ok(Buffer.byteLength(astral) <= 123 && !astral.includes('�'), astral);
  assert.equal(astral, `${'\u{1F3B2}'.repeat(30)}...`);

  const own = new FakeSocket('own');
  connectFake(bridge, own);
  saysHello(own, `${mine.replaceAll('\\', '/')}/`);
  assert.equal(bridge.getStatus().connected, true, "its own project's editor is served");
  assert.equal(own.closedWith, null, 'and is not closed on the way');

  const nested = createBridge(0, 1000, '127.0.0.1', mine);
  const inside = new FakeSocket('inside');
  connectFake(nested, inside);
  saysHello(inside, join(mine, 'demo'));
  assert.equal(nested.getStatus().connected, false, 'a project under this one is still another one');

  const anywhere = createBridge(0, 1000, '127.0.0.1');
  const guest = new FakeSocket('guest');
  connectFake(anywhere, guest);
  saysHello(guest, theirs);
  assert.equal(anywhere.getStatus().connected, true, 'a server with no project takes whoever comes');

  own.close();
  guest.close();
}

export async function testAOneShotEngineRunIsTurnedAwayAtTheBridge(): Promise<void> {
  const mine = join(tmpdir(), 'gdharness-one-shot-bridge');
  const hello = (socket: FakeSocket, pid: number, opened = false): void => {
    socket.emit(
      'message',
      Buffer.from(JSON.stringify(greeting(mine, { editor_pid: pid, opened_by_a_server: opened }))),
    );
  };
  const answers = new Map<number, string | null | undefined | Error>([
    [101, '--import'],
    [102, null],
    [103, new Error('the listing was refused')],
  ]);
  const asked: number[] = [];
  let release: ((option: string | null) => void) | null = null;
  const bridge = createBridge(0, 1000, '127.0.0.1', mine);
  bridge.identifyEditorsWith(async (pid) => {
    asked.push(pid);
    if (pid === 104) {
      return await new Promise<string | null>((done) => {
        release = done;
      });
    }
    const answer = answers.get(pid);
    if (answer instanceof Error) {
      throw answer;
    }
    return answer;
  });
  const settled = (): Promise<void> => delay(20);
  const opened: FakeSocket[] = [];
  const socket = (name: string): FakeSocket => {
    const made = new FakeSocket(name);
    opened.push(made);
    return made;
  };
  try {
    await turnedAwayAtTheBridge(bridge, socket, hello, settled, asked, () => release);
  } finally {
    for (const made of opened) {
      if (made.readyState !== 3) {
        made.close();
      }
    }
  }
}

export async function testAOneShotRunOfAnotherProjectIsTurnedAwayQuietly(): Promise<void> {
  const mine = resolve('/gdharness-one-shot-mine');
  const worktree = resolve('/gdharness-one-shot-worktree');
  const bridge = createBridge(0, 1000, '127.0.0.1', mine);
  bridge.identifyEditorsWith((pid) => Promise.resolve(pid === 201 ? '--import' : null));
  const hello = (socket: FakeSocket, pid: number | undefined): void => {
    socket.emit('message', Buffer.from(JSON.stringify(greeting(worktree, { editor_pid: pid }))));
  };
  const opened: FakeSocket[] = [];
  const socket = (name: string): FakeSocket => {
    const made = new FakeSocket(name);
    opened.push(made);
    connectFake(bridge, made);
    return made;
  };
  try {
    const importing = socket('import of a worktree');
    hello(importing, 201);
    await delay(20);
    assert.equal(
      importing.closedWith?.code,
      4002,
      `closed as a one-shot: ${JSON.stringify(importing.closedWith)}`,
    );
    assert.match(importing.closedWith.reason, /pid 201 was started with --import/);
    assert.equal(bridge.getStatus().turnedAway?.pid, 201, 'and status names it');

    const editor = socket('editor of another project');
    hello(editor, 202);
    await delay(20);
    assert.equal(
      editor.closedWith?.code,
      4001,
      `an editor of another project is told so: ${JSON.stringify(editor.closedWith)}`,
    );
    assert.match(editor.closedWith.reason, /^this server serves /);

    const unsaid = socket('an addon that sends no pid');
    hello(unsaid, undefined);
    assert.equal(unsaid.closedWith?.code, 4001, 'and one with no pid to read is told at once');
  } finally {
    for (const made of opened) {
      if (made.readyState !== 3) {
        made.close();
      }
    }
  }
}

export async function testAOneShotRunBesideAHeldEditorIsTurnedAwayQuietly(): Promise<void> {
  const mine = resolve('/gdharness-one-shot-held');
  const bridge = createBridge(0, 1000, '127.0.0.1', mine);
  bridge.identifyEditorsWith((pid) => Promise.resolve(pid === 301 ? '--import' : null));
  const hello = (socket: FakeSocket, pid: number): void => {
    socket.emit('message', Buffer.from(JSON.stringify(greeting(mine, { editor_pid: pid }))));
  };
  const opened: FakeSocket[] = [];
  const socket = (name: string): FakeSocket => {
    const made = new FakeSocket(name);
    opened.push(made);
    connectFake(bridge, made);
    return made;
  };
  try {
    const editor = socket('the held editor');
    hello(editor, 300);
    await delay(20);
    assert.equal(bridge.getStatus().connected, true, 'the editor is served');

    const importing = socket('an import');
    hello(importing, 301);
    await delay(20);
    assert.equal(
      importing.closedWith?.code,
      4002,
      `closed as a one-shot: ${JSON.stringify(importing.closedWith)}`,
    );
    assert.match(importing.closedWith.reason, /pid 301 was started with --import/);
    assert.equal(editor.closedWith, null, 'and the held editor is left alone');

    const second = socket('a second editor');
    hello(second, 302);
    await delay(20);
    assert.equal(
      second.closedWith?.code,
      4000,
      `a second editor is told it is one too many: ${JSON.stringify(second.closedWith)}`,
    );
  } finally {
    for (const made of opened) {
      if (made.readyState !== 3) {
        made.close();
      }
    }
  }
}

async function turnedAwayAtTheBridge(
  bridge: ReturnType<typeof createBridge>,
  socket: (name: string) => FakeSocket,
  hello: (socket: FakeSocket, pid: number, opened?: boolean) => void,
  settled: () => Promise<void>,
  asked: number[],
  released: () => ((option: string | null) => void) | null,
): Promise<void> {
  const importing = socket('import');
  connectFake(bridge, importing);
  hello(importing, 101);
  await settled();
  assert.equal(
    importing.closedWith?.code,
    4002,
    `an import is turned away: ${JSON.stringify(importing.closedWith)}`,
  );
  assert.match(importing.closedWith.reason, /pid 101 was started with --import/);
  assert.equal(bridge.getStatus().connected, false, 'and is not the editor');
  assert.equal(bridge.isArriving(), false, 'nor arriving, so nothing waits on it');
  assert.equal(bridge.getStatus().turnedAway?.pid, 101, 'and status names it');
  assert.equal(bridge.getStatus().turnedAway?.option, '--import');

  const again = socket('import again');
  connectFake(bridge, again);
  hello(again, 101);
  assert.equal(again.closedWith?.code, 4002, 'a known one-shot run is turned away at once');
  assert.deepEqual(asked, [101], 'without its command line being read again');

  const waiting = socket('waiting');
  connectFake(bridge, waiting);
  assert.equal(bridge.isArriving(), true, 'a socket that has not greeted is arriving');
  assert.deepEqual(
    [bridge.getStatus().connected, bridge.getStatus().identifying],
    [false, true],
    'and status reads it as being looked up, not connected',
  );
  hello(waiting, 104);
  await settled();
  assert.equal(bridge.getStatus().connected, false, 'not counted while it is being looked up');
  assert.equal(bridge.getStatus().identifying, true, 'and status says it is being looked up');
  assert.equal(bridge.isArriving(), true, 'and is still arriving');
  const release = released();
  assert.ok(release !== null, 'the reader was asked');
  release(null);
  await settled();
  assert.equal(bridge.getStatus().connected, true, 'an editor is served once its command line says so');
  assert.equal(bridge.getStatus().identifying, undefined);
  assert.equal(bridge.isArriving(), false, 'and has arrived');
  assert.equal(waiting.closedWith, null, 'and is not closed on the way');
  waiting.close();

  for (const pid of [102, 103]) {
    const editor = socket(`editor ${pid}`);
    connectFake(bridge, editor);
    hello(editor, pid);
    await settled();
    assert.equal(bridge.getStatus().connected, true, `pid ${pid} is served`);
    editor.close();
  }

  const marked = socket('opened');
  connectFake(bridge, marked);
  hello(marked, 105, true);
  assert.equal(bridge.getStatus().connected, true, "a server's editor is served at once");
  assert.equal(asked.includes(105), false, 'without being looked up');
  marked.close();
}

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

export async function testEditorStatusPortConflict(): Promise<void> {
  await withOccupiedBridgePort(async (port) => {
    const server = new ServerProcess({ env: { GDHARNESS_BRIDGE_PORT: String(port) } });
    try {
      await delay(500);
      assert.equal(
        server.exited,
        false,
        `server should stay alive when the bridge port is occupied; it exited with ${String(server.child.exitCode ?? server.child.signalCode)} and said:\n${server.stderr}`,
      );
      await server.initialize('regression-test');

      const response = await server.request('tools/call', { name: 'editor_status', arguments: {} });
      const payload = get(parseTextContent(response), 'editor');
      assert.equal(get(payload, 'bridgeAvailable'), false);
      assert.match(text(get(payload, 'startupError')), /EADDRINUSE/i);
      assert.match(text(get(payload, 'note')), /Another gdharness instance owns the editor bridge/i);
    } finally {
      await server.stop();
    }
  });
}

export async function testTheBridgeTakesThePortWhenItIsFreed(): Promise<void> {
  const port = await reservePort();
  const blocker = createServer();
  await once(blocker.listen(port, '127.0.0.1'), 'listening');
  let holding = true;
  const letGo = async (): Promise<void> => {
    if (!holding) {
      return;
    }
    holding = false;
    await new Promise<void>((settle, reject) => {
      blocker.close((error) => {
        if (error) {
          reject(error);
          return;
        }
        settle();
      });
    });
  };

  const server = new ServerProcess({ env: { GDHARNESS_BRIDGE_PORT: String(port) } });
  const editorStatus = async (): Promise<unknown> => {
    const response = await server.request('tools/call', { name: 'editor_status', arguments: {} });
    return get(parseTextContent(response), 'editor');
  };
  try {
    await server.initialize('regression-test');

    const blocked = await editorStatus();
    assert.equal(get(blocked, 'bridgeAvailable'), false, 'the port is held, so the bridge is not up');
    assert.equal(get(blocked, 'retryingBridge'), true, 'and it should say it is still asking');
    assert.match(text(get(blocked, 'suggestion')), /on their own/i, 'and say so to whoever reads it');

    await letGo();

    let live = false;
    for (let attempt = 0; attempt < 15 && !live; attempt += 1) {
      await delay(1000);
      live = get(await editorStatus(), 'bridgeAvailable') === true;
    }
    assert.ok(live, 'the bridge should take the port once it is free, with nothing restarted');
  } finally {
    await server.stop();
    await letGo();
  }
}

export async function testAProjectUpgradedUnderTheServerIsSaid(): Promise<void> {
  const project = mkdtempSync(join(tmpdir(), 'gdharness-moved-'));
  const addon = join(project, 'addons', 'gdharness_editor');
  mkdirSync(addon, { recursive: true });
  writeFileSync(join(addon, '.gdharness-version'), '99.99.99\n');

  const server = new ServerProcess({ env: { GDHARNESS_PROJECT: project } });
  try {
    await server.initialize('regression-test');

    const said = textOf(await server.request('tools/call', { name: 'editor_status', arguments: {} }));
    assert.match(
      said ?? '',
      /"projectIs": "99\.99\.99"/,
      'editor_status should say what the project has moved on to',
    );

    assert.match(said ?? '', /project_upgraded_under_this_server/, 'and say so on the answer');
    assert.match(said ?? '', /reconnect/i, 'and say what replaces it');
  } finally {
    await server.stop();
  }

  writeFileSync(join(addon, '.gdharness-version'), '0.0.1\n');
  const behind = new ServerProcess({ env: { GDHARNESS_PROJECT: project } });
  try {
    await behind.initialize('regression-test');
    const said = textOf(await behind.request('tools/call', { name: 'editor_status', arguments: {} })) ?? '';
    assert.match(said, /"projectIs": "0\.0\.1"/, said);
    assert.match(said, /project_addons_behind_this_server/, `the older direction is its own notice: ${said}`);
    assert.ok(
      said.includes(
        JSON.stringify(
          `offer to run  ${runLine(currentRunner(), SERVER_VERSION, `upgrade "${project}"`)}  in a shell`,
        ).slice(1, -1),
      ),
      `naming the remedy that works, as the command to type: ${said}`,
    );
    assert.doesNotMatch(said, /project_upgraded_under_this_server/, said);
  } finally {
    await behind.stop();
    sweep(project);
  }
}

export function testAStaleNoteKnowsWhatARestartLoads(): void {
  const onDiskOld = addonMismatch('1.1.0', '1.1.5', 'old-digest', 'new-digest', 'old-digest');
  assert.ok(
    (onDiskOld ?? '').includes(
      `run  ${runLine(currentRunner(), '1.1.5', 'upgrade')}  in a shell in the project directory, which installs the 1.1.5 addons`,
    ),
    String(onDiskOld),
  );
  assert.equal(
    (onDiskOld ?? '').includes('npx'),
    currentRunner() === 'npx',
    `the command names the runner running the server: ${String(onDiskOld)}`,
  );
  const onDiskNew = addonMismatch('1.1.0', '1.1.5', 'old-digest', 'new-digest', 'new-digest');
  assert.match(onDiskNew ?? '', /Restart it with editor_launch restart/, String(onDiskNew));
  assert.doesNotMatch(onDiskNew ?? '', /\bupgrade\b/, String(onDiskNew));
  const noProject = addonMismatch('1.1.0', '1.1.5', 'old-digest', 'new-digest');
  assert.match(noProject ?? '', /Restart it with editor_launch restart/, String(noProject));
  assert.doesNotMatch(noProject ?? '', /hidden: false/, 'an editor a server opened needs no argument');
}

export function testAStaleNoteOfAnEditorOpenedElsewhereNamesHiddenFalse(): void {
  const note = addonMismatch('1.1.0', '1.1.5', 'old-digest', 'new-digest', undefined, true);
  assert.match(note ?? '', /editor_launch restart.*pass hidden: false to accept one\./, String(note));
}

export async function testABridgeThatMovedSaysFromWhere(): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-moved-bridge-'));
  const wanted = await reservePort();
  const holder = createServer();
  await once(holder.listen(wanted, '127.0.0.1'), 'listening');
  const servers: ServerProcess[] = [];
  const spawn = (bridgePort: number): ServerProcess => {
    const started = new ServerProcess({
      env: { GDHARNESS_PROJECT: project, GDHARNESS_BRIDGE_PORT: String(bridgePort) },
    });
    servers.push(started);
    return started;
  };
  const free = await reservePort();
  const letGo = (listener: Server): Promise<void> =>
    new Promise<void>((settle) => {
      listener.close(() => {
        settle();
      });
    });
  try {
    writeFileSync(
      join(project, 'project.godot'),
      '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="MovedBridge"\n',
    );
    const gone = spawnSyncHidden(process.execPath, ['-e', ''], { encoding: 'utf8' });
    mkdirSync(dirname(announcementPath(project)), { recursive: true });
    writeFileSync(
      announcementPath(project),
      JSON.stringify({
        protocol: BRIDGE_ANNOUNCE_PROTOCOL,
        host: '127.0.0.1',
        port: wanted,
        pid: gone.pid,
        version: '1.0.0',
        startedAt: new Date().toISOString(),
      }),
    );
    const moved = spawn(wanted);
    await moved.initialize('regression-test');
    const editor = get(
      parseTextContent(await moved.request('tools/call', { name: 'editor_status', arguments: {} })),
      'editor',
    );
    const said = JSON.stringify(editor);
    const took = asNumber(get(editor, 'port'), 'the bridge is on a port');
    assert.notEqual(took, wanted, `the held port was not taken: ${said}`);
    assert.equal(get(editor, 'portWanted'), wanted, `the configured port is named: ${said}`);
    assert.match(
      text(get(editor, 'portNote')),
      new RegExp(
        `^Port ${wanted}, the one this server was configured with, was held by another process when the bridge started, so it took ${took} and announced that where the editor looks for it`,
      ),
      said,
    );

    writeFileSync(
      announcementPath(project),
      JSON.stringify({
        protocol: BRIDGE_ANNOUNCE_PROTOCOL,
        host: '127.0.0.1',
        port: took,
        pid: process.pid,
        version: '1.0.0',
        startedAt: new Date().toISOString(),
      }),
    );
    const beside = spawn(wanted);
    await beside.initialize('regression-test');
    const other = get(
      parseTextContent(await beside.request('tools/call', { name: 'editor_status', arguments: {} })),
      'editor',
    );
    assert.equal(get(other, 'bridgeHandover'), undefined, JSON.stringify(other));
    assert.notEqual(get(other, 'port'), wanted, `it moved at once: ${JSON.stringify(other)}`);
    assert.match(text(get(other, 'portNote')), /was held by another process/, JSON.stringify(other));
    assert.notEqual(
      get(other, 'port'),
      free,
      `the next server's port was not offered: ${JSON.stringify(other)}`,
    );

    const settled = spawn(free);
    await settled.initialize('regression-test');
    const plain = get(
      parseTextContent(await settled.request('tools/call', { name: 'editor_status', arguments: {} })),
      'editor',
    );
    assert.equal(get(plain, 'port'), free, JSON.stringify(plain));
    assert.equal(
      get(plain, 'portWanted'),
      undefined,
      `a bridge on its own port names no other: ${JSON.stringify(plain)}`,
    );
    assert.equal(get(plain, 'portNote'), undefined, JSON.stringify(plain));

    const anyPort = createBridge(0, 1000, '127.0.0.1', project);
    await anyPort.start();
    try {
      assert.notEqual(anyPort.getStatus().port, 0, 'it is listening on a real port');
      assert.equal(anyPort.getStatus().portWanted, undefined, 'and names no port it moved from');
    } finally {
      await anyPort.stop();
    }
  } finally {
    for (const started of servers) {
      await started.stop();
    }
    await letGo(holder);
    sweep(project);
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
