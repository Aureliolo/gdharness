import assert from 'node:assert/strict';
import type { Socket } from 'node:net';
import { GodotDAPClient } from '../../src/dap-client.js';
import { asArray, get, text } from '../support/json.js';
import { isRecord } from '../support/json-rpc.js';
import {
  type FramedPeerHandler,
  frameJsonRpc,
  withFramedPeer,
} from '../support/regression/fake-language-server.js';
import { cameTrue } from '../support/regression/stand-in-engines.js';

export async function testLettingGoOfTheAdapterSendsItNothing(): Promise<void> {
  const requests: Record<string, unknown>[] = [];
  const respond: FramedPeerHandler = (message, socket) => {
    requests.push(message);
    socket.write(
      frameJsonRpc({
        seq: requests.length + 100,
        type: 'response',
        request_seq: message['seq'],
        command: message['command'],
        success: true,
        body: {},
      }),
    );
  };

  await withFramedPeer(respond, async (port) => {
    const client = new GodotDAPClient(port, '127.0.0.1');
    await client.initialize();
    await client.abandon();
  });

  const commands = requests.map((request) => request['command']);
  assert.ok(commands.includes('initialize'), `the session should have opened: ${commands.join(', ')}`);
  assert.deepEqual(
    commands.filter((command) => command === 'disconnect'),
    [],
    `letting go should tell the adapter nothing: ${commands.join(', ')}`,
  );
}

export async function testAStopIsKnownToTheConnectionItWasSentTo(): Promise<void> {
  const commands: string[] = [];
  let frames: unknown[] = [{ id: 0, name: 'main', line: 7 }];
  const respond: FramedPeerHandler = (message, socket) => {
    const command = String(message['command']);
    commands.push(command);
    const body =
      command === 'threads'
        ? { threads: [{ id: 1, name: 'main' }] }
        : command === 'stackTrace'
          ? { stackFrames: frames, totalFrames: frames.length }
          : {};
    socket.write(
      frameJsonRpc({
        seq: commands.length + 100,
        type: 'response',
        request_seq: message['seq'],
        command,
        success: true,
        body,
      }),
    );
  };
  const stopped = frameJsonRpc({
    seq: 1,
    type: 'event',
    event: 'stopped',
    body: { reason: 'exception', description: 'Division by zero', text: '', threadId: 1 },
  });
  let connections = 0;
  const tellTheFirst = (socket: Socket): void => {
    if (connections++ === 0) {
      socket.write(stopped);
    }
  };

  await withFramedPeer(
    respond,
    async (port) => {
      const told = new GodotDAPClient(port, '127.0.0.1');
      await told.connect();
      assert.ok(
        await cameTrue(() => told.holdIsKnown()),
        'a stop sent to a connection that never attached is known to it',
      );
      assert.equal(told.whereItStopped()?.reason, 'exception', 'with the reason it was sent with');

      await told.attach();
      assert.ok(commands.includes('attach'), `the session attached: ${commands.join(', ')}`);
      assert.equal(
        told.whereItStopped()?.reason,
        'exception',
        'and attaching kept what the connection was told rather than asking for what it could see',
      );
      assert.ok(
        !commands.includes('stackTrace'),
        `a connection that was told has nothing to ask: ${commands.join(', ')}`,
      );
      told.learnedRunning();
      assert.equal(
        told.whereItStopped()?.reason,
        'exception',
        'a ping answered before the stop arrived does not overrule the stop',
      );
      await told.abandon();
      assert.equal(told.holdIsKnown(), false, 'what a connection knew ends with the connection');

      const late = new GodotDAPClient(port, '127.0.0.1');
      await late.attach();
      assert.ok(commands.includes('stackTrace'), `a connection opened late asks: ${commands.join(', ')}`);
      assert.ok(late.holdIsKnown(), 'and frames are an answer');
      assert.equal(late.whereItStopped()?.reason, 'attached', 'which says how it came to know');
      await late.abandon();

      frames = [];
      const later = new GodotDAPClient(port, '127.0.0.1');
      await later.attach();
      assert.equal(later.holdIsKnown(), false, 'no frames for a late connection is not "running"');
      assert.equal(later.whereItStopped(), null, 'and nothing is claimed about where it stopped');
      later.learnedRunning();
      assert.ok(later.holdIsKnown(), 'the runtime answering is what settles it');
      assert.equal(later.whereItStopped(), null, 'as running');
      await later.abandon();
    },
    tellTheFirst,
  );
}

export async function testAStopThatLandsWhileAttachAsksIsTheAnswer(): Promise<void> {
  const stopped = frameJsonRpc({
    seq: 1,
    type: 'event',
    event: 'stopped',
    body: { reason: 'breakpoint', description: 'Breakpoint', threadId: 1 },
  });
  const respond: FramedPeerHandler = (message, socket) => {
    const command = String(message['command']);
    if (command === 'stackTrace') {
      socket.write(stopped);
    }
    const body =
      command === 'threads'
        ? { threads: [{ id: 1, name: 'main' }] }
        : command === 'stackTrace'
          ? { stackFrames: [{ id: 0, name: '_ready', line: 7 }], totalFrames: 1 }
          : {};
    socket.write(
      frameJsonRpc({
        seq: Number(message['seq']) + 100,
        type: 'response',
        request_seq: message['seq'],
        command,
        success: true,
        body,
      }),
    );
  };

  await withFramedPeer(respond, async (port) => {
    const session = new GodotDAPClient(port, '127.0.0.1');
    await session.attach();
    assert.ok(session.holdIsKnown(), 'the session knows the game is held, or the rest is moot');
    assert.equal(
      session.whereItStopped()?.reason,
      'breakpoint',
      'and knows it from the event, which names the reason, rather than from the frames it asked for',
    );
    await session.abandon();
  });
}

