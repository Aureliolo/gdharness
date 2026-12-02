import assert from 'node:assert/strict';
import { once } from 'node:events';
import {
  cpSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import type { Server } from 'node:net';
import { createConnection, createServer, Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { WebSocket } from 'ws';
import { alive, exitOf } from '../../src/alive.js';
import { announcementPath, BRIDGE_ANNOUNCE_PROTOCOL, readAnnouncement } from '../../src/bridge-announce.js';
import { GodotDAPClient } from '../../src/dap_client.js';
import { editorQuitRequestPath, inTurnToOpen } from '../../src/editor-open.js';
import { SLOTS_VARIABLE } from '../../src/engine-slots.js';
import { errorMessage } from '../../src/errors.js';
import {
  anEditorIsStillComing,
  CONNECT_WINDOW_MS,
  closeReason,
  createBridge,
  EDITOR_REQUEST_BYTES,
  EditorClosing,
  GodotBridge,
  mayYetConnect,
} from '../../src/godot-bridge.js';
import { runImport } from '../../src/headless.js';
import { GodotLSPClient, LSPTimeout, normalizeLSPError } from '../../src/lsp_client.js';
import { numbering, PendingRequests } from '../../src/pending-requests.js';
import { acceptsConnections, notListeningNote } from '../../src/port-probe.js';
import type { ProcessTree } from '../../src/process-children.js';
import { editorsOfProjectIn, processTree } from '../../src/process-children.js';
import { settingKeys } from '../../src/resources.js';
import { noteRestartBegun, restartNotePath, restartOwed } from '../../src/restart-note.js';
import { listeningPid, listeningPidInNetstat } from '../../src/run-record.js';
import { currentRunner, runLine } from '../../src/runner.js';
import { addonMismatch, SERVER_VERSION } from '../../src/server-version.js';
import { installAddons } from '../../src/setup.js';
import type { ChildProcess } from '../../src/spawn.js';
import { runHidden, spawnHidden, spawnSyncHidden } from '../../src/spawn.js';
import { LAYOUTS, listenerAmong, rowsOf } from '../../src/tcp-listeners.js';
import { FAILED_TOP_UP } from '../support/failed-top-up.js';
import { greeting } from '../support/greeting.js';
import { asArray, asNumber, asString, get, text } from '../support/json.js';
import type { JsonRpcMessage } from '../support/json-rpc.js';
import { isRecord, parseTextContent, textOf } from '../support/json-rpc.js';
import { connectFake, FakeSocket, greetAsAStandInEditor } from '../support/regression/fake-editor.js';
import {
  type FramedPeerHandler,
  frameJsonRpc,
  portOf,
  takeByteFrame,
  withFramedPeer,
} from '../support/regression/fake-language-server.js';
import { killTheTree } from '../support/regression/other-project-editor.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { standInEngine } from '../support/regression/playing-editor.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { cameTrue, memoryEngine, memoryProject, untilTrue } from '../support/regression/stand-in-engines.js';
import { delay } from '../support/regression/waiting.js';
import {
  bandWalk,
  listenOnAReservedPort,
  PORT_BAND,
  reservePort,
  ServerProcess,
  unheldPort,
} from '../support/server.js';
import { leftInSlots } from '../support/slots.js';
import { sweep } from '../support/sweep.js';

/**
 * Runs [param run] with a bridge port held by something else, handed to it to configure a server
 * with. A reserved port rather than 6505: holding the default here held it against the real server
 * of whichever project's editor was dialling it.
 */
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

/** The hello an editor sends once connected, which is where it says whose editor it is. */
function saysHello(socket: FakeSocket, projectPath: string): void {
  socket.emit('message', Buffer.from(JSON.stringify(greeting(projectPath))));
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

/**
 * A connection nobody closed does not hold its process open. The bridge pings an open socket on a
 * timer, and a failing case that left one connected kept the regression run alive for two and a half
 * hours after it had printed its summary. A process holding a greeted fake editor ends on its own.
 */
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

/**
 * A server that knows its project serves that project's editor and turns away every other one.
 *
 * The addon falls back to the default port whenever its own project holds no announcement, which
 * is every project whose server has not run yet, so any server on that port took the connection
 * and served it. Tool calls reached an editor showing another project's scenes and both sides
 * called the bridge healthy. The addon has always said which project it has open. Nothing read it.
 */
export function testOneServerOneProjectRegression(): void {
  // Short enough that a reason naming both fits a close frame. Under the temporary directory the
  // pair came to 168 bytes, a reason no close frame carries, which the stand-in accepted until it
  // was made to refuse what ws refuses (#941). The long pair is checked below.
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

  // #941: paths long enough that naming both overruns a close frame. ws threw, uncaught, and the
  // server ended. The refusal is still made, with a reason that fits and ends with this project.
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
  // A character outside the basic plane is four bytes and two UTF-16 units, and is never split.
  const astral = closeReason('\u{1F3B2}'.repeat(40), 'start');
  assert.ok(Buffer.byteLength(astral) <= 123 && !astral.includes('�'), astral);
  assert.equal(astral, `${'\u{1F3B2}'.repeat(30)}...`);

  // The same project as Godot spells it: forward slashes and a trailing one, against a config
  // holding a Windows path. A comparison that failed this would refuse the editor it exists for.
  const own = new FakeSocket('own');
  connectFake(bridge, own);
  saysHello(own, `${mine.replaceAll('\\', '/')}/`);
  assert.equal(bridge.getStatus().connected, true, "its own project's editor is served");
  assert.equal(own.closedWith, null, 'and is not closed on the way');

  // A project inside another project is a different project, so containment is not the question.
  const nested = createBridge(0, 1000, '127.0.0.1', mine);
  const inside = new FakeSocket('inside');
  connectFake(nested, inside);
  saysHello(inside, join(mine, 'demo'));
  assert.equal(nested.getStatus().connected, false, 'a project under this one is still another one');

  // Nothing said which project, which is every hand-written config: the port stays the contract.
  const anywhere = createBridge(0, 1000, '127.0.0.1');
  const guest = new FakeSocket('guest');
  connectFake(anywhere, guest);
  saysHello(guest, theirs);
  assert.equal(anywhere.getStatus().connected, true, 'a server with no project takes whoever comes');

  // Every socket the bridge took is holding a keepalive timer, and a timer nobody stopped keeps
  // the whole run from ever ending. Only the two that were served: a refused one was closed by
  // the bridge as it turned it away, which is the thing being checked above.
  own.close();
  guest.close();
}

/**
 * A process that greets without a server's mark is looked up before it is taken as the editor, and
 * one whose command line makes it one job that quits is turned away (#834).
 *
 * A gate's `godot --headless --import` loaded the editor addon and was served as the editor, so a
 * start for another project was refused while it ran, and the project's real editor, dialling in
 * meanwhile, was the one turned away as a second connection. The reader is handed in, so each of
 * its answers, and the wait for one, can be put to the bridge on purpose.
 */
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
  // Every socket the bridge takes holds a keepalive timer, and one left open by a failing assertion
  // kept the whole run from ending, so each is closed however the case ends.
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

/**
 * A one-shot run of another project is turned away as a one-shot, quietly. A gate's `--import` of a
 * fresh worktree has no announcement and dials the shared default port. Closed as another
 * project's editor, the addon warns and gates refuse a push on the warning. Closed as a one-shot,
 * it stops dialling and says nothing. An editor of another project is still told whose
 * server this is, after its command line is read, and one that sends no pid is told at once.
 */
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

/**
 * A one-shot run that dials in while an editor is held is turned away as a one-shot, not as a second
 * editor. A gate's `--import` during an upgrade reached the old server's address and warned that
 * the address already served another editor (#1727). A second editor is still told so, and one that
 * never greets is refused as a second editor too.
 */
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
  // An import: turned away with its own code, and named.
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

  // The same process dialling in again is told at once, without another look at the machine.
  const again = socket('import again');
  connectFake(bridge, again);
  hello(again, 101);
  assert.equal(again.closedWith?.code, 4002, 'a known one-shot run is turned away at once');
  assert.deepEqual(asked, [101], 'without its command line being read again');

  // While the answer is coming the process is not counted, and once it says editor, it is. Before
  // its greeting and while it is looked up it is arriving, which is what a call waits out.
  const waiting = socket('waiting');
  connectFake(bridge, waiting);
  assert.equal(bridge.isArriving(), true, 'a socket that has not greeted is arriving');
  // Not connected yet either, or editor_status saw connected go true, false and true again as the
  // greeting started the lookup, and a fixture waiting on true met false on its next call.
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

  // A plain editor, and one whose command line could not be read, are served as before.
  for (const pid of [102, 103]) {
    const editor = socket(`editor ${pid}`);
    connectFake(bridge, editor);
    hello(editor, pid);
    await settled();
    assert.equal(bridge.getStatus().connected, true, `pid ${pid} is served`);
    editor.close();
  }

  // An editor a server opened is that server's, and is not looked up at all.
  const marked = socket('opened');
  connectFake(bridge, marked);
  hello(marked, 105, true);
  assert.equal(bridge.getStatus().connected, true, "a server's editor is served at once");
  assert.equal(asked.includes(105), false, 'without being looked up');
  marked.close();
}

/**
 * How long a superseded server is given to notice and go.
 *
 * Its own figure because it covers a wait this server chooses rather than a shutdown: it asks
 * whether it has been replaced on a timer, so the answer cannot arrive before that comes round.
 */
const SUPERSEDED_LIMIT_MS = 30_000;

/**
 * A `connected: false` says whether it is final.
 *
 * The editor dials this server rather than the other way round, and backs off between tries up to
 * thirty seconds, so for the first half-minute of a bridge's life "nothing has connected" and
 * "there is no editor" are one answer to two questions. A downstream session read it as the second
 * straight after an upgrade respawned its server, and went through the machine's process list to
 * find the editor still up and its own answer wrong. `editor_run start` has said `mayYetAnnounce`
 * about the runtime for exactly this reason. The editor's own connection had nothing.
 *
 * The decision is judged apart from a clock, because the half worth having is the one that takes
 * over half a minute to reach and no fixture should be waiting for it.
 */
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

  // An editor this server started is the other reason the answer can be true, and it is the one the
  // window cannot express. The window runs from the bridge taking its port, so a launch on a server
  // that has been up longer than the window read as final the moment it returned: measured
  // downstream at nine minutes of "an editor that is not there" about an editor that server had
  // just started, because an editor imports the project before it loads any plugin.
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
  // Either reason alone is enough, so a window that is still open does not depend on a launch.
  assert.equal(
    anEditorIsStillComing(started, false, started.getTime() + 1_000),
    true,
    'inside the window it answers as the window does, with nothing launched',
  );

  // And the answer carries it, which is the half that would otherwise be computed and dropped.
  // On a bridge port of its own: the default one is held by whatever else this suite has running,
  // and a server whose bridge never listened is the other case entirely, with nothing to time from.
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
    // Spelled the way connectedAt beside it is spelled. It reaches the answer either way, so the
    // choice was between a timestamp and the epoch milliseconds it started life as.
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

/**
 * The bridge takes its port the moment whoever held it lets go, with nothing restarted.
 *
 * One server owns the port and the rest get nothing, and the usual way that happens is a harness
 * reconnecting: the replacement starts while the server it replaces is still on its way out.
 * Binding once at startup made that permanent, so a session that lost the race had every editor
 * tool refusing for the rest of its life, `editor_launch restart` among them, and the only way out
 * was a person finding the older process and ending it. Seen exactly that way on a real reconnect.
 *
 * Its own port rather than 6505, because the machine this runs on may be somebody's and what is
 * being proved is the handover rather than the number.
 */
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

    // Asked over several of the retry's own intervals rather than once: what is proved here is
    // that it comes back by itself, not how quickly.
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

/**
 * A project upgraded under a running server is said, rather than answered over.
 *
 * `upgrade` replaces the addons and re-pins the config while the server it replaces goes on
 * running, because a stdio server is the harness's process and cannot restart itself. Until this,
 * nothing anywhere said so: `addonIsStale` compares an editor's loaded addon against the server,
 * which is the other direction, and it reported false. The session carried on at the old version
 * with every sign saying it was fine.
 */
export async function testAProjectUpgradedUnderTheServerIsSaid(): Promise<void> {
  const project = mkdtempSync(join(tmpdir(), 'gdharness-moved-'));
  const addon = join(project, 'addons', 'gdharness_editor');
  mkdirSync(addon, { recursive: true });
  writeFileSync(join(addon, '.gdharness-version'), '99.99.99\n');

  const server = new ServerProcess({ env: { GDHARNESS_PROJECT: project } });
  try {
    await server.initialize('regression-test');

    // Read as text rather than parsed, because an answer carrying a notice is two content blocks
    // and the two of them joined are not one JSON document. That is what a notice is: a block of
    // its own beside the answer, which is how the update one has always arrived.
    const said = textOf(await server.request('tools/call', { name: 'editor_status', arguments: {} }));
    assert.match(
      said ?? '',
      /"projectIs": "99\.99\.99"/,
      'editor_status should say what the project has moved on to',
    );

    // And unasked, because what makes it matter is that the agent is acting on answers from a
    // version the project has left behind.
    assert.match(said ?? '', /project_upgraded_under_this_server/, 'and say so on the answer');
    assert.match(said ?? '', /reconnect/i, 'and say what replaces it');
  } finally {
    await server.stop();
  }

  // The other direction: addons older than the server, as a checkout has when a teammate moved the
  // pin in a committed config and not the addons. Reconnecting spawns this same server again and an
  // editor restart loads the same old code, and those were the two remedies given.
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

/**
 * The editor's stale note names the remedy that works for the code a restart would load.
 *
 * An editor older than the server was always told to restart. When the project's own addons are as
 * old as the editor's, a restart loads them again and its own answer says to restart again. What
 * works is an upgrade of the project first.
 */
export function testAStaleNoteKnowsWhatARestartLoads(): void {
  const onDiskOld = addonMismatch('1.1.0', '1.1.5', 'old-digest', 'new-digest', 'old-digest');
  assert.ok(
    (onDiskOld ?? '').includes(
      `run  ${runLine(currentRunner(), '1.1.5', 'upgrade')}  in a shell in the project directory, which installs the 1.1.5 addons`,
    ),
    String(onDiskOld),
  );
  // Whoever runs the server is the one told how to run it, so a Bun user is never sent to npx.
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

/** The stale note of an editor no server opened says what its restart needs, since a plain one is refused without a window. */
export function testAStaleNoteOfAnEditorOpenedElsewhereNamesHiddenFalse(): void {
  const note = addonMismatch('1.1.0', '1.1.5', 'old-digest', 'new-digest', undefined, true);
  assert.match(note ?? '', /editor_launch restart.*pass hidden: false to accept one\./, String(note));
}

/**
 * A bridge that moved off the port it was configured with says so, and which port that was.
 *
 * A server that can announce where it listens takes another port when its own is held, which is
 * right: after a reconnect the server being replaced can still be letting go of it. The answer then
 * gave the new port and nothing else, and read beside `GDHARNESS_BRIDGE_PORT` pinned in the
 * project's `.mcp.json` it looked like the pin being ignored. Paired with a server on a free port,
 * which reports neither field, so the fields are the move and not always there.
 */
export async function testABridgeThatMovedSaysFromWhere(): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-moved-bridge-'));
  const wanted = await reservePort();
  const holder = createServer();
  await once(holder.listen(wanted, '127.0.0.1'), 'listening');
  // Each server is spawned after the announcement it is meant to meet, and only once the one before
  // it has answered: a server reads the announcement as its process starts and claims the project
  // then, initialised or not, and the one it replaces stops at its next successor check.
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
    // What a server that crashed leaves behind: an announcement for this port naming a process that
    // is gone. Nothing is going to let go of the port on its behalf, so it is not waited on.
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

    // A live server of this project announced on another port is not the one holding this one, so
    // it is neither waited on nor named.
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

    // A bridge asked for port 0 asked for whichever port is free, so the one it lands on is not a
    // move away from anything.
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

/**
 * The restart note is replaced whole, so a successor reading it while it is written never sees a
 * half. A write that cannot be finished leaves the note that was there, and a finished one leaves
 * no temporary file beside it.
 */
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

    // The temporary name taken by a folder, so the write cannot even begin.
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

/**
 * #931: an editor of this project that is running and has not reached this server is coming,
 * whoever opened it. A reconnect in the middle of a restart ended the server after it had launched
 * the new editor and before that editor connected. The next server said no pid, and an open beside
 * it put a second editor on the project and on language server port 6005.
 *
 * The stand-in is the runtime under a name with "godot" in it, given a script that waits and the
 * editor's own arguments, so the process table reads it as this project's editor. A restart note
 * from a server that has gone sits beside it, which on its own says nothing is coming.
 */
export async function testAnEditorStillArrivingIsNotOpenedBeside(): Promise<void> {
  // Which processes read as this project's editors, without starting any.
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
    // A server that has gone, so the note reads as a restart left unfinished rather than one under way.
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

    // Gone, nothing is arriving: the note's own answer stands again and an open goes ahead.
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

/** A project with the editor addon enabled, a stand-in engine in it and a script that holds a pid. */
function aProjectToOpen(prefix: string): { project: string; engine: string; hold: string } {
  const project = mkdtempSync(join(realpathSync(tmpdir()), prefix));
  writeFileSync(
    join(project, 'project.godot'),
    'config_version=5\n\n[application]\nconfig/name="Opened"\n\n[editor_plugins]\nenabled=PackedStringArray("res://addons/gdharness_editor/plugin.cfg")\n',
  );
  mkdirSync(join(project, 'addons', 'gdharness_editor'), { recursive: true });
  const engine = join(project, `godot-standin${process.platform === 'win32' ? '.exe' : ''}`);
  try {
    linkSync(standInEngine(), engine);
  } catch {
    cpSync(standInEngine(), engine);
  }
  const hold = join(project, 'hold.js');
  writeFileSync(hold, 'setTimeout(() => {}, 120000);\n');
  return { project, engine, hold };
}

/** `gdharness editor` with [param args], its output and its exit code once it ends. */
function editorCommand(
  args: readonly string[],
  env: NodeJS.ProcessEnv,
): { child: ChildProcess; ended: Promise<{ code: number | null; said: string }> } {
  const child = spawnHidden(process.execPath, [join(process.cwd(), 'build', 'cli.js'), 'editor', ...args], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const said: string[] = [];
  child.stdout.on('data', (chunk: Buffer) => said.push(String(chunk)));
  child.stderr.on('data', (chunk: Buffer) => said.push(String(chunk)));
  const ended = new Promise<{ code: number | null; said: string }>((settle) => {
    child.once('exit', (code) => {
      settle({ code, said: said.join('') });
    });
  });
  return { child, ended };
}

/**
 * Two opens of one project's editor at once make one editor, whether from `editor_launch open` or
 * from `gdharness editor open`. Each takes the project's turn and looks for a running editor inside
 * it, so the one waiting finds the editor the other started. The turn is held here while a stand-in
 * editor starts, as the first open's launch would.
 */
export async function testOpensOfOneEditorTakeTurns(): Promise<void> {
  const { project, engine, hold } = aProjectToOpen('gdharness-open-turn-');
  const env = { ...process.env, GODOT_PATH: engine };
  const port = await reservePort();
  const server = new ServerProcess({
    env: { GDHARNESS_PROJECT: project, GDHARNESS_BRIDGE_PORT: String(port), GODOT_PATH: engine },
  });
  const started: ChildProcess[] = [];
  const anEditor = (): number => {
    const child = spawnHidden(engine, [hold, '--path', project, '--editor'], {
      detached: true,
      stdio: 'ignore',
    });
    started.push(child);
    assert.ok(child.pid !== undefined, 'the stand-in editor starts');
    return child.pid;
  };
  const endTheEditors = async (): Promise<void> => {
    for (const child of started.splice(0)) {
      child.kill();
      for (let waited = 0; waited < 10_000 && child.pid !== undefined && alive(child.pid); waited += 100) {
        await delay(100);
      }
    }
  };
  let sessionPid = 0;
  try {
    await server.initialize('regression-test');

    const command = editorCommand(['open', project], env);
    let first = 0;
    await inTurnToOpen(project, async () => {
      await delay(2000);
      assert.equal(command.child.exitCode, null, 'the command waits while another open holds the turn');
      first = anEditor();
    });
    const waited = await command.ended;
    assert.equal(waited.code, 0, waited.said);
    assert.match(
      waited.said,
      new RegExp(`already running as pid ${String(first)}\\. Nothing was opened\\.`),
      `the command finds the editor the open before it started: ${waited.said}`,
    );

    await endTheEditors();
    let second = 0;
    const asked = await inTurnToOpen(project, async () => {
      const call = server.request('tools/call', {
        name: 'editor_launch',
        arguments: { projectPath: project, op: 'open' },
      });
      await delay(2000);
      second = anEditor();
      return { call };
    });
    const refused = textOf(await asked.call) ?? '';
    assert.match(
      refused,
      new RegExp(`An editor of this project is already running \\(pid ${String(second)}, `),
      `editor_launch open finds the editor the open before it started: ${refused}`,
    );

    // With nothing running, the command opens one, and one held by a process starts its holder.
    await endTheEditors();
    const session = spawnHidden(process.execPath, [hold], { detached: true, stdio: 'ignore' });
    sessionPid = session.pid ?? 0;
    const opened = await editorCommand(['open', project, '--until', String(sessionPid)], env).ended;
    assert.equal(opened.code, 0, opened.said);
    assert.match(
      opened.said,
      new RegExp(
        `^Opened the editor of .+ as pid \\d+\\. It saves and quits once pid ${String(sessionPid)} has gone\\.`,
      ),
      opened.said,
    );
    const holders = async (): Promise<number[]> => {
      const tree = await processTree();
      return [...(tree ?? [])]
        .filter(
          ([, listed]) =>
            listed.command.includes(' editor hold ') && listed.command.includes(` ${String(sessionPid)} `),
        )
        .map(([pid]) => pid);
    };
    assert.equal((await holders()).length, 1, 'one holder waits on the session');
    session.kill();
    let left = await holders();
    for (let looked = 0; looked < 15_000 && left.length > 0; looked += 250) {
      await delay(250);
      left = await holders();
    }
    assert.deepEqual(left, [], 'and ends once the session has, with no editor of it left to ask');
  } finally {
    await endTheEditors();
    if (sessionPid !== 0 && alive(sessionPid)) {
      process.kill(sessionPid);
    }
    await server.stop();
    sweep(project);
  }
}

/**
 * The holder of a session's editor asks it to save and quit once the session has gone, and only
 * then. It asks no editor another process holds, and takes its request away once the editor has
 * gone, so a later process given that pid is not asked.
 */
export async function testAHolderAsksOnlyTheEditorsItHolds(): Promise<void> {
  const { project, engine, hold } = aProjectToOpen('gdharness-editor-hold-');
  const children: ChildProcess[] = [];
  const started = (command: string, args: readonly string[]): number => {
    const child = spawnHidden(command, [...args], { detached: true, stdio: 'ignore' });
    children.push(child);
    assert.ok(child.pid !== undefined, `${command} starts`);
    return child.pid;
  };
  try {
    const session = started(process.execPath, [hold]);
    const another = started(process.execPath, [hold]);
    const editorOf = (pid: number): number =>
      started(engine, [hold, '--path', project, '--editor', '--', `--gdharness-until=${String(pid)}`]);
    const held = editorOf(session);
    const elsewhere = editorOf(another);
    const holder = editorCommand(['hold', project, String(session), '0'], process.env);
    const said: string[] = [];
    holder.child.stdout?.on('data', (chunk: Buffer) => said.push(String(chunk)));
    for (let waited = 0; waited < 20_000 && !said.join('').includes('Holding the editors'); waited += 100) {
      await delay(100);
    }
    assert.match(
      said.join(''),
      /^Holding the editors of .+ until pid \d+ has gone\.$/m,
      'the holder sees the session running',
    );
    // Three looks of its own, each of which would ask if it took the session for gone.
    await delay(3500);
    assert.equal(holder.child.exitCode, null, 'the holder waits while the session runs');
    assert.ok(!existsSync(editorQuitRequestPath(project, held)), 'and asks nothing of its editor');

    process.kill(session);
    for (
      let waited = 0;
      waited < 10_000 && !existsSync(editorQuitRequestPath(project, held));
      waited += 100
    ) {
      await delay(100);
    }
    assert.ok(
      existsSync(editorQuitRequestPath(project, held)),
      "the session's editor is asked once it has gone",
    );
    assert.equal(
      readFileSync(editorQuitRequestPath(project, held), 'utf8'),
      `${String(session)}\n`,
      "once the session has gone, the session's editor is asked to save and quit",
    );
    assert.ok(
      !existsSync(editorQuitRequestPath(project, elsewhere)),
      'an editor another process holds is not asked',
    );

    process.kill(held);
    const ended = await Promise.race([holder.ended, delay(15_000).then(() => null)]);
    assert.equal(ended?.code, 0, `the holder ends once the editor has gone: ${JSON.stringify(ended)}`);
    assert.ok(!existsSync(editorQuitRequestPath(project, held)), 'taking its request away');
  } finally {
    for (const child of children) {
      if (child.pid !== undefined && alive(child.pid)) {
        child.kill();
      }
    }
    sweep(project);
  }
}

/**
 * An editor opened to quit with a process saves and quits on its holder's request, and ignores a
 * request older than its addon, which was written for an earlier process with its pid.
 */
export async function testAHeldEditorQuitsOnARequestNewerThanItself(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('held editor regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-held-editor-'));
  const home = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-held-editor-home-'));
  writeFileSync(
    join(project, 'project.godot'),
    'config_version=5\n\n[application]\n\nconfig/name="Held"\n\n' +
      '[editor_plugins]\n\nenabled=PackedStringArray("res://addons/gdharness_editor/plugin.cfg")\n',
  );
  installAddons(project);
  const own = { APPDATA: home, LOCALAPPDATA: home, XDG_CONFIG_HOME: home, XDG_DATA_HOME: home };
  let editor: ChildProcess | null = null;
  const printed: string[] = [];
  try {
    const imported = await runImport(godotPath, project);
    assert.ok(imported.ok, `the fixture's first import failed: ${JSON.stringify(imported)}`);
    editor = spawnHidden(
      godotPath,
      ['--editor', '--headless', '--path', project, '--', '--gdharness-until=1'],
      {
        env: { ...process.env, ...own, GDHARNESS_BRIDGE_PORT: String(await reservePort()) },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    editor.stdout?.on('data', (chunk: Buffer) => printed.push(String(chunk)));
    editor.stderr?.on('data', (chunk: Buffer) => printed.push(String(chunk)));
    const pid = editor.pid ?? 0;
    const request = editorQuitRequestPath(project, pid);
    mkdirSync(dirname(request), { recursive: true });
    writeFileSync(request, '1\n');
    const anHourAgo = new Date(Date.now() - 3_600_000);
    utimesSync(request, anHourAgo, anHourAgo);
    const record = join(project, '.godot', 'gdharness-editors', `${String(pid)}.json`);
    for (let waited = 0; waited < 120_000 && !existsSync(record) && editor.exitCode === null; waited += 250) {
      await delay(250);
    }
    assert.ok(existsSync(record), `the editor's addon loaded:\n${printed.join('').slice(-3000)}`);
    await delay(3000);
    assert.equal(
      editor.exitCode,
      null,
      `a request older than the addon is not this editor's:\n${printed.join('').slice(-3000)}`,
    );

    writeFileSync(request, '1\n');
    const child = editor;
    const exited = await Promise.race([
      new Promise<boolean>((settle) => {
        child.once('exit', () => {
          settle(true);
        });
      }),
      delay(30_000).then(() => child.exitCode !== null),
    ]);
    assert.ok(
      exited,
      `the editor saves and quits on a request newer than itself:\n${printed.join('').slice(-3000)}`,
    );
  } finally {
    if (editor?.exitCode === null && editor.pid !== undefined) {
      await killTheTree(editor.pid);
    }
    sweep(project);
    rmSync(home, { recursive: true, force: true });
  }
}

/**
 * An editor this server opens makes no sound unless the call asks for it, and one it starts again
 * comes back hidden and silent as it was started unless the call says otherwise.
 *
 * A session's run once played a game's music on the owner's machine, and an editor plays sound of
 * its own: a tool script, a preview, a scene running in the viewport. A restart taken from the call
 * alone brought an editor opened hidden back as a window on the desktop of somebody working, so the
 * editor being restarted carries on its command line what it was started with, and one whose
 * command line cannot be read, because its process has gone, is refused before it is asked to go.
 * The engine is a stand-in that
 * exits at once, since what is checked is what the editor was started with, which the answer
 * carries. A visible stand-in on Windows starts through the helper on the desktop in use, so those
 * cases run on Windows only where windows may open.
 */
export async function testAnEditorThisServerStartsIsSilentUnlessAsked(): Promise<void> {
  const visibleHere =
    process.platform !== 'win32' ||
    process.env['CI'] !== undefined ||
    process.env['GDHARNESS_ALLOW_WINDOWS'] !== undefined;
  if (!visibleHere) {
    console.log(
      'visible editor silence cases skipped: on Windows the stand-in would open on the desktop in use; GDHARNESS_ALLOW_WINDOWS runs them here',
    );
  }
  // A hidden editor is headless, with no sound to turn off, except on Windows, where it draws on a
  // desktop of its own and is always started silent.
  const hiddenHeadless = process.platform !== 'win32';
  const hiddenSilent = !hiddenHeadless;
  // `was` is what the editor being restarted was started with, which a restart reads off its process
  // for whatever the call leaves out. null is a process gone before it is read.
  const cases: readonly SilenceCase[] = [
    { how: 'opened visible', act: 'open', args: {}, silent: true, visible: true },
    { how: 'opened visible with sound', act: 'open', args: { silent: false }, silent: false, visible: true },
    { how: 'opened hidden', act: 'open', args: { hidden: true }, silent: hiddenSilent, visible: false },
    {
      how: 'opened hidden with sound',
      act: 'open',
      args: { hidden: true, silent: false },
      silent: hiddenSilent,
      visible: false,
      refused: true,
    },
    {
      how: 'started again hidden with sound',
      act: 'restart',
      was: [],
      args: { hidden: true, silent: false },
      silent: hiddenSilent,
      visible: false,
      refused: true,
    },
    {
      how: 'started again as it was, hidden, with sound',
      act: 'restart',
      was: ['--headless'],
      args: { silent: false },
      silent: hiddenSilent,
      visible: false,
      refused: true,
    },
    {
      how: 'started again hidden',
      act: 'restart',
      was: ['--audio-driver', 'Dummy'],
      args: { hidden: true },
      silent: hiddenSilent,
      visible: false,
    },
    {
      how: 'started again as it was, hidden',
      act: 'restart',
      was: ['--headless'],
      args: {},
      silent: hiddenSilent,
      visible: false,
    },
    {
      how: 'started again as it was, hidden on its own desktop',
      act: 'restart',
      was: ['--audio-driver', 'Dummy', '--', '--gdharness-hidden'],
      args: {},
      silent: hiddenSilent,
      visible: false,
    },
    {
      how: 'started again',
      act: 'restart',
      was: ['--audio-driver', 'Dummy'],
      args: {},
      silent: true,
      visible: true,
    },
    {
      how: 'started again as it was, with sound',
      act: 'restart',
      was: [],
      args: {},
      silent: false,
      visible: true,
    },
    {
      how: 'started again with sound',
      act: 'restart',
      was: ['--audio-driver', 'Dummy'],
      args: { silent: false },
      silent: false,
      visible: true,
    },
    {
      how: 'started again visible',
      act: 'restart',
      was: ['--headless'],
      args: { hidden: false },
      silent: true,
      visible: true,
    },
    { how: 'started again unread', act: 'restart', was: null, args: {}, silent: false, visible: false },
    {
      how: 'started again hidden and silent, held by a process',
      act: 'restart',
      was: ['--headless', '--', '--gdharness-until=4242'],
      args: { hidden: true, silent: true },
      silent: hiddenSilent,
      visible: false,
      until: 4242,
    },
  ];
  let ran = 0;
  for (const one of cases) {
    if (one.visible && !visibleHere) {
      continue;
    }
    await runASilenceCase(one, hiddenHeadless);
    ran += 1;
  }
  assert.ok(ran > 0, 'at least the hidden open ran');
}

/** One case of the silence matrix: what the call asks, what the editor being restarted was started with, and what must come out. */
interface SilenceCase {
  how: string;
  act: 'open' | 'restart';
  was?: readonly string[] | null;
  args: Record<string, boolean>;
  silent: boolean;
  visible: boolean;
  refused?: boolean;
  /** The process the editor quits with, which comes back on the restarted one's command line. */
  until?: number;
}

/** What a silence case holds while it runs: its server, the process standing for the editor being restarted, and its sockets. */
interface SilenceRun {
  readonly one: SilenceCase;
  readonly project: string;
  readonly port: number;
  readonly server: ServerProcess;
  readonly holder: ChildProcess | null;
  readonly sockets: WebSocket[];
  quitAsked: boolean;
}

/** Runs one case of the silence matrix against its own project and server. */
async function runASilenceCase(one: SilenceCase, hiddenHeadless: boolean): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-silent-editor-'));
  writeFileSync(
    join(project, 'project.godot'),
    'config_version=5\n\n[application]\nconfig/name="Silent"\n\n[editor_plugins]\nenabled=PackedStringArray("res://addons/gdharness_editor/plugin.cfg")\n',
  );
  mkdirSync(join(project, 'addons', 'gdharness_editor'), { recursive: true });
  const port = await reservePort();
  const server = new ServerProcess({
    env: {
      GDHARNESS_PROJECT: project,
      GDHARNESS_BRIDGE_PORT: String(port),
      GODOT_PATH: standInEngine(),
      GDHARNESS_EDITOR_RESTART_TIMEOUT_MS: '20000',
    },
  });
  const holder = spawnTheEditorBeingRestarted(one, project);
  if (one.was === null && holder !== null && holder.exitCode === null) {
    await new Promise((settle) => holder.once('exit', settle));
  }
  const run: SilenceRun = { one, project, port, server, holder, sockets: [], quitAsked: false };
  try {
    await server.initialize('regression-test');
    const answer = one.act === 'open' ? await openASilentEditor(run) : await restartASilentEditor(run);
    if (answer !== null) {
      assertWhatASilentEditorWasStartedWith(one, answer, hiddenHeadless);
    }
  } finally {
    for (const socket of run.sockets) {
      socket.terminate();
    }
    if (holder?.pid !== undefined && alive(holder.pid)) {
      holder.kill();
    }
    await server.stop();
    sweep(project);
  }
}

/**
 * The editor being restarted: a process that holds its pid until it is asked to go, carrying on
 * its command line the arguments an editor would have been started with.
 */
function spawnTheEditorBeingRestarted(one: SilenceCase, project: string): ChildProcess | null {
  if (one.act !== 'restart') return null;
  return spawnHidden(
    process.execPath,
    [
      '-e',
      one.was === null ? 'process.exit(0)' : 'setTimeout(() => {}, 120000)',
      '--',
      '-e',
      ...(one.was ?? []),
      '--path',
      project,
    ],
    { detached: true, stdio: 'ignore' },
  );
}

/** A hidden editor asked for sound would play none, so the call is refused before anything starts. */
function assertRefusedForSound(one: SilenceCase, reply: JsonRpcMessage): void {
  const said = textOf(reply) ?? '';
  assert.equal(get(reply, 'result', 'isError'), true, `${one.how}: refused: ${said}`);
  assert.match(
    said,
    /^A hidden editor plays no sound, so silent: false is refused with it\..*Pass hidden: false to hear the editor, or leave silent out/s,
    `${one.how}: saying what to pass: ${said}`,
  );
}

/** Opens an editor as the case asks. Answers what the launch said, or null once a refusal has been checked. */
async function openASilentEditor({ one, project, server }: SilenceRun): Promise<unknown> {
  const reply = await server.request('tools/call', {
    name: 'editor_launch',
    arguments: { op: 'open', projectPath: project, ...one.args },
  });
  if (one.refused === true) {
    assertRefusedForSound(one, reply);
    const status = parseTextContent(
      await server.request('tools/call', { name: 'editor_status', arguments: {} }),
    );
    assert.equal(
      get(status, 'editor', 'awaitingLaunchedEditor'),
      undefined,
      `${one.how}: and nothing was started: ${JSON.stringify(status)}`,
    );
    return null;
  }
  const answer = parseTextContent(reply);
  assert.equal(get(answer, 'launched'), true, `${one.how}: ${JSON.stringify(answer)}`);
  return answer;
}

/** Dials the server's bridge as an editor would, and keeps the socket for the case to close. */
async function connectToTheBridgeOf(run: SilenceRun): Promise<WebSocket> {
  const socket = new WebSocket(`ws://127.0.0.1:${run.port}/godot`);
  run.sockets.push(socket);
  await new Promise<void>((settle, reject) => {
    socket.once('open', () => {
      settle();
    });
    socket.once('error', reject);
  });
  return socket;
}

/** Connects the editor being restarted, which answers the quit it is asked for and is followed by a successor that dials in. */
async function greetAsTheEditorBeingRestarted(run: SilenceRun): Promise<void> {
  const { one, project, server, holder } = run;
  const first = await connectToTheBridgeOf(run);
  first.on('message', (data: Buffer) => {
    const message: unknown = JSON.parse(data.toString('utf8'));
    if (get(message, 'type') === 'tool_invoke' && get(message, 'tool') === 'quit_editor') {
      run.quitAsked = true;
      first.send(
        JSON.stringify({
          type: 'tool_result',
          id: get(message, 'id'),
          success: true,
          result: { ok: true, quitting: true, saved: ['res://world.tscn'] },
        }),
      );
      holder?.kill();
      first.close();
      // The editor the server starts is a stand-in that never dials in, so this one does, as
      // the restarted editor would.
      void delay(1000).then(async () => {
        const again = await connectToTheBridgeOf(run);
        again.send(JSON.stringify(greeting(project, { editor_pid: process.pid, opened_by_a_server: true })));
      });
    }
  });
  first.send(JSON.stringify(greeting(project, { editor_pid: holder?.pid, opened_by_a_server: true })));
  let greeted = false;
  for (let waited = 0; waited < 10_000 && !greeted; waited += 100) {
    const status = parseTextContent(
      await server.request('tools/call', { name: 'editor_status', arguments: {} }),
    );
    greeted = get(status, 'editor', 'openedByAServer') === true;
    if (!greeted) {
      await delay(100);
    }
  }
  assert.ok(greeted, `${one.how}: the editor being restarted greets as one a server opened`);
}

/** Restarts the editor as the case asks. Answers what the restart said, or null once a refusal has been checked. */
async function restartASilentEditor(run: SilenceRun): Promise<unknown> {
  const { one, server, holder } = run;
  await greetAsTheEditorBeingRestarted(run);
  const reply = await server.request(
    'tools/call',
    { name: 'editor_launch', arguments: { op: 'restart', ...one.args } },
    60_000,
  );
  if (one.refused === true) {
    assertRefusedForSound(one, reply);
    assert.equal(run.quitAsked, false, `${one.how}: and the editor was not asked to go`);
    return null;
  }
  if (one.was === null) {
    const said = textOf(reply) ?? '';
    assert.equal(get(reply, 'result', 'isError'), true, `${one.how}: refused: ${said}`);
    assert.match(
      said,
      new RegExp(
        `How the editor \\(pid ${holder?.pid}\\) was started could not be read .*Pass hidden: true`,
        's',
      ),
      `${one.how}: naming the editor and what to pass: ${said}`,
    );
    assert.equal(run.quitAsked, false, `${one.how}: and the editor was not asked to go`);
    return null;
  }
  const answer = parseTextContent(reply);
  assert.equal(get(answer, 'restarted'), true, `${one.how}: ${JSON.stringify(answer)}`);
  assert.equal(get(answer, 'hidden'), !one.visible, `${one.how}: saying which way it came back`);
  // Carried through the quit and the launch: an editor this server opened is started again
  // here, and its answer to the quit is the only account of what it saved.
  assert.deepEqual(
    get(answer, 'savedScenes'),
    ['res://world.tscn'],
    `${one.how}: with what it saved: ${JSON.stringify(answer)}`,
  );
  return answer;
}

/** Holds the arguments an editor was started with against what the case expects of silence, headlessness and a held process. */
function assertWhatASilentEditorWasStartedWith(
  one: SilenceCase,
  answer: unknown,
  hiddenHeadless: boolean,
): void {
  const silence = (argv: readonly string[]): boolean => {
    const at = argv.indexOf('--audio-driver');
    return at >= 0 && argv[at + 1] === 'Dummy';
  };
  const argv = asArray(get(answer, 'arguments'), `${one.how}: the answer's arguments`).map(text);
  assert.ok(
    argv.includes('--path'),
    `${one.how}: the answer carries what it was started with: ${JSON.stringify(answer)}`,
  );
  assert.equal(silence(argv), one.silent, `${one.how}: silent ${String(one.silent)}: ${argv.join(' ')}`);
  assert.equal(
    argv.includes('--headless'),
    !one.visible && hiddenHeadless,
    `${one.how}: headless ${String(!one.visible && hiddenHeadless)}: ${argv.join(' ')}`,
  );
  assert.equal(
    argv.includes('--gdharness-hidden'),
    !one.visible && !hiddenHeadless,
    `${one.how}: on a desktop of its own ${String(!one.visible && !hiddenHeadless)}: ${argv.join(' ')}`,
  );
  assert.equal(
    argv.includes(`--gdharness-until=${String(one.until ?? 4242)}`),
    one.until !== undefined,
    `${one.how}: held by ${String(one.until ?? 'nothing')}: ${argv.join(' ')}`,
  );
}

/**
 * A restart another server began and could not finish is said, and settled by an editor arriving.
 *
 * A restart of an editor this server opened is a quit, a wait and a launch, and the server can be
 * ended between the first and the last: a caller restarts the editor to take an upgrade while the
 * user reconnects the harness for the same upgrade. The quit lands, the launch never runs, and the
 * successor is a young server with nothing connected, so it answered `mayYetConnect: true` from its
 * own age. A process listing showed nothing for the project at all. Reported downstream with the
 * pids.
 *
 * Both readings are taken from the same shape of server, seconds old, differing only in whether the
 * note is there: without it the young server's `true` is the right answer and is asserted as such,
 * so the `false` below is the note and not the window having closed.
 */
export async function testARestartLeftHalfDoneIsSaid(): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-half-restart-'));
  const port = await reservePort();
  let editor: WebSocket | null = null;
  // The engine is a stand-in that exits at once, so a launch guard that fails to refuse starts
  // nothing that outlives the case.
  const server = new ServerProcess({
    env: { GDHARNESS_PROJECT: project, GDHARNESS_BRIDGE_PORT: String(port), GODOT_PATH: standInEngine() },
  });
  let uninformed: ServerProcess | null = null;
  const settings =
    '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="HalfRestart"\n';
  const enabled = `${settings}\n[editor_plugins]\nenabled=PackedStringArray("res://addons/gdharness_editor/plugin.cfg")\n`;
  const addon = join(project, 'addons', 'gdharness_editor');
  try {
    // With the addon, because a restart is of an editor that was connected, and a project without
    // it is one no editor can dial in from, which editor_status answers before any restart.
    mkdirSync(addon, { recursive: true });
    writeFileSync(join(project, 'project.godot'), enabled);
    // What the predecessor wrote before asking its editor to quit.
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

    // A writer that answers is not enough: no restart lasts days, so a pid answering under a note
    // that old is a process that reused the number, and the restart it names is over.
    await begun(process.pid, '2026-09-20T19:39:30.000Z');
    const reused = await editorOf();
    assert.equal(get(reused, 'restartInterrupted', 'byServerPid'), process.pid, JSON.stringify(reused));
    assert.equal(get(reused, 'restartUnderway'), undefined, JSON.stringify(reused));
    assert.equal(get(reused, 'mayYetConnect'), false, JSON.stringify(reused));

    // Nor is a young note: the server that wrote this one has gone, so nothing will launch.
    const ended = spawnSyncHidden(process.execPath, ['-e', ''], { encoding: 'utf8' }).pid;
    assert.ok(ended > 0 && !alive(ended), 'the fixture needs a pid that has gone');
    await begun(ended, new Date().toISOString());
    const orphaned = await editorOf();
    assert.equal(get(orphaned, 'restartInterrupted', 'byServerPid'), ended, JSON.stringify(orphaned));
    assert.equal(get(orphaned, 'restartUnderway'), undefined, JSON.stringify(orphaned));
    assert.equal(get(orphaned, 'mayYetConnect'), false, JSON.stringify(orphaned));

    // Young and its writer here, which is what a status asked in the gap of a restart reads: the
    // editor is coming, from the restart, and another launch would be a second editor beside it.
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

    // A launch that could never connect is refused before anything starts, each for its own reason.
    // Each half of the addon check gets the shape only it refuses: enabled with nothing on disk,
    // which is a project whose addons folder was cleaned, then on disk and not enabled.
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
    // Another project that has everything this one has, so its only fault is not being this one.
    const other = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-other-project-'));
    try {
      mkdirSync(join(other, 'addons', 'gdharness_editor'), { recursive: true });
      writeFileSync(join(other, 'project.godot'), readFileSync(join(project, 'project.godot'), 'utf8'));
      const elsewhere = await launch(other);
      assert.match(elsewhere, /This server serves .*would dial that project's own server/s, elsewhere);
    } finally {
      sweep(other);
    }

    // An editor arriving settles it, whoever opened it: the note is gone from disk, not merely
    // unreported, so the server after this one does not report a debt that was paid.
    await noteRestartBegun({
      projectPath: project,
      editorPid: 27040,
      ports: { lsp: 6005, dap: 6006 },
      quitAt: '2026-09-20T19:39:30.000Z',
      byPid: 4242,
    });
    const socket = new WebSocket(`ws://127.0.0.1:${port}/godot`);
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

    // The contrast, from a server just as young with no note to read: its `true` is the window,
    // and is the right answer there. Started here and not beside the first server, because a server
    // announces itself in the project as its process starts, initialised or not, and the one it
    // replaces stops at its next successor check, ten seconds on. Every call to the first server
    // has to be over before this one exists: spawned beside it, a slow runner reached the first
    // server's tenth second partway through the calls above.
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

/**
 * A server whose project has a newer server stands down instead of sitting there holding a port.
 *
 * A stdio server's life is its stdin and there is a handler for the end of it, which never
 * arrives: a harness that reconnects spawns the replacement and leaves this one running as its
 * child, still holding the pipe open. Six were found alive on one machine, one for every version a
 * project had moved through in a day, the oldest nine hours old. None of them was reachable,
 * because the editor follows the announcement, but the first one started held the default bridge
 * port and every later one had moved off it, so the oldest and most out of date server on the
 * machine was the one an editor with nothing announced fell back to. An editor belonging to an
 * entirely different project was found attached to one.
 *
 * Both halves matter. The predecessor goes, and the announcement it leaves behind is the live
 * server's rather than a file it took down on its way out.
 *
 * And the replacement ends on the port both were configured with. It waits for the predecessor to
 * let go. Taking a free one while the predecessor still held it left the configured port empty for
 * the session on every other reconnect, and a pinned port read as ignored.
 * A port of the fixture's own, since the default is whatever server this machine has on it.
 */
export async function testASupersededServerStandsDown(): Promise<void> {
  const project = mkdtempSync(join(tmpdir(), 'gdharness-superseded-'));
  const announced = announcementPath(project);
  const port = await reservePort();
  const env = { GDHARNESS_PROJECT: project, GDHARNESS_BRIDGE_PORT: String(port) };

  const first = new ServerProcess({ env });
  let second: ServerProcess | null = null;
  try {
    await first.initialize('regression-test');
    const mine = readAnnouncement(announced);
    assert.ok(mine, 'the first server should announce, or this proves nothing');
    assert.equal(mine.port, port, 'on the port it was configured with');

    second = new ServerProcess({ env });
    await second.initialize('regression-test');
    const theirs = readAnnouncement(announced);
    assert.notEqual(theirs?.pid, mine.pid, 'the second server should take the announcement over');

    let ended = false;
    for (let waited = 0; waited < SUPERSEDED_LIMIT_MS && !ended; waited += 250) {
      await delay(250);
      ended = first.exited;
    }
    assert.ok(ended, `the superseded server should have stopped within ${SUPERSEDED_LIMIT_MS}ms`);

    assert.equal(
      readAnnouncement(announced)?.pid,
      theirs?.pid,
      'and should leave the live announcement where the editor reads it',
    );
    assert.equal(second.exited, false, 'while the server that replaced it carries on');

    // On the configured port once the predecessor has let go of it, not moved off it.
    const replacement = second;
    const editorOf = async (): Promise<unknown> =>
      get(
        parseTextContent(await replacement.request('tools/call', { name: 'editor_status', arguments: {} })),
        'editor',
      );
    let status = await editorOf();
    for (let waited = 0; get(status, 'bridgeHandover') !== undefined && waited < 20_000; waited += 250) {
      await delay(250);
      status = await editorOf();
    }
    assert.equal(
      get(status, 'port'),
      port,
      `the replacement took the configured port: ${JSON.stringify(status)}`,
    );
    assert.equal(get(status, 'portWanted'), undefined, JSON.stringify(status));
    assert.equal(readAnnouncement(announced)?.port, port, 'and announces that port');
  } finally {
    await first.stop();
    await second?.stop();
    sweep(project);
  }
}

/**
 * #941: a server that turns away another project's editor stays up, through a real socket. Both
 * paths are long enough that the reason naming them overran a close frame, and ws threw from inside
 * the message handler: two servers of this suite died that way when a real editor of another
 * project dialled the default port they had taken.
 */
export async function testATurnedAwayEditorLeavesTheServerUp(): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), `gdharness-turned-away-${'mine'.repeat(20)}-`));
  const port = await reservePort();
  const server = new ServerProcess({
    env: { GDHARNESS_PROJECT: project, GDHARNESS_BRIDGE_PORT: String(port) },
  });
  let socket: WebSocket | null = null;
  try {
    await server.initialize('regression-test');
    const opened = new WebSocket(`ws://127.0.0.1:${port}/godot`);
    socket = opened;
    await new Promise<void>((settle, reject) => {
      opened.once('open', () => {
        settle();
      });
      opened.once('error', reject);
    });
    const closed = new Promise<{ code: number; reason: string }>((settle) => {
      opened.once('close', (code: number, reason: Buffer) => {
        settle({ code, reason: String(reason) });
      });
    });
    opened.send(JSON.stringify(greeting(join(tmpdir(), `gdharness-turned-away-${'theirs'.repeat(15)}`))));
    const { code, reason } = await closed;
    assert.equal(code, 4001, `turned away as another project's editor: ${code} ${reason}`);
    assert.ok(reason.endsWith(basename(project)), `naming this project's folder: ${reason}`);
    const status = parseTextContent(
      await server.request('tools/call', { name: 'editor_status', arguments: {} }),
    );
    assert.equal(
      get(status, 'editor', 'port'),
      port,
      `and the server is still up: ${JSON.stringify(status)}`,
    );
  } finally {
    socket?.close();
    await server.stop();
    sweep(project);
  }
}

/**
 * #941: a test server whose fixture names no bridge port is kept off the default. Two such servers
 * took 6505 while a real editor of another project was dialling its own server there. The editor
 * reached them instead, and the real server that came next found the port held.
 */
export async function testATestServerTakesNoRealEditorsPort(): Promise<void> {
  const server = new ServerProcess();
  try {
    await server.initialize('regression-test');
    const status = parseTextContent(
      await server.request('tools/call', { name: 'editor_status', arguments: {} }),
    );
    const bridge = asNumber(
      get(status, 'editor', 'port'),
      `the bridge is on a port: ${JSON.stringify(status)}`,
    );
    assert.notEqual(bridge, 6505, 'and not the default a real editor dials');
    assert.ok(
      bridge >= PORT_BAND.first && bridge <= PORT_BAND.last,
      `and from the band, which no port-zero listener is handed: ${bridge}`,
    );
  } finally {
    await server.stop();
  }
  // The suite's own pool stays full, so the failing top-ups run in a script with a pool of its own.
  const ran = spawnSyncHidden(process.execPath, [FAILED_TOP_UP], { encoding: 'utf8', timeout: 60_000 });
  assert.equal(ran.status, 0, `the failed top-up script ends cleanly: ${ran.stderr}`);
  const parsed: unknown = JSON.parse(ran.stdout.trim().split('\n').at(-1) ?? '{}');
  assert.ok(isRecord(parsed), `the script printed its result: ${ran.stdout}`);
  const told = parsed;
  assert.equal(told['unhandled'], 0, `a failed background top-up ends no run: ${ran.stdout}`);
  const taken = told['taken'];
  assert.ok(Array.isArray(taken) && taken.length === 24, `the pool gave its 24 numbers: ${ran.stdout}`);
  assert.ok(
    taken.every((port) => typeof port === 'number' && port >= PORT_BAND.first && port <= PORT_BAND.last),
    `and each from the band: ${ran.stdout}`,
  );
  assert.match(
    String(told['said']),
    /top-up failed: port 1120 /,
    'an empty pool names the top-up that failed',
  );
  assert.equal(told['next'], 1121, 'and a kept failure rejects no later reservation');
}

/**
 * #940: a bridge on no port says so. Its status gave the configured port while it listened on none, and
 * a status read in the moment between a held port refusing a handover and a free one taking it said
 * no handover and the held port, which a macOS run of the case below caught once in 1.1.51's CI:
 * "it moved off the held port" with port the held one and no listeningSince. Asked of the bridge
 * itself, in each state it passes through, because a server's status lands in that moment only by
 * chance.
 */
/**
 * A bridge stops within a few seconds while a socket that upgraded never answers its close, as an
 * editor busy importing does. ws waits thirty seconds for the close frame on its own.
 */
export async function testABridgeStopsPromptlyWithASilentEditor(): Promise<void> {
  const bridge = createBridge(0, 1000, '127.0.0.1');
  await bridge.start();
  const client = createConnection(bridge.port, '127.0.0.1');
  try {
    await new Promise<void>((settle) => {
      client.once('connect', () => {
        settle();
      });
    });
    const answered = new Promise<string>((settle) => {
      client.once('data', (data: Buffer) => {
        settle(data.toString().split('\r\n')[0] ?? '');
      });
    });
    client.write(
      'GET /godot HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
        `Sec-WebSocket-Key: ${Buffer.from('the sample nonce').toString('base64')}\r\n` +
        'Sec-WebSocket-Version: 13\r\n\r\n',
    );
    assert.equal(await answered, 'HTTP/1.1 101 Switching Protocols', 'the socket upgraded');
    const began = performance.now();
    await bridge.stop();
    const took = performance.now() - began;
    assert.ok(took < 5000, `stop() ended a silent socket within the grace: ${String(Math.round(took))} ms`);
  } finally {
    client.destroy();
  }
}

/** A bridge told to listen on an IPv6 host upgrades an editor asking for /godot, as on any other. */
export async function testABridgeOnAnIpv6HostTakesItsEditors(): Promise<void> {
  const bridge = createBridge(0, 1000, '::1');
  await bridge.start();
  const client = createConnection(bridge.port, '::1');
  try {
    await new Promise<void>((settle) => {
      client.once('connect', () => {
        settle();
      });
    });
    const answered = new Promise<string>((settle) => {
      client.once('data', (data: Buffer) => {
        settle(data.toString().split('\r\n')[0] ?? '');
      });
      client.once('close', () => {
        settle('closed with no answer');
      });
    });
    client.write(
      `GET /godot HTTP/1.1\r\nHost: [::1]:${String(bridge.port)}\r\nUpgrade: websocket\r\n` +
        'Connection: Upgrade\r\n' +
        `Sec-WebSocket-Key: ${Buffer.from('the sample nonce').toString('base64')}\r\n` +
        'Sec-WebSocket-Version: 13\r\n\r\n',
    );
    assert.equal(await answered, 'HTTP/1.1 101 Switching Protocols', 'an editor on ::1 is upgraded');
  } finally {
    client.destroy();
    await bridge.stop();
  }
}

/**
 * godot_connected waits for the greeting to be taken. A gate's --import dialling the port is
 * turned away once it greets, and raising the event for it cleared the server's note that the
 * editor it closed is not coming back.
 */
export async function testAProcessTurnedAwayRaisesNoConnection(): Promise<void> {
  const raised = (bridge: ReturnType<typeof createBridge>): string[] => {
    const seen: string[] = [];
    bridge.on('godot_connected', () => {
      seen.push(bridge.isConnected() ? 'connected' : 'not connected');
    });
    return seen;
  };
  const gate = createBridge(0, 1000, '127.0.0.1');
  gate.identifyEditorsWith(() => Promise.resolve('--import'));
  const gateSeen = raised(gate);
  const importer = new FakeSocket('import');
  connectFake(gate, importer);
  importer.emit('message', Buffer.from(JSON.stringify(greeting(process.cwd(), { editor_pid: 7 }))));
  await delay(50);
  assert.equal(importer.closedWith?.code, 4002, JSON.stringify(importer.closedWith));
  assert.deepEqual(gateSeen, [], 'no event for a process that was turned away');

  const editor = createBridge(0, 1000, '127.0.0.1');
  editor.identifyEditorsWith(() => Promise.resolve(undefined));
  const editorSeen = raised(editor);
  const real = new FakeSocket('editor');
  connectFake(editor, real);
  saysHello(real, process.cwd());
  await delay(50);
  assert.deepEqual(editorSeen, ['connected'], 'one event for an editor, once it is connected');
}

/**
 * A socket turned away stays CLOSING until its peer answers, and a frame it sends then speaks for
 * its own process. Applied to the live connection, a late greeting from another project's editor
 * turned the live editor away.
 */
export function testAFrameFromASocketBeingClosedLeavesTheLiveEditor(): void {
  const bridge = createBridge(0, 1000, '127.0.0.1', 'X:/mine');
  const theirs = new FakeSocket('theirs', 2);
  connectFake(bridge, theirs);
  saysHello(theirs, 'X:/theirs');
  assert.equal(theirs.closedWith?.code, 4001, 'the other project is turned away');
  const mine = new FakeSocket('mine', 2);
  connectFake(bridge, mine);
  saysHello(mine, 'X:/mine');
  assert.equal(bridge.isConnected(), true, 'the editor of this project connects');
  saysHello(theirs, 'X:/theirs');
  assert.equal(mine.closedWith, null, `the live editor is left alone: ${JSON.stringify(mine.closedWith)}`);
  assert.equal(bridge.isConnected(), true);
}

/** A tool_result whose fields are the wrong type refuses its call at once, naming the fields. */
export async function testAReplyOfTheWrongShapeIsRefusedAtOnce(): Promise<void> {
  const bridge = createBridge(0, 20_000, '127.0.0.1');
  const socket = new FakeSocket('editor');
  connectFake(bridge, socket);
  saysHello(socket, process.cwd());
  const began = Date.now();
  const outcome = bridge.invokeTool('scene_tree', {}).then(
    () => 'answered',
    (error: unknown) => errorMessage(error),
  );
  const asked = socket.sent
    .map((payload) => JSON.parse(String(payload)) as unknown)
    .find((payload) => get(payload, 'type') === 'tool_invoke');
  const id = asString(get(asked, 'id'));
  socket.emit(
    'message',
    Buffer.from(JSON.stringify({ type: 'tool_result', id, success: 'true', busy: 1, result: {} })),
  );
  assert.equal(
    await outcome,
    'The editor answered scene_tree with a reply gdharness cannot read: success is "true", not a boolean, busy is 1, not a boolean. Sending the call again gets the same reply.',
  );
  assert.ok(Date.now() - began < 5000, 'without waiting for the timeout');
  assert.deepEqual(bridge.getStatus().pendingRequests, 0, 'and nothing is left waiting');
}

/** The tool calls a fake editor has been sent, in order. */
function invocationsOn(socket: FakeSocket): { id: string; tool: string }[] {
  return socket.sent
    .map((payload) => JSON.parse(String(payload)) as unknown)
    .filter((payload) => get(payload, 'type') === 'tool_invoke')
    .map((payload) => ({ id: asString(get(payload, 'id')), tool: asString(get(payload, 'tool')) }));
}

/** The fake editor answers the [param nth] call it was sent. */
function answersCall(socket: FakeSocket, nth: number, fields: Record<string, unknown>): void {
  const id = invocationsOn(socket)[nth]?.id;
  assert.ok(id !== undefined, `the editor was sent call ${String(nth)}`);
  socket.emit('message', Buffer.from(JSON.stringify({ type: 'tool_result', id, ...fields })));
}

/** What a call that must fail failed with. */
async function endedWith(asked: Promise<unknown>): Promise<unknown> {
  try {
    await asked;
  } catch (error) {
    return error;
  }
  return assert.fail('the call was answered');
}

/** A bridge with a greeted fake editor on it. */
function bridgeWithAnEditor(): { bridge: GodotBridge; socket: FakeSocket } {
  const bridge = createBridge(0, 20_000, '127.0.0.1');
  const socket = new FakeSocket('editor');
  connectFake(bridge, socket);
  saysHello(socket, process.cwd());
  return { bridge, socket };
}

/**
 * A request waiting on a peer settles once, on its answer, a failure, its deadline or a drop, and a
 * reply for one that is not waiting changes nothing. The bridge and both framed clients wait here.
 */
export async function testAWaitingRequestSettlesOnce(): Promise<void> {
  const table = new PendingRequests<number, string, string>();
  let lateCalls = 0;
  const late = (): Error => {
    lateCalls += 1;
    return new Error('late');
  };

  const first = table.wait(1, 10_000, late);
  assert.equal(table.answer(1, 'a'), true);
  assert.equal(await first, 'a');
  assert.deepEqual(table.waiting(), [], 'an answered wait is gone');
  assert.equal(lateCalls, 0, 'and its deadline is not left running');
  assert.equal(table.answer(1, 'b'), false, 'a second answer finds nothing waiting');
  assert.equal(table.fail(1, new Error('after')), false, 'and so does a failure');
  assert.equal(await first, 'a', 'the first answer is kept');

  const refused = new Error('no');
  const second = table.wait(2, 10_000, late);
  assert.equal(table.fail(2, refused), true);
  await assert.rejects(second, (error: unknown) => error === refused);
  assert.deepEqual(table.waiting(), []);

  const began = Date.now();
  const third = table.wait(3, 40, () => new Error('late 3'));
  await assert.rejects(third, /late 3/);
  assert.ok(Date.now() - began >= 30, 'the deadline error is made when the deadline comes');
  assert.deepEqual(table.waiting(), []);
  assert.equal(table.answer(3, 'x'), false, 'an answer after the deadline finds nothing waiting');

  const dropped = new Error('dropped');
  const ended: string[] = [];
  const outcomes = ['d', 'e', 'f'].map((tag, at) =>
    table.wait(4 + at, 10_000, late, tag).catch((error: unknown) => {
      assert.equal(error, dropped, 'every wait is dropped with the one error');
      ended.push(tag);
    }),
  );
  assert.deepEqual(table.waiting(), ['d', 'e', 'f'], 'the tags, oldest first');
  table.drop(dropped);
  await Promise.all(outcomes);
  assert.deepEqual(ended, ['d', 'e', 'f'], 'rejected oldest first');
  assert.deepEqual(table.waiting(), []);
  const seventh = table.wait(7, 10_000, late);
  assert.equal(table.answer(7, 'again'), true, 'a table is usable after a drop');
  assert.equal(await seventh, 'again');

  const eighth = table.wait(8, 10_000, late);
  assert.throws(() => table.wait(8, 10_000, late), /already waiting/);
  assert.deepEqual(table.waiting().length, 1, 'the first wait stays waiting');
  assert.equal(table.answer(8, 'kept'), true);
  assert.equal(await eighth, 'kept');
  assert.equal(lateCalls, 0, 'no deadline came but the one that was waited for');

  const count = numbering();
  assert.deepEqual([count(), count(), count()], [1, 2, 3]);
  assert.equal(numbering()(), 1, 'a count starts again with each');
  assert.equal(numbering(5)(), 5);
}

/**
 * Every way a call to the editor ends says what happened: a call that could not be sent, one the
 * socket's error ended, one the socket's close ended, a stop, and each reply the editor gives.
 */
export async function testEveryEndOfAnEditorCallIsSaid(): Promise<void> {
  const oversized = bridgeWithAnEditor();
  const tooBig = await endedWith(
    oversized.bridge.invokeTool('scene_tree', { text: 'x'.repeat(EDITOR_REQUEST_BYTES) }),
  );
  assert.match(errorMessage(tooBig), /^The request is \d+ bytes, .* so it was not sent\.$/);
  assert.deepEqual(invocationsOn(oversized.socket), [], 'nothing was sent');
  assert.equal(oversized.bridge.getStatus().pendingRequests, 0, 'and no wait is left behind');

  const faulted = bridgeWithAnEditor();
  const hit = endedWith(faulted.bridge.invokeTool('scene_tree', {}));
  faulted.socket.readyState = 2;
  faulted.socket.emit('error', new Error('read ECONNRESET'));
  assert.equal(errorMessage(await hit), 'Godot disconnected during request: read ECONNRESET');
  assert.equal(faulted.bridge.isConnected(), false);
  assert.equal(faulted.bridge.getStatus().pendingRequests, 0);

  const closed = bridgeWithAnEditor();
  const counted = endedWith(closed.bridge.invokeTool('scene_tree', {}));
  const uncounted = endedWith(closed.bridge.invokeTool('scene_info', {}, { counted: false }));
  const inFlight = closed.bridge.requestsInFlight();
  assert.deepEqual(
    inFlight.map((call) => call.tool),
    ['scene_tree'],
    'only the counted call is in flight',
  );
  assert.equal(typeof inFlight[0]?.startedAt, 'number');
  closed.socket.emit('close', 1006, Buffer.from(''));
  assert.equal(errorMessage(await counted), 'Godot disconnected during request');
  assert.equal(errorMessage(await uncounted), 'Godot disconnected during request');

  const stopped = bridgeWithAnEditor();
  const held = endedWith(stopped.bridge.invokeTool('scene_tree', {}));
  await stopped.bridge.stop();
  assert.equal(errorMessage(await held), 'GodotBridge stopped');

  const early = createBridge(0, 1000, '127.0.0.1');
  const quietSocket = new FakeSocket('early');
  connectFake(early, quietSocket);
  assert.equal(errorMessage(await endedWith(early.invokeTool('scene_tree', {}))), 'Godot is not connected');
  assert.deepEqual(invocationsOn(quietSocket), [], 'a call before the greeting sends nothing');

  const replies = bridgeWithAnEditor();
  const busy = replies.bridge.invokeTool('scene_tree', {});
  answersCall(replies.socket, 0, { success: false, busy: true, busyWith: 'scanning its files' });
  assert.equal(
    await cameTrue(() => invocationsOn(replies.socket).length === 2),
    true,
    'a busy editor is asked again',
  );
  answersCall(replies.socket, 1, { success: true, result: { second: true } });
  assert.deepEqual(await busy, { second: true }, 'and the second reply is the answer');

  const quitting = endedWith(replies.bridge.invokeTool('scene_tree', {}));
  answersCall(replies.socket, 2, { success: false, closing: true });
  const closing = await quitting;
  assert.ok(closing instanceof EditorClosing, String(closing));
  assert.equal(errorMessage(closing), 'The editor is quitting, so scene_tree was not run.');

  const refusedByTheEditor = endedWith(replies.bridge.invokeTool('scene_tree', {}));
  answersCall(replies.socket, 3, { success: false, error: 'no such node' });
  assert.equal(errorMessage(await refusedByTheEditor), 'no such node');

  const failedWithNoWord = endedWith(replies.bridge.invokeTool('scene_tree', {}));
  answersCall(replies.socket, 4, { success: false });
  assert.equal(errorMessage(await failedWithNoWord), 'Tool scene_tree failed');
}

/** What a peer of the two framed clients was asked, and on which of its connections. */
interface HeardByAPeer {
  readonly message: Record<string, unknown>;
  readonly socket: Socket;
  readonly connection: number;
}

interface RecordingPeer {
  readonly sockets: Socket[];
  readonly heard: HeardByAPeer[];
  readonly onMessage: FramedPeerHandler;
  readonly onConnect: (socket: Socket) => void;
}

/** A framed peer that keeps what it heard and which connection each came in on, and answers as [param behave] says. */
function recordingPeer(
  behave: (heard: HeardByAPeer) => void,
  holdsOpen: (connection: number) => boolean = () => false,
): RecordingPeer {
  const sockets: Socket[] = [];
  const heard: HeardByAPeer[] = [];
  return {
    sockets,
    heard,
    onConnect: (socket) => {
      sockets.push(socket);
      // A socket nobody reads from never sees its peer's end, so it stays open from this side.
      if (holdsOpen(sockets.length - 1)) {
        socket.pause();
      }
    },
    onMessage: (message, socket) => {
      const one = { message, socket, connection: sockets.indexOf(socket) };
      heard.push(one);
      behave(one);
    },
  };
}

/** The last request the peer was asked under [param name]. */
function askedOf(peer: RecordingPeer, name: string): HeardByAPeer {
  const found = peer.heard.findLast((one) => (one.message['method'] ?? one.message['command']) === name);
  assert.ok(found !== undefined, `the peer was asked ${name}`);
  return found;
}

/** What a client of either protocol answers to [param name], reached through the call both build their requests with. */
function askedBy(client: GodotLSPClient | GodotDAPClient, name: string, waitMs: number): Promise<unknown> {
  const send: unknown = Reflect.get(client, 'sendRequest');
  assert.ok(typeof send === 'function', 'both clients build a request in sendRequest');
  const pending: unknown = Reflect.apply(send, client, [name, {}, waitMs]);
  assert.ok(pending instanceof Promise, 'sendRequest answers with a promise');
  return pending;
}

/** Runs [param work] with what the process says on stderr kept in the lines it is handed. */
async function heardOnStderr<T>(work: (lines: string[]) => Promise<T>): Promise<T> {
  const lines: string[] = [];
  const error = console.error;
  console.error = (...said: unknown[]): void => {
    lines.push(said.map(String).join(' '));
  };
  try {
    return await work(lines);
  } finally {
    console.error = error;
  }
}

/** The socket [param client] holds, with its writes failing as a broken pipe does until the returned call mends it. */
function breakTheWrites(client: GodotLSPClient | GodotDAPClient): () => void {
  const socket: unknown = Reflect.get(client, 'socket');
  assert.ok(socket instanceof Socket, 'the client holds a socket');
  Reflect.set(socket, 'write', (_chunk: unknown, done?: (error?: Error | null) => void): boolean => {
    done?.(new Error('EPIPE'));
    return true;
  });
  return () => {
    Reflect.deleteProperty(socket, 'write');
  };
}

/** A language server stand-in that answers each request by the name it comes under. */
function languageServerPeer(
  publishing: { onOpen: 'publish' | 'close' | 'late' | 'never' },
  holdsOpen?: (connection: number) => boolean,
): RecordingPeer {
  return recordingPeer((one) => {
    const { message, socket } = one;
    const say = (body: Record<string, unknown>): void => {
      socket.write(frameJsonRpc({ jsonrpc: '2.0', id: message['id'], ...body }));
    };
    const answerOk = (): void => {
      say({ result: { capabilities: {}, answered: 'ok', answeredOn: one.connection + 1 } });
    };
    const publish = (): void => {
      const uri = get(message['params'], 'textDocument', 'uri');
      socket.write(
        frameJsonRpc({
          jsonrpc: '2.0',
          method: 'textDocument/publishDiagnostics',
          params: { uri, diagnostics: [{ message: 'seen', severity: 1 }] },
        }),
      );
    };
    const opened = new Map<string, () => void>([
      ['publish', publish],
      ['close', () => socket.destroy()],
      ['late', () => void setTimeout(publish, 1400)],
    ]);
    const behaviours = new Map<string, () => void>([
      ['ok', answerOk],
      ['initialize', answerOk],
      [
        'notFound',
        () => {
          say({ error: { code: -32601, message: 'Method not found' } });
        },
      ],
      [
        'bare',
        () => {
          say({ error: {} });
        },
      ],
      ['oversize', () => socket.write(Buffer.from('Content-Length: 999999999\r\n\r\n', 'ascii'))],
      ['reset', () => socket.resetAndDestroy()],
      ['close', () => socket.destroy()],
      ['textDocument/didOpen', () => opened.get(publishing.onOpen)?.()],
    ]);
    behaviours.get(String(message['method']))?.();
  }, holdsOpen);
}

/**
 * Every way a language server request ends says what happened, whether the client's own call, the
 * peer, a late answer or the close of the connection it went out on.
 */
export async function testEveryEndOfALanguageServerRequestIsSaid(): Promise<void> {
  await heardOnStderr(async (stderr) => {
    const publishing = { onOpen: 'publish' as 'publish' | 'close' | 'late' };
    let holding = false;
    const peer = languageServerPeer(publishing, () => holding);
    await withFramedPeer(
      peer.onMessage,
      async (port) => {
        const idle = new GodotLSPClient(port, '127.0.0.1');
        Reflect.set(idle, 'ensureConnected', () => Promise.resolve());
        await assert.rejects(askedBy(idle, 'ok', 1000), /Not connected to Godot LSP/);
        assert.equal(peer.sockets.length, 0, 'a request before any connection dials nothing');

        const client = new GodotLSPClient(port, '127.0.0.1');
        assert.deepEqual(get(await askedBy(client, 'ok', 5000), 'answered'), 'ok');
        await assert.rejects(
          askedBy(client, 'notFound', 5000),
          /^Error: LSP error \(-32601\): Method not found$/,
        );
        await assert.rejects(
          askedBy(client, 'bare', 5000),
          /^Error: LSP error \(unknown\): Unknown LSP error$/,
        );

        await assert.rejects(
          askedBy(client, 'hold', 200),
          (error: unknown) => error instanceof LSPTimeout && error.method === 'hold' && error.seconds === 0.2,
        );
        const gone = askedOf(peer, 'hold');
        gone.socket.write(frameJsonRpc({ jsonrpc: '2.0', id: gone.message['id'], result: 1 }));
        const goneLine = `Discarding an answer to request ${String(gone.message['id'])}, which nothing waits for`;
        assert.equal(
          await cameTrue(() => stderr.some((line) => line.includes(goneLine))),
          true,
          'a late answer is said once',
        );
        assert.equal(
          get(await askedBy(client, 'ok', 5000), 'answered'),
          'ok',
          'the next request is answered',
        );

        let settled = false;
        const waiting = askedBy(client, 'wait', 10_000).finally(() => {
          settled = true;
        });
        assert.equal(
          await cameTrue(() => peer.heard.some((one) => one.message['method'] === 'wait')),
          true,
          'the peer hears the request',
        );
        const held = askedOf(peer, 'wait');
        held.socket.write(frameJsonRpc({ jsonrpc: '2.0', id: 9999, result: 1 }));
        assert.equal(
          await cameTrue(() => stderr.some((line) => line.includes('request 9999,'))),
          true,
          'a stray answer is said',
        );
        assert.equal(settled, false, 'and settles nothing');
        const before = stderr.length;
        held.socket.write(
          frameJsonRpc({ jsonrpc: '2.0', id: held.message['id'], method: 'workspace/applyEdit', params: {} }),
        );
        await delay(100);
        assert.equal(settled, false, "the server's own request carrying this id settles nothing");
        assert.equal(stderr.length, before, 'and is not said');
        held.socket.write(
          frameJsonRpc({
            jsonrpc: '2.0',
            method: 'textDocument/publishDiagnostics',
            params: { uri: 'file:///nobody-asked.gd', diagnostics: [] },
          }),
        );
        await delay(100);
        assert.equal(settled, false, 'a list nobody asked for settles nothing');
        assert.equal(stderr.length, before, 'and is not said');
        held.socket.write(frameJsonRpc({ jsonrpc: '2.0', id: held.message['id'], result: { own: true } }));
        assert.deepEqual(await waiting, { own: true }, 'its own answer settles it');

        const mend = breakTheWrites(client);
        await assert.rejects(askedBy(client, 'ok', 5000), /^Error: Failed to send LSP request ok: EPIPE$/);
        mend();
        const connectionsBefore = peer.sockets.length;
        assert.equal(get(await askedBy(client, 'ok', 5000), 'answered'), 'ok');
        assert.equal(peer.sockets.length, connectionsBefore, 'on the same connection');

        const closedOn = await endedWith(askedBy(client, 'close', 5000));
        assert.equal(errorMessage(closedOn), 'Godot LSP socket closed');
        assert.match(normalizeLSPError(closedOn, port), /^Godot LSP is unavailable on port/);
        await assert.rejects(askedBy(client, 'reset', 5000), /^Error: Godot LSP connection error: /);

        const script = join(tmpdir(), 'gdharness-lsp-ends', 'ends.gd');
        const remembered: unknown = Reflect.get(client, 'documentVersions');
        assert.ok(remembered instanceof Map, 'the client remembers its open documents in a map');
        const versions: Map<unknown, unknown> = remembered;
        versions.set(pathToFileURL(resolve(script)).href, 1);
        await assert.rejects(
          askedBy(client, 'oversize', 5000),
          /^Error: Godot LSP stream exceeded the 33554432 byte ceiling.* The connection was dropped\.$/,
        );
        assert.equal(versions.size, 0, 'a dropped connection leaves no document remembered as open');
        assert.equal((await client.getDiagnostics(script, 'extends Node\n')).length, 1);
        assert.equal(
          askedOf(peer, 'textDocument/didOpen').message['method'],
          'textDocument/didOpen',
          'the first ask on a new connection opens the document',
        );

        publishing.onOpen = 'close';
        await assert.rejects(
          client.getDiagnostics(script, 'extends Node\n'),
          /^Error: Godot LSP socket closed$/,
        );
        publishing.onOpen = 'publish';

        const heldCount = (name: string): number =>
          peer.heard.filter((one) => one.message['method'] === name).length;
        await client.connect();
        const disconnectedWith = endedWith(askedBy(client, 'hold', 5000));
        await cameTrue(() => heldCount('hold') === 2);
        await client.disconnect();
        assert.equal(errorMessage(await disconnectedWith), 'Godot LSP socket closed');

        // A peer that never reads its side sees no end, so the socket is destroyed after a second.
        holding = true;
        const dialled = peer.sockets.length;
        const kept = endedWith(askedBy(client, 'hold-open', 5000));
        await cameTrue(() => peer.sockets.length > dialled);
        await delay(100);
        await client.disconnect();
        assert.equal(errorMessage(await kept), 'Disconnected from Godot LSP');
        holding = false;
      },
      peer.onConnect,
    );
  });
}

/** A debug adapter stand-in that answers each request by the command it comes under. */
function debugAdapterPeer(): RecordingPeer {
  return recordingPeer((one) => {
    const { message, socket } = one;
    const respond = (success: boolean, fields: Record<string, unknown>): void => {
      socket.write(
        frameJsonRpc({ seq: 1, type: 'response', request_seq: message['seq'], success, ...fields }),
      );
    };
    const command = String(message['command']);
    const behaviours = new Map<string, () => void>([
      [
        'body',
        () => {
          respond(true, { command, body: { answered: 'body' } });
        },
      ],
      [
        'bare',
        () => {
          respond(true, { command });
        },
      ],
      [
        'refused',
        () => {
          respond(false, { command, message: 'no such thing' });
        },
      ],
      [
        'unsaid',
        () => {
          respond(false, { command });
        },
      ],
      [
        'unnamed',
        () => {
          respond(false, {});
        },
      ],
      ['oversize', () => socket.write(Buffer.from('Content-Length: 999999999\r\n\r\n', 'ascii'))],
      ['reset', () => socket.resetAndDestroy()],
      ['close', () => socket.destroy()],
      ['hold-open', () => socket.pause()],
    ]);
    behaviours.get(command)?.();
  });
}

/** Every way a debug adapter request ends says what happened. */
export async function testEveryEndOfADebugAdapterRequestIsSaid(): Promise<void> {
  await heardOnStderr(async (stderr) => {
    const peer = debugAdapterPeer();
    await withFramedPeer(
      peer.onMessage,
      async (port) => {
        const idle = new GodotDAPClient(port, '127.0.0.1');
        Reflect.set(idle, 'ensureConnected', () => Promise.resolve());
        await assert.rejects(askedBy(idle, 'body', 1000), /^Error: DAP socket is not available$/);
        assert.equal(peer.sockets.length, 0, 'a request before any connection dials nothing');

        const client = new GodotDAPClient(port, '127.0.0.1');
        assert.deepEqual(await askedBy(client, 'body', 5000), { answered: 'body' });
        assert.deepEqual(await askedBy(client, 'bare', 5000), {}, 'a success with no body is an empty one');
        await assert.rejects(askedBy(client, 'refused', 5000), /^Error: no such thing$/);
        await assert.rejects(askedBy(client, 'unsaid', 5000), /^Error: DAP request failed: unsaid$/);
        await assert.rejects(
          askedBy(client, 'unnamed', 5000),
          /^Error: DAP request failed: unknown command$/,
        );

        await assert.rejects(askedBy(client, 'hold', 60), /^Error: DAP request timed out: hold$/);
        const gone = askedOf(peer, 'hold');
        const respondTo = (seq: unknown): void => {
          gone.socket.write(
            frameJsonRpc({ seq: 1, type: 'response', request_seq: seq, command: 'hold', success: true }),
          );
        };
        respondTo(gone.message['seq']);
        respondTo(9999);
        const said = (id: unknown): boolean =>
          stderr.some((line) =>
            line.includes(`Discarding an answer to request ${String(id)}, which nothing waits for`),
          );
        assert.equal(
          await cameTrue(() => said(gone.message['seq']) && said(9999)),
          true,
          'each is said once',
        );
        assert.deepEqual(
          await askedBy(client, 'body', 5000),
          { answered: 'body' },
          'the next request is answered',
        );

        const mend = breakTheWrites(client);
        await assert.rejects(
          askedBy(client, 'body', 5000),
          /^Error: Failed to send DAP request 'body': EPIPE$/,
        );
        mend();
        assert.deepEqual(await askedBy(client, 'body', 5000), { answered: 'body' });
        assert.equal(peer.sockets.length, 1, 'on the same connection');

        await assert.rejects(askedBy(client, 'close', 5000), /^Error: DAP connection closed$/);
        await assert.rejects(askedBy(client, 'reset', 5000), /^Error: DAP connection error: /);
        await assert.rejects(
          askedBy(client, 'oversize', 5000),
          /^Error: Godot DAP stream exceeded the 33554432 byte ceiling.* The connection was dropped\.$/,
        );

        const abandoned = endedWith(askedBy(client, 'hold', 5000));
        await cameTrue(() => peer.heard.filter((one) => one.message['command'] === 'hold').length === 2);
        await client.abandon();
        assert.equal(errorMessage(await abandoned), 'DAP connection closed');

        const heldOpen = endedWith(askedBy(client, 'hold-open', 5000));
        await cameTrue(() => peer.heard.some((one) => one.message['command'] === 'hold-open'));
        await client.abandon();
        assert.equal(errorMessage(await heldOpen), 'DAP connection closed');
      },
      peer.onConnect,
    );
  });
}

/**
 * A request is ended by the connection it went out on and by no other. A connection let go of
 * closes after the next has been dialled, and a late close ended the request waiting on its successor.
 */
export async function testARequestBelongsToTheConnectionItWentOutOn(): Promise<void> {
  const script = join(tmpdir(), 'gdharness-lsp-belongs', 'belongs.gd');
  const afterTheFirstClose = new Map<Socket, ReturnType<typeof setTimeout>>();
  const later = languageServerPeer({ onOpen: 'publish' });
  await withFramedPeer(
    (message, socket) => {
      if (message['method'] === 'initialize' && later.sockets.indexOf(socket) > 0) {
        afterTheFirstClose.set(
          socket,
          setTimeout(() => {
            socket.write(
              frameJsonRpc({
                jsonrpc: '2.0',
                id: message['id'],
                result: { capabilities: {}, answeredOn: 2 },
              }),
            );
          }, 400),
        );
        return;
      }
      later.onMessage(message, socket);
    },
    async (port) => {
      const client = new GodotLSPClient(port, '127.0.0.1');
      await client.connect();
      const closing = client.disconnect();
      const result = await client.initialize(tmpdir());
      assert.equal(get(result, 'answeredOn'), 2, 'the second connection answers its own request');
      await closing;
      assert.equal((await client.getDiagnostics(script, 'extends Node\n')).length, 1);
      assert.equal(
        askedOf(later, 'textDocument/didOpen').connection,
        1,
        'and the next ask goes out on it too',
      );
      await client.disconnect();
    },
    later.onConnect,
  );

  const publishing = { onOpen: 'late' as const };
  const slow = languageServerPeer(publishing, (connection) => connection === 0);
  await withFramedPeer(
    slow.onMessage,
    async (port) => {
      const client = new GodotLSPClient(port, '127.0.0.1');
      await client.connect();
      const closing = client.disconnect();
      const published = await client.getDiagnostics(script, 'extends Node\n');
      assert.equal(
        published.length,
        1,
        'a diagnostics ask on the second connection outlives the first one closing',
      );
      await closing;
      await client.disconnect();
    },
    slow.onConnect,
  );

  let connections = 0;
  const adapter = recordingPeer((one) => {
    const { message, socket } = one;
    if (one.connection === 0) {
      socket.write(Buffer.from('Content-Length: 999999999\r\n\r\n', 'ascii'));
      return;
    }
    socket.write(
      frameJsonRpc({
        seq: 1,
        type: 'response',
        request_seq: message['seq'],
        command: message['command'],
        success: true,
        body: { answeredOn: one.connection + 1 },
      }),
    );
  });
  await withFramedPeer(
    adapter.onMessage,
    async (port) => {
      const client = new GodotDAPClient(port, '127.0.0.1');
      await assert.rejects(client.initialize(), /exceeded the 33554432 byte ceiling/);
      const second = await client.initialize();
      assert.equal(
        get(second, 'answeredOn'),
        2,
        'a call straight after the dropped stream is answered on a new connection',
      );
      await delay(300);
      assert.equal(client.isConnected(), true, 'the first connection closing late leaves the second held');
      connections = adapter.sockets.length;
      await client.abandon();
    },
    adapter.onConnect,
  );
  assert.equal(connections, 2, 'the third call used the second connection');
  for (const timer of afterTheFirstClose.values()) {
    clearTimeout(timer);
  }
}

/** Two asks at once on a closed debug adapter client dial one socket, and both are answered on it. */
export async function testTwoDebugAdapterAsksAtOnceShareOneConnection(): Promise<void> {
  const peer = debugAdapterPeer();
  await withFramedPeer(
    peer.onMessage,
    async (port) => {
      const client = new GodotDAPClient(port, '127.0.0.1');
      const answers = await Promise.all([askedBy(client, 'body', 5000), askedBy(client, 'body', 5000)]);
      assert.deepEqual(answers, [{ answered: 'body' }, { answered: 'body' }], 'both are answered');
      await delay(50);
      assert.equal(peer.sockets.length, 1, 'on one connection');
      await client.abandon();
    },
    peer.onConnect,
  );
}

/** Drops [param editor] and waits until [param server] reports no editor connected. */
async function untilTheEditorIsGone(server: ServerProcess, editor: WebSocket): Promise<void> {
  editor.terminate();
  for (let waited = 0; waited < 10_000; waited += 100) {
    const status = parseTextContent(
      await server.request('tools/call', { name: 'editor_status', arguments: {} }),
    );
    if (get(status, 'editor', 'connected') === false) {
      return;
    }
    await delay(100);
  }
  throw new Error('the server still shows the editor connected');
}

/** A call whose connection dropped says the connection was lost, since the editor answered nothing. */
export async function testALostConnectionIsNotSaidToBeTheEditorsAnswer(): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-lost-connection-'));
  const bridgePort = await reservePort();
  const server = new ServerProcess({
    env: { GDHARNESS_BRIDGE_PORT: String(bridgePort), GDHARNESS_PROJECT: project },
  });
  let editor: WebSocket | null = null;
  try {
    writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
    await server.initialize('regression-test');
    const asked = (): Promise<JsonRpcMessage> =>
      server.request(
        'tools/call',
        {
          name: 'resource_edit',
          arguments: { projectPath: project, resourcePath: 'res://ui.tres', op: 'modify', properties: {} },
        },
        30_000,
      );

    // editor_status asks the editor too, so it is the greeting that must be answered.
    let dropping = false;
    editor = await greetAsAStandInEditor(server, bridgePort, project, (socket, id) => {
      if (dropping) {
        socket.terminate();
      } else {
        socket.send(JSON.stringify({ type: 'tool_result', id, success: true, result: { ok: true } }));
      }
    });
    dropping = true;
    const lost = textOf(await asked()) ?? '';
    assert.match(
      lost,
      /^The connection to the editor was lost during resource_edit modify: Godot disconnected/,
      lost,
    );
    assert.doesNotMatch(lost, /answered/, 'a dropped connection is not an answer');

    await untilTheEditorIsGone(server, editor);
    editor = await greetAsAStandInEditor(server, bridgePort, project, (socket, id) => {
      socket.send(JSON.stringify({ type: 'tool_result', id, success: false, error: 'no such node' }));
    });
    assert.match(
      textOf(await asked()) ?? '',
      /^The editor answered resource_edit modify with an error: no such node/,
      'an error the editor sent is its answer',
    );
  } finally {
    editor?.terminate();
    await server.stop();
    rmSync(project, { recursive: true, force: true });
  }
}

/** Two calls at once over a move of the language server port end with one live client, and neither fails. */
export async function testTwoCallsOverAPortMoveEndWithOneLiveClient(): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-port-move-'));
  const before = languageServerPeer({ onOpen: 'publish' });
  const after = languageServerPeer({ onOpen: 'publish' });
  const editors: WebSocket[] = [];
  try {
    writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
    writeFileSync(join(project, 'probe.gd'), 'class_name Probe\nextends Node\n');
    await withFramedPeer(
      before.onMessage,
      async (beforePort) => {
        await withFramedPeer(
          after.onMessage,
          async (afterPort) => {
            const bridgePort = await reservePort();
            const server = new ServerProcess({
              env: {
                GDHARNESS_BRIDGE_PORT: String(bridgePort),
                GODOT_PATH: join(tmpdir(), 'gdharness-no-such-godot'),
              },
            });
            try {
              await server.initialize('regression-test');
              const diagnosed = async (): Promise<unknown> =>
                parseTextContent(
                  await server.request(
                    'tools/call',
                    {
                      name: 'script_diagnostics',
                      arguments: { projectPath: project, scriptPath: 'probe.gd' },
                    },
                    30_000,
                  ),
                );
              const first = await greetAsAStandInEditor(server, bridgePort, project, undefined, {
                lsp_port: beforePort,
              });
              editors.push(first);
              assert.equal(get(await diagnosed(), 'errors'), 1, 'the first port answers');
              assert.equal(before.sockets.length, 1);
              await untilTheEditorIsGone(server, first);
              editors.push(
                await greetAsAStandInEditor(server, bridgePort, project, undefined, { lsp_port: afterPort }),
              );
              const answers = await Promise.all([diagnosed(), diagnosed()]);
              assert.deepEqual(
                answers.map((answer) => get(answer, 'errors')),
                [1, 1],
                `both calls are answered on the moved port: ${JSON.stringify(answers)}`,
              );
              assert.equal(after.sockets.length, 1, 'over one connection to the moved port');
            } finally {
              await server.stop();
            }
          },
          after.onConnect,
        );
      },
      before.onConnect,
    );
  } finally {
    for (const editor of editors) {
      editor.terminate();
    }
    rmSync(project, { recursive: true, force: true });
  }
}

/** What a language server does once the client ends its connection. */
type LanguageServerEnd = 'closes' | 'answers' | 'stays silent';

/** The scripts a language server stand-in was told of on one connection, and the requests it was asked. */
interface HeardByALanguageServer {
  readonly openedUris: unknown[];
  readonly asked: unknown[];
}

/** Answers initialize at once, and keeps every other request and each script opened for the end. */
function hearAsALanguageServer(message: unknown, socket: Socket, heard: HeardByALanguageServer): void {
  if (!isRecord(message)) {
    return;
  }
  if (message['method'] === 'initialize') {
    socket.write(frameJsonRpc({ jsonrpc: '2.0', id: message['id'], result: { capabilities: {} } }));
  } else if (message['method'] === 'textDocument/didOpen') {
    heard.openedUris.push(get(message['params'], 'textDocument', 'uri'));
  } else if (typeof message['id'] === 'number') {
    heard.asked.push(message['id']);
  }
}

/** Ends a language server stand-in's connection as [param atItsEnd] says, once the client has ended it. */
function endAsALanguageServer(
  atItsEnd: LanguageServerEnd,
  socket: Socket,
  heard: HeardByALanguageServer,
): void {
  if (atItsEnd === 'stays silent') {
    return;
  }
  if (atItsEnd === 'answers') {
    const seen = { message: 'seen', severity: 1 };
    for (const uri of heard.openedUris) {
      socket.write(
        frameJsonRpc({
          jsonrpc: '2.0',
          method: 'textDocument/publishDiagnostics',
          params: { uri, diagnostics: [seen, seen] },
        }),
      );
    }
    for (const id of heard.asked) {
      socket.write(frameJsonRpc({ jsonrpc: '2.0', id, result: { answered: 'as it closed' } }));
    }
  }
  socket.end();
}

/**
 * Runs [param work] with a language server that answers initialize and nothing else until the
 * client ends the connection. It then closes its half, or first publishes two errors for each
 * script opened and answers each request heard, or stays open and silent. Godot answers what it
 * read before it notices that the peer has gone, so a busy one answers as it closes.
 */
async function withALanguageServerThatEnds<T>(
  atItsEnd: LanguageServerEnd,
  work: (port: number, heardAnOpen: () => boolean) => Promise<T>,
): Promise<T> {
  const heard: HeardByALanguageServer[] = [];
  const sockets: Socket[] = [];
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    sockets.push(socket);
    const onThis: HeardByALanguageServer = { openedUris: [], asked: [] };
    heard.push(onThis);
    let buffer: Buffer = Buffer.alloc(0);
    socket.on('error', () => {});
    socket.on('data', (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      for (let taken = takeByteFrame(buffer); taken !== null; taken = takeByteFrame(buffer)) {
        buffer = taken.rest;
        hearAsALanguageServer(JSON.parse(taken.body), socket, onThis);
      }
    });
    socket.on('end', () => {
      endAsALanguageServer(atItsEnd, socket, onThis);
    });
  });
  await listenOnAReservedPort(server);
  try {
    return await work(portOf(server), () => heard.some((one) => one.openedUris.length > 0));
  } finally {
    for (const socket of sockets) {
      socket.destroy();
    }
    await new Promise<void>((closed) =>
      server.close(() => {
        closed();
      }),
    );
  }
}

