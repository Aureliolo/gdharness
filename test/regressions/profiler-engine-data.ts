import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { shownValue } from '../../src/game-debugger.js';
import { callSitesOf, enclosingFunction } from '../../src/gdscript-source.js';
import type { GodotValue } from '../../src/godot-variant.js';
import { containerTypeOf, DebuggerStream, decodeVariant, framedCommand } from '../../src/godot-variant.js';
import type { ProfileTotals, SourceOf } from '../../src/script-profile.js';
import {
  callersOf,
  frameFunctionsFor,
  ProfileAggregate,
  profiledFunctions,
  profilerOn,
  propertyOf,
  queuedMessagesOf,
  signatureParts,
  UNNAMED_PREFIX,
  withEngineArguments,
} from '../../src/script-profile.js';
import { profileAnswer, profileOnStart, projectSourceOf } from '../../src/server/profile.js';
import { get } from '../support/json.js';
import { sweep } from '../support/sweep.js';

/**
 * The profiler's reading of the engine's wire format, its sums and its answer, without an engine.
 *
 * The bytes are built here as `core/io/marshalls.cpp` writes them at 4.7.2, in the shapes the engine
 * actually uses, which are not the ones this server writes: names as StringName (21) rather than
 * String, floats as 32-bit where that loses nothing, an int past 32 bits with its flag, and a packed
 * string array whose lengths count a trailing NUL. The answer is rendered in every state it has, so
 * a sentence only one state reaches is read before somebody is handed it.
 */