export async function testAContinueByAnotherClientIsKnownHere(): Promise<void> {
  const respond: FramedPeerHandler = (message, socket) => {
    socket.write(
      frameJsonRpc({
        seq: Number(message['seq']) + 100,
        type: 'response',
        request_seq: message['seq'],
        command: message['command'],
        success: true,
        body: {},
      }),
    );
  };
  const stopped = frameJsonRpc({
    seq: 1,
    type: 'event',
    event: 'stopped',
    body: { reason: 'breakpoint', description: 'Breakpoint', threadId: 1 },
  });
  const continued = frameJsonRpc({ seq: 2, type: 'event', event: 'continued', body: { threadId: 1 } });
  let peer: Socket | null = null;

  await withFramedPeer(
    respond,
    async (port) => {
      const told = new GodotDAPClient(port, '127.0.0.1');
      await told.connect();
      assert.ok(
        await cameTrue(() => told.isStopped()),
        'the stop reaches the session, or nothing below is a test',
      );
      assert.equal(told.whereItStopped()?.reason, 'breakpoint', 'and it knows why the game is held');

      assert.ok(peer !== null, 'the adapter holds the connection it will send the event on');
      peer.write(continued);
      assert.ok(
        await cameTrue(() => !told.isStopped()),
        'a continue by another client is a game this session knows is running',
      );
      assert.equal(told.whereItStopped(), null, 'so nothing is claimed about where it is held');
      assert.ok(told.holdIsKnown(), 'and that is an answer rather than a default');
      await told.abandon();
    },
    (socket) => {
      peer = socket;
      socket.write(stopped);
    },
  );
}

export async function testBreakpointsAreSentAgainBeforeAPlay(): Promise<void> {
  const sent: { path: string; lines: number[] }[] = [];
  const respond: FramedPeerHandler = (message, socket) => {
    const command = String(message['command']);
    const arguments_ = isRecord(message['arguments']) ? message['arguments'] : {};
    const source = isRecord(arguments_['source']) ? arguments_['source'] : {};
    const path = text(source['path']);
    if (command === 'setBreakpoints') {
      sent.push({
        path,
        lines: asArray(arguments_['breakpoints']).map((one) => Number(get(one, 'line'))),
      });
    }
    const refused = command === 'setBreakpoints' && path.endsWith('gone.gd');
    socket.write(
      frameJsonRpc({
        seq: Number(message['seq']) + 100,
        type: 'response',
        request_seq: message['seq'],
        command,
        success: !refused,
        ...(refused ? { message: 'Unable to find file at: gone.gd' } : { body: { breakpoints: [] } }),
      }),
    );
  };

  await withFramedPeer(respond, async (port) => {
    const session = new GodotDAPClient(port, '127.0.0.1');
    await session.setBreakpoint('/game/main.gd', 12);
    await session.setBreakpoint('/game/main.gd', 30);
    await session.setBreakpoint('/game/other.gd', 4);
    session.holdBreakpoints([{ scriptPath: '/game/gone.gd', lines: [9] }]);
    const before = sent.length;
    assert.deepEqual(
      session.breakpointsHeld(),
      [
        { scriptPath: '/game/main.gd', lines: [12, 30] },
        { scriptPath: '/game/other.gd', lines: [4] },
        { scriptPath: '/game/gone.gd', lines: [9] },
      ],
      'the set holds what was set here and what was taken on',
    );
    assert.equal(sent.length, before, 'and taking a note on sends nothing until a play asks');

    const again = await session.reapplyBreakpoints();
    assert.deepEqual(
      sent.slice(before),
      [
        { path: '/game/main.gd', lines: [12, 30] },
        { path: '/game/other.gd', lines: [4] },
        { path: '/game/gone.gd', lines: [9] },
      ],
      `a play sends every file's whole list again: ${JSON.stringify(sent)}`,
    );
    assert.deepEqual(
      again.applied,
      [
        { scriptPath: '/game/main.gd', lines: [12, 30] },
        { scriptPath: '/game/other.gd', lines: [4] },
      ],
      'and answers with what the adapter took',
    );
    assert.deepEqual(
      again.refused.map((one) => one.scriptPath),
      ['/game/gone.gd'],
      `and names what it would not: ${JSON.stringify(again.refused)}`,
    );
    assert.match(text(again.refused[0]?.reason), /Unable to find file/, "with the adapter's own words");
    assert.deepEqual(
      session.breakpointsHeld().map((one) => one.scriptPath),
      ['/game/main.gd', '/game/other.gd'],
      'a file the adapter refused is not sent again before the next play',
    );

    const held = session.breakpointsHeld().length;
    await assert.rejects(() => session.setBreakpoint('/game/gone.gd', 2), /Unable to find file/);
    assert.equal(session.breakpointsHeld().length, held, 'a refused set leaves the set as it was');
    await session.abandon();
  });
}
