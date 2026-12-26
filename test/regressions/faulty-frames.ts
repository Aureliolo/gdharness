import assert from 'node:assert/strict';
import { FrameReader, OversizedStreamError, frame as wireFrame } from '../../src/framing.js';

export function testAFrameReaderRecoversAfterAFaultyBlock(): void {
  const good = Buffer.concat([wireFrame({ id: 1 }), wireFrame({ id: 2 }), wireFrame({ id: 3 })]);
  const valuesOf = (wire: Buffer, size = wire.length): unknown[] => {
    const reader = new FrameReader();
    const found: unknown[] = [];
    for (let at = 0; at < wire.length; at += size) {
      for (const one of reader.push(wire.subarray(at, at + size))) {
        if (one.kind === 'message') found.push(one.value);
      }
    }
    return found;
  };
  const wanted = [{ id: 1 }, { id: 2 }, { id: 3 }];
  assert.deepEqual(valuesOf(Buffer.alloc(0)), []);
  assert.deepEqual(valuesOf(good), wanted);
  assert.deepEqual(valuesOf(good, 1), wanted, 'a message split across every chunk');
  assert.deepEqual(valuesOf(good, 7), wanted);
  const faults = [
    'Content-Length: -7\r\n\r\n{"a":1}',
    'Content-Type: x\r\n\r\n{"a":1}',
    'Content-Length: 9\r\n\r\n{"s":"é"}',
  ];
  for (const fault of faults) {
    const wire = Buffer.concat([Buffer.from(fault, 'utf8'), good]);
    assert.deepEqual(valuesOf(wire), wanted, fault);
    assert.deepEqual(valuesOf(wire, 1), wanted, `${fault} a byte at a time`);
  }
  for (const huge of ['9007199254740993', '99999999999999999999']) {
    assert.throws(
      () => new FrameReader().push(Buffer.from(`Content-Length: ${huge}\r\n\r\n{}`)),
      OversizedStreamError,
      huge,
    );
  }
  const started = performance.now();
  const reader = new FrameReader();
  const long = Buffer.from(`${'x'.repeat(4 * 1024 * 1024)}\r\n\r\n`);
  reader.push(long);
  assert.deepEqual(
    reader.push(wireFrame({ id: 1 })).map((one) => (one.kind === 'message' ? one.value : one.reason)),
    [{ id: 1 }],
  );
  assert.ok(performance.now() - started < 2000, 'a very long block is read in linear time');
}
