import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createConnection, type Socket } from 'node:net';
import { deflateSync } from 'node:zlib';
import { GameDebugger } from '../../../src/game-debugger.js';
import { isRecord } from '../json-rpc.js';

export function encodedSnapshotValue(value: unknown): Buffer {
  const word = (number: number): Buffer => {
    const out = Buffer.alloc(4);
    out.writeUInt32LE(number);
    return out;
  };
  if (typeof value === 'number') {
    const out = Buffer.alloc(4);
    out.writeInt32LE(value);
    return Buffer.concat([word(2), out]);
  }
  if (typeof value === 'string') {
    const bytes = Buffer.from(value, 'utf8');
    return Buffer.concat([word(4), word(bytes.length), bytes, Buffer.alloc((4 - (bytes.length % 4)) % 4)]);
  }
  if (Array.isArray(value)) {
    return Buffer.concat([word(28), word(value.length), ...value.map((one) => encodedSnapshotValue(one))]);
  }
  assert.ok(isRecord(value), 'a stand-in snapshot holds numbers, strings, lists and records');
  if (typeof value['objectId'] === 'bigint') {
    const id = Buffer.alloc(8);
    id.writeBigUInt64LE(value['objectId']);
    return Buffer.concat([word(24 | (1 << 16)), id]);
  }
  const entries = Object.entries(value);
  return Buffer.concat([
    word(27),
    word(entries.length),
    ...entries.flatMap(([key, one]) => [encodedSnapshotValue(key), encodedSnapshotValue(one)]),
  ]);
}

export function standInSnapshot(count: number, script: string, kind: 'ref_count' | 'node_name'): Buffer {
  const all: unknown[] = [{ mem_usage: 1234 }];
  for (let at = 0; at < count; at += 1) {
    all.push(
      at + 1,
      kind === 'ref_count' ? 'Resource' : 'Node',
      [
        ['script', 24, 17, 'Script', 6, script],
        ['label', 4, 0, '', 6, randomUUID()],
      ],
      { [kind]: 1 },
    );
  }
  return deflateSync(encodedSnapshotValue(all));
}

export async function aStandInGame(
  beforeDialling: (peer: GameDebugger) => Promise<void> = () => Promise.resolve(),
): Promise<{ peer: GameDebugger; game: Socket; taken: (message: string) => Promise<void> }> {
  let accept = (): void => undefined;
  const accepted = new Promise<void>((settle) => {
    accept = settle;
  });
  const waiting = new Map<string, () => void>();
  const peer = await GameDebugger.open(
    [],
    [
      {
        connected: () => {
          accept();
        },
        message: (received) => {
          if ('message' in received) {
            waiting.get(received.message)?.();
            waiting.delete(received.message);
          }
        },
      },
    ],
  );
  await beforeDialling(peer);
  const game = createConnection({ host: '127.0.0.1', port: peer.port });
  await accepted;
  const taken = (message: string): Promise<void> =>
    new Promise((settle) => {
      waiting.set(message, settle);
    });
  return { peer, game, taken };
}
