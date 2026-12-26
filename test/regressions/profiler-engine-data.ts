import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { shownValue } from '../../src/debug-values.js';
import type { GodotValue } from '../../src/godot-variant.js';
import { containerTypeOf, DebuggerStream, decodeVariant, framedCommand } from '../../src/godot-variant.js';
import { callersOf } from '../../src/profile-callers.js';
import { ProfileAggregate } from '../../src/profile-capture.js';
import type { ProfileTotals } from '../../src/profile-totals.js';
import { projectSourceOf } from '../../src/server/profile.js';
import { sweep } from '../support/sweep.js';
import { checksAnswerNotes } from './profile-answer-notes.js';
import { checksPlacesThatNameAFunction, teams } from './profile-caller-places.js';
import { checksOverheadAndThreadNotes } from './profile-overhead-notes.js';
import { checksPlacesByClass } from './profile-places-by-class.js';
import { checksPropertiesAndSuperCalls } from './profile-property-and-super-calls.js';
import { checksReceiverClasses } from './profile-receiver-classes.js';
import { checksWireDataAndSummedTotals } from './profile-wire-and-totals.js';

export function testTheProfilerReadsWhatTheEngineSends(): void {
  checksWireDataAndSummedTotals();
  checksAnswerNotes();
  checksPlacesThatNameAFunction();
  checksPropertiesAndSuperCalls();
  checksPlacesByClass();
  checksReceiverClasses();
  checksOverheadAndThreadNotes();

  const holder = mkdtempSync(join(tmpdir(), 'gdharness-sources-'));
  try {
    const inside = join(holder, 'project');
    mkdirSync(inside);
    writeFileSync(join(inside, 'lineup.gd'), teams);
    writeFileSync(join(holder, 'outside.gd'), 'func outside() -> void:\n\tpass\n');
    const readInside = projectSourceOf(inside);
    assert.deepEqual(
      [
        readInside('res://lineup.gd') === teams,
        readInside('res://../outside.gd'),
        readInside('res://lineup.tscn::GDScript_x'),
      ],
      [true, null, null],
      'the project script read, the one outside it and the built-in one not',
    );
  } finally {
    sweep(holder);
  }
}

export function testAFrameReadHalfwayAddsNothingToTheTotals(): void {
  const aggregate = new ProfileAggregate(1000, 64);
  const frame = (number: number, rows: GodotValue[]): Parameters<ProfileAggregate['take']>[0] => ({
    message: 'servers:profile_frame',
    thread: 1,
    data: [number, 0, 0, 0, 0, 0, 0, rows.length, ...rows],
  });
  aggregate.take(frame(9, [7, 1, 0.25, 0.3, 0.05]), 1001);
  aggregate.take(frame(10, [7, 2, 0.5, 0.5, 0, 'not a number', 1, 0.1, 0.1, 0]), 1002);
  const read = aggregate.snapshot();
  assert.deepEqual(
    [read.frames, read.unreadable, read.functions['#7']],
    [1, 1, { calls: 1, selfSeconds: 0.25, totalSeconds: 0.3, engineSeconds: 0.05 }],
    JSON.stringify(read),
  );
}

