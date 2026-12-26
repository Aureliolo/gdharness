import assert from 'node:assert/strict';
import { shownValue } from '../../src/debug-values.js';
import type { GodotValue } from '../../src/godot-variant.js';
import { containerTypeOf, DebuggerStream, decodeVariant, framedCommand } from '../../src/godot-variant.js';
import {
  frameFunctionsFor,
  ProfileAggregate,
  profilerOn,
  queuedMessagesOf,
  withEngineArguments,
} from '../../src/profile-capture.js';
import { profiledFunctions } from '../../src/profile-rows.js';
import { signatureParts } from '../../src/profile-signatures.js';
import { totals } from '../support/regression/profile-readings.js';

export function checksWireDataAndSummedTotals(): void {
  const bytes: number[] = [];
  const u32 = (value: number): void => {
    bytes.push(value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff, (value >>> 24) & 0xff);
  };
  const putString = (value: string, nul = false): void => {
    const encoded = [...new TextEncoder().encode(value), ...(nul ? [0] : [])];
    u32(encoded.length);
    bytes.push(...encoded, ...Array.from({ length: (4 - (encoded.length % 4)) % 4 }, () => 0));
  };
  u32(28);
  u32(6);
  u32(21);
  putString('res://a.gd::3::f');
  u32(2 | (1 << 16));
  const wide = new DataView(new ArrayBuffer(8));
  wide.setBigInt64(0, 2n ** 40n, true);
  bytes.push(...new Uint8Array(wide.buffer));
  u32(3);
  const narrow = new DataView(new ArrayBuffer(4));
  narrow.setFloat32(0, 0.5, true);
  bytes.push(...new Uint8Array(narrow.buffer));
  u32(34);
  u32(2);
  putString('x', true);
  putString('yz', true);
  u32(27);
  u32(1);
  u32(2);
  u32(1);
  u32(1);
  u32(1);
  u32(5);
  narrow.setFloat32(0, 1, true);
  bytes.push(...new Uint8Array(narrow.buffer));
  narrow.setFloat32(0, 2, true);
  bytes.push(...new Uint8Array(narrow.buffer));
  assert.deepEqual(decodeVariant(Uint8Array.from(bytes)), [
    'res://a.gd::3::f',
    2 ** 40,
    0.5,
    ['x', 'yz'],
    { kind: 'dictionary', entries: [[1, true]] },
    { kind: 'Vector2', values: [1, 2] },
  ]);

  bytes.length = 0;
  u32(28);
  u32(5);
  u32(28 | (1 << 16));
  u32(4);
  u32(2);
  u32(4);
  putString('ash');
  u32(4);
  putString('birch');
  u32(3);
  narrow.setFloat32(0, 1, true);
  bytes.push(...new Uint8Array(narrow.buffer));
  u32(21);
  putString('sn');
  u32(22);
  u32(2 | 0x80000000);
  u32(1);
  u32(1);
  putString('root');
  putString('Body');
  putString('position');
  u32(27 | (1 << 16));
  u32(21);
  u32(1);
  u32(21);
  putString('hp');
  u32(2);
  u32(3);
  const faithful = decodeVariant(Uint8Array.from(bytes), true);
  assert.deepEqual(faithful, [
    ['ash', 'birch'],
    { kind: 'float', values: [1] },
    { kind: 'StringName', values: ['sn'] },
    { kind: 'NodePath', values: ['/root/Body:position'] },
    { kind: 'dictionary', entries: [[{ kind: 'StringName', values: ['hp'] }, 3]] },
  ]);
  const isList = (value: GodotValue): value is readonly GodotValue[] => Array.isArray(value);
  const decoded = isList(faithful) ? faithful : [];
  assert.deepEqual(
    [containerTypeOf(decoded[0] ?? null), containerTypeOf(decoded[4] ?? null)],
    ['Array[String]', 'Dictionary[StringName, Variant]'],
  );
  const plain = decodeVariant(Uint8Array.from(bytes));
  assert.deepEqual(
    isList(plain) ? plain.slice(1, 3) : plain,
    [1, 'sn'],
    'and as plain numbers and strings when it is not to be shown',
  );

  bytes.length = 0;
  const put64 = (value: bigint): void => {
    wide.setBigUint64(0, BigInt.asUintN(64, value), true);
    bytes.push(...new Uint8Array(wide.buffer));
  };
  u32(28);
  u32(4);
  u32(24 | (1 << 16));
  put64(9223372063916427397n);
  u32(2 | (1 << 16));
  put64(2n ** 60n + 1n);
  u32(23);
  put64(2n ** 62n + 3n);
  u32(26);
  putString('done');
  put64(9223372063916427399n);
  const ids = decodeVariant(Uint8Array.from(bytes), true);
  assert.deepEqual(ids, [
    { kind: 'Object', values: ['9223372063916427397'] },
    { kind: 'int', values: ['1152921504606846977'] },
    { kind: 'RID', values: ['4611686018427387907'] },
    { kind: 'Signal', values: ['done', '9223372063916427399'] },
  ]);
  const shownIds = isList(ids) ? ids : [];
  assert.deepEqual(
    [shownValue(shownIds[0] ?? null, 'RefCounted'), shownValue(shownIds[1] ?? null)],
    ['<RefCounted#9223372063916427397>', '1152921504606846977'],
  );

  const command = profilerOn(1536);
  assert.equal(
    new DataView(command.buffer).getUint32(0, true),
    command.length - 4,
    'its length, little-endian',
  );
  assert.deepEqual(decodeVariant(command.subarray(4)), ['profiler:servers', 1, [true, [1536, false]]]);
  assert.deepEqual(decodeVariant(profilerOn(1536, true).subarray(4)), [
    'profiler:servers',
    1,
    [true, [1536, true]],
  ]);

  assert.deepEqual(
    [
      queuedMessagesOf(null),
      queuedMessagesOf('config_version=5\n\n[network]\n\nlimits/debugger/max_queued_messages=4096\n'),
      queuedMessagesOf('config_version=5\n\n[network]\n\nlimits/debugger/max_queued_messages=0\n'),
      queuedMessagesOf('config_version=5\n\n[application]\n\nlimits/debugger/max_queued_messages=4096\n'),
    ],
    [2048, 4096, 2048, 2048],
    "the project's queue when it sets one in [network], the engine's default otherwise",
  );
  assert.deepEqual(
    [frameFunctionsFor(2048), frameFunctionsFor(4096), frameFunctionsFor(100)],
    [1536, 3584, 64],
  );

  const unknownType = Uint8Array.of(12, 0, 0, 0, 28, 0, 0, 0, 1, 0, 0, 0, 99, 0, 0, 0, 0, 0, 0, 0);
  const joined = Uint8Array.from([
    ...framedCommand('first', [1]),
    ...unknownType.subarray(0, 16),
    ...framedCommand('second', ['two']),
  ]);
  new DataView(joined.buffer).setUint32(framedCommand('first', [1]).length, 12, true);
  const stream = new DebuggerStream();
  const read = [...joined].flatMap((byte) => stream.push(Uint8Array.of(byte)));
  assert.deepEqual(
    read.map((one) => ('message' in one ? [one.message, one.data] : 'unreadable')),
    [['first', [1]], 'unreadable', ['second', ['two']]],
    JSON.stringify(read),
  );

  const aggregate = new ProfileAggregate(1000, 3);
  const take = (message: string, data: GodotValue[]): void => {
    aggregate.take({ message, thread: 1, data }, 2000);
  };
  take('servers:function_signature', ['res://w.gd::6::Work.square', 0]);
  take('servers:function_signature', ['res://w.gd::10::Work.busy', 1]);
  const frame = (calls: number, numbered = 7): GodotValue[] => [
    numbered,
    0.016,
    0.01,
    0,
    0.016,
    0.004,
    1,
    'physics_2d',
    4,
    'step',
    0.001,
    'flush',
    0,
    10,
    0,
    calls,
    0.002,
    0.002,
    0,
    1,
    1,
    0.001,
    0.003,
    0,
  ];
  take('servers:profile_frame', frame(100));
  take('servers:profile_frame', frame(50, 9));
  take('servers:profile_frame', [1, 2, 3]);
  const summed = aggregate.snapshot();
  assert.deepEqual(
    [
      summed.frames,
      summed.complete,
      summed.unreadable,
      summed.functions['res://w.gd::6::Work.square']?.calls,
    ],
    [2, false, 1, 150],
    JSON.stringify(summed),
  );
  assert.deepEqual([summed.firstFrame, summed.lastFrame], [7, 9], JSON.stringify(summed));
  take('servers:profile_total', [9, 0, 0, 0, 0, 0, 0, 5, 0, 200, 0.5, 0.5, 0]);
  const whole = aggregate.snapshot();
  assert.deepEqual(
    [whole.complete, Object.keys(whole.functions), whole.functions['res://w.gd::6::Work.square']?.calls],
    [true, ['res://w.gd::6::Work.square'], 200],
    'the total is what the frames add up to, so it replaces them',
  );
  assert.deepEqual(
    [summed.cappedFrames, whole.totalCapped],
    [0, false],
    'two functions a frame is under three',
  );

  const tight = new ProfileAggregate(1000, 2);
  const into = (message: string, data: GodotValue[]): void => {
    tight.take({ message, thread: 1, data }, 2000);
  };
  into('servers:function_signature', ['res://w.gd::6::Work.square', 0]);
  into('servers:profile_frame', frame(1));
  into('servers:profile_frame', [...frame(1).slice(0, 13), 5, 0, 1, 0.002, 0.002, 0]);
  const tightFrames = tight.snapshot();
  assert.deepEqual(
    [tightFrames.cappedFrames, tightFrames.frameFunctions, Object.keys(tightFrames.functions).toSorted()],
    [1, 2, ['#1', 'res://w.gd::6::Work.square']],
    'one of the two frames at the cap, and the function never named kept as #1',
  );
  into('servers:profile_total', [9, 0, 0, 0, 0, 0, 0, 10, 0, 2, 0.5, 0.5, 0, 1, 1, 0.1, 0.1, 0]);
  assert.equal(tight.snapshot().totalCapped, true, 'and totals at the cap are said to be');

  const overflow = (count: number): GodotValue[] => [
    0,
    0,
    1,
    20,
    '',
    '',
    0,
    'TOO_MANY_MESSAGES',
    `Too many messages! ${count} messages were dropped. Profiling might misbheave, try raising 'network/limits/debugger/max_queued_messages' in project setting.`,
    false,
    0,
  ];
  const lossy = new ProfileAggregate(1000, 2);
  assert.equal(lossy.snapshot().dropped, undefined, 'nothing dropped is left out');
  lossy.take({ message: 'error', thread: 1, data: overflow(12) }, 2000);
  lossy.take(
    { message: 'error', thread: 1, data: [0, 0, 1, 20, 'res://w.gd', 'f', 3, 'oops', '', false, 0] },
    2000,
  );
  lossy.take({ message: 'error', thread: 1, data: overflow(3) }, 2000);
  assert.equal(lossy.snapshot().dropped, 15, JSON.stringify(lossy.snapshot()));

  assert.deepEqual(signatureParts('res://w.gd::10::Work.busy'), {
    script: 'res://w.gd',
    line: 10,
    function: 'Work.busy',
  });
  assert.deepEqual(signatureParts('res://s.tscn::GDScript_ab::7::f(lambda)'), {
    script: 'res://s.tscn::GDScript_ab',
    line: 7,
    function: 'f(lambda)',
  });

  const table = profiledFunctions(
    totals({
      'res://a.gd::1::slow': { calls: 1, selfSeconds: 0.5, totalSeconds: 0.9 },
      'res://a.gd::2::fast': { calls: 9, selfSeconds: 0.1, totalSeconds: 0.1 },
      'res://a.gd::3::inside': { calls: 0, selfSeconds: 99, totalSeconds: 99 },
      'res://a.gd::4::mid': { calls: 2, selfSeconds: 0.3, totalSeconds: 0.4 },
    }),
    2,
  );
  assert.deepEqual(
    [table.functions.map((one) => one.function), table.omitted, table.counted, table.scriptMs],
    [['slow', 'mid'], 1, 3, 900],
    'by self time; the function the profiler started inside is not counted, nor its time',
  );

  assert.deepEqual(withEngineArguments(['--path', 'p', '--', '--level=2'], ['--remote-debug', 'x']), [
    '--path',
    'p',
    '--remote-debug',
    'x',
    '--',
    '--level=2',
  ]);
  assert.deepEqual(withEngineArguments(['--path', 'p'], ['--x']), ['--path', 'p', '--x']);
}
