import assert from 'node:assert/strict';
import { GodotDAPClient } from '../../src/dap-client.js';
import { errorMessage } from '../../src/errors.js';
import type { RecordingPeer } from '../support/regression/client-requests.js';
import {
  askedBy,
  askedOf,
  breakTheWrites,
  endedWith,
  heardOnStderr,
  recordingPeer,
} from '../support/regression/client-requests.js';
import { frameJsonRpc, withFramedPeer } from '../support/regression/fake-language-server.js';
import { cameTrue } from '../support/regression/stand-in-engines.js';
import { delay } from '../support/regression/waiting.js';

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

function adapterEvent(event: string, body: Record<string, unknown>): Buffer {
  return frameJsonRpc({ seq: 1, type: 'event', event, body });
}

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

export async function testACallDuringADebugAdapterAbandonKeepsItsOwnConnection(): Promise<void> {
  const peer = debugAdapterPeer();
  await withFramedPeer(
    peer.onMessage,
    async (port) => {
      const client = new GodotDAPClient(port, '127.0.0.1');
      assert.deepEqual(await askedBy(client, 'body', 5000), { answered: 'body' });
      const old = askedOf(peer, 'body').socket;
      const abandoning = client.abandon();
      old.write(adapterEvent('stopped', { reason: 'breakpoint', threadId: 1 }));
      old.write(adapterEvent('output', { output: 'old connection\n' }));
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