export function testTheProfilerReadsWhatTheEngineSends(): void {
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

  // A game's own value, decoded to be shown: an Array[String], a float that is whole, a StringName
  // and a NodePath, each kept as what it is, and a Dictionary[StringName, Variant].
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

  // A RefCounted's id, which runs past what a number holds, a script's int as large, a RID and a
  // signal's object, each to its last digit.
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

  // The command decodes back to what the game checks: a String name, thread 1, then the data.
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

  // The most functions a frame may carry, kept below the game's debugger queue, which drops the
  // messages naming functions past its size: the engine's default queue, and a project's own.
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

  // Messages however the reads cut them, and one this reader cannot take skipped on its own.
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

  // Frames summed per function past the servers' section, and the engine's totals replacing them.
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
    0.0,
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
  // The game's own numbers for the frames read, which the unreadable one does not move.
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

  // A frame carrying as many as were asked for is counted, since the engine left out the rest. A
  // function whose naming message never came is kept under its number.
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

  // What the game's debugger queue dropped, as the engine reports it once the queue has room: an
  // error message whose fields are the engine's OutputError, the count in its description. Another
  // error the game reported is not a drop.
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

  const totals = (functions: ProfileTotals['functions']): ProfileTotals => ({
    startedAt: 0,
    lastFrameAt: 10,
    frames: 3,
    complete: true,
    unreadable: 0,
    engineCalls: true,
    functions,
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

  const answer = (reading: Partial<Parameters<typeof profileAnswer>[0]>): Record<string, unknown> =>
    profileAnswer(
      { through: 'gdharness', running: false, totals: null, coveredMs: 0, runtimeAddon: true, ...reading },
      30,
    );
  const say = (reading: Partial<Parameters<typeof profileAnswer>[0]>): string =>
    String(answer(reading)['note']);
  assert.match(say({ running: true }), /^The game has not connected to the profiler yet/);
  assert.match(say({}), /^The game never connected to the profiler, so nothing was measured/);
  assert.equal(
    answer({ totals: totals({}) })['note'],
    undefined,
    'the engine’s own totals need nothing said',
  );
  assert.match(
    say({ totals: { ...totals({}), engineCalls: false } }),
    /^Calls through engine methods, such as callv, stay in the caller's selfMs.*engineCalls: true/,
    'a profile without timed native calls says where the callv time went and how to time it apart',
  );
  assert.match(
    say({ totals: (({ engineCalls: _off, ...rest }) => rest)(totals({})) }),
    /engineCalls: true/,
    'a profile written without the field reads as untimed',
  );
  // Where the frames begin and whether any between them went missing, from the game's own numbers.
  // A run without the runtime addon on a loaded runner summed 12 of its scene's 30 frames, and
  // nothing in the answer said which 12.
  const numbered = (firstFrame: number, lastFrame: number, frames: number, runtimeAddon = false): string =>
    say({ runtimeAddon, totals: { ...totals({}), complete: false, firstFrame, lastFrame, frames } });
  assert.match(
    numbered(18, 29, 12),
    / The profiler came on at the game's frame 18, so its first 18 frames are not in these, the main scene's _ready among them: without the runtime addon nothing holds the game's start until the profiler is on\./,
  );
  assert.match(
    numbered(1, 29, 29, true),
    / The profiler came on at the game's frame 1, so its first frame is not in these, the main scene's _ready among them\.(?: |$)/,
  );
  assert.match(
    numbered(0, 29, 27),
    / 3 of the game's frames between the first and the last that arrived did not arrive, so their script time is not in these\./,
  );
  assert.match(numbered(0, 29, 29), / One of the game's frames between the first and the last/);
  assert.doesNotMatch(
    numbered(0, 29, 30),
    /came on at the game's frame|did not arrive/,
    'all 30 from the start',
  );
  assert.match(
    numbered(0, 29, 30),
    /^These are the 30 frames that arrived, summed/,
    'which still says what it is',
  );
  // Totals with the game still going: something switched the profiler off early, and what can have
  // depends on who is the game's debugger.
  assert.match(
    say({ running: true, totals: totals({}) }),
    /^The engine's totals arrived while the game is still running, which it sends only when the profiler is switched off, so the game itself, through EngineDebugger, switched it off before the game ended\. They cover the run up to then and nothing after\.$/,
  );
  assert.match(
    say({ running: true, totals: totals({}), through: 'editor' }),
    /so the editor's Profiler tab or the game itself, through EngineDebugger, switched it off/,
  );
  const partial = { ...totals({}), complete: false };
  assert.match(
    say({ running: true, totals: partial }),
    /^The run is still going, so these are the 3 frames summed so far, written at most half a second behind\.$/,
  );
  assert.match(say({ running: true, totals: partial, through: 'editor' }), /summed so far\.$/);
  assert.match(say({ totals: { ...partial, frames: 1 } }), /^These are the one frame that arrived, summed/);
  // An ended run without totals: why they did not come, and what that leaves out, which is told
  // apart from data lost because it can be nothing at all.
  assert.match(
    say({ totals: partial }),
    /^These are the 3 frames that arrived, summed, without the engine's own totals, which it sends only when the profiler is switched off\. The runtime addon switches the profiler off as the game quits, and did not here, for one of three reasons\. It may no longer have been running in this game by then, which a project can arrange for some scenes\. The game may have ended without taking its tree down, as a crash or a kill does\. Or the totals did not reach the debugger before the game exited, which the game then says in its output\. Not in them is any script time after the last frame sent: a frame still queued as the game exited, .* and what scripts did as it quit, such as in _exit_tree\. That can be nothing: a scene that does its work in _ready and quits has all of it in its first frame\.$/,
  );
  assert.doesNotMatch(
    say({ totals: partial }),
    /setup installs it|no gdharness runtime addon/,
    'a project with the addon is not told to install it',
  );
  // The engine said its queue dropped messages, which is then the reason rather than three guesses.
  for (const [dropped, said] of [
    [1, 'one message'],
    [40, '40 messages'],
  ] as const) {
    assert.match(
      say({ totals: { ...partial, dropped } }),
      new RegExp(
        `^These are the 3 frames that arrived, summed, without the engine's own totals, which it sends only when the profiler is switched off\\. The game's debugger queue dropped ${said}, the engine reported, and those can be a frame or the totals: the queue holds as many as the project's network/limits/debugger/max_queued_messages, and raising it makes room\\. Not in them is any script time`,
      ),
    );
  }
  assert.doesNotMatch(say({ totals: { ...partial, dropped: 2 } }), /did not here/);
  assert.match(
    say({ totals: partial, runtimeAddon: false }),
    /switched off\. This project has no gdharness runtime addon, .*: setup installs it\. Not in them is any script time/,
  );
  assert.match(
    say({ totals: { ...partial, frames: 0 } }),
    /ended before a frame of the profile reached this server: .* The runtime addon switches the profiler off as the game quits, and did not here/,
  );
  assert.match(
    say({ totals: { ...partial, frames: 0 }, runtimeAddon: false, through: 'editor' }),
    /ended before a frame of the profile reached the editor.*This project has no gdharness runtime addon/,
  );
  assert.match(
    say({ totals: { ...totals({}), unreadable: 1 } }),
    /^1 message from the game could not be read/,
  );
  assert.match(
    say({ totals: { ...totals({}), unreadable: 2 } }),
    /^2 messages from the game could not be read/,
  );
  // A run still inside the frame its work is in, which has sent nothing and is not a profiler that
  // failed. And a run past it, whose frames are summed so far.
  assert.match(
    say({ running: true, totals: { ...partial, frames: 0 } }),
    /^The profiler is on and the game has not finished its first frame yet: .*the engine's own totals arrive when the game quits\.$/,
  );
  assert.match(say({ running: true, totals: { ...partial, frames: 1 } }), /one frame summed so far/);

  // What the cap leaves out, said for each way it can: some frames, every frame, the totals. And
  // nothing for a profile that never reached it or one read off a keeper older than the cap.
  const atCap = { ...partial, frameFunctions: 1536, cappedFrames: 1, totalCapped: false };
  assert.match(
    say({ running: true, totals: atCap }),
    /1 of the 3 frames carried the most functions the profiler asks for in one, 1536, so the functions with the least time in it are not counted there: 1536 is kept below the game's debugger queue \(network\/limits\/debugger\/max_queued_messages\)/,
  );
  assert.match(
    say({ running: true, totals: { ...atCap, cappedFrames: 3 } }),
    /All 3 frames carried .* in them/,
  );
  assert.match(say({ running: true, totals: { ...atCap, frames: 1 } }), /The one frame carried .* in it/);
  assert.match(
    say({ totals: { ...totals({}), frameFunctions: 1536, cappedFrames: 0, totalCapped: true } }),
    /^The engine's totals carried the most functions the profiler asks for, 1536, so the functions with the least time are not in them/,
  );
  // At the cap with the last function kept timed, something with time can be past it. With it
  // untimed, nothing past it took any. game-b's totals reached 1536 with 324 functions counted, the rest
  // compiled and never run, and the note said functions with time were missing.
  const atTheCap = (lastSeconds: number): ProfileTotals => ({
    ...totals({
      'res://squads.gd::4::Squads.busy': { calls: 10, selfSeconds: 0.4, totalSeconds: 0.4 },
      'res://squads.gd::9::Squads.idle': { calls: 0, selfSeconds: lastSeconds, totalSeconds: lastSeconds },
    }),
    frameFunctions: 1536,
    cappedFrames: 0,
    totalCapped: true,
  });
  assert.match(
    say({ totals: atTheCap(0.001) }),
    /1536, so the functions with the least time are not in them/,
  );
  assert.match(
    say({ totals: atTheCap(0) }),
    /^The engine's totals carried the most functions the profiler asks for, 1536, and the last of them took no measurable time, so neither did any left out: the time is all here/,
  );
  assert.equal(
    answer({ totals: { ...totals({}), frameFunctions: 1536, cappedFrames: 4, totalCapped: false } })['note'],
    undefined,
    'totals under the cap make the capped frames before them moot',
  );
  assert.doesNotMatch(say({ running: true, totals: { ...atCap, cappedFrames: 0 } }), /carried the most/);
  assert.doesNotMatch(say({ running: true, totals: { ...partial, cappedFrames: 2 } }), /carried the most/);
  assert.match(
    say({
      totals: totals({
        '#2155': { calls: 880, selfSeconds: 0.2, totalSeconds: 0.3 },
        '#2386': { calls: 60, selfSeconds: 0.01, totalSeconds: 0.01 },
        '#99': { calls: 0, selfSeconds: 9, totalSeconds: 9 },
        'res://a.gd::1::f': { calls: 1, selfSeconds: 0.1, totalSeconds: 0.1 },
      }),
    }),
    /^2 functions arrived without their names, shown as # and the number the engine gave them: .*They are script functions of the game/,
  );

  assert.equal(profileOnStart(false, 'gdharness', true), undefined, 'a start that did not ask says nothing');
  assert.match(
    String(profileOnStart(true, 'editor', true)?.totals),
    /^On from the game's start, through the editor's debugger session\. .*replace the sum when the game quits\.$/,
  );
  assert.match(
    String(profileOnStart(true, 'gdharness', false)?.totals),
    /through the process that keeps the run\. .*which takes the runtime addon: without it the frames that arrived before the exit are what is kept\.$/,
  );

  // Where a lambda is written and who names a function, off source shaped like a real project's: a
  // lambda whose body is on lines of its own, a string holding a line that begins with func, a
  // function written on one line, an inner class, and lambdas at a class's own level.
  const teams = [
    'class_name Lineup',
    'extends Node',
    '',
    'var by_strength := func(a, b): return a < b',
    'var named := "_sorted_by"',
    '',
    '',
    'func _sorted_by(people: Array, key: Callable) -> Array:',
    '\tpeople.sort_custom(func(a, b): return key.call(a) > key.call(b))',
    '\treturn people',
    '',
    '',
    'func _joins_up(people: Array) -> Array:',
    '\tvar ranked := _sorted_by(people, _strength)',
    '\tfor one in ranked:',
    '\t\tvar note := """',
    'func fake():',
    '"""',
    '\t\tvar pick := func pick_one(x):',
    '',
    '\t\t\treturn _sorted_by([x], _strength)',
    '\t\tpick.call(one)',
    '\treturn ranked',
    '',
    '',
    'static func _teams_among(c: Lineup) -> Array: return c._sorted_by([], c._strength)',
    '',
    '',
    'func _strength(_one: Variant) -> int:',
    '\tvar later := _sorted_by  # _sorted_by( in a comment',
    '\treturn 0 if later else 1',
    '',
    '',
    'class Inner:',
    '\tfunc sort(xs: Array) -> void:',
    '\t\txs.sort_custom(func(a, b): return a < b)',
    '',
    '\tvar inner_lambda := func(): pass',
    '',
  ].join('\n');
  assert.deepEqual(
    [9, 14, 21, 26, 36, 4, 38, 99].map((line) => enclosingFunction(teams, line)),
    ['_sorted_by', '_joins_up', '_joins_up', '_teams_among', 'sort', null, null, null],
    'each line in the named function written around it, and none for a line at a class level',
  );
  const other = [
    'class_name Other',
    '',
    'func _sorted_by(x: Array) -> Array:',
    '\treturn x',
    '',
    '',
    'func send_out(c: Lineup) -> void:',
    '\tc._sorted_by([], c._strength)',
    '',
    '',
    'func _joins_up() -> void:',
    '\t_sorted_by([])',
    '',
  ].join('\n');
  const teamTotals = totals({
    'res://lineup.gd::9::Lineup._sorted_by': { calls: 716, selfSeconds: 0.9, totalSeconds: 1.8 },
    'res://lineup.gd::9::Lineup.<anonymous lambda>(lambda)': {
      calls: 16000,
      selfSeconds: 0.4,
      totalSeconds: 0.4,
    },
    'res://lineup.gd::14::Lineup._joins_up': { calls: 581, selfSeconds: 0.1, totalSeconds: 1.5 },
    'res://lineup.gd::26::Lineup._teams_among': { calls: 10, selfSeconds: 0.05, totalSeconds: 2 },
    'res://lineup.gd::21::Lineup.pick_one(lambda)': { calls: 581, selfSeconds: 0.02, totalSeconds: 0.5 },
    'res://other.gd::4::Other._sorted_by': { calls: 5, selfSeconds: 0.01, totalSeconds: 0.01 },
  });
  const sourceOf = (script: string): string | null => (script === 'res://lineup.gd' ? teams : null);
  assert.deepEqual(
    profiledFunctions(teamTotals, 10, sourceOf).functions.map((one) => [one.function, one.within]),
    [
      ['Lineup._sorted_by', undefined],
      ['Lineup.<anonymous lambda>(lambda)', '_sorted_by'],
      ['Lineup._joins_up', undefined],
      ['Lineup._teams_among', undefined],
      ['Lineup.pick_one(lambda)', '_joins_up'],
      ['Other._sorted_by', undefined],
    ],
    'the lambda placed in the function it is written in, and nothing added to a named function',
  );
  assert.equal(
    profiledFunctions(teamTotals, 10).functions[1]?.within,
    undefined,
    'and a lambda whose script cannot be read is left as the engine named it',
  );
  const scripts = [
    ['res://lineup.gd', teams],
    ['res://other.gd', other],
  ] as const;
  const found = callersOf(teamTotals, '_sorted_by', scripts);
  assert.deepEqual(
    found.sites.map((one) => [
      one.script,
      one.line,
      one.within,
      one.called,
      one.withinCalls,
      one.withinTotalMs,
    ]),
    [
      ['res://lineup.gd', 26, '_teams_among', true, 10, 2000],
      ['res://lineup.gd', 14, '_joins_up', true, 581, 1500],
      ['res://lineup.gd', 21, '_joins_up', true, 581, 1500],
      ['res://lineup.gd', 30, '_strength', false, undefined, undefined],
      ['res://other.gd', 8, 'send_out', true, undefined, undefined],
      ['res://other.gd', 12, '_joins_up', true, undefined, undefined],
    ],
    'every place in code naming it, by the time of the function each is in; not its declarations, the string or the comment',
  );
  assert.deepEqual(
    [found.target.map((one) => one.function), found.omitted],
    [['Lineup._sorted_by', 'Other._sorted_by'], 0],
    "the rows of every function by that name, since a bare name does not say which class's",
  );
  assert.deepEqual(
    callersOf(teamTotals, 'Lineup._sorted_by', scripts).target.map((one) => one.function),
    ['Lineup._sorted_by'],
    "and Class.name picks out the one class's",
  );
  const manyCalls = [
    'func many() -> void:',
    ...Array.from({ length: 41 }, () => '\t_sorted_by([], _strength)'),
  ].join('\n');
  const capped = callersOf(teamTotals, '_sorted_by', [['res://many.gd', manyCalls]]);
  assert.deepEqual(
    [capped.sites.length, capped.omitted, capped.sites.at(-1)?.line],
    [40, 1, 41],
    'forty places and the count of the rest',
  );

  const withCallers = (name: string, from: readonly (readonly [string, string])[]): string =>
    String(get(answer({ totals: teamTotals, callersOf: { name, scripts: () => from } }), 'callers', 'note'));
  assert.match(withCallers('_sorted_by', scripts), /^Found by name in the project's scripts/);
  assert.match(withCallers('_sorted_by', []), /^No script in the project names _sorted_by in code/);
  assert.match(
    withCallers('_strength', scripts),
    /The profile counts no call of _strength, so none of these places ran it while the profiler was on: withinCalls says the function a place is in ran, not that the line did\.$/,
  );
  // Places in functions that ran, and still no row: the line did not run, or the function fell past
  // the cap, or its name never arrived, each said only when this profile could have done it.
  // Reported from game-a: a method with callers at withinCalls 14 and 6.
  const noted = (shaped: Partial<ProfileTotals>): string =>
    String(
      get(
        answer({
          totals: { ...teamTotals, ...shaped },
          callersOf: { name: '_strength', scripts: () => scripts },
        }),
        'callers',
        'note',
      ),
    );
  assert.match(
    noted({ complete: false, frameFunctions: 64, cappedFrames: 2 }),
    /The profile counts no call of _strength: either none of these places ran it while the profiler was on: withinCalls says the function a place is in ran, not that the line did, or its calls took too little time to be among the 64 functions a frame carried\.$/,
  );
  assert.match(
    noted({ frameFunctions: 64, totalCapped: true }),
    /, or its calls took too little time to be among the 64 functions the engine's totals carried\.$/,
  );
  assert.match(
    noted({ frameFunctions: 64, totalCapped: false, cappedFrames: 2 }),
    /, so none of these places ran it/,
    "the engine's totals stand in for the frames once they arrive, so only their cap counts",
  );
  const withUnnamed = (count: number): string =>
    noted({
      functions: {
        ...teamTotals.functions,
        ...Object.fromEntries(
          Array.from({ length: count }, (_, index) => [
            `${UNNAMED_PREFIX}${index + 1}`,
            { calls: 3, selfSeconds: 0.001, totalSeconds: 0.001 },
          ]),
        ),
      },
    });
  assert.match(withUnnamed(1), /, or it is the function whose name never arrived\.$/);
  assert.match(withUnnamed(3), /, or it is one of the 3 functions whose name never arrived\.$/);
  assert.match(
    noted({
      complete: false,
      frameFunctions: 64,
      cappedFrames: 1,
      functions: {
        ...teamTotals.functions,
        [`${UNNAMED_PREFIX}9`]: { calls: 1, selfSeconds: 0, totalSeconds: 0 },
      },
    }),
    /the line did, or its calls took too little time to be among the 64 functions a frame carried, or it is the function whose name never arrived\.$/,
  );

  // A property's get and set blocks, as the compiler names them, which no script calls by name: a
  // place naming the property runs them. Asked by either block's name or the property's, the rows
  // are both blocks' and the places are the property's. Reported from game-a and game-b, whose
  // tables named the blocks, such as `Metronome.@tempo_getter`.
  assert.deepEqual(
    [
      '@tempo_getter',
      'Metronome.@tempo_setter',
      'Span.@drains_and_floods_getter',
      'tempo',
      'Clock.@tempo',
      'getter',
    ].map(propertyOf),
    ['tempo', 'tempo', 'drains_and_floods', null, null, null],
  );
  // The blocks name the property itself, as game-b's do: inside them that is the value stored,
  // which the engine reads and writes without running them, so those lines are not places. Each
  // place says whether it writes, which runs the set block, or reads. Reported from game-b as
  // #1020: every place read called: false, the setter's own assignment among them.
  const clock = [
    'class_name Metronome',
    '',
    'var tempo: int = 1:',
    '\tget:',
    '\t\treturn tempo',
    '\tset(value):',
    '\t\ttempo = value',
    '',
    '',
    'func beat() -> int:',
    '\ttempo += 1',
    '\treturn tempo',
    '',
  ].join('\n');
  const stage = [
    'func open(clock: Metronome) -> void:',
    '\tclock.tempo = 3',
    '\tprint(clock.tempo == 3)',
    '',
  ].join('\n');
  const clocked = totals({
    'res://addons/gdharness_runtime/runtime_autoload.gd::310::_profiler_probe': {
      calls: 10_000,
      selfSeconds: 0.02,
      totalSeconds: 0.02,
    },
    'res://clock.gd::5::Metronome.@tempo_getter': { calls: 40, selfSeconds: 0.001, totalSeconds: 0.001 },
    'res://clock.gd::7::Metronome.@tempo_setter': { calls: 40_000, selfSeconds: 0.1, totalSeconds: 0.1 },
    'res://clock.gd::11::Metronome.beat': { calls: 40, selfSeconds: 0.2, totalSeconds: 0.3 },
  });
  assert.deepEqual(
    profiledFunctions(clocked, 10).functions.map((one) => [one.function, one.property, one.overheadMs]),
    [
      ['Metronome.beat', undefined, undefined],
      ['Metronome.@tempo_setter', 'tempo', 80],
      ['Metronome.@tempo_getter', 'tempo', undefined],
    ],
    'each block carries its property, and the setter is mostly the profiler',
  );
  const scriptsOfTheClock: [string, string][] = [
    ['res://clock.gd', clock],
    ['res://stage.gd', stage],
  ];
  for (const asked of ['Metronome.@tempo_getter', 'Metronome.tempo', '@tempo_setter', 'tempo']) {
    const ofTheClock = callersOf(clocked, asked, scriptsOfTheClock);
    assert.deepEqual(
      [
        ofTheClock.property,
        // The rows as the table has them, the profiler's share included: #1019 had it dropped here.
        ofTheClock.target.map((one) => [one.function, one.overheadMs]),
        ofTheClock.sites.map((one) => [
          one.script,
          one.line,
          one.within,
          one.access,
          one.called,
          one.withinCalls,
        ]),
      ],
      [
        true,
        [
          ['Metronome.@tempo_setter', 80],
          ['Metronome.@tempo_getter', undefined],
        ],
        [
          ['res://clock.gd', 11, 'beat', 'write', undefined, 40],
          ['res://clock.gd', 12, 'beat', 'read', undefined, 40],
          ['res://stage.gd', 2, 'open', 'write', undefined, undefined],
          ['res://stage.gd', 3, 'open', 'read', undefined, undefined],
        ],
      ],
      `asked as ${asked}`,
    );
  }
  assert.deepEqual(
    callersOf(clocked, 'Other.tempo', scriptsOfTheClock).target,
    [],
    "another class's property of that name is not this one",
  );
  // Every compound assignment writes, and a comparison does not. Inside the block, the name on
  // another object is that object's property and runs its set block, so it is a place.
  const assigned = [
    'var level: int = 0:',
    '\tset(value):',
    '\t\tlevel = value',
    '\t\ttwin.level = value',
    'var twin: Node',
    '',
    '',
    'func shift() -> void:',
    ...['=', '+=', '-=', '*=', '/=', '%=', '**=', '<<=', '>>=', '&=', '|=', '^='].map(
      (op) => `\tlevel ${op} 2`,
    ),
    '\tprint(level == 2, level != 2, level <= 2, level >= 2)',
    '',
  ].join('\n');
  assert.deepEqual(
    callSitesOf(assigned, 'level', true).map((one) => [one.line, one.access]),
    [
      [4, 'write'],
      ...Array.from({ length: 12 }, (_, index) => [index + 9, 'write']),
      [21, 'read'],
      [21, 'read'],
      [21, 'read'],
      [21, 'read'],
    ],
  );
  // And a function asked about is still called or passed on, with no access.
  assert.deepEqual(
    callSitesOf('func a() -> void:\n\tb()\n\tvar c := b\n\n\nfunc b() -> void:\n\tpass\n', 'b').map((one) => [
      one.line,
      one.called,
      one.access,
    ]),
    [
      [2, true, undefined],
      [3, false, undefined],
    ],
  );
  const noteFor = (name: string): string =>
    String(
      get(
        answer({ totals: clocked, callersOf: { name, scripts: () => scriptsOfTheClock } }),
        'callers',
        'note',
      ),
    );
  assert.match(
    noteFor('Metronome.tempo'),
    / It is a property, so each place says whether it writes it \(access write\), which runs its set block, or reads it \(access read\), which runs its get block: .* so those lines are not listed\.$/,
  );
  assert.doesNotMatch(noteFor('beat'), /It is a property/, 'a function is not said to be one');

  // A super call is in its caller's self time as well as in the overridden function's row, so the
  // rows calling super are marked: each way of writing one, and the places that only look like one.
  const overrides = [
    'class_name Run',
    'extends Stowed',
    '',
    '',
    'func _begin_match(a: int) -> int:',
    '\tvar got := super(a)',
    '\treturn got',
    '',
    '',
    'func _begin_other() -> void:',
    '\tsuper._begin_match(1)',
    '',
    '',
    'func one_line() -> int: return super.one_line() + 1',
    '',
    '',
    'func only_said() -> void:',
    '\tprint("super(a) in a string")  # super(a) in a comment',
    '',
    '',
    'func in_a_lambda() -> void:',
    '\tvar later := func(): return super.in_a_lambda()',
    '\tlater.call()',
    '',
    '',
    'func in_a_long_lambda() -> void:',
    '\tvar later := func():',
    '\t\tsuper.in_a_long_lambda()',
    '\tlater.call()',
    '',
    '',
    'func _supervise() -> void:',
    '\tsupervisor.super_x(my_super(1))',
    '',
  ].join('\n');
  const overrideRows = (lines: readonly (readonly [number, string])[]): ProfileTotals =>
    totals(
      Object.fromEntries(
        lines.map(([line, name], at) => [
          `res://overrides.gd::${line}::Run.${name}`,
          { calls: 1, selfSeconds: 0.1 * (lines.length - at), totalSeconds: 1 },
        ]),
      ),
    );
  const overridden = overrideRows([
    [6, '_begin_match'],
    [11, '_begin_other'],
    [14, 'one_line'],
    [18, 'only_said'],
    [22, 'in_a_lambda'],
    [22, '<anonymous lambda>(lambda)'],
    [27, 'in_a_long_lambda'],
    [28, '<anonymous lambda>(lambda)'],
    [33, '_supervise'],
  ]);
  const overrideSource = (script: string): string | null =>
    script === 'res://overrides.gd' ? overrides : null;
  assert.deepEqual(
    profiledFunctions(overridden, 20, overrideSource).functions.map((one) => [
      one.line,
      one.function,
      one.selfIncludesSuper,
    ]),
    [
      [6, 'Run._begin_match', true],
      [11, 'Run._begin_other', true],
      [14, 'Run.one_line', true],
      [18, 'Run.only_said', undefined],
      [22, 'Run.in_a_lambda', undefined],
      [22, 'Run.<anonymous lambda>(lambda)', true],
      [27, 'Run.in_a_long_lambda', undefined],
      [28, 'Run.<anonymous lambda>(lambda)', true],
      [33, 'Run._supervise', undefined],
    ],
    'super( and super.name( in the body, on its header line or in a lambda; not in a comment, a string, a lambda written in the function, or a longer name holding super',
  );
  assert.match(
    String(answer({ totals: overridden, sourceOf: overrideSource })['note']),
    /^5 functions call through super, marked selfIncludesSuper: the engine takes a call to another script function or an engine method out of the caller's self time, but not a super call, so their selfMs holds the overridden function's time, which that function's own row counts again\. Self time therefore cannot be added along an override chain, and scriptMs counts the time under a super call once more for each level above it\.$/,
  );
  assert.match(
    String(answer({ totals: overrideRows([[6, '_begin_match']]), sourceOf: overrideSource })['note']),
    /^One function calls through super, marked selfIncludesSuper: .* so its selfMs holds/,
  );
  assert.equal(
    answer({ totals: overridden })['note'],
    undefined,
    'nothing is said of a source that cannot be read',
  );
  assert.deepEqual(
    callersOf(overridden, '_begin_match', [['res://overrides.gd', overrides]]).sites.map((one) => [
      one.line,
      one.within,
      one.withinSelfIncludesSuper,
    ]),
    [[11, '_begin_other', true]],
    'and a place in such a function says so beside its numbers',
  );

  // A name that is something else where it is written is not the function: a parameter, a local in
  // a block still open, a for variable, a match binding, a lambda's parameter, a class's own
  // variable. Reported from game-b as #989, where a helper's `amount: int` parameter was listed as
  // `amount` handed on as a Callable. And a call through another class the project declares is that
  // class's method when one class is asked about.
  const lifting = [
    'class_name Lifts',
    'extends RefCounted',
    '',
    '',
    'func placed(items: Array) -> int:',
    '\tvar lift: int = 0',
    '\tfor one in items:',
    '\t\tlift += one',
    '\treturn lift',
    '',
    '',
    'func handed() -> void:',
    '\tdone.connect(lift)',
    '',
    '',
    'func scoped(flag: bool) -> void:',
    '\tif flag:',
    '\t\tvar lift := 1',
    '\t\tprint(lift)',
    '\tlift()',
    '',
    '',
    'func looped() -> void:',
    '\tfor lift in range(3):',
    '\t\tprint(lift)',
    '',
    '',
    'func matched(x: Array) -> void:',
    '\tmatch x:',
    '\t\t[var lift, ..]:',
    '\t\t\tprint(lift)',
    '',
    '',
    'func lambdas() -> void:',
    '\tvar f := func(lift: int) -> int: return lift',
    '\tvar g := func(lift: int) -> int:',
    '\t\treturn lift',
    '\tf.call(g.call(1))',
    '',
    '',
    'func one_line(lift: int) -> int: return lift',
    '',
  ].join('\n');
  const oven = [
    'extends Node',
    '',
    '',
    'func _bare(lift: int) -> void:',
    '\tvar made := Node.new()',
    '\tmade.bare_lift = lift',
    '',
  ].join('\n');
  const holding = [
    'class_name Holder',
    'extends Node',
    '',
    'var lift: int = 0',
    '',
    '',
    'func use() -> void:',
    '\tlift = 3',
    '',
  ].join('\n');
  const stowed = [
    'class_name Stowed',
    'extends Placed',
    '',
    '',
    'func go(kit: Variant) -> void:',
    '\tShelved.lift(kit)',
    '\tPlaced.lift(kit)',
    '\tself.lift(kit)',
    '\tlift(kit)',
    '',
  ].join('\n');
  const declaring = (name: string): string =>
    `class_name ${name}\n\n\nstatic func lift(x: Variant) -> void:\n\tprint(x)\n`;
  const project = [
    ['res://core/lifts.gd', lifting],
    ['res://tests/oven_test.gd', oven],
    ['res://core/holder.gd', holding],
    ['res://core/stowed.gd', stowed],
    ['res://core/shelved.gd', declaring('Shelved')],
    ['res://core/placed.gd', declaring('Placed')],
  ] as const;
  const placedAt = (name: string): unknown[] =>
    callersOf(totals({}), name, project).sites.map((one) => [one.script, one.line, one.called]);
  assert.deepEqual(
    placedAt('Placed.lift'),
    [
      ['res://core/stowed.gd', 7, true],
      ['res://core/stowed.gd', 8, true],
      ['res://core/stowed.gd', 9, true],
    ],
    'the calls in a class extending Placed, and none of the locals, the call through Shelved or the bare uses in Lifts, which extends RefCounted',
  );
  assert.deepEqual(
    placedAt('lift'),
    [
      ['res://core/lifts.gd', 13, false],
      ['res://core/lifts.gd', 20, true],
      ['res://core/stowed.gd', 6, true],
      ['res://core/stowed.gd', 7, true],
      ['res://core/stowed.gd', 8, true],
      ['res://core/stowed.gd', 9, true],
    ],
    'and with no class asked about, the call through another class is listed as the note says',
  );
  // A class variable declared as another class is that class's object. A local of any kind is kept,
  // typed or not, since its scope is not read. So is a receiver that is a member of something else,
  // and a variable declared as the class asked about.
  const paying = [
    'class_name Prize',
    'extends RefCounted',
    '',
    'var kept: Outcome = null',
    'var placed: Placed = null',
    '',
    '',
    'func pay(state: Variant, given: Outcome) -> void:',
    '\tvar made: Outcome = state.scratch',
    '\tmade.lift(1)',
    '\tvar built := Outcome.new()',
    '\tbuilt.lift(2)',
    '\tvar cast = state.other as Outcome',
    '\tcast.lift(3)',
    '\tgiven.lift(4)',
    '\tkept.lift(5)',
    '\tplaced.lift(6)',
    '\tstate.made.lift(7)',
    '\tvar loose = state.thing',
    '\tloose.lift(8)',
    '\tfor each: Outcome in []:',
    '\t\teach.lift(9)',
    '',
  ].join('\n');
  const paid = [
    ['res://core/prize.gd', paying],
    ['res://core/outcome.gd', declaring('Outcome')],
    ['res://core/placed.gd', declaring('Placed')],
  ] as const;
  const paidAt = (name: string): unknown[] =>
    callersOf(totals({}), name, paid)
      .sites.filter((one) => one.script === 'res://core/prize.gd')
      .map((one) => one.line);
  assert.deepEqual(
    paidAt('Placed.lift'),
    [10, 12, 14, 15, 17, 18, 20, 22],
    'the class variable declared as Outcome is left out, and the locals, Placed and dotted ones kept',
  );
  assert.deepEqual(
    paidAt('lift'),
    [10, 12, 14, 15, 16, 17, 18, 20, 22],
    'and asked by bare name, every one is listed',
  );
  // A bare, self or super use of the name runs the function its class dispatches to. With one class
  // asked about, a bare or self use counts in that class, in a class above it, whose object may be
  // one, and in a class below it, by name, by path or as an inner class, unless a class on the way
  // down declares the function again. A super use counts where the nearest class above declaring
  // the function is the one asked about. A chain through a script the project does not hold counts.
  const harbour = [
    'class_name Harbour',
    'extends Node',
    '',
    '',
    'func _moor(x: int) -> void:',
    '\tprint(x)',
    '',
    '',
    'func dock() -> void:',
    '\t_moor(1)',
    '',
  ].join('\n');
  const quay = [
    'class_name Quay',
    'extends Harbour',
    '',
    '',
    'func tie() -> void:',
    '\t_moor(2)',
    '\tself._moor(3)',
    '\tsuper._moor(4)',
    '',
  ].join('\n');
  const pier = ['extends "res://port/harbour.gd"', '', '', 'func tie() -> void:', '\t_moor(5)', ''].join(
    '\n',
  );
  const inn = [
    'class_name Inn',
    'extends Node',
    '',
    '',
    'func _moor(x: int) -> void:',
    '\tprint(x)',
    '',
    '',
    'func rest() -> void:',
    '\t_moor(6)',
    '\tself._moor(7)',
    '\tvar later := _moor',
    '\tlater.call(8)',
    '',
    '',
    'class Cellar:',
    '\textends Harbour',
    '',
    '\tfunc fill() -> void:',
    '\t\t_moor(9)',
    '',
    '',
    'class Vault extends Harbour:',
    '\tfunc fill() -> void:',
    '\t\t_moor(10)',
    '',
    '',
    'class Loft:',
    '\tfunc _moor(x: int) -> void:',
    '\t\tprint(x)',
    '',
    '\tfunc sweep() -> void:',
    '\t\t_moor(11)',
    '',
  ].join('\n');
  const berth = [
    'class_name Berth',
    'extends Quay',
    '',
    '',
    'func _moor(x: int) -> void:',
    '\tsuper._moor(x)',
    '',
    '',
    'func land() -> void:',
    '\t_moor(12)',
    '',
  ].join('\n');
  const drift = ['extends "res://gone/wreck.gd"', '', '', 'func go() -> void:', '\t_moor(13)', ''].join('\n');
  const skiff = [
    'class_name Skiff',
    'extends "res://gone/hull.gd"',
    '',
    '',
    'func row() -> void:',
    '\tsuper._moor(14)',
    '',
  ].join('\n');
  const raft = [
    'class_name Raft',
    'extends "res://gone/hull.gd"',
    '',
    '',
    'func _moor(x: int) -> void:',
    '\tprint(x)',
    '',
  ].join('\n');
  const port = [
    ['res://port/harbour.gd', harbour],
    ['res://port/quay.gd', quay],
    ['res://port/pier.gd', pier],
    ['res://port/inn.gd', inn],
    ['res://port/berth.gd', berth],
    ['res://port/drift.gd', drift],
    ['res://port/skiff.gd', skiff],
    ['res://port/raft.gd', raft],
  ] as const;
  const mooredAt = (name: string): unknown[] =>
    callersOf(totals({}), name, port).sites.map((one) => [one.script, one.line, one.called]);
  assert.deepEqual(
    mooredAt('Harbour._moor'),
    [
      ['res://port/berth.gd', 6, true],
      ['res://port/drift.gd', 5, true],
      ['res://port/harbour.gd', 10, true],
      ['res://port/inn.gd', 20, true],
      ['res://port/inn.gd', 25, true],
      ['res://port/pier.gd', 5, true],
      ['res://port/quay.gd', 6, true],
      ['res://port/quay.gd', 7, true],
      ['res://port/quay.gd', 8, true],
      ['res://port/skiff.gd', 6, true],
    ],
    'Harbour, its subclasses by name, by path and inside Inn either way, Berth super call and the missing chains, but not Inn, Loft or a bare call in Berth, which runs its own',
  );
  assert.deepEqual(
    mooredAt('Quay._moor'),
    mooredAt('Harbour._moor'),
    'a class that only inherits the function is asked about as the class it inherits it from, its own super call included',
  );
  assert.deepEqual(
    callersOf(totals({}), 'Raft._moor', port)
      .sites.filter((one) => one.script === 'res://port/inn.gd')
      .map((one) => one.line),
    [10, 11, 12, 20, 25, 33],
    'asked about a class whose chain passes through a missing script, a class may sit above it, so no use on self is left out',
  );
  assert.deepEqual(
    mooredAt('Berth._moor'),
    [
      ['res://port/berth.gd', 10, true],
      ['res://port/drift.gd', 5, true],
      ['res://port/harbour.gd', 10, true],
      ['res://port/quay.gd', 6, true],
      ['res://port/quay.gd', 7, true],
      ['res://port/skiff.gd', 6, true],
    ],
    'asked about the override, the calls above it that may run on a Berth, but no super call, which runs Harbour',
  );
  assert.deepEqual(
    mooredAt('Inn.Loft._moor'),
    [
      ['res://port/drift.gd', 5, true],
      ['res://port/inn.gd', 33, true],
      ['res://port/skiff.gd', 6, true],
    ],
    'an inner class asked about by name is that class, not the script around it',
  );
  assert.deepEqual(
    mooredAt('Inn._moor'),
    [
      ['res://port/drift.gd', 5, true],
      ['res://port/inn.gd', 10, true],
      ['res://port/inn.gd', 11, true],
      ['res://port/inn.gd', 12, false],
      ['res://port/skiff.gd', 6, true],
    ],
    'asked about Inn, its own bare call, self call and Callable are listed, and no Harbour line',
  );
  assert.equal(mooredAt('_moor').length, 15, 'and with no class asked about, every use is listed');
  // A bare call to a static function is bound to the class it is written in, and one through self
  // runs on whatever the object is.
  const maker = [
    'class_name Maker',
    'extends RefCounted',
    '',
    '',
    'static func make() -> int:',
    '\treturn 1',
    '',
    '',
    'func build() -> int:',
    '\treturn make()',
    '',
    '',
    'func tick() -> void:',
    '\tpass',
    '',
    '',
    'func again() -> int:',
    '\treturn self.make()',
    '',
  ].join('\n');
  const fancy = [
    'class_name Fancy',
    'extends Maker',
    '',
    '',
    'static func make() -> int:',
    '\treturn 2',
    '',
    '',
    'func tick() -> void:',
    '\tpass',
    '',
  ].join('\n');
  const works = [
    ['res://works/maker.gd', maker],
    ['res://works/fancy.gd', fancy],
  ] as const;
  const madeAt = (name: string): unknown[] =>
    callersOf(totals({}), name, works).sites.map((one) => [one.script, one.line]);
  assert.deepEqual(
    madeAt('Fancy.make'),
    [['res://works/maker.gd', 18]],
    "Fancy's static function is reached through self on a Fancy, never by Maker's bare call",
  );
  assert.deepEqual(
    madeAt('Maker.make'),
    [
      ['res://works/maker.gd', 10],
      ['res://works/maker.gd', 18],
    ],
    "Maker's is reached by its own bare call and through self",
  );
  // A use through a class by name, or through a variable declared as one, runs what that class
  // dispatches the name to: a class named is bound to what it resolves, and an object may be of any
  // class below its declared one. Names are looked up as the engine does, a local first, then the
  // class it is written in, the classes it extends and the class around it, the globals last. A
  // receiver the text gives no class, untyped or a call's result, is kept.
  const yardTool = [
    'class_name Tool',
    'extends RefCounted',
    '',
    '',
    'static func make() -> int:',
    '\treturn 1',
    '',
    '',
    'func tick() -> void:',
    '\tpass',
    '',
  ].join('\n');
  const yardUser = [
    'extends Node',
    '',
    'const B := preload("res://yard/sub.gd")',
    'var held: Tool',
    '',
    'func go(given: SubTool, odd: Other, base: Tool, loose, Tool: Other) -> void:',
    '\tSubTool.make()',
    '\tFancyTool.make()',
    '\tOther.make()',
    '\tgiven.tick()',
    '\todd.tick()',
    '\tbase.tick()',
    '\tloose.tick()',
    '\tB.make()',
    '\tTool.tick()',
    '\tOther.new().tick()',
    '\tSubTool.new().tick()',
    '\tSubTool \\',
    '\t\t.make()',
    '\tself.held.tick()',
    '\tvar d := {}',
    '\td["k"].tick()',
    '\tvar made := loose.get_it()',
    '\tmade.tick()',
    '',
    '',
    'const Same = Same',
    '',
    '',
    'func again() -> void:',
    '\tSame.make()',
    '\tTool.make()',
    '',
  ].join('\n');
  const yardOuter = [
    'class_name Outer',
    'extends RefCounted',
    '',
    'class Inner:',
    '\tstatic func make() -> int:',
    '\t\treturn 1',
    '',
    'class Deeper extends Inner:',
    '\tfunc go() -> void:',
    '\t\tInner.make()',
    '',
    'class Box:',
    '\tstatic func make() -> int:',
    '\t\treturn 2',
    '\tclass Box:',
    '\t\tstatic func make() -> int:',
    '\t\t\treturn 3',
    '\t\tfunc go() -> void:',
    '\t\t\tBox.make()',
    '',
  ].join('\n');
  const yardCaller = [
    'extends Node',
    '',
    'var crate: Outer.Inner',
    '',
    'func go() -> void:',
    '\tOuter.Inner.make()',
    '\tOuter.Box.make()',
    '\tcrate.make()',
    '\tOuter.Deeper.make()',
    '',
  ].join('\n');
  const yardHolder = ['class_name Holder', 'extends Node', '', 'var made: Tool', 'var Other: Tool', ''].join(
    '\n',
  );
  const yardHeld = [
    'extends Holder',
    '',
    'func go() -> void:',
    '\tmade.tick()',
    '\tOther.tick()',
    '\tself.made.tick()',
    '',
  ].join('\n');
  const yard = [
    ['res://yard/tool.gd', yardTool],
    ['res://yard/sub.gd', 'class_name SubTool\nextends Tool\n'],
    [
      'res://yard/fancy.gd',
      yardTool.replace('class_name Tool\nextends RefCounted', 'class_name FancyTool\nextends Tool'),
    ],
    ['res://yard/other.gd', yardTool.replace('class_name Tool', 'class_name Other')],
    ['res://yard/user.gd', yardUser],
    ['res://yard/outer.gd', yardOuter],
    ['res://yard/caller.gd', yardCaller],
    ['res://yard/holder.gd', yardHolder],
    ['res://yard/held.gd', yardHeld],
  ] as const;
  const yardAt = (name: string, script: string): number[] =>
    callersOf(totals({}), name, yard)
      .sites.filter((one) => one.script === `res://yard/${script}.gd`)
      .map((one) => one.line);
  assert.deepEqual(
    yardAt('Tool.make', 'user'),
    [7, 14, 19, 31, 32],
    'Tool.make through a subclass that inherits it, by name, by a preloaded constant and split by a backslash, and through a constant the text cannot read, but not through FancyTool or Other, which declare their own',
  );
  assert.deepEqual(
    yardAt('FancyTool.make', 'user'),
    [8, 31, 32],
    'a static call is bound to the class named, so SubTool by name does not reach the override, and Tool, named like a parameter in the script, is kept',
  );
  assert.deepEqual(
    yardAt('Tool.tick', 'user'),
    [10, 11, 12, 13, 15, 17, 20, 22, 24],
    'objects of Tool and of a subclass made with new(), a member through self, the parameters, which are locals, and the untyped, indexed and undeclared receivers, but not Other',
  );
  assert.deepEqual(
    yardAt('FancyTool.tick', 'user'),
    [10, 11, 12, 13, 15, 20, 22, 24],
    'an object made as SubTool may not be a FancyTool',
  );
  assert.deepEqual(
    yardAt('Other.tick', 'user'),
    [10, 11, 12, 13, 15, 16, 22, 24],
    "Other's own objects, the parameters and the receivers the text gives no class",
  );
  assert.deepEqual(
    [yardAt('Tool.tick', 'held'), yardAt('Other.tick', 'held')],
    [[4, 5, 6], []],
    'an inherited variable is read as its declared class, also where it is named like a class',
  );
  assert.deepEqual(
    [
      yardAt('Outer.Inner.make', 'caller'),
      yardAt('Outer.Inner.make', 'outer'),
      yardAt('Outer.Box.make', 'caller'),
      yardAt('Outer.Box.make', 'outer'),
      yardAt('Outer.Box.Box.make', 'outer'),
    ],
    [[6, 8, 9], [10], [7], [], [19]],
    'a dotted name, a variable declared as one and an inner class that inherits the function, each read in its own scope',
  );
  const docked = [
    ['res://dock/harbour.gd', 'class_name Harbour\nextends Node\n'],
    ['res://dock/quay.gd', 'class_name Quay\nextends Harbour\n'],
    ['res://dock/other.gd', yardTool.replace('class_name Tool', 'class_name Other')],
    ['res://dock/lost.gd', 'class_name Lost\nextends "res://dock/missing.gd"\n'],
    [
      'res://dock/user.gd',
      [
        'extends Node',
        '',
        'var q: Quay = null',
        'var o: Other = null',
        'var h: Harbour = null',
        'var l: Lost = null',
        '',
        'func go() -> void:',
        '\tq.add_child(null)',
        '\to.add_child(null)',
        '\th.add_child(null)',
        '\tl.add_child(null)',
        '',
      ].join('\n'),
    ],
  ] as const;
  assert.deepEqual(
    [
      callersOf(totals({}), 'Harbour.add_child', docked).sites.map((one) => one.line),
      callersOf(totals({}), 'Quay.add_child', docked).sites.map((one) => one.line),
    ],
    [
      [9, 11, 12],
      [9, 11, 12],
    ],
    'asked about a function the class does not declare, a use through a class above it, below it or past a missing script counts, and one through an unrelated class does not',
  );
  // A name the script declares as a local may be that local, so its uses are kept: a match binding,
  // in any branch, a parameter, also on a header's later lines, and a function's constant. new()
  // makes exactly the class named. A class constant holds the class it preloads or names. An inner
  // class sees its outer class's constants, never its variables.
  const laneUser = [
    'class_name User',
    'extends Node',
    '',
    'const Near := preload("other.gd")',
    'const Alias = Near',
    'var Helper: Other',
    '',
    '',
    'func tick() -> void:',
    '\tpass',
    '',
    '',
    'func matched(v: Variant) -> void:',
    '\tmatch v:',
    '\t\t[var Other]:',
    '\t\t\tOther.make()',
    '\t\t_:',
    '\t\t\tOther.make()',
    '\t\t\ttick()',
    '',
    '',
    'func split(',
    '\tOther: Kid,',
    ') -> void:',
    '\tOther.make()',
    '',
    '',
    'func wrapped(',
    '\t\tOther: Kid) -> void:',
    '\tOther.make()',
    '',
    '',
    'func made() -> void:',
    '\tBase.new().tick()',
    '\tKid.new().tick()',
    '\tOther.create().tick()',
    '\tconst M := preload("res://lane/other.gd")',
    '\tM.make()',
    '\tconst N = Near',
    '\tN.make()',
    '\tAlias.make()',
    '\tNear.make()',
    '',
    '',
    'class Inside:',
    '\tfunc go() -> void:',
    '\t\tHelper.make()',
    '\t\tAlias.make()',
    '',
  ].join('\n');
  const lane = [
    ['res://lane/base.gd', yardTool.replace('class_name Tool', 'class_name Base')],
    [
      'res://lane/kid.gd',
      yardTool.replace('class_name Tool\nextends RefCounted', 'class_name Kid\nextends Base'),
    ],
    ['res://lane/other.gd', yardTool.replace('class_name Tool', 'class_name Other')],
    ['res://lane/helper.gd', yardTool.replace('class_name Tool', 'class_name Helper')],
    ['res://lane/user.gd', laneUser],
    [
      'res://lane/outer.gd',
      'class_name Outer\nextends RefCounted\n\nclass Box:\n\tstatic func make() -> int:\n\t\treturn 1\n\nclass Mid:\n\tpass\n',
    ],
    [
      'res://lane/far.gd',
      'class_name Far\nextends RefCounted\n\nclass Box:\n\tstatic func make() -> int:\n\t\treturn 2\n',
    ],
    ['res://lane/mid.gd', 'extends Outer.Mid\n\n\nfunc go() -> void:\n\tBox.make()\n'],
  ] as const;
  const laneAt = (name: string, script = 'user'): number[] =>
    callersOf(totals({}), name, lane)
      .sites.filter((one) => one.script === `res://lane/${script}.gd`)
      .map((one) => one.line);
  assert.deepEqual(
    laneAt('Kid.make'),
    [16, 18, 25, 30, 38, 40],
    'the match binding in either branch, the parameters of split headers and the local constants, but not the class constants holding Other or the outer variable',
  );
  assert.deepEqual(
    laneAt('Other.make'),
    [16, 18, 25, 30, 38, 40, 41, 42, 48],
    'every local named Other or holding a class, the class constants preloading or naming it, relatively too, and the outer constant seen from the inner class',
  );
  assert.deepEqual(
    laneAt('Helper.make'),
    [16, 18, 25, 30, 38, 40, 47],
    "the locals, and Helper in the inner class, which does not see the outer class's variable, so it is the global class",
  );
  assert.deepEqual(
    [laneAt('User.tick'), laneAt('Base.tick'), laneAt('Kid.tick')],
    [
      [19, 36],
      [34, 36],
      [35, 36],
    ],
    'a bare call in the other branch, an object new() made is of exactly that class, and a call result may be anything',
  );
  assert.deepEqual(
    [laneAt('Outer.Box.make', 'mid'), laneAt('Far.Box.make', 'mid')],
    [[5], []],
    "a name is looked up in the class around the class extended, as the engine's analyser does",
  );
  // A local declared in a lambda, a lambda's parameter or a match binding used in its own guard may
  // be the receiver, so the use is kept for either class. So is a use above the typed var of the
  // same name. A script's own class_name is read before a member it inherits by that name.
  const coveClass = (name: string, base = 'RefCounted'): string =>
    [
      `class_name ${name}`,
      `extends ${base}`,
      '',
      '',
      'static func open() -> String:',
      `\treturn "${name}.open"`,
      '',
      '',
      'static func take(_f: Callable) -> String:',
      `\treturn "${name}.take"`,
      '',
      '',
      'func tick() -> Variant:',
      '\treturn null',
      '',
    ].join('\n');
  const coveLam = [
    'extends Node',
    '',
    'var target: Kid',
    'signal done',
    '',
    '',
    'func a() -> void:',
    '\tdone.connect(func():',
    '\t\tvar Other := Kid.new()',
    '\t\tvar target := Other.new()',
    '\t)',
    '\tOther.open()',
    '\ttarget.tick()',
    '',
    '',
    'func b() -> String:',
    '\treturn Other.take(',
    '\t\tfunc(Other: Kid) -> void: pass',
    '\t)',
    '',
    '',
    'func c(v: Variant) -> void:',
    '\tmatch v:',
    '\t\tvar Other when Other is Kid and Other.tick() == null:',
    '\t\t\tpass',
    '',
    '',
    'func d() -> void:',
    '\ttarget.tick()',
    '\tvar target: Other = Other.new()',
    '\ttarget.tick()',
    '',
    '',
    'func e() -> void:',
    '\tvar f := func(target: Kid) -> void:',
    '\t\ttarget.tick()',
    '\tvar target: Other = Other.new()',
    '\ttarget.tick()',
    '\tf.call(Kid.new())',
    '',
  ].join('\n');
  const cove = [
    ['res://cove/other.gd', coveClass('Other')],
    ['res://cove/kid.gd', coveClass('Kid')],
    [
      'res://cove/base.gd',
      'class_name CoveBase\nextends RefCounted\n\nconst Box = preload("res://cove/other.gd")\n',
    ],
    ['res://cove/box.gd', `${coveClass('Box', 'CoveBase')}\n\nfunc go() -> String:\n\treturn Box.open()\n`],
    ['res://cove/lam.gd', coveLam],
  ] as const;
  const coveAt = (name: string, script: string, below = Number.POSITIVE_INFINITY): number[] =>
    callersOf(totals({}), name, cove)
      .sites.filter((one) => one.script === `res://cove/${script}.gd` && one.line < below)
      .map((one) => one.line);
  assert.deepEqual(
    [
      coveAt('Other.open', 'lam'),
      coveAt('Kid.open', 'lam'),
      coveAt('Other.tick', 'lam', 28),
      coveAt('Kid.tick', 'lam', 28),
    ],
    [[12], [12], [13, 24], [13, 24]],
    "a lambda's own locals and a match binding in its guard leave the receiver unread, so it is kept for either class",
  );
  assert.deepEqual(
    [coveAt('Other.take', 'lam'), coveAt('Kid.take', 'lam')],
    [[17], [17]],
    "a lambda's parameter later in the statement leaves the receiver on its first line unread",
  );
  assert.deepEqual(
    [
      coveAt('Other.tick', 'lam').filter((line) => line >= 28),
      coveAt('Kid.tick', 'lam').filter((line) => line >= 28),
    ],
    [
      [29, 31, 36, 38],
      [29, 31, 36, 38],
    ],
    'a typed local is kept for either class, above its declaration and after it',
  );
  assert.deepEqual(
    [coveAt('Box.open', 'box'), coveAt('Other.open', 'box')],
    [[18], []],
    "a script's own class_name is read before the constant of that name it inherits",
  );
  // A function's constant is a local like any other, whatever block or lambda holds it. A local
  // outside any function, in a class variable's lambda or a get block, keeps its name's uses too.
  // A line at column 0 inside brackets or after a backslash does not end its inner class. A class
  // variable has a class only where it is typed, by annotation or by a new() ending its line.
  const reef = [
    ['res://reef/other.gd', coveClass('Other')],
    ['res://reef/kid.gd', coveClass('Kid')],
    [
      'res://reef/consts.gd',
      [
        'extends Node',
        '',
        '',
        'func c1(x: bool) -> void:',
        '\tif x:',
        '\t\tconst Other = preload("res://reef/kid.gd")',
        '\t\tOther.open()',
        '\tOther.open()',
        '',
        '',
        'func c2() -> void:',
        '\tOther.open()',
        '\tconst Other = preload("res://reef/kid.gd")',
        '\tOther.open()',
        '',
        '',
        'func c3() -> void:',
        '\tvar f := func() -> void:',
        '\t\tconst Other = preload("res://reef/kid.gd")',
        '\t\tOther.open()',
        '\tf.call()',
        '\tOther.open()',
        '',
      ].join('\n'),
    ],
    [
      'res://reef/outside.gd',
      [
        'extends Node',
        '',
        'var cb := func(Other: Kid) -> String: return Other.open()',
        'var held: String:',
        '\tget:',
        '\t\tvar Other := Kid.new()',
        '\t\treturn Other.open()',
        '',
      ].join('\n'),
    ],
    [
      'res://reef/split.gd',
      [
        'extends Node',
        '',
        'var Kid: Other',
        '',
        '',
        'class In0:',
        '\tconst Kid = preload("res://reef/kid.gd")',
        '',
        '\tfunc g() -> void:',
        '\t\tprint(',
        '0)',
        '\t\tKid.open()',
        '\t\tvar sum := 1 + \\',
        '2',
        '\t\tKid.open()',
        '',
      ].join('\n'),
    ],
    [
      'res://reef/members.gd',
      [
        'extends Node',
        '',
        'var made := Kid.new()',
        'var cast = Other.new() as Other',
        'var chained := Other.new().call("tick")',
        '',
        '',
        'func go() -> void:',
        '\tmade.tick()',
        '\tcast.tick()',
        '\tchained.tick()',
        '',
        '',
        'func typed() -> void:',
        '\tconst Kid = preload("res://reef/other.gd")',
        '\tvar Base: Kid = Kid.new()',
        '\tBase.open()',
        '',
      ].join('\n'),
    ],
  ] as const;
  const reefAt = (name: string, script: string): number[] =>
    callersOf(totals({}), name, reef)
      .sites.filter((one) => one.script === `res://reef/${script}.gd`)
      .map((one) => one.line);
  assert.deepEqual(
    [reefAt('Kid.open', 'consts'), reefAt('Other.open', 'consts')],
    [
      [7, 8, 12, 14, 20, 22],
      [7, 8, 12, 14, 20, 22],
    ],
    "a function's constant is kept for either class, inside its block, after it, above it and outside its lambda",
  );
  assert.deepEqual(
    [reefAt('Kid.open', 'outside'), reefAt('Other.open', 'outside')],
    [
      [3, 7],
      [3, 7],
    ],
    "a class variable's lambda parameter and a get block's local are kept for either class",
  );
  assert.deepEqual(
    [reefAt('Kid.open', 'split'), reefAt('Other.open', 'split')],
    [[12, 15], []],
    'a column-0 line inside brackets or after a backslash carries on the inner class, whose constant holds',
  );
  assert.deepEqual(
    [reefAt('Kid.tick', 'members'), reefAt('Other.tick', 'members')],
    [
      [9, 10, 11],
      [10, 11],
    ],
    'a class variable inferred from a new() ending its line is of that class, and one cast with as or given a call result may hold anything',
  );
  assert.deepEqual(
    [reefAt('Kid.open', 'members'), reefAt('Other.open', 'members')],
    [[17], [17]],
    'a typed local is kept for either class, also when a constant of the function names its type',
  );
  // A property the profile has no row for is asked about as the class declares it.
  const hull = [
    'class_name Hull',
    'extends Node',
    '',
    'var speed: int = 0',
    '',
    '',
    'func go() -> void:',
    '\tspeed = 2',
    '\tprint(speed)',
    '',
  ].join('\n');
  const mast = [
    'class_name Mast',
    'extends Node',
    '',
    'var speed: int = 0',
    '',
    '',
    'func go() -> void:',
    '\tself.speed = 1',
    '',
  ].join('\n');
  const sailed = callersOf(totals({}), 'Hull.speed', [
    ['res://sea/hull.gd', hull],
    ['res://sea/keel.gd', 'class_name Keel\nextends Hull\n\n\nfunc go() -> void:\n\tspeed = 3\n'],
    ['res://sea/mast.gd', mast],
  ]);
  assert.deepEqual(
    [sailed.property, sailed.sites.map((one) => [one.script, one.line, one.access])],
    [
      true,
      [
        ['res://sea/hull.gd', 8, 'write'],
        ['res://sea/hull.gd', 9, 'read'],
        ['res://sea/keel.gd', 6, 'write'],
      ],
    ],
    "Hull's own reads and writes and its subclass's, as a property, and not Mast's speed",
  );

  // The profiler's own cost per call, read off the empty function the runtime addon calls as the
  // profiler goes on: it and its caller are the addon's, not the game's, so they are left out of the
  // rows, the count and scriptMs, and a row whose calls at that cost make up half its self time or
  // more says how much. Reported from game-a as #994. The note keeps two things
  // apart that a reader took for one: the overhead goes with the profiler whether or not a function
  // is inlined, and inlining removes only the call, which costs something unprofiled too.
  const calibrated = totals({
    'res://addons/gdharness_runtime/runtime_autoload.gd::310::_profiler_probe': {
      calls: 10_000,
      selfSeconds: 0.02,
      totalSeconds: 0.02,
    },
    'res://addons/gdharness_runtime/runtime_autoload.gd::300::_calibrate_the_profiler': {
      calls: 1,
      selfSeconds: 0.005,
      totalSeconds: 0.025,
    },
    'res://squads.gd::40::Squads.fits': { calls: 600_000, selfSeconds: 1.3, totalSeconds: 1.3 },
    'res://squads.gd::12::Squads.joined': { calls: 10, selfSeconds: 0.5, totalSeconds: 1.8 },
  });
  const costed = profiledFunctions(calibrated, 10);
  assert.deepEqual(
    [costed.perCallUs, costed.counted, costed.scriptMs, costed.overheadDominated],
    [2, 2, 1800, 1],
    'two microseconds a call, and the two calibration rows counted nowhere',
  );
  assert.deepEqual(
    costed.functions.map((one) => [one.function, one.overheadMs]),
    [
      ['Squads.fits', 1200],
      ['Squads.joined', undefined],
    ],
    'the hot predicate is mostly the profiler; the function doing the work is not',
  );
  const costNote = String(answer({ totals: calibrated })['note']);
  assert.match(
    costNote,
    /^The profiler costs about 2µs a call in this run, measured on an empty function the runtime addon calls as it goes on, .* One function has at least half its selfMs in it: Squads\.fits\. Its row carries that share as overheadMs\. That much of its time is the profiler's and goes once the profiler is off, whether the function is inlined or not\. What inlining saves is the call itself, .* not the work inside it\.$/,
    costNote,
  );
  assert.equal(get(answer({ totals: calibrated }), 'perCallOverheadUs'), 2);
  assert.equal(
    get(
      answer({
        totals: totals({
          'res://squads.gd::40::Squads.fits': { calls: 600_000, selfSeconds: 1.3, totalSeconds: 1.3 },
        }),
      }),
      'perCallOverheadUs',
    ),
    undefined,
    'and without the runtime addon there is no measurement to report',
  );
  // The runtime addon answering runtime_invoke inside the game: probe 60 found its argument check,
  // named _argument_count_refused, above the press it made, so a limit of one returned gdharness and
  // not the game. Summed apart, the rows, the count and scriptMs are the game's alone.
  const served = totals({
    'res://addons/gdharness_runtime/runtime_changes.gd::565::_argument_count_refused': {
      calls: 3,
      selfSeconds: 0.006,
      totalSeconds: 0.006,
    },
    'res://addons/gdharness_runtime/runtime_autoload.gd::120::_send_response': {
      calls: 3,
      selfSeconds: 0.001,
      totalSeconds: 0.001,
    },
    'res://main.gd::15::press': { calls: 3, selfSeconds: 0.003, totalSeconds: 0.0035 },
    'res://main.gd::11::step': { calls: 3, selfSeconds: 0.0005, totalSeconds: 0.0005 },
    // The loader setup writes outside addons/, compiling the runtime in its _ready: probe 198 found it
    // at the top of a profile at 779ms, read as the game's costliest function.
    'res://gdharness/loader.gd::27::_ready': { calls: 1, selfSeconds: 0.779, totalSeconds: 0.78 },
    // A script of the game's own beside the loader, which is not gdharness's for sharing its folder.
    'res://gdharness/loader_menu.gd::4::open': { calls: 1, selfSeconds: 0.0002, totalSeconds: 0.0002 },
  });
  const servedTable = profiledFunctions(served, 1);
  assert.deepEqual(
    [servedTable.functions.map((one) => one.function), servedTable.counted, servedTable.scriptMs],
    [['press'], 3, 3.7],
    "a limit of one returns the game's costliest function, and the runtime's rows count nowhere in the game's",
  );
  const servedAnswer = answer({ totals: served });
  assert.deepEqual(
    [get(servedAnswer, 'runtimeAddonMs'), get(servedAnswer, 'runtimeAddonFunctions')],
    [786, 3],
    'the addon and its loader are summed apart rather than dropped',
  );
  assert.match(
    String(servedAnswer['note']),
    /The gdharness runtime's own functions, its addon's and those of the loader that starts it, took 786ms of self time over 3 functions, starting the runtime as the game starts, answering tools such as runtime_invoke and sending the profile\. They are left out of functions, functionsCounted and scriptMs and summed under runtimeAddonMs/,
    `the note says where the addon's time went: ${String(servedAnswer['note'])}`,
  );
  assert.equal(
    get(answer({ totals: calibrated }), 'runtimeAddonMs'),
    undefined,
    'the calibration rows are the profiler measuring itself, not the addon serving a tool',
  );
  // Named in the note, since a limit can return none of them: two by name, and seven as the five with
  // the most self time and how many more. Reported from game-b: nine counted, none in the rows.
  const hot = (count: number): ProfileTotals =>
    totals({
      'res://addons/gdharness_runtime/runtime_autoload.gd::310::_profiler_probe': {
        calls: 10_000,
        selfSeconds: 0.02,
        totalSeconds: 0.02,
      },
      ...Object.fromEntries(
        Array.from({ length: count }, (_, index) => [
          `res://squads.gd::${index + 1}::Squads.hot${index}`,
          { calls: 100_000, selfSeconds: 0.2 + index * 0.01, totalSeconds: 0.2 + index * 0.01 },
        ]),
      ),
    });
  assert.match(
    String(answer({ totals: hot(2) })['note']),
    /2 functions have at least half their selfMs in it: Squads\.hot1 and Squads\.hot0\. Their rows carry that share as overheadMs\. That much of their time/,
  );
  assert.match(
    String(answer({ totals: hot(7) })['note']),
    /7 functions have at least half their selfMs in it: Squads\.hot6, Squads\.hot5, Squads\.hot4, Squads\.hot3, Squads\.hot2 and 2 more\. Their rows carry/,
  );
  // And where those rows are, since the field the note speaks of goes with any row a limit leaves
  // out. Reported from game-b as #1016: at limit 5 none of the 29 rows came back, and the note
  // pointed at overheadMs all the same. One function above them takes more time and is not mostly
  // the profiler's, so a limit can return none, some or all of them.
  const heavy = (count: number): ProfileTotals => ({
    ...hot(count),
    functions: {
      ...hot(count).functions,
      'res://squads.gd::90::Squads.heavy': { calls: 1, selfSeconds: 5, totalSeconds: 5 },
    },
  });
  const limited = (count: number, limit: number): string =>
    String(
      profileAnswer(
        { through: 'gdharness', running: false, totals: heavy(count), coveredMs: 0, runtimeAddon: true },
        limit,
      )['note'],
    );
  assert.match(
    limited(7, 1),
    /: Squads\.hot6, Squads\.hot5, Squads\.hot4, Squads\.hot3, Squads\.hot2 and 2 more\. Their rows, which carry that share as overheadMs, come after the one row returned\. limit 8 returns them all\. That much/,
  );
  assert.match(
    limited(7, 3),
    / and 2 more\. Their rows carry that share as overheadMs, and 2 of them are among the 3 rows returned\. limit 8 returns them all\. That much/,
  );
  assert.match(limited(7, 2), / and 1 of them is among the 2 rows returned\. limit 8 returns them all\./);
  assert.match(limited(7, 8), / and 2 more\. Their rows carry that share as overheadMs\. That much/);
  assert.match(
    limited(1, 1),
    /One function has at least half its selfMs in it: Squads\.hot0\. Its row, which carries that share as overheadMs, comes after the one row returned\. limit 2 returns it\. That much of its time/,
  );
  // One row returned and it one of several: game-b's limit 1 read "none of the 1 returned".
  assert.match(
    String(
      profileAnswer(
        { through: 'gdharness', running: false, totals: hot(7), coveredMs: 0, runtimeAddon: true },
        1,
      )['note'],
    ),
    / and 2 more\. Their rows carry that share as overheadMs, and the one row returned is one of them\. limit 7 returns them all\./,
  );

  // Every thread's time is added to the same function, so script time beyond the time covered is
  // threads at work, which the note says, and with a super call marked, that the super call can be
  // some of it. Reported from game-a: a worker-thread function topped the table.
  const squadsWithSuper = [
    'class_name Squads',
    'extends Base',
    ...Array.from({ length: 8 }, () => ''),
    'func joined() -> void:',
    '\tsuper()',
    '',
  ].join('\n');
  const threaded = (coveredMs: number, readSource?: SourceOf): string =>
    String(
      answer({
        totals: calibrated,
        coveredMs,
        ...(readSource === undefined ? {} : { sourceOf: readSource }),
      })['note'],
    );
  assert.match(
    threaded(100),
    / scriptMs, 1800ms, is more than the 100ms the profile covers\. One thread cannot spend more time than passes, so that is functions running on several threads at once, through WorkerThreadPool or Thread\. The engine adds every thread's time to the same function and does not say which thread a call ran on, so a function's selfMs is summed over every thread it ran on rather than taken out of frames, and a function that waits for the others, through wait_for_group_task_completion or wait_to_finish, has the wait in its own selfMs as well\./,
  );
  assert.doesNotMatch(threaded(1800), /is more than the/, 'no more than the time covered is one thread');
  assert.match(threaded(1799), /scriptMs, 1800ms, is more than the 1799ms/);
  assert.match(
    threaded(100, (script) => (script === 'res://squads.gd' ? squadsWithSuper : null)),
    /is more than the 100ms the profile covers\. The super calls above, counted twice, can account for some or all of that\. Whatever they do not is functions running on several threads at once/,
  );

  // A script path comes from the game, so it is read only inside the project: a path climbing out of
  // it reads nothing, though the file it names is there, and nor does one built into a scene.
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

/**
 * A frame the profiler reader cannot finish adds nothing to the totals. It is counted unreadable
 * and not as a frame, beside a readable one that is summed.
 */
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

/**
 * A call site is given the numbers of the function it is written in, and not of another function
 * of the same name in another class of the script. The path the profile spells with another case
 * than the project's listing is the same script.
 */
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

/**
 * A game's own reals are shown as the engine holds them. A 32-bit one is the fewest digits that read
 * back as the same float32, since the double it widens to carries digits the engine never printed. A
 * negative zero and a float past 1e21 keep their sign and their exponent, and a packed array says
 * what it is inside another container, with its vectors named as Godot names them.
 */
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

  // Inside another container a packed array reads as a list unless it names itself.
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

/**
 * A command carries a number as the number it is: past 2^53, or a negative zero, it is a float, and
 * only a bigint is an int that large.
 */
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

/**
 * A length no message has ends the stream, and the messages read before it in the same chunk are
 * still taken: the error one of them carried was lost with the throw.
 */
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

/** Every way the variant reader refuses a message names what was wrong with it. */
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
