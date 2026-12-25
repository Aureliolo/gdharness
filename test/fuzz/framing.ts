import assert from 'node:assert/strict';
// biome-ignore lint/performance/noNamespaceImport: fast-check 5 has no default export and the properties read as fc.x
import * as fc from 'fast-check';
import {
  type Frame,
  FrameReader,
  frame,
  MAX_MESSAGE_BYTES,
  OversizedStreamError,
} from '../../src/framing.js';

export function chunked(bytes: Buffer, cuts: readonly number[]): Buffer[] {
  const points = [...new Set(cuts.map((cut) => cut % (bytes.length + 1)))]
    .filter((cut) => cut > 0 && cut < bytes.length)
    .toSorted((a, b) => a - b);
  const chunks: Buffer[] = [];
  let from = 0;
  for (const to of [...points, bytes.length]) {
    chunks.push(bytes.subarray(from, to));
    from = to;
  }
  return chunks;
}

function carried(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value)) as unknown;
}

function received(reader: FrameReader, chunks: readonly Buffer[]): Frame[] {
  return chunks.flatMap((chunk) => reader.push(chunk));
}

const jsonValue = fc.jsonValue({ stringUnit: 'grapheme', maxDepth: 3 });
export const cuts = fc.array(fc.nat(), { maxLength: 32 });

export async function framesRoundTripUnderAnyChunking(): Promise<void> {
  await fc.assert(
    fc.property(fc.array(jsonValue, { maxLength: 8 }), cuts, (messages, points) => {
      const reader = new FrameReader();
      const frames = received(reader, chunked(Buffer.concat(messages.map(frame)), points));
      assert.deepEqual(
        frames,
        messages.map((message) => ({
          kind: 'message',
          value: carried(message),
          byteLength: Buffer.byteLength(JSON.stringify(message), 'utf8'),
        })),
      );
    }),
    { numRuns: 500 },
  );
}

interface HeaderSpelling {
  readonly name: string;
  readonly separator: string;
  readonly trailing: string;
  readonly before: string;
  readonly after: string;
  readonly ahead: string;
}

const headerSpelling = fc.record<HeaderSpelling>({
  name: fc.constantFrom('Content-Length', 'content-length', 'CONTENT-LENGTH'),
  separator: fc.constantFrom(': ', ':', ':\t', ' : '),
  trailing: fc.constantFrom('', ' ', '\t'),
  before: fc.constantFrom('', 'Content-Type: application/vscode-jsonrpc; charset=utf-8\r\n'),
  after: fc.constantFrom('', 'Content-Type: application/vscode-jsonrpc; charset=utf-8\r\n'),
  ahead: fc.constantFrom('', '\r\n\r\n', 'X-Keepalive: 1\r\n\r\n', 'Content-Length: not-a-number\r\n\r\n'),
});

function spelled(message: unknown, spelling: HeaderSpelling): Buffer {
  const payload = Buffer.from(JSON.stringify(message), 'utf8');
  const header =
    `${spelling.ahead}${spelling.before}` +
    `${spelling.name}${spelling.separator}${payload.length}${spelling.trailing}\r\n` +
    `${spelling.after}\r\n`;
  return Buffer.concat([Buffer.from(header, 'ascii'), payload]);
}

export async function everyHeaderSpellingIsRead(): Promise<void> {
  await fc.assert(
    fc.property(fc.array(fc.tuple(jsonValue, headerSpelling), { maxLength: 6 }), cuts, (messages, points) => {
      const reader = new FrameReader();
      const wire = Buffer.concat(messages.map(([message, spelling]) => spelled(message, spelling)));
      const values = received(reader, chunked(wire, points)).map((found) => {
        if (found.kind !== 'message') assert.fail(`a malformed frame: ${found.reason}`);
        return found.value;
      });
      assert.deepEqual(
        values,
        messages.map(([message]) => carried(message)),
      );
    }),
    { numRuns: 300 },
  );
}

const wirePiece = fc.oneof(
  fc.uint8Array({ maxLength: 64 }).map((bytes) => Buffer.from(bytes)),
  fc
    .constantFrom(
      'Content-Length: ',
      '\r\n',
      '\r\n\r\n',
      '{',
      '}',
      '"',
      '\\',
      '0',
      '12',
      '99999999999',
      'Content-Length: 2\r\n\r\n{}',
      'Content-Length: 5\r\n\r\n"é"',
    )
    .map((text) => Buffer.from(text, 'utf8')),
);

export async function junkNeverEscapesTheContract(): Promise<void> {
  await fc.assert(
    fc.property(fc.array(wirePiece, { maxLength: 64 }), (pieces) => {
      const reader = new FrameReader();
      for (const piece of pieces) {
        let frames: Frame[];
        try {
          frames = reader.push(piece);
        } catch (error) {
          assert.ok(
            error instanceof OversizedStreamError,
            `only the ceiling may throw, not ${String(error)}`,
          );
          return;
        }
        for (const found of frames) {
          assert.ok(found.byteLength >= 0 && found.byteLength <= MAX_MESSAGE_BYTES);
          if (found.kind === 'malformed') assert.notEqual(found.reason, '');
        }
      }
    }),
    { numRuns: 1000 },
  );
}

export async function messagesAfterAFaultyBlockStillArrive(): Promise<void> {
  const faulty = fc.constantFrom(
    'Content-Length: -7\r\n\r\n{"a":1}',
    'Content-Type: x\r\n\r\n{"a":1}',
    'Content-Length: nope\r\n\r\n{"a":1}',
    'Content-Length: 9\r\n\r\n{"s":"é"}',
    'Content-Length: 3\r\n\r\n{"a":1}',
  );
  await fc.assert(
    fc.property(
      fc.array(faulty, { minLength: 1, maxLength: 3 }),
      fc.array(jsonValue, { minLength: 1, maxLength: 5 }),
      cuts,
      (faults, messages, points) => {
        const wire = Buffer.concat([
          ...faults.map((text) => Buffer.from(text, 'utf8')),
          ...messages.map(frame),
        ]);
        const values = received(new FrameReader(), chunked(wire, points))
          .filter((found) => found.kind === 'message')
          .map((found) => found.value);
        assert.deepEqual(values.slice(-messages.length), messages.map(carried));
      },
    ),
    { numRuns: 300 },
  );
}

export function theCeilingHoldsOnBothSides(): void {
  const announced = new FrameReader();
  assert.throws(
    () => announced.push(Buffer.from(`Content-Length: ${MAX_MESSAGE_BYTES + 1}\r\n\r\n`, 'ascii')),
    OversizedStreamError,
  );

  const headerless = new FrameReader();
  assert.throws(() => headerless.push(Buffer.alloc(MAX_MESSAGE_BYTES + 1, 0x20)), OversizedStreamError);

  const largest = frame('a'.repeat(MAX_MESSAGE_BYTES - 2));
  const patient = new FrameReader();
  const half = Math.floor(largest.length / 2);
  assert.deepEqual(patient.push(largest.subarray(0, half)), []);
  const [only, ...rest] = patient.push(largest.subarray(half));
  assert.ok(only);
  assert.deepEqual(rest, []);
  assert.equal(only.kind, 'message');
  assert.equal(only.byteLength, MAX_MESSAGE_BYTES);
}