/**
 * What a probe run that failed printed and how it ended, for a failure message. A run killed at its
 * timeout says so only in `killed` and `signal`, and its stdout is not in the error's message.
 */
function probeRunFailure(error: unknown, bareStartMs: number): string {
  const run = isRecord(error) ? error : {};
  const fields = ['code', 'signal', 'killed'].map((name) => `${name} ${String(run[name])}`);
  const steps = (typeof run['stderr'] === 'string' ? run['stderr'] : '')
    .split('\n')
    .filter((line) => /^\d+ ms (started|loaded|connected|disconnected)$/.test(line.trim()));
  const last = steps.at(-1) ?? 'none, not even started';
  // A bare start that took most of the probe's limit is the runner's, not the client's.
  const slow = bareStartMs >= 15_000 ? ' Node itself started slowly on this runner.' : '';
  return [
    fields.join(', '),
    `last step reached: ${last}`,
    `bare Node start (node -e 0): ${bareStartMs} ms.${slow}`,
    `stdout: ${JSON.stringify(run['stdout'])}`,
    `stderr: ${JSON.stringify(run['stderr'])}`,
  ].join('\n');
}

/**
 * A connection to a language server that nobody answers is given up after three seconds, not left
 * to the operating system's own wait of 21 seconds on Windows or about two minutes on Linux. The
 * address is one reserved for documentation, which nothing on a network answers. A network that
 * refuses it at once ends sooner, which is also not a wait on the system.
 */
