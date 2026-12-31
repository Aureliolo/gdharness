import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { exitOf } from '../../src/alive.js';
import { closeReason } from '../../src/bridge-messages.js';
import { createBridge } from '../../src/godot-bridge.js';
import { spawnHidden } from '../../src/spawn.js';
import { greeting } from '../support/greeting.js';
import { connectFake, FakeSocket, saysHello } from '../support/regression/fake-editor.js';
import { delay } from '../support/regression/waiting.js';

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
        `(bridge as unknown as { handleConnection: (s: unknown, keyed: boolean) => void }).handleConnection(socket, true);`,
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