export function testACallSiteTakesTheNumbersOfItsOwnFunction(): void {
  const source = [
    'class_name Outer',
    'func run():',
    '\thelper()',
    'func helper():',
    '\tpass',
    'class Inner:',
    '\tfunc run():',
    '\t\tpass',
    '\tfunc other():',
    '\t\thelper()',
    '',
  ].join('\n');
  const totals = (script: string, withOuterRun: boolean): ProfileTotals => ({
    startedAt: 1,
    lastFrameAt: 2,
    frames: 1,
    complete: false,
    unreadable: 0,
    functions: {
      ...(withOuterRun
        ? { [`${script}::3::Outer.run`]: { calls: 1, selfSeconds: 0.001, totalSeconds: 0.002 } }
        : {}),
      [`${script}::5::Outer.helper`]: { calls: 1, selfSeconds: 0.001, totalSeconds: 0.001 },
      [`${script}::8::Outer.Inner.run`]: { calls: 900, selfSeconds: 5, totalSeconds: 5 },
    },
  });
  const sites = (given: ProfileTotals): (number | string | null | undefined)[][] =>
    callersOf(given, 'helper', [['res://o.gd', source]]).sites.map((one) => [
      one.line,
      one.within,
      one.withinCalls,
    ]);
  assert.deepEqual(
    sites(totals('res://o.gd', true)),
    [
      [3, 'run', 1],
      [10, 'other', undefined],
    ],
    'the site in the outer run reads the outer run, and one in a function with no row reads none',
  );
  assert.deepEqual(
    sites(totals('res://o.gd', false)),
    [
      [3, 'run', undefined],
      [10, 'other', undefined],
    ],
    'an outer run that made no counted call is not given the inner one',
  );
  assert.deepEqual(
    sites(totals('res://O.gd', true)),
    [
      [3, 'run', 1],
      [10, 'other', undefined],
    ],
    'a path spelled in another case is the same script',
  );
}

export function testARealIsShownAsTheEngineHoldsIt(): void {
  const bytes: number[] = [];
  const view = new DataView(new ArrayBuffer(8));
  const u32 = (value: number): void => {
    bytes.push(value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff, (value >>> 24) & 0xff);
  };
  const f32 = (value: number): void => {
    view.setFloat32(0, value, true);
    bytes.push(...new Uint8Array(view.buffer, 0, 4));
  };
  const f64 = (value: number): void => {
    view.setFloat64(0, value, true);
    bytes.push(...new Uint8Array(view.buffer));
  };
  const shown = (inside = false): string => {
    const value = decodeVariant(Uint8Array.from(bytes), true);
    bytes.length = 0;
    return shownValue(value, '', inside);
  };

  u32(20);
  for (const part of [0.1, 0.2, 0.3, 1]) {
    f32(part);
  }
  assert.equal(shown(), 'Color(0.1, 0.2, 0.3, 1)', 'a colour of 32-bit parts');
  u32(5);
  f32(0.1);
  f32(0.2);
  assert.equal(shown(), 'Vector2(0.1, 0.2)', 'a vector of 32-bit reals');
  u32(3);
  f32(0.1);
  assert.equal(shown(), '0.1', 'a 32-bit float');
  u32(3);
  f32(3.4028235e38);
  assert.equal(shown(), '3.4028235e+38', 'the largest float32, in the exponent form that is its text');
  u32(5 | (1 << 16));
  f64(0.1);
  f64(0.2);
  assert.equal(shown(), 'Vector2(0.1, 0.2)', 'and 64-bit reals as they were');

  for (const [float, expected] of [
    [-0, '-0.0'],
    [1e21, '1e+21'],
    [2, '2.0'],
    [1.5, '1.5'],
  ] as const) {
    u32(3 | (1 << 16));
    f64(float);
    assert.equal(shown(), expected, `a 64-bit float ${expected}`);
  }

  u32(28);
  u32(5);
  u32(30);
  u32(2);
  u32(1);
  u32(2);
  u32(28);
  u32(2);
  u32(2);
  u32(1);
  u32(2);
  u32(2);
  u32(35);
  u32(1);
  f32(1);
  f32(2);
  u32(36);
  u32(0);
  u32(34);
  u32(1);
  u32(2);
  bytes.push(...new TextEncoder().encode('a\0'), 0, 0);
  const holder = decodeVariant(Uint8Array.from(bytes), true);
  assert.equal(
    shownValue(holder),
    '[PackedInt32Array([1, 2]), [1, 2], PackedVector2Array([Vector2(1, 2)]), PackedVector3Array([]), PackedStringArray(["a"])]',
  );
  const members = Array.isArray(holder) ? (holder as readonly GodotValue[]) : [];
  assert.deepEqual(
    members.map((member) => containerTypeOf(member)),
    ['PackedInt32Array', undefined, 'PackedVector2Array', 'PackedVector3Array', 'PackedStringArray'],
    'each member says whether it is packed',
  );
  assert.equal(
    shownValue(members[0] ?? null),
    '[1, 2]',
    'and on its own it is its list, its type being beside it',
  );
}

