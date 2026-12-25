import assert from 'node:assert/strict';
// biome-ignore lint/performance/noNamespaceImport: fast-check 5 has no default export and the properties read as fc.x
import * as fc from 'fast-check';
import {
  type DebuggerMessage,
  DebuggerStream,
  decodeVariant,
  framedCommand,
  type SentValue,
} from '../../src/godot-variant.js';
import { chunked, cuts } from './framing.js';

const sentValue: fc.Arbitrary<SentValue> = fc.letrec<{ value: SentValue }>((tie) => ({
  value: fc.oneof(
    { depthSize: 'small', maxDepth: 3 },
    fc.constant(null),
    fc.boolean(),
    fc.integer({ min: Number.MIN_SAFE_INTEGER, max: Number.MAX_SAFE_INTEGER }),
    fc.double(),
    fc.double({ min: 2 ** 53, max: 2 ** 63, noNaN: true }),
    fc.double({ min: -(2 ** 63), max: -(2 ** 53), noNaN: true }),
    fc.bigInt({ min: -(2n ** 63n), max: 2n ** 63n - 1n }),
    fc.string({ unit: 'grapheme', maxLength: 12 }),
    fc.array(tie('value'), { maxLength: 4 }),
  ),
})).value;

const sentCommand = fc.record({
  message: fc.string({ unit: 'grapheme-ascii', minLength: 1, maxLength: 12 }),
  thread: fc.integer({ min: 0, max: 2 ** 31 - 1 }),
  data: fc.array(sentValue, { maxLength: 4 }),
});

function readBack(value: SentValue): unknown {
  if (typeof value === 'bigint') {
    return Number.isSafeInteger(Number(value)) ? Number(value) : { kind: 'int', values: [value.toString()] };
  }
  return Array.isArray(value) ? value.map(readBack) : value;
}

function streamed(pieces: readonly Uint8Array[]): { messages: DebuggerMessage[]; lost: boolean } {
  const stream = new DebuggerStream();
  const messages: DebuggerMessage[] = [];
  let lost = false;
  try {
    for (const piece of pieces) {
      messages.push(...stream.push(piece));
    }
    stream.push(new Uint8Array(0));
  } catch (error) {
    assert.ok(error instanceof RangeError);
    lost = true;
  }
  return { messages, lost };
}

export async function theDebuggerStreamIsCutProof(): Promise<void> {
  await fc.assert(
    fc.property(fc.array(sentCommand, { maxLength: 4 }), cuts, fc.boolean(), (commands, points, bytewise) => {
      const all = Buffer.concat(commands.map((c) => framedCommand(c.message, c.data, c.thread)));
      const pieces = bytewise
        ? chunked(
            all,
            Array.from({ length: all.length }, (_, at) => at),
          )
        : chunked(all, points);
      const { messages, lost } = streamed(pieces);
      assert.equal(lost, false);
      assert.deepEqual(
        messages,
        commands.map((c) => ({ message: c.message, thread: c.thread, data: c.data.map(readBack) })),
      );
    }),
    { numRuns: 150 },
  );
  const length = fc.constantFrom(0, 1, 3, 4, 7, 12, (8 << 20) + 4, (8 << 20) + 5, 0xff_ff_ff_ff);
  const garbage = fc.array(
    fc.oneof(
      fc.tuple(length, fc.uint8Array({ maxLength: 24 })).map(([n, rest]) => {
        const header = Buffer.alloc(4);
        header.writeUInt32LE(n);
        return Buffer.concat([header, rest]);
      }),
      fc.uint8Array({ maxLength: 24 }).map((bytes) => Buffer.from(bytes)),
      sentCommand.map((c) => Buffer.from(framedCommand(c.message, c.data, c.thread))),
      sentCommand.chain((c) =>
        fc.nat().map((at) => {
          const framed = Buffer.from(framedCommand(c.message, c.data, c.thread));
          const flipped = 4 + (at % Math.max(1, framed.length - 4));
          framed.writeUInt8((framed.readUInt8(flipped) ^ 0xff) & 0xff, flipped);
          return framed;
        }),
      ),
    ),
    { maxLength: 5 },
  );
  await fc.assert(
    fc.property(garbage, cuts, (parts, points) => {
      const all = Buffer.concat(parts);
      const whole = streamed([all]);
      const pieces = streamed(chunked(all, points));
      assert.deepEqual(pieces, whole);
    }),
    { numRuns: 300 },
  );
  await fc.assert(
    fc.property(fc.uint8Array({ maxLength: 40 }), (bytes) => {
      try {
        decodeVariant(bytes);
      } catch (error) {
        assert.ok(error instanceof RangeError, 'bytes that are no value are refused with a RangeError');
      }
    }),
    { numRuns: 500 },
  );
}