export async function testALanguageServerConnectNobodyAnswersIsGivenUp(): Promise<void> {
  const client = new GodotLSPClient(6005, '192.0.2.1');
  const started = Date.now();
  const said = await client.connect().then(
    () => 'connected',
    (error: unknown) => errorMessage(error),
  );
  const took = Date.now() - started;
  await client.disconnect();
  assert.ok(took < 5000, `given up in ${took} ms: ${said}`);
  if (took >= 2900) {
    assert.match(said, /: nothing answered the connection in 3s$/);
  }
}

/**
 * A language server request the client lets go of ends as its server does: on the close, on the
 * answer the server sent as it closed, or as let go once the client stops waiting for the close.
 * Node, which runs the published server, reads each the same as Bun.
 */
export async function testALanguageServerRequestLetGoEndsAsItsServerDoes(): Promise<void> {
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-lsp-let-go-'));
  try {
    const probe = join(scratch, 'let-go.mjs');
    // Each step it reaches goes to stderr with the time since the probe started, so a run that
    // stalls shows the step it stalled after.
    const reached = (step: string): string =>
      `process.stderr.write(\`\${Math.round(performance.now())} ms ${step}\\n\`);`;
    writeFileSync(
      probe,
      [
        reached('started'),
        // Loaded after the first step, so a stall before it is the runtime's start and a stall
        // between the two is the client's import.
        `const { GodotLSPClient } = await import(${JSON.stringify(pathToFileURL(resolve('build', 'lsp_client.js')).href)});`,
        reached('loaded'),
        `const client = new GodotLSPClient(Number(process.argv[2]), '127.0.0.1');`,
        'await client.connect();',
        reached('connected'),
        `const asked = client.sendRequest('ask', {}, 5000).then(`,
        `  (answer) => 'answered: ' + JSON.stringify(answer),`,
        `  (error) => 'ended: ' + error.message,`,
        ');',
        // Once the request is written, so the server reads it before the end.
        'await new Promise((written) => setTimeout(written, 50));',
        'await client.disconnect();',
        reached('disconnected'),
        'console.log(await asked);',
        // A probe that printed and still runs says so, and under Node what holds it open. Bun
        // lists nothing there. The timer itself holds nothing.
        'setTimeout(() => {',
        `  process.stderr.write(Math.round(performance.now()) + ' ms still running, held by ' + JSON.stringify(process.getActiveResourcesInfo()) + '\\n');`,
        '}, 2000).unref();',
      ].join('\n'),
    );
    const bareStarted = Date.now();
    await runHidden('node', ['-e', '0'], { timeout: 30_000 });
    const bareStartMs = Date.now() - bareStarted;
    const ends: [LanguageServerEnd, string][] = [
      ['closes', 'ended: Godot LSP socket closed'],
      ['answers', 'answered: {"answered":"as it closed"}'],
      ['stays silent', 'ended: Disconnected from Godot LSP'],
    ];
    for (const [end, expected] of ends) {
      for (const [runtime, program] of [
        ['Bun', process.execPath],
        ['Node', 'node'],
      ] as const) {
        await withALanguageServerThatEnds(end, async (port) => {
          const run = `${runtime}, with a server that ${end} on port ${port}`;
          const { stdout, stderr } = await runHidden(program, [probe, String(port)], {
            timeout: 30_000,
          }).catch((error: unknown) =>
            assert.fail(`${run}, the probe failed:\n${probeRunFailure(error, bareStartMs)}`),
          );
          assert.equal(stdout.trim(), expected, `${run}. The probe's stderr:\n${stderr}`);
        });
      }
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/**
 * What a script_diagnostics call waiting on an editor's language server says once the editor
 * leaves the bridge and the server lets go of that language server, which then [param atItsEnd].
 * With [param moves], another editor serves its language server on a new port, and a second
 * script_diagnostics both lets go and is answered there as [param again]. Without, script_info on
 * a missing script lets go. It dials no default port, where another editor on this machine may listen.
 */
async function aCallInFlightWhenItsEditorGoes(
  atItsEnd: LanguageServerEnd,
  moves: boolean,
): Promise<{ readonly said: string; readonly port: number; readonly again: string }> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-editor-goes-in-flight-'));
  const after = languageServerPeer({ onOpen: 'publish' });
  const editors: WebSocket[] = [];
  try {
    writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
    writeFileSync(join(project, 'probe.gd'), 'class_name Probe\nextends Node\n');
    return await withALanguageServerThatEnds(
      atItsEnd,
      async (beforePort, heardAnOpen) =>
        await withFramedPeer(
          after.onMessage,
          async (afterPort) => {
            const bridgePort = await reservePort();
            const server = new ServerProcess({
              env: {
                GDHARNESS_BRIDGE_PORT: String(bridgePort),
                GODOT_PATH: join(tmpdir(), 'gdharness-no-such-godot'),
              },
            });
            try {
              await server.initialize('regression-test');
              const diagnosed = (): Promise<JsonRpcMessage> =>
                server.request(
                  'tools/call',
                  { name: 'script_diagnostics', arguments: { projectPath: project, scriptPath: 'probe.gd' } },
                  30_000,
                );
              const first = await greetAsAStandInEditor(server, bridgePort, project, undefined, {
                lsp_port: beforePort,
              });
              editors.push(first);
              const inFlight = diagnosed();
              assert.equal(await cameTrue(heardAnOpen, 10_000), true, "the call waits on the editor's port");
              await untilTheEditorIsGone(server, first);
              let again = '';
              if (moves) {
                editors.push(
                  await greetAsAStandInEditor(server, bridgePort, project, undefined, {
                    lsp_port: afterPort,
                  }),
                );
                again = textOf(await diagnosed()) ?? '';
              } else {
                const moving =
                  textOf(
                    await server.request(
                      'tools/call',
                      {
                        name: 'script_info',
                        arguments: { op: 'symbols', projectPath: project, scriptPath: 'absent.gd' },
                      },
                      30_000,
                    ),
                  ) ?? '';
                assert.match(moving, /^Script file does not exist: res:\/\/absent\.gd/u, moving);
              }
              return { said: textOf(await inFlight) ?? '', port: beforePort, again };
            } finally {
              await server.stop();
            }
          },
          after.onConnect,
        ),
    );
  } finally {
    for (const editor of editors) {
      editor.terminate();
    }
    rmSync(project, { recursive: true, force: true });
  }
}

/** The answer a call waiting on a language server gets for each way that server ends, given its port. */
const CALLS_IN_FLIGHT_END: readonly [LanguageServerEnd, (port: number) => RegExp][] = [
  [
    'closes',
    (port) =>
      new RegExp(
        `^Diagnostics unavailable: Godot LSP is unavailable on port ${String(port)}\\. Start the Godot editor`,
        'u',
      ),
  ],
  ['answers', () => /^\{[\s\S]*"errors": 2,[\s\S]*"checkedBy": "language server"/u],
  ['stays silent', () => /^Diagnostics unavailable: Disconnected from Godot LSP(?! )/u],
];

/** A call waiting on the language server when the editor moves its port ends as the old server does, and calling again is answered on the moved port. */
export async function testACallInFlightOverAPortMoveEndsAsTheOldServerDoes(): Promise<void> {
  for (const [end, expected] of CALLS_IN_FLIGHT_END) {
    const { said, port, again } = await aCallInFlightWhenItsEditorGoes(end, true);
    assert.match(said, expected(port), `with an old server that ${end}: ${said}`);
    assert.match(again, /"errors": 1,/u, `calling again is answered on the moved port: ${again}`);
  }
}

/** A call waiting on the language server when its editor leaves the bridge ends as that server does. */
export async function testACallInFlightWhenTheEditorLeavesEndsAsItsServerDoes(): Promise<void> {
  for (const [end, expected] of CALLS_IN_FLIGHT_END) {
    const { said, port } = await aCallInFlightWhenItsEditorGoes(end, false);
    assert.match(said, expected(port), `with a server that ${end}: ${said}`);
  }
}

/** What a debug adapter peer writes to say [param event] with [param body]. */
function adapterEvent(event: string, body: Record<string, unknown>): Buffer {
  return frameJsonRpc({ seq: 1, type: 'event', event, body });
}

/** A debug adapter client abandoned while it dials holds nothing, and the next call connects anew. */
export async function testADebugAdapterDialAbandonedLeavesTheNextCallAnswered(): Promise<void> {
  const peer = debugAdapterPeer();
  await withFramedPeer(
    peer.onMessage,
    async (port) => {
      const client = new GodotDAPClient(port, '127.0.0.1');
      const dialled = client.connect().then(
        () => 'opened',
        (error: unknown) => errorMessage(error),
      );
      await client.abandon();
      const next = askedBy(client, 'body', 5000);
      assert.equal(await dialled, 'The DAP connection was let go before it opened');
      assert.ok(
        client.isConnected() || Reflect.get(client, 'dialling') !== null,
        'the ended dial settling leaves the dial the next call began',
      );
      const beside = askedBy(client, 'body', 5000);
      assert.deepEqual(
        await Promise.all([next, beside]),
        [{ answered: 'body' }, { answered: 'body' }],
        'the next calls are answered',
      );
      const answeredOn = new Set(
        peer.heard.filter((one) => one.message['command'] === 'body').map((one) => one.socket),
      );
      assert.equal(answeredOn.size, 1, 'on one connection');
      await client.abandon();
    },
    peer.onConnect,
  );
}

/** A stop the old debug adapter connection says while it closes is not kept, while its console lines are. */
export async function testAStopSaidWhileADebugAdapterConnectionClosesIsNotKept(): Promise<void> {
  const peer = debugAdapterPeer();
  await withFramedPeer(
    peer.onMessage,
    async (port) => {
      const client = new GodotDAPClient(port, '127.0.0.1');
      const heldOpen = endedWith(askedBy(client, 'hold-open', 5000));
      await cameTrue(() => peer.heard.some((one) => one.message['command'] === 'hold-open'));
      const abandoning = client.abandon();
      const old = askedOf(peer, 'hold-open').socket;
      old.write(adapterEvent('stopped', { reason: 'breakpoint', threadId: 1 }));
      old.write(adapterEvent('output', { output: 'said while closing\n' }));
      assert.equal(
        await cameTrue(() => client.getOutput().includes('said while closing')),
        true,
        'the console lines of the closing connection are kept',
      );
      await abandoning;
      assert.equal(errorMessage(await heldOpen), 'DAP connection closed');
      assert.equal(client.holdIsKnown(), false, 'a stop the closing connection said is not known');
      assert.equal(client.whereItStopped(), null);
    },
    peer.onConnect,
  );
}

/**
 * A breakpoint the editor says it removed while the old connection closes is let go of and
 * reported, so the next server does not put it back.
 */
export async function testABreakpointRemovedWhileADebugAdapterConnectionClosesIsLetGo(): Promise<void> {
  const peer = debugAdapterPeer();
  await withFramedPeer(
    peer.onMessage,
    async (port) => {
      const client = new GodotDAPClient(port, '127.0.0.1');
      const reported: string[] = [];
      client.setBreakpointsSink((held) => reported.push(JSON.stringify(held)));
      client.holdBreakpoints([{ scriptPath: 'res://player.gd', lines: [3] }]);
      assert.deepEqual(await askedBy(client, 'body', 5000), { answered: 'body' });
      const old = askedOf(peer, 'body').socket;
      const abandoning = client.abandon();
      // Written before the peer hears the end, so the client reads it during its close wait.
      old.write(
        adapterEvent('breakpoint', {
          reason: 'removed',
          breakpoint: { line: 3, source: { path: 'res://player.gd' } },
        }),
      );
      old.write(adapterEvent('output', { output: 'after the removal\n' }));
      assert.equal(
        await cameTrue(() => client.getOutput().includes('after the removal')),
        true,
        'the closing connection was heard',
      );
      await abandoning;
      assert.deepEqual(client.breakpointsHeld(), [], 'the removed breakpoint is not held');
      assert.deepEqual(reported, ['[]'], 'and the removal is reported');
    },
    peer.onConnect,
  );
}

/**
 * A call made while an abandon waits for the old connection to close is answered on a connection
 * of its own, which outlives the abandon. The abandon lets go of what was held when it was called.
 */
export async function testACallDuringADebugAdapterAbandonKeepsItsOwnConnection(): Promise<void> {
  const peer = debugAdapterPeer();
  await withFramedPeer(
    peer.onMessage,
    async (port) => {
      const client = new GodotDAPClient(port, '127.0.0.1');
      assert.deepEqual(await askedBy(client, 'body', 5000), { answered: 'body' });
      const old = askedOf(peer, 'body').socket;
      const abandoning = client.abandon();
      // Written before the peer hears the end, so the client reads them during its close wait.
      old.write(adapterEvent('stopped', { reason: 'breakpoint', threadId: 1 }));
      old.write(adapterEvent('output', { output: 'old connection\n' }));
      // Dialled before the old connection's close can be heard.
      const during = askedBy(client, 'body', 5000);
      assert.deepEqual(await during, { answered: 'body' }, 'a call during the wait is answered');
      const fresh = askedOf(peer, 'body').socket;
      assert.notEqual(fresh, old, 'on a connection of its own');
      await abandoning;
      assert.equal(
        await cameTrue(() => client.getOutput().includes('old connection')),
        true,
        'the old connection was heard',
      );
      assert.equal(client.holdIsKnown(), false, 'a stop the old connection said is not the new one');
      assert.equal(client.isConnected(), true, 'the new connection outlives the abandon');
      fresh.write(adapterEvent('stopped', { reason: 'step', threadId: 1 }));
      assert.equal(await cameTrue(() => client.holdIsKnown()), true, 'and what it says is kept');
      assert.equal(client.whereItStopped()?.reason, 'step');
      assert.deepEqual(await askedBy(client, 'body', 5000), { answered: 'body' });
      assert.equal(peer.sockets.length, 2, 'the next call goes out on it too');
      await client.abandon();
    },
    peer.onConnect,
  );
}

/**
 * The status counts the resources with a call waiting or running, one for each resource however
 * many calls it has, and none once every call is answered.
 */
export async function testTheStatusCountsTheResourcesWithCallsQueued(): Promise<void> {
  const bridge = createBridge(0, 20_000, '127.0.0.1');
  const socket = new FakeSocket('editor');
  connectFake(bridge, socket);
  saysHello(socket, process.cwd());
  const settled = [
    bridge.invokeTool('scene_tree', { scenePath: 'res://a.tscn' }),
    bridge.invokeTool('scene_tree', { scenePath: 'res://a.tscn' }),
    bridge.invokeTool('scene_tree', { resourcePath: 'res://b.tres' }),
  ];
  assert.equal(bridge.getStatus().queuedResources, 2, 'two resources, three calls');
  const invoked = (): string[] =>
    socket.sent
      .map((payload) => JSON.parse(String(payload)) as unknown)
      .filter((payload) => get(payload, 'type') === 'tool_invoke')
      .map((payload) => asString(get(payload, 'id')));
  const answered = new Set<string>();
  const answerWhatWasAsked = async (): Promise<void> => {
    for (const id of invoked()) {
      if (!answered.has(id)) {
        answered.add(id);
        socket.emit(
          'message',
          Buffer.from(JSON.stringify({ type: 'tool_result', id, success: true, result: { ok: true } })),
        );
      }
    }
    await delay(20);
  };
  for (let round = 0; round < 3; round += 1) {
    await answerWhatWasAsked();
  }
  await Promise.all(settled);
  assert.equal(bridge.getStatus().queuedResources, 0, 'nothing is queued once every call is answered');
}

export async function testABridgeOnNoPortSaysSo(): Promise<void> {
  const port = await reservePort();
  const holder = createServer();
  await once(holder.listen(port, '127.0.0.1'), 'listening');
  const project = mkdtempSync(join(tmpdir(), 'gdharness-no-port-'));
  const bridge = new GodotBridge(port, '127.0.0.1', 1000, project);
  try {
    assert.equal(bridge.getStatus().port, null, 'before it binds');
    await assert.rejects(bridge.start(false), (error: unknown) => get(error, 'code') === 'EADDRINUSE');
    assert.equal(bridge.getStatus().port, null, 'when the held port refused it');
    await bridge.start();
    const moved = bridge.getStatus();
    assert.ok(moved.port !== null && moved.port !== port, `then on a free one: ${JSON.stringify(moved)}`);
    assert.equal(moved.portWanted, port, JSON.stringify(moved));
    await bridge.stop();
    assert.equal(bridge.getStatus().port, null, 'and once it has stopped');
  } finally {
    await bridge.stop();
    await new Promise<void>((settle) => {
      holder.close(() => {
        settle();
      });
    });
    sweep(project);
  }
}

/**
 * A predecessor that does not let go of the configured port is not waited on for ever.
 *
 * A wedged server never stands down. The replacement waits the handover out, then takes a free port, announces it, and
 * says in portNote which process kept the configured one. The holder stands in as a listener on the
 * port and an announcement naming this live process, which is what a predecessor looks like.
 */
export async function testAPredecessorThatKeepsThePortIsNotWaitedOnForEver(): Promise<void> {
  const project = mkdtempSync(join(tmpdir(), 'gdharness-held-over-'));
  const port = await reservePort();
  const holder = createServer();
  await once(holder.listen(port, '127.0.0.1'), 'listening');
  mkdirSync(dirname(announcementPath(project)), { recursive: true });
  writeFileSync(
    announcementPath(project),
    JSON.stringify({
      protocol: BRIDGE_ANNOUNCE_PROTOCOL,
      host: '127.0.0.1',
      port,
      pid: process.pid,
      version: '1.0.0',
      startedAt: new Date().toISOString(),
    }),
  );
  const server = new ServerProcess({
    env: { GDHARNESS_PROJECT: project, GDHARNESS_BRIDGE_PORT: String(port) },
  });
  try {
    await server.initialize('regression-test');
    const editorOf = async (): Promise<unknown> =>
      get(
        parseTextContent(await server.request('tools/call', { name: 'editor_status', arguments: {} })),
        'editor',
      );
    const waiting = await editorOf();
    assert.equal(
      get(waiting, 'bridgeHandover', 'fromPid'),
      process.pid,
      `while it waits, it says for whom: ${JSON.stringify(waiting)}`,
    );
    let status = waiting;
    for (let waited = 0; get(status, 'bridgeHandover') !== undefined && waited < 30_000; waited += 500) {
      await delay(500);
      status = await editorOf();
    }
    const took = asNumber(get(status, 'port'), `it is listening somewhere: ${JSON.stringify(status)}`);
    assert.notEqual(took, port, `it moved off the held port: ${JSON.stringify(status)}`);
    assert.equal(get(status, 'portWanted'), port, JSON.stringify(status));
    assert.match(
      text(get(status, 'portNote')),
      new RegExp(
        `was held by pid ${process.pid}, the gdharness server this one replaced, which had not let go of it`,
      ),
      JSON.stringify(status),
    );
    assert.equal(readAnnouncement(announcementPath(project))?.port, took, 'and announces where it went');
  } finally {
    await server.stop();
    await new Promise<void>((settle) => {
      holder.close(() => {
        settle();
      });
    });
    sweep(project);
  }
}

/**
 * Who is listening on a port, which is what says a debug adapter is the connected editor's.
 *
 * Godot gives every editor the same debug adapter port by default, and the addon reports the port
 * its editor's settings name rather than the one it managed to bind. Two editors opened by hand
 * both answer 6006, one of them holds it, and nothing in the answer says which. A server that
 * connects on that number reads a console belonging to another project, with every field of the
 * reply well-formed. That is not a worry: a fixture in this file did it, to a real editor of
 * another project on this machine, and read its game's output.
 *
 * What is asserted here is the reading itself, because the refusal built on it is only as good as
 * this is, and because the answer that matters most is the one meaning "I cannot tell". Not knowing
 * who holds a port has to stay distinct from knowing it is somebody else: the first is no grounds
 * to refuse anything and the second is.
 */
export async function testWhoIsHoldingAPortIsAskable(): Promise<void> {
  // The Windows table as netstat prints it, with the header, both address families, a
  // connection that is not listening on the port asked about, and a UDP line with no state.
  const table = [
    '',
    'Active Connections',
    '',
    '  Proto  Local Address          Foreign Address        State           PID',
    '  TCP    0.0.0.0:135            0.0.0.0:0              LISTENING       1234',
    '  TCP    127.0.0.1:6006         127.0.0.1:51000        ESTABLISHED     4321',
    '  TCP    127.0.0.1:6006         0.0.0.0:0              LISTENING       4321',
    '  TCP    [::]:16006             [::]:0                 LISTENING       5555',
    '  UDP    0.0.0.0:6006           *:*                                    7777',
  ].join('\r\n');
  assert.equal(
    listeningPidInNetstat(table, 6006),
    4321,
    'the listener on the port, not the connection on it',
  );
  assert.equal(listeningPidInNetstat(table, 16006), 5555, 'an IPv6 listener reads the same way');
  assert.equal(listeningPidInNetstat(table, 135), 1234);
  assert.equal(listeningPidInNetstat(table, 6007), null, 'a port nobody listens on names nobody');
  assert.equal(listeningPidInNetstat(table, 600), null, 'and a port that is a prefix of one is not it');
  const holders = (...listeners: (readonly [string, number])[]): number | null =>
    listeningPidInNetstat(
      listeners
        .map(
          ([address, pid]) => `  TCP    ${address.padEnd(23)}0.0.0.0:0              LISTENING       ${pid}`,
        )
        .join('\r\n'),
      6006,
    );
  assert.equal(
    holders(['192.168.1.5:6006', 1111], ['127.0.0.1:6006', 2222]),
    2222,
    'a listener on another network address is not the one a loopback client reaches',
  );
  assert.equal(holders(['[::1]:6006', 3333]), 3333, 'IPv6 loopback is reached');
  assert.equal(holders(['192.168.1.5:6006', 1111]), null, 'and nothing else on that port is');
  assert.equal(
    holders(['127.0.0.1:6006', 2222], ['[::1]:6006', 3333]),
    null,
    'two loopback holders are not told apart',
  );
  assert.equal(
    holders(['127.0.0.1:6006', 2222], ['[::]:6006', 2222]),
    2222,
    'one process on two addresses is still one holder',
  );
  // A Windows 11 preview build gives some listeners the state 0, which netstat leaves out.
  const rows = [
    { state: 5, localPort: 6006, remotePort: 51000, pid: 4321 },
    { state: 0, localPort: 6006, remotePort: 0, pid: 4321 },
    { state: 0, localPort: 7007, remotePort: 52000, pid: 9999 },
    { state: 2, localPort: 8008, remotePort: 0, pid: 1234 },
    { state: 0, localPort: 8008, remotePort: 0, pid: 5678 },
  ];
  assert.equal(listenerAmong(rows, 6006), 4321, 'a row with no state and no remote end is the listener');
  assert.equal(listenerAmong(rows, 7007), null, 'one with a remote end is a connection');
  assert.equal(listenerAmong(rows, 8008), 1234, 'and a row in the listening state comes first');
  assert.equal(
    listenerAmong(
      [
        { state: 2, localPort: 9009, remotePort: 0, pid: 111 },
        { state: 2, localPort: 9009, remotePort: 0, pid: 222 },
        { state: 2, localPort: 9009, remotePort: 0, pid: 111 },
      ],
      9009,
    ),
    null,
    'two processes listening on one port are not told apart, and one process on two addresses is one',
  );
  assert.equal(
    listenerAmong(
      [
        { state: 2, localPort: 9010, remotePort: 0, pid: 111 },
        { state: 2, localPort: 9010, remotePort: 0, pid: 111 },
      ],
      9010,
    ),
    111,
  );
  // The table as Windows lays it out: a count, then rows of six DWORDs for IPv4 and fourteen for
  // IPv6. A port is stored in network byte order in the low two bytes.
  const stored = (port: number): number => ((port & 0xff) << 8) | (port >>> 8);
  const [v4, v6] = LAYOUTS;
  const v4Table = new Uint32Array(1 + v4.width);
  v4Table[0] = 1;
  v4Table[1 + v4.at.state] = 2;
  v4Table[1 + v4.at.localPort] = stored(6006);
  v4Table[1 + v4.at.remotePort] = stored(0);
  v4Table[1 + v4.at.pid] = 4321;
  assert.deepEqual(rowsOf(v4Table, v4.width, v4.at), [
    { state: 2, localPort: 6006, remotePort: 0, pid: 4321 },
  ]);
  const v6Table = new Uint32Array(1 + 2 * v6.width);
  v6Table[0] = 2;
  for (const [row, [state, port, remote, pid]] of [
    [2, 16006, 0, 5555],
    [5, 16007, 443, 6666],
  ].entries()) {
    const base = 1 + row * v6.width;
    // The address and scope fill the DWORDs between the fields, so a wrong index reads them.
    v6Table.fill(0xdeadbeef, base, base + v6.width);
    v6Table[base + v6.at.state] = state ?? 0;
    v6Table[base + v6.at.localPort] = stored(port ?? 0);
    v6Table[base + v6.at.remotePort] = stored(remote ?? 0);
    v6Table[base + v6.at.pid] = pid ?? 0;
  }
  assert.deepEqual(rowsOf(v6Table, v6.width, v6.at), [
    { state: 2, localPort: 16006, remotePort: 0, pid: 5555 },
    { state: 5, localPort: 16007, remotePort: 443, pid: 6666 },
  ]);
  assert.deepEqual(rowsOf(v6Table.subarray(0, 1 + v6.width + 3), v6.width, v6.at).length, 1, 'a cut table');

  const port = await reservePort();
  assert.equal(await listeningPid(port), null, 'a port nobody is listening on has no holder to name');

  const held = createServer();
  try {
    await once(held.listen(port, '127.0.0.1'), 'listening');
    const askedAt = Date.now();
    const holder = await listeningPid(port);
    const took = Date.now() - askedAt;
    // Null is allowed: a platform that will not say is a case this has to have, and reading it as
    // "somebody else" would refuse every working setup on that platform. Windows says, through its
    // TCP table or netstat, and the time it takes is printed, since the ask sits on the first play
    // through each adapter connection: PowerShell's answer took a second here and nine on a runner.
    if (process.platform === 'win32') {
      assert.equal(holder, process.pid, `Windows names the holder of a port: ${holder}`);
    } else if (holder !== null) {
      assert.equal(holder, process.pid, 'and the holder of one this process took is this process');
    } else {
      console.log('port holder regression: this platform would not say who is listening');
    }
    console.log(`port holder regression: the platform answered in ${took}ms`);
  } finally {
    await new Promise<void>((settle) => {
      held.close(() => {
        settle();
      });
    });
  }
}

/**
 * A setting the editor dropped on its way out is one the answer names.
 *
 * Godot writes only what differs from its own defaults, so a key a project names deliberately at
 * its default value is redundant to the editor and is stripped the next time it saves. A project
 * names one there to keep "off by decision" and "not set" apart, and losing it hands the choice
 * back to the engine. Downstream, one `editor_launch restart` took
 * `gdscript/warnings/return_value_discarded=0` out of project.godot and changed nothing else. Their
 * own gate caught it, which is not something this tool can rely on.
 *
 * The comparison rather than the restart, because an editor with no window refuses to restart at
 * all: the engine hands back none of the arguments it consumed, so the tier's headless editor is
 * the one case that cannot drive this end to end. What can go wrong here is the reading of the
 * file, so that is what is asked.
 */
export function testASettingTheEditorDroppedIsNamed(): void {
  const named = [
    'config_version=5',
    '',
    '[debug]',
    '',
    'gdscript/warnings/return_value_discarded=0',
    'gdscript/warnings/unsafe_call_argument=2',
  ].join('\n');
  const saved = ['config_version=5', '', '[debug]', '', 'gdscript/warnings/unsafe_call_argument=2'].join(
    '\n',
  );

  const before = settingKeys(named);
  const after = settingKeys(saved);
  assert.deepEqual(
    [...before].filter(([key]) => !after.has(key)),
    [['debug/gdscript/warnings/return_value_discarded', 0]],
    'the key that went is named, with the section it was in and the value it held',
  );
  assert.ok(before.has('config_version'), 'a key outside any section is read as one too, by its name alone');
  assert.deepEqual(
    [...after].filter(([key]) => !before.has(key)),
    [],
    'and a save that only drops things adds nothing',
  );
  // The same file twice is the ordinary case and must name nothing, or every restart would report
  // a loss and the field would stop being read.
  assert.deepEqual(
    [...before].filter(([key]) => !settingKeys(named).has(key)),
    [],
    'a file that did not change reports no loss',
  );
}

/**
 * Whether the editor's language server and debug adapter are listening is asked of their ports, not
 * read off the editor's greeting.
 *
 * Reported in #987: a restarted editor came back with its language server up and nothing on its
 * debug adapter port. Godot reports a failed bind only in the editor's own log panel, so the played
 * start was refused with ECONNREFUSED while editor_status went on naming the port. Here a fake editor
 * names two ports, one with a listener behind it and one with none, and then the second gets one.
 */
export async function testAnEditorsServersAreAskedOfTheirPorts(): Promise<void> {
  // The note's branches, rendered: one down, both down, an editor still starting, and a port that
  // neither accepted nor refused, which is not reported as down.
  const up = { port: 6005, listening: true };
  assert.equal(notListeningNote({ lsp: up, dap: { port: 6006, listening: true } }, 60_000), undefined);
  assert.equal(notListeningNote({ lsp: up, dap: { port: 6006, listening: null } }, 60_000), undefined);
  assert.equal(
    notListeningNote({ lsp: up, dap: { port: 6006, listening: false } }, 60_000),
    "The editor names its debug adapter on port 6006, and nothing accepts connections there. Godot binds each once, as the editor starts, and reports a failure only in the editor's own log panel. Played runs and the debug tools need the debug adapter. editor_launch rebind binds the debug adapter again in place.",
  );
  assert.match(
    String(
      notListeningNote(
        { lsp: { port: 6005, listening: false }, dap: { port: 6006, listening: false } },
        60_000,
      ),
    ),
    /^The editor names its language server on port 6005 and its debug adapter on port 6006, .*log panel\. Diagnostics, symbols and renames need the language server, and played runs and the debug tools need the debug adapter\. editor_launch rebind binds the debug adapter again in place, and editor_launch restart binds the language server again\.$/,
  );
  assert.match(
    String(notListeningNote({ lsp: { port: 6005, listening: false }, dap: up }, 3_000)),
    /editor_launch restart binds the language server again\. The editor greeted 3s ago, so it may still be starting: ask again in a few seconds\.$/,
  );

  const project = mkdtempSync(join(tmpdir(), 'gdharness-served-'));
  const port = await reservePort();
  const [lspPort, dapPort] = [await reservePort(), await reservePort()];
  const listener = async (on: number): Promise<Server> => {
    const made = createServer((socket) => {
      socket.destroy();
    });
    await once(made.listen(on, '127.0.0.1'), 'listening');
    return made;
  };
  const listeners: Server[] = [await listener(lspPort)];
  const server = new ServerProcess({ env: { GDHARNESS_BRIDGE_PORT: String(port) } });
  let socket: WebSocket | null = null;
  try {
    writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
    await server.initialize('regression-test');
    const status = async (): Promise<unknown> =>
      get(
        parseTextContent(await server.request('tools/call', { name: 'editor_status', arguments: {} })),
        'editor',
      );
    const opened = new WebSocket(`ws://127.0.0.1:${port}/godot`);
    socket = opened;
    await new Promise<void>((settle, reject) => {
      opened.once('open', () => {
        settle();
      });
      opened.once('error', reject);
    });
    opened.on('message', (raw: Buffer) => {
      const message: unknown = JSON.parse(String(raw));
      if (isRecord(message) && message['type'] === 'tool_invoke') {
        opened.send(
          JSON.stringify({ type: 'tool_result', id: message['id'], success: true, result: { ok: true } }),
        );
      }
    });
    opened.send(JSON.stringify(greeting(project, { lsp_port: lspPort, dap_port: dapPort })));
    let seen: unknown = null;
    for (let waited = 0; waited < 10_000 && get(seen, 'projectPath') !== project; waited += 100) {
      await delay(100);
      seen = await status();
    }
    const said = JSON.stringify(seen);
    assert.deepEqual(
      [get(seen, 'lspPort'), get(seen, 'lspListening'), get(seen, 'dapPort'), get(seen, 'dapListening')],
      [lspPort, true, dapPort, false],
      `the language server answers and the debug adapter does not: ${said}`,
    );
    assert.match(
      text(get(seen, 'serversNote')),
      new RegExp(
        `^The editor names its debug adapter on port ${dapPort}, and nothing accepts connections there\\..*editor_launch rebind binds the debug adapter again in place\\. The editor greeted \\d+s ago, so it may still be starting`,
      ),
      said,
    );

    listeners.push(await listener(dapPort));
    const both = await status();
    assert.deepEqual(
      [get(both, 'lspListening'), get(both, 'dapListening'), get(both, 'serversNote')],
      [true, true, undefined],
      `and once the adapter is listening, nothing is said: ${JSON.stringify(both)}`,
    );
    assert.equal(await acceptsConnections(dapPort), true, 'the probe reaches a listener');
  } finally {
    socket?.close();
    await server.stop();
    for (const one of listeners) {
      one.close();
    }
    sweep(project);
  }
}

/**
 * A server a newer server of its project replaced lets go of its bridge port at once, so the newer
 * one takes the configured port, and answers its call still running, and a call made after, with
 * the one sentence saying so.
 */
export async function testAReplacedServerAnswersEveryCallAndLetsGoOfItsPort(): Promise<void> {
  const project = memoryProject();
  const runtime = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-memory-runtime-'));
  const slots = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-memory-slots-'));
  const port = await reservePort();
  const env = {
    GODOT_PATH: memoryEngine(),
    GDHARNESS_RUNTIME_DIR: runtime,
    GDHARNESS_PROJECT: project,
    GDHARNESS_BRIDGE_PORT: String(port),
    [SLOTS_VARIABLE]: slots,
    GDH_HOLD_MB: '50',
    GDH_STAY_MS: '40000',
  };
  const first = new ServerProcess({ env });
  let second: ServerProcess | null = null;
  let game = 0;
  const toolCall = (
    server: ServerProcess,
    name: string,
    args: Record<string, unknown>,
  ): ReturnType<ServerProcess['request']> =>
    server.request(
      'tools/call',
      { name, arguments: { projectPath: project, ...args } },
      ENGINE_CALL_TIMEOUT_MS,
    );
  try {
    await first.initialize('regression-test');
    const started = parseTextContent(await toolCall(first, 'editor_run', { op: 'start', headless: true }));
    game = asNumber(get(started, 'pid'));
    const waited = toolCall(first, 'editor_run', { op: 'wait', timeoutMs: 60_000 });
    second = new ServerProcess({ env });
    await second.initialize('regression-test');
    const answer = {
      content: [
        {
          type: 'text',
          text: `This gdharness server was replaced by a newer one on the same project, pid ${String(second.child.pid)}, so call again.`,
        },
      ],
      isError: true,
    };
    const said = async (call: ReturnType<ServerProcess['request']>): Promise<unknown> => {
      const result = get(await call, 'result');
      return { content: get(result, 'content'), isError: get(result, 'isError') };
    };
    assert.deepEqual(await said(waited), answer, 'the call still running is answered');
    assert.deepEqual(
      await said(toolCall(first, 'editor_run', { op: 'start', headless: true })),
      answer,
      'and so is a call made after',
    );
    const replacement = second;
    const status = async (): Promise<unknown> =>
      get(
        parseTextContent(
          await replacement.request(
            'tools/call',
            { name: 'editor_status', arguments: {} },
            ENGINE_CALL_TIMEOUT_MS,
          ),
        ),
        'editor',
      );
    // The replaced server stays up three seconds after it stands down, and lets go of the port first.
    assert.ok(
      await untilTrue(async () => get(await status(), 'bridgeHandover') === undefined, 2500),
      'the newer server takes the port over within moments of the stand-down',
    );
    assert.equal(first.exited, false, 'while the replaced server is still up');
    const editor = await status();
    assert.equal(get(editor, 'port'), port, `on the configured port: ${JSON.stringify(editor)}`);
    await delay(1000);
    assert.deepEqual(
      leftInSlots(slots),
      ['0.held'],
      'the call made after starts no game, so the first runs on in its slot',
    );
    assert.equal(await untilTrue(() => first.exited, 15_000), true, 'and the replaced server exits');
  } finally {
    await first.stop();
    await second?.stop();
    try {
      process.kill(game, 'SIGKILL');
    } catch {
      // Gone already.
    }
    sweep(project, runtime, slots);
  }
}

/**
 * Two reservations are two ports.
 *
 * A source that offers one number twice gives a fixture two of something, and the failure shows far
 * away, in the check on who holds the debug adapter port.
 *
 * Forty ports drawn from the band differ whether or not anything deduplicates, so the repeating
 * source is written down. A stand-in number no socket binds sits below the band, and a number this case binds comes from the walk.
 *
 * The band is checked against each platform's range for port zero, since a kernel pick inside it
 * could be a reserved number.
 */
export async function testEveryReservedPortIsItsOwn(): Promise<void> {
  const offers = [1100, 1100, 1101];
  let asked = 0;
  const repeating = (): Promise<number> => Promise.resolve(offers[Math.min(asked++, offers.length - 1)] ?? 0);

  assert.equal(await reservePort(repeating), 1100, 'the first reservation takes what it is offered');
  assert.equal(await reservePort(repeating), 1101, 'and the second is offered 1100 again and declines it');

  // A pool with nothing else to give is an error rather than a duplicate, because handing the same
  // number to two callers is the outcome this exists to prevent.
  await assert.rejects(
    async () => await reservePort(() => Promise.resolve(1101)),
    /already offered/,
    'a pool that only repeats should fail rather than hand out a duplicate',
  );

  await theRealReservationsComeFromTheBandAlongTheWalk();
  await aListenerDeclinesAPortAlreadyHandedOut();
  await unheldPortProvesFreeTheNumberItReturns();
  await thePortWalkWrapsAndEachProcessStartsItsOwn();
  await aProcessDrawsOnlyFromBlocksItHolds();
}

/** The real reservations are in the band and a few steps along the walk from the one before. */
async function theRealReservationsComeFromTheBandAlongTheWalk(): Promise<void> {
  // The real one still answers, so what is asserted above is not the only thing that runs. Each
  // number is in the band and a few steps along the walk from the one before.
  followsAlongTheWalk([await reservePort(), await reservePort(), await reservePort()]);
}

/** Each number is in the band and ahead of the one before along the walk, however many blocks lie between. */
function followsAlongTheWalk(walked: number[]): void {
  for (const [index, port] of walked.entries()) {
    assert.ok(
      port >= PORT_BAND.first && port <= PORT_BAND.last,
      `a reservation comes from the band: ${walked.join(', ')}`,
    );
    const before = walked[index - 1];
    if (before !== undefined) {
      const span = PORT_BAND.last - PORT_BAND.first + 1;
      const step = (port - before + span) % span;
      assert.ok(step >= 1, `each follows the one before along the walk: ${walked.join(', ')}`);
    }
  }
}

/** A listener takes its port the same way, so it never sits on one a server has been given. */
async function aListenerDeclinesAPortAlreadyHandedOut(): Promise<void> {
  // A listener takes its port the same way, so it never sits on one a server has been given: the
  // fake debug adapter on port zero took a reserved bridge port, and the fake editor dialling the
  // bridge reached the adapter and timed out. 1100 is handed out above, so it is declined here.
  const fresh = await unheldPort();
  const held = await unheldPort();
  const next = await unheldPort();
  const offered = [1100, fresh];
  let asked = 0;
  const pool = (): Promise<number> => Promise.resolve(offered[Math.min(asked++, offered.length - 1)] ?? 0);
  const listeners = [createServer(), createServer(), createServer()];
  try {
    assert.equal(
      await listenOnAReservedPort(listeners[0] ?? createServer(), '127.0.0.1', pool),
      fresh,
      'a listener declines a port already handed out',
    );
    // A number held by something that took it before the listener could, as another process can take
    // a reserved port before it is bound: given up for the next one offered.
    await new Promise<void>((ready) => listeners[1]?.listen(held, '127.0.0.1', ready));
    const taken = [held, next];
    let offeredNext = 0;
    assert.equal(
      await listenOnAReservedPort(listeners[2] ?? createServer(), '127.0.0.1', () =>
        Promise.resolve(taken[Math.min(offeredNext++, taken.length - 1)] ?? 0),
      ),
      next,
      'and takes the next port when one it reserved is in use',
    );
  } finally {
    for (const listener of listeners) {
      listener.close();
    }
  }
}

/** The proof binds the number itself, passes over what a bind or a dial refuses, and gives up on a band that gives nothing. */
async function unheldPortProvesFreeTheNumberItReturns(): Promise<void> {
  const draws = (...numbers: number[]): (() => number) => {
    let position = 0;
    return () => numbers[Math.min(position++, numbers.length - 1)] ?? 0;
  };
  const dialAnswers = (...answers: (boolean | null)[]): ((port: number) => Promise<boolean | null>) => {
    let position = 0;
    return () => {
      const answer = answers[Math.min(position++, answers.length - 1)];
      return Promise.resolve(answer === undefined ? false : answer);
    };
  };
  const holders: Server[] = [];
  const hold = async (port: number, host: string): Promise<void> => {
    const holder = createServer();
    holders.push(holder);
    await once(holder.listen(port, host), 'listening');
  };
  try {
    // The proof binds the number itself, so a number a holder has is passed over even when no dial sees it.
    const heldNumber = await reservePort();
    const nextNumber = await reservePort();
    await hold(heldNumber, '127.0.0.1');
    assert.equal(
      await unheldPort(draws(heldNumber, nextNumber), undefined, dialAnswers(false)),
      nextNumber,
      'a number a listener holds is not proved free',
    );

    // A bind refused as a Windows excluded range is, moves on, and a band where every bind is
    // refused gives up, naming the band and the code.
    const refuseFirst = (port: number): Promise<NodeJS.ErrnoException | null> =>
      Promise.resolve(port === 1115 ? Object.assign(new Error('excluded'), { code: 'EACCES' }) : null);
    assert.equal(
      await unheldPort(draws(1115, 1116), refuseFirst, dialAnswers(false)),
      1116,
      'a bind that fails for any reason takes the next draw',
    );
    let drawn = 0;
    await assert.rejects(
      async () =>
        await unheldPort(
          () => {
            drawn += 1;
            return 1115;
          },
          () => Promise.resolve(Object.assign(new Error('excluded'), { code: 'EACCES' })),
          dialAnswers(false),
        ),
      new RegExp(`${PORT_BAND.first}.*${PORT_BAND.last}.*2000 draws.*EACCES`),
      'a band that gives nothing is an error naming the band and the last code',
    );
    assert.equal(drawn, 2000, 'after 2,000 draws');

    // A holder on every interface binds beside the proof's own bind on Windows, so the dial is what
    // sees it.
    const wildHeld = await reservePort();
    const wildNext = await reservePort();
    await hold(wildHeld, '0.0.0.0');
    assert.equal(
      await unheldPort(draws(wildHeld, wildNext)),
      wildNext,
      'a number held on every interface is not proved free',
    );

    // A dial that neither answers nor refuses leaves the number unproven, and only the third in one
    // call is an error.
    const bindTakes = (): Promise<null> => Promise.resolve(null);
    let tried = 0;
    const counting = (...numbers: number[]): (() => number) => {
      const draw = draws(...numbers);
      return () => {
        tried += 1;
        return draw();
      };
    };
    assert.equal(
      await unheldPort(counting(1117, 1118), bindTakes, dialAnswers(null, false)),
      1118,
      'one unanswered dial draws the next number',
    );
    assert.equal(tried, 2, 'and draws exactly twice');
    tried = 0;
    let counted = 1117;
    await assert.rejects(
      async () =>
        await unheldPort(
          () => {
            tried += 1;
            return counted++;
          },
          bindTakes,
          dialAnswers(null),
        ),
      /port 1119 /,
      'the third unanswered dial rejects, naming its port',
    );
    assert.equal(tried, 3, 'after exactly three draws');
  } finally {
    for (const holder of holders) {
      holder.close();
    }
  }
}

/** The walk wraps inside the band, a port zero starts above it, and each process starts its walk somewhere of its own. */
async function thePortWalkWrapsAndEachProcessStartsItsOwn(): Promise<void> {
  const asked: number[] = [];
  const walk = bandWalk(29_998, (first) => {
    asked.push(first);
    return Promise.resolve(true);
  });
  assert.deepEqual(
    [await walk(), await walk(), await walk()],
    [29_998, 29_999, 10_001],
    'the walk wraps inside the band and gives no first number',
  );
  assert.deepEqual(asked, [29_900, 10_000], 'each block is asked for once, as the walk enters it');

  const kernelStarts: number[] = [];
  if (process.platform === 'win32') {
    for (const family of ['ipv4', 'ipv6']) {
      const shown = spawnSyncHidden('netsh', ['int', family, 'show', 'dynamicport', 'tcp'], {
        encoding: 'utf8',
      });
      kernelStarts.push(Number(/Start Port\s*:\s*(\d+)/.exec(shown.stdout)?.[1]));
    }
  } else if (process.platform === 'linux') {
    kernelStarts.push(Number(readFileSync('/proc/sys/net/ipv4/ip_local_port_range', 'utf8').split(/\s+/)[0]));
  } else {
    const shown = spawnSyncHidden('sysctl', ['-n', 'net.inet.ip.portrange.first'], { encoding: 'utf8' });
    kernelStarts.push(Number(shown.stdout.trim()));
  }
  for (const start of kernelStarts) {
    assert.ok(start > PORT_BAND.last, `port zero starts above the band: ${kernelStarts.join(', ')}`);
  }

  // Each process starts its walk somewhere of its own, so a run seldom lands on a number an earlier run left dialled.
  const firsts = new Set<string>();
  for (let count = 0; count < 3; count += 1) {
    const printed = childPrints(
      "import { reservePort } from './test/support/server.ts'; console.log(await reservePort());",
    );
    const first = Number(printed);
    assert.ok(first >= PORT_BAND.first && first <= PORT_BAND.last, `from the band: ${printed}`);
    firsts.add(printed);
  }
  assert.ok(firsts.size > 1, `three processes do not all start at one number: ${[...firsts].join(', ')}`);

  // A second process meets the blocks this one holds, so its walk begins in a block of its own.
  const other = await bandWalk(await reservePort())();
  const second = Number(
    childPrints(
      `import { bandWalk } from './test/support/server.ts'; console.log(await bandWalk(${other})());`,
    ),
  );
  assert.ok(second >= PORT_BAND.first && second <= PORT_BAND.last, `from the band: ${second}`);
  assert.notEqual(blockOf(second), blockOf(other), `another process leaves the block of ${other}: ${second}`);

  // A number a fixture shut after listening on it is still in a block this process holds.
  const game = createServer();
  const shut = await listenOnAReservedPort(game);
  game.close();
  const drawn = Number(
    childPrints(
      `import { bandWalk, unheldPort } from './test/support/server.ts'; console.log(await unheldPort(bandWalk(${shut})));`,
    ),
  );
  assert.notEqual(blockOf(drawn), blockOf(shut), `a shut number's block is not handed on: ${drawn}`);
}

const blockOf = (port: number): number =>
  PORT_BAND.first + Math.floor((port - PORT_BAND.first) / PORT_BAND.block) * PORT_BAND.block;

/** What a Bun child running [param script] from the repository root prints, which it must leave by itself. */
function childPrints(script: string): string {
  const printed = spawnSyncHidden(process.execPath, ['-e', script], { encoding: 'utf8', timeout: 30_000 });
  assert.equal(printed.status, 0, `a process prints its port: ${printed.stderr}`);
  assert.equal(printed.signal, null, 'and leaves without being stopped');
  return printed.stdout.trim();
}

/** The walk asks a block once, gives only blocks it holds, settles calls made together and gives up on a band that holds nothing. */
async function aProcessDrawsOnlyFromBlocksItHolds(): Promise<void> {
  const recording = (answer: (first: number) => boolean, after = 0) => {
    const asked: number[] = [];
    const hold = async (first: number): Promise<boolean> => {
      asked.push(first);
      if (after > 0) {
        await delay(after);
      }
      return answer(first);
    };
    return { asked, hold };
  };

  const refusing = recording((first) => first !== 12_000);
  assert.equal(await bandWalk(12_050, refusing.hold)(), 12_101, 'a block that cannot be held is passed over');
  assert.deepEqual(refusing.asked, [12_000, 12_100], 'and is asked for once');

  const refusingAll = recording(() => false);
  const empty = bandWalk(10_000, refusingAll.hold);
  const none = /none of the 200 blocks from 10000 to 29999 could be held/;
  await assert.rejects(empty, none, 'a band no block of which can be held is refused');
  assert.equal(refusingAll.asked.length, 200, 'after every block was asked for');
  await assert.rejects(empty, none, 'and the next call does the same');
  assert.equal(refusingAll.asked.length, 400, 'asking every block again');

  const slow = recording(() => true, 20);
  const together = bandWalk(12_098, slow.hold);
  assert.deepEqual(
    await Promise.all([together(), together(), together()]),
    [12_098, 12_099, 12_101],
    'calls made together take their turns',
  );
  assert.deepEqual(slow.asked, [12_000, 12_100], 'and each block is asked for once');

  const onlyOne = recording((first) => first === 12_000);
  const lone = bandWalk(12_098, onlyOne.hold);
  assert.deepEqual(
    [await lone(), await lone(), await lone()],
    [12_098, 12_099, 12_001],
    'a block held stays held',
  );
  assert.equal(onlyOne.asked.length, 200, 'and is not asked for again');

  const gaps = recording((first) => first !== 12_100 && first !== 12_200);
  const across = bandWalk(12_098, gaps.hold);
  followsAlongTheWalk([await across(), await across(), await across()]);
  assert.deepEqual(
    gaps.asked,
    [12_000, 12_100, 12_200, 12_300],
    'two blocks in a row that cannot be held are passed over',
  );

  const plain = recording(() => true);
  assert.equal(await bandWalk(12_000, plain.hold)(), 12_001, 'a start that is a first number is not given');
  assert.deepEqual(plain.asked, [12_000], 'though its block is asked for');

  const port = await reservePort();
  const away = await bandWalk(port)();
  assert.ok(away >= PORT_BAND.first && away <= PORT_BAND.last, `from the band: ${away}`);
  assert.notEqual(blockOf(away), blockOf(port), 'the real hold keeps the block of a reserved port');
  const first = blockOf(away);
  const probe = createServer();
  try {
    await assert.rejects(
      async () => {
        await once(probe.listen(first, '127.0.0.1'), 'listening');
      },
      { code: 'EADDRINUSE' },
      'the first number of a block the walk entered is held',
    );
  } finally {
    probe.close();
  }
  const dialled = createConnection({ port: first, host: '127.0.0.1' });
  dialled.on('error', () => undefined);
  const closed = await once(dialled, 'close', { signal: AbortSignal.timeout(10_000) }).then(
    () => true,
    () => false,
  );
  dialled.destroy();
  assert.ok(closed, `the hold on ${first} lets a dial go at once rather than keeping it open`);
}