export function testACommandCarriesANumberAsItIs(): void {
  const read = new DebuggerStream().push(
    framedCommand('m', [
      1e300,
      -0,
      2 ** 63,
      2 ** 53 + 2,
      -(2 ** 63),
      2 ** 31,
      -(2 ** 31),
      2.5,
      7,
      2n ** 53n + 3n,
      -(2n ** 63n),
    ]),
  );
  const [first] = read;
  assert.deepEqual(
    first !== undefined && 'message' in first ? first.data : read,
    [
      1e300,
      -0,
      2 ** 63,
      2 ** 53 + 2,
      -(2 ** 63),
      2 ** 31,
      -(2 ** 31),
      2.5,
      7,
      { kind: 'int', values: ['9007199254740995'] },
      { kind: 'int', values: ['-9223372036854775808'] },
    ],
    'each comes back as it was sent',
  );
}

export function testABadLengthKeepsTheMessagesBeforeIt(): void {
  const names = (read: ReturnType<DebuggerStream['push']>): (string | undefined)[] =>
    read.map((one) => ('message' in one ? one.message : undefined));
  const bad = Uint8Array.of(0xff, 0xff, 0xff, 0x7f);
  const together = new DebuggerStream();
  assert.deepEqual(
    names(together.push(Uint8Array.from([...framedCommand('error', [1]), ...bad]))),
    ['error'],
    'a whole message and then a bad length',
  );
  assert.throws(
    () => together.push(Uint8Array.of(1)),
    /a message of 2147483647 bytes, more than the engine sends/,
  );
  assert.throws(() => together.push(Uint8Array.of(1)), /more than the engine sends/, 'and it stays ended');
  const alone = new DebuggerStream();
  assert.deepEqual(alone.push(bad), [], 'a bad length alone has nothing before it');
  assert.throws(() => alone.push(Uint8Array.of(1)), /more than the engine sends/);
}

export function testTheVariantReaderRefusesWithItsReason(): void {
  const word = (value: number): number[] => [
    value & 0xff,
    (value >>> 8) & 0xff,
    (value >>> 16) & 0xff,
    value >>> 24,
  ];
  const refused = (...words: number[]): string => {
    try {
      decodeVariant(Uint8Array.from(words.flatMap(word)));
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
    return 'accepted';
  };
  assert.equal(refused(99), 'a value of type 99, which Godot 4.7 does not have');
  assert.equal(refused(22, 0), 'a node path in the format before 3.0');
  assert.equal(refused(24, 1, 2), 'a full object, which this reader does not take');
  assert.equal(refused(0, 0), '4 bytes left over after the value');
  assert.equal(refused(4), 'a value runs past the end of its message (4 bytes wanted, 0 left)');
  assert.equal(
    refused(...Array.from({ length: 1030 }, () => [28, 1]).flat()),
    'a value nests deeper than the engine allows',
  );

  const framed = (...words: number[]): Uint8Array => {
    const body = words.flatMap(word);
    return Uint8Array.from([...word(body.length), ...body]);
  };
  const unreadable = (chunk: Uint8Array): string | undefined => {
    const [one] = new DebuggerStream().push(chunk);
    return one !== undefined && 'unreadable' in one ? one.unreadable : undefined;
  };
  assert.equal(unreadable(framed(0)), 'a message that is not [message, thread, data]');
  assert.equal(
    unreadable(framed(28, 3, 2, 1, 2, 1, 28, 0)),
    'a message whose name, thread or data is the wrong type',
  );
  assert.equal(unreadable(framed(99)), 'a value of type 99, which Godot 4.7 does not have');
}
