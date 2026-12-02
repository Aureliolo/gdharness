import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createConnection, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { deflateSync } from 'node:zlib';
import { WebSocket } from 'ws';
import { breakpointNotePath, readBreakpointNote, writeBreakpointNote } from '../../src/breakpoint-note.js';
import { readClassNote } from '../../src/class-note.js';
import type { HeldBreakpoint } from '../../src/dap_client.js';
import { GodotDAPClient, handleDAPTool } from '../../src/dap_client.js';
import { errorCode, errorMessage, toError } from '../../src/errors.js';
import { FrameReader, OversizedStreamError, frame as wireFrame } from '../../src/framing.js';
import type { DebugAnswer } from '../../src/game-debugger.js';
import { GameDebugger, shownValue } from '../../src/game-debugger.js';
import { ALREADY_HELD, forAnswer, GameLog, raisedMark } from '../../src/game-log.js';
import {
  callSitesOf,
  enclosingFunction,
  Lines,
  neverStopsOn,
  shapeOf as scriptShapeOf,
} from '../../src/gdscript-source.js';
import type { GodotValue } from '../../src/godot-variant.js';
import { containerTypeOf, DebuggerStream, decodeVariant, framedCommand } from '../../src/godot-variant.js';
import {
  GodotLSPClient,
  handleLSPTool,
  LSPTimeout,
  narrowedCompletions,
  typedBefore,
} from '../../src/lsp_client.js';
import {
  countSnapshot,
  diffAnswer,
  isSnapshotCounts,
  SNAPSHOT_SLICE_BYTES,
  SnapshotStore,
  SPAWNING_START,
  snapshotAnswer,
} from '../../src/object-snapshot.js';
import { listedSpelling, realAsFarAsItExists, resolveWithinProject } from '../../src/paths.js';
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
import { spawnHidden } from '../../src/spawn.js';
import { greeting } from '../support/greeting.js';
import { asArray, asString, get, text } from '../support/json.js';
import type { JsonRpcMessage } from '../support/json-rpc.js';
import { isRecord, parseTextContent, textOf } from '../support/json-rpc.js';
import {
  type FramedPeerHandler,
  frameJsonRpc,
  withFakeLanguageServer,
  withFramedPeer,
} from '../support/regression/fake-language-server.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { FAKE_EDITOR_PID, standInEngine, withAPlayingEditor } from '../support/regression/playing-editor.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { writeTree } from '../support/regression/scene-trees.js';
import { cameTrue } from '../support/regression/stand-in-engines.js';
import { withStdioServer } from '../support/regression/stdio-server.js';
import { delay } from '../support/regression/waiting.js';
import { reservePort, ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

/**
 * The debugger names the errors its own calls made the engine print: a pause reaching a game already
 * held, at any time, and an Expression error only while it evaluates, since the game's own
 * expressions raise the same one.
 */
export async function testTheDebuggerNamesTheErrorsItsCallsRaise(): Promise<void> {
  const told: string[][] = [];
  let accepted: () => void = () => undefined;
  const taken = new Promise<void>((settle) => {
    accepted = settle;
  });
  const peer = await GameDebugger.open(
    [],
    [
      {
        connected: () => {
          accepted();
        },
        message: () => undefined,
      },
    ],
    (by, said) => {
      told.push([by, said]);
    },
  );
  const game = createConnection({ host: '127.0.0.1', port: peer.port });
  try {
    await taken;
    const error = (file: string, said: string): void => {
      game.write(
        framedCommand('error', [0, 0, 0, 0, file, 'f', 1, 'Condition is true.', said, false, 0, []]),
      );
    };
    error('core/math/expression.cpp', "Invalid named index 'gone' for base type Object");
    error('core/debugger/remote_debugger.cpp', ALREADY_HELD);
    const until = Date.now() + 5_000;
    while (told.length === 0 && Date.now() < until) {
      await delay(20);
    }
    await delay(200);
    assert.deepEqual(told, [['debug_control pause', ALREADY_HELD]]);
  } finally {
    game.destroy();
    peer.close();
  }
}

/**
 * An error the runtime addon's read of a `property` path made the engine report is the read's, in
 * whichever order its line and the game's mark of it reach the transcript.
 */
export function testAPathReadsErrorIsNotTheGames(): void {
  const raised = "Invalid access to property or key 'gone' on a base object of type 'Node'.";
  const printed = [`SCRIPT ERROR: ${raised}`, '   at: get (core/variant/variant.cpp:1)'];
  const marked = raisedMark('path read', raised, 'core/variant/variant.cpp').trimEnd();
  for (const [order, lines] of [
    ['printed first', [...printed, marked]],
    ['marked first', [marked, ...printed]],
  ] as const) {
    const log = new GameLog();
    log.append('transcript', `${lines.join('\n')}\n`);
    assert.deepEqual(
      log.all.map((entry) => [entry.severity, entry.text, entry.raisedBy]),
      [['info', raised, 'path read']],
      order,
    );
    assert.equal(log.count('error'), 0, order);
  }
}

/**
 * A caller that has already read a script hands its regions over, and the call sites are taken from
 * those rather than from a second reading: with none blanked, a call in a comment counts.
 */
export function testCallSitesUseTheReadTheyAreHanded(): void {
  const source = 'func a() -> void:\n\tb()\n\t# b()\n\n\nfunc b() -> void:\n\tpass\n';
  const lines = (found: { line: number }[]): number[] => found.map((one) => one.line);
  assert.deepEqual(lines(callSitesOf(source, 'b')), [2], 'read on its own, a comment is blanked');
  const handed = { regions: [], shape: scriptShapeOf(source), lines: new Lines(source) };
  assert.ok(lines(callSitesOf(source, 'b', false, {}, handed)).includes(3), 'the handed regions are used');
}

/**
 * An error the debugger's own call raised is the caller's, in whichever order its line and the
 * keeper's mark of it reach the transcript, and the game's own failing expression stays its error.
 */
export function testAnEvaluatesErrorIsNotTheGames(): void {
  const raised = "Invalid named index 'gone' for base type Object";
  const printed = [
    `ERROR: ${raised}`,
    '   at: execute (core/math/expression.cpp:1504)',
    '   GDScript backtrace (most recent call first):',
    '       [0] _process (res://main.gd:7)',
  ];
  const marked = raisedMark('debug_state evaluate', raised, 'core/math/expression.cpp').trimEnd();
  const broke = [`ERROR: ${ALREADY_HELD}`, '   at: debug (core/debugger/remote_debugger.cpp:480)'];
  const brokeMarked = raisedMark(
    'debug_control pause',
    ALREADY_HELD,
    'core/debugger/remote_debugger.cpp',
  ).trimEnd();
  // An evaluate loads every global class first, and one that does not parse prints its errors then.
  const unparsed = 'Parse Error: Identifier "undefined_name" not declared in the current scope.';
  const loaded = [
    `SCRIPT ERROR: ${unparsed}`,
    '   at: GDScript::reload (res://broken.gd:6)',
    '   GDScript backtrace (most recent call first):',
    '       [0] look (res://main.gd:13)',
  ];
  const loadedMarked = raisedMark('debug_state evaluate', unparsed, 'res://broken.gd').trimEnd();
  for (const [order, lines] of [
    ['printed first', [...printed, marked, ...broke, brokeMarked, ...loaded, loadedMarked]],
    ['marked first', [marked, ...printed, brokeMarked, ...broke, loadedMarked, ...loaded]],
  ] as const) {
    const log = new GameLog();
    log.append('transcript', `${lines.join('\n')}\n`);
    assert.deepEqual(
      forAnswer(log.all).map((entry) => [entry.severity, entry.text, entry.raisedBy]),
      [
        ['info', raised, 'debug_state evaluate'],
        ['info', ALREADY_HELD, 'debug_control pause'],
        ['info', unparsed, 'debug_state evaluate'],
      ],
      `${order}: each error is info, and a mark is no entry of its own`,
    );
    assert.equal(log.count('error'), 0, order);
  }
  // A line that only looks like a mark, naming no such call, is what the game printed.
  const lookalike = new GameLog();
  lookalike.append('transcript', `gdharness: runtime_invoke raised from x.cpp: ${raised}\n`);
  assert.deepEqual(
    lookalike.all.map((entry) => [entry.severity, entry.text]),
    [['info', `gdharness: runtime_invoke raised from x.cpp: ${raised}`]],
  );

  // The game's own expression, failing the same way with no mark, and a mark for one whose line
  // never names the Expression class, leave both errors standing.
  const own = new GameLog();
  own.append(
    'transcript',
    `${[...printed, `ERROR: ${raised}`, '   at: other (core/object/object.cpp:12)', marked].join('\n')}\n`,
  );
  assert.deepEqual(
    forAnswer(own.all).map((entry) => [entry.severity, entry.raisedBy]),
    [
      ['info', 'debug_state evaluate'],
      ['error', undefined],
    ],
    'the mark takes the error the Expression class raised, the newest first, and no other',
  );
  const unmarked = new GameLog();
  unmarked.append('transcript', `${printed.join('\n')}\n`);
  assert.equal(unmarked.count('error'), 1, 'an expression the game itself ran is its error');
}

/**
 * An error whose message runs over several lines keeps them, its `at:` line and its backtrace as one
 * entry, however the text is cut, whatever ends its lines and whichever stream carries it. The
 * lines after the headline are unindented, so only the `at:` line after them says they belong to it.
 */
export function testAnErrorOfSeveralLinesIsOneEntry(): void {
  const where = [
    '   at: push_error (core/variant/variant_utility.cpp:1024)',
    '   GDScript backtrace (most recent call first):',
    '       [0] _save (res://save.gd:12)',
  ];
  const located = {
    script: 'res://save.gd',
    line: 12,
    function: '_save',
  };
  const trace = [
    'at: push_error (core/variant/variant_utility.cpp:1024)',
    'GDScript backtrace (most recent call first):',
    '[0] _save (res://save.gd:12)',
  ];
  const shape = (log: GameLog): unknown => forAnswer(log.all).map(({ index: _index, ...entry }) => entry);
  const cases: readonly (readonly [string, readonly string[], string, readonly string[]])[] = [
    ['two lines', ['USER ERROR: save failed', 'disk full', ...where], 'save failed', ['disk full', ...trace]],
    [
      'three lines',
      ['ERROR: save failed', 'disk full', 'again', ...where],
      'save failed',
      ['disk full', 'again', ...trace],
    ],
    [
      'an empty line between',
      ['ERROR: save failed', '', 'disk full', ...where],
      'save failed',
      ['disk full', ...trace],
    ],
    ['one line', ['ERROR: save failed', ...where], 'save failed', trace],
  ];
  for (const source of ['transcript', 'stderr'] as const) {
    for (const [name, lines, headline, detail] of cases) {
      for (const ending of ['\n', '\r\n']) {
        const whole = `${lines.join(ending)}${ending}`;
        const expected = [{ severity: 'error', source, text: headline, detail, ...located }];
        const at = `${name} on ${source} ending in ${JSON.stringify(ending)}`;
        const inOne = new GameLog();
        inOne.append(source, whole);
        inOne.finish();
        assert.deepEqual(shape(inOne), expected, at);
        const cut = new GameLog();
        for (const character of whole) {
          cut.append(source, character);
        }
        cut.finish();
        assert.deepEqual(shape(cut), expected, `${at}, a character at a time`);
      }
    }
  }
  // The last line of the text, with no line ending after it, or only the carriage return of one.
  for (const tail of ['', '\r']) {
    const ended = new GameLog();
    ended.append('stderr', `ERROR: boom${tail}`);
    ended.finish();
    assert.deepEqual(
      ended.all.map((entry) => [entry.severity, entry.text]),
      [['error', 'boom']],
      `a headline that ends the text with ${JSON.stringify(tail)}`,
    );
  }
  // A clear-screen sequence on the line is not part of the headline.
  const screen = new GameLog();
  screen.append(
    'stdout',
    `${String.fromCharCode(0x1b)}[2J${String.fromCharCode(0x1b)}[HERROR: boom\n   at: f (res://a.gd:1)\n`,
  );
  assert.deepEqual(
    screen.all.map((entry) => [entry.severity, entry.text, entry.detail]),
    [['error', 'boom', ['at: f (res://a.gd:1)']]],
  );
  // A line after a message that no `at:` follows is a print of its own, and stdout never joins one.
  const alone = new GameLog();
  alone.append('stderr', 'ERROR: first\nplain print\n');
  alone.append('stdout', 'ERROR: game text\nits next print\n   at: indented print\n');
  alone.finish();
  assert.deepEqual(
    alone.all.map((entry) => [entry.source, entry.severity, entry.text, entry.detail]),
    [
      ['stderr', 'error', 'first', []],
      ['stderr', 'info', 'plain print', []],
      ['stdout', 'error', 'game text', []],
      ['stdout', 'info', 'its next print', []],
      ['stdout', 'info', '   at: indented print', []],
    ],
  );
}

/**
 * A call's mark takes an error only when the error's own `at:` line names the file the mark names,
 * wherever the mark lands among the lines and however many lines the message has.
 */
export function testAMarkTakesOnlyTheErrorOfItsFile(): void {
  const mine = raisedMark(
    'debug_state evaluate',
    "Invalid call. Nonexistent function 'go'.",
    'core/math/expression.cpp',
  );
  const theirs = [
    "SCRIPT ERROR: Invalid call. Nonexistent function 'go'.",
    '   at: _process (res://game.gd:40)',
  ];
  const early = new GameLog();
  early.append('transcript', mine);
  early.append('transcript', 'print between\n');
  early.append('transcript', `${theirs.join('\n')}\n`);
  assert.deepEqual(
    early.all.map((entry) => [entry.severity, entry.raisedBy]),
    [
      ['info', undefined],
      ['error', undefined],
    ],
    'a mark that came first leaves a later error of the same words from another file standing',
  );
  const halfway = new GameLog();
  halfway.append('transcript', 'ERROR: Got break when already broke!\n');
  halfway.append(
    'transcript',
    raisedMark('debug_control pause', 'Got break when already broke!', 'core/debugger/remote_debugger.cpp'),
  );
  assert.equal(halfway.count('error'), 1, 'until its at: line names the file, the error stands');
  halfway.append('transcript', '   at: debug (core/debugger/remote_debugger.cpp:480)\n');
  assert.deepEqual(
    halfway.all.map((entry) => [entry.severity, entry.raisedBy]),
    [['info', 'debug_control pause']],
    'and the mark that landed before the at: line takes the error once it does',
  );
  const message = 'first line\nsecond line';
  assert.equal(
    raisedMark('debug_state evaluate', message, 'core/math/expression.cpp'),
    'gdharness: debug_state evaluate raised from core/math/expression.cpp: first line\n',
    'a message of several lines is marked by its first',
  );
  for (const order of ['error first', 'mark first'] as const) {
    const log = new GameLog();
    const error = 'ERROR: first line\nsecond line\n   at: f (core/math/expression.cpp:1)\n';
    const mark = raisedMark('debug_state evaluate', message, 'core/math/expression.cpp');
    log.append('transcript', order === 'error first' ? error + mark : mark + error);
    assert.deepEqual(
      log.all.map((entry) => [entry.severity, entry.text, entry.detail, entry.raisedBy]),
      [['info', 'first line', ['second line', 'at: f (core/math/expression.cpp:1)'], 'debug_state evaluate']],
      order,
    );
  }
}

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

/**
 * An editor that restarts is a language server with no record of what this client has opened.
 *
 * Diagnostics arrive as a publish rather than an answer, and Godot publishes in response to a
 * document being opened or changed. The client tracks which documents it has opened so that the
 * second ask about one sends didChange rather than didOpen, and that bookkeeping was kept across
 * a connection ending: after `editor_launch restart` every file asked about earlier got a
 * didChange naming a document the new server had never opened, which publishes nothing, so every
 * call timed out with "the language server may not be running" while documentSymbol on the same
 * file over the same socket answered completely and currently. Reported by another project on
 * 0.9.5 and reproduced here on 0.9.6: `main.gd` answered clean in about a second, and after a
 * restart the same call timed out.
 *
 * The stub publishes on didOpen alone, which is what Godot does, so the second ask is answered
 * only if the connection ending forgot the document.
 */
export async function testDiagnosticsSurviveTheEditorRestarting(): Promise<void> {
  await withFakeLanguageServer(
    (uri) => uri,
    async (port) => {
      const script = join(tmpdir(), 'gdharness-lsp-restart', 'player.gd');
      const client = new GodotLSPClient(port, '127.0.0.1');

      const first = await client.getDiagnostics(script, 'extends Node\n');
      assert.equal(first.length, 1, 'the first ask opens the document and is published to');

      // The editor going away and coming back, as this client sees it: the socket ends, and the
      // next call connects again to something with no memory of the document.
      await client.disconnect();

      const afterwards = await client.getDiagnostics(script, 'extends Node\n');
      assert.equal(afterwards.length, 1, 'and so is the ask after the connection was replaced');
      await client.disconnect();
    },
  );
}

/**
 * A references request is given a time of its own, longer than any other request's. Godot answers
 * one by walking every script for the name's text and resolving each match, and a method named like
 * a common local ran past the ten seconds every request was given. The stub never answers either
 * request, so each runs to its own limit and says which limit it was.
 */
export async function testAReferencesRequestIsGivenItsOwnTime(): Promise<void> {
  await withFakeLanguageServer(
    (uri) => uri,
    async (port) => {
      const script = join(tmpdir(), 'gdharness-lsp-references', 'houses.gd');
      const client = new GodotLSPClient(port, '127.0.0.1', {
        requestMs: 200,
        referencesMs: 1500,
        initializeMs: 1500,
        listenMs: 0,
      });
      const outcome = async (asked: Promise<unknown>): Promise<{ error: unknown; ms: number }> => {
        const started = performance.now();
        const error = await asked.then(
          () => null,
          (thrown: unknown) => thrown,
        );
        return { error, ms: performance.now() - started };
      };
      try {
        const definitions = await outcome(client.getDefinitions(script, 'extends Node\n', 0, 0));
        assert.ok(definitions.error instanceof LSPTimeout, String(definitions.error));
        assert.equal(definitions.error.method, 'textDocument/definition');
        assert.equal(definitions.error.seconds, 0.2);
        const references = await outcome(client.getReferences(script, 'extends Node\n', 0, 0));
        assert.ok(references.error instanceof LSPTimeout, String(references.error));
        assert.equal(references.error.method, 'textDocument/references');
        assert.equal(references.error.seconds, 1.5, 'the references request ran to its own limit');
        assert.ok(references.ms >= 1400, `and was waited on that long: ${String(references.ms)}ms`);
      } finally {
        await client.disconnect();
      }
    },
  );
}

/**
 * #936: a script_diagnostics call over a folder stops asking once it is cancelled. With no cap on
 * how many scripts one call names, a folder can take minutes, and a caller that gave up left it
 * asking the language server about every script still to go.
 *
 * The stand-in publishes nothing, so each script waits out the five seconds a publish is given, and
 * the call is cancelled during the first. Twelve seconds later an uncancelled loop would have opened
 * three. A stopped one opened only the one it was on.
 */
export async function testACancelledFolderStopsAsking(): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-diagnose-cancelled-'));
  try {
    writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
    mkdirSync(join(project, 'slow'));
    for (let at = 0; at < 5; at += 1) {
      writeFileSync(join(project, 'slow', `s${String(at)}.gd`), 'extends Node\n');
    }
    const seen: JsonRpcMessage[] = [];
    const opened = (): number => seen.filter((message) => message.method === 'textDocument/didOpen').length;
    await withFakeLanguageServer(
      () => null,
      async (lspPort) => {
        const server = new ServerProcess({
          env: {
            GDHARNESS_BRIDGE_PORT: String(await reservePort()),
            GDHARNESS_LSP_PORT: String(lspPort),
            GODOT_PATH: join(tmpdir(), 'gdharness-no-such-godot'),
          },
        });
        try {
          await server.initialize('regression-test');
          const id = server.nextRequestId;
          void server
            .request(
              'tools/call',
              { name: 'script_diagnostics', arguments: { projectPath: project, scriptPath: 'slow' } },
              60_000,
            )
            .catch(() => {
              // A cancelled request is not answered.
            });
          assert.ok(
            await cameTrue(() => opened() >= 1, 10_000),
            'the call should ask about the first script',
          );
          server.notify('notifications/cancelled', { requestId: id, reason: 'the caller stopped waiting' });
          await delay(12_000);
          assert.equal(opened(), 1, `the call should stop asking once cancelled: ${String(opened())} opened`);
        } finally {
          await server.stop();
        }
      },
      seen,
    );
  } finally {
    sweep(project);
  }
}

function lspPayload(answer: { content: { text?: string }[] }): unknown {
  return JSON.parse(answer.content[0]?.text ?? '{}') as unknown;
}

/**
 * #946: a language server the connected editor names is waited for while it starts. An editor
 * reaches the bridge a few seconds before its language server listens, and the first two calls
 * after editor_launch restart were refused and told to enable a setting that was already on.
 *
 * Nobody names the port: refused at once, as before. The editor names it and it starts late: the
 * call waits and is answered. The editor names it and it never starts: said to be starting, not
 * misconfigured.
 */
export async function testALanguageServerStillStartingIsWaitedFor(): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-lsp-starting-'));
  try {
    writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
    writeFileSync(join(project, 'player.gd'), 'extends Node\n');
    const ask = { projectPath: project, scriptPath: 'player.gd' };
    const port = await reservePort();
    const timeouts = (listenMs: number) => ({
      requestMs: 3000,
      referencesMs: 3000,
      initializeMs: 3000,
      listenMs,
    });

    const unnamed = new GodotLSPClient(port, '127.0.0.1', timeouts(20_000), () => false);
    const refused = lspPayload(await handleLSPTool(unnamed, 'lsp_get_diagnostics', ask));
    assert.match(text(get(refused, 'error')), /^Godot LSP is unavailable on port/, JSON.stringify(refused));
    await unnamed.disconnect();

    const never = new GodotLSPClient(port, '127.0.0.1', timeouts(1000), () => true);
    const starting = lspPayload(await handleLSPTool(never, 'lsp_get_diagnostics', ask));
    assert.match(
      text(get(starting, 'error')),
      new RegExp(
        `^The editor on the bridge says its language server is on port ${port}, and nothing accepted a connection there in 1s\\. An editor starts it a few seconds after it reaches the bridge`,
      ),
      JSON.stringify(starting),
    );
    assert.equal(get(starting, 'stillReading'), true, 'and is not sent to the settings or the port');
    await never.disconnect();

    const late = new GodotLSPClient(port, '127.0.0.1', timeouts(20_000), () => true);
    const asked = handleLSPTool(late, 'lsp_get_diagnostics', ask);
    await delay(1500);
    const answered = await withFakeLanguageServer(
      (uri) => uri,
      async () => lspPayload(await asked),
      undefined,
      undefined,
      undefined,
      0,
      port,
    );
    assert.equal(get(answered, 'error'), undefined, JSON.stringify(answered));
    assert.equal(asArray(get(answered, 'diagnostics')).length, 1, JSON.stringify(answered));
    await late.disconnect();
  } finally {
    sweep(project);
  }
}

/**
 * Initialize is given a time of its own. Godot reads every script in the project before it
 * answers the first initialize after its editor starts: 7.3 s for 3000 small generated scripts on
 * 4.7.2, against 1 ms for the next one, so a larger project's first call after editor_launch ran
 * past the ten seconds every request was given, and the refusal sent the caller to the port.
 *
 * The stand-in answers initialize after 600 ms, three times what any other request is given here.
 * One that still runs past its time is said to be the server reading, not a port to check.
 */
export async function testTheFirstInitializeIsGivenItsOwnTime(): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-lsp-initialize-'));
  try {
    writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
    writeFileSync(join(project, 'player.gd'), 'extends Node\n');
    const ask = { projectPath: project, scriptPath: 'player.gd' };
    await withFakeLanguageServer(
      (uri) => uri,
      async (port) => {
        const patient = new GodotLSPClient(port, '127.0.0.1', {
          requestMs: 200,
          referencesMs: 200,
          initializeMs: 3000,
          listenMs: 0,
        });
        try {
          const answered = lspPayload(await handleLSPTool(patient, 'lsp_get_diagnostics', ask));
          assert.equal(get(answered, 'error'), undefined, JSON.stringify(answered));
          assert.equal(asArray(get(answered, 'diagnostics')).length, 1, JSON.stringify(answered));
        } finally {
          await patient.disconnect();
        }

        const hurried = new GodotLSPClient(port, '127.0.0.1', {
          requestMs: 3000,
          referencesMs: 3000,
          initializeMs: 200,
          listenMs: 0,
        });
        try {
          const refused = lspPayload(await handleLSPTool(hurried, 'lsp_get_diagnostics', ask));
          assert.equal(
            get(refused, 'error'),
            `The language server on port ${port} took the connection and did not answer initialize within 0.2s. Godot reads every script in the project before it answers the first initialize after its editor starts, and goes on reading after this call stops waiting, so call again once the editor has settled.`,
            JSON.stringify(refused),
          );
          assert.equal(get(refused, 'stillReading'), true, JSON.stringify(refused));
        } finally {
          await hurried.disconnect();
        }

        // And as the caller reads it: the server answering on the right port is not sent to check
        // the port. GDHARNESS_LSP_INITIALIZE_TIMEOUT_MS is how a project reading for longer moves it.
        const server = new ServerProcess({
          env: {
            GDHARNESS_BRIDGE_PORT: String(await reservePort()),
            GDHARNESS_LSP_PORT: String(port),
            GDHARNESS_LSP_INITIALIZE_TIMEOUT_MS: '200',
            GODOT_PATH: join(tmpdir(), 'gdharness-no-such-godot'),
          },
        });
        try {
          await server.initialize('regression-test');
          const said =
            textOf(await server.request('tools/call', { name: 'script_diagnostics', arguments: ask })) ?? '';
          assert.equal(
            said,
            `Diagnostics unavailable: The language server on port ${port} took the connection and did not answer initialize within 0.2s. Godot reads every script in the project before it answers the first initialize after its editor starts, and goes on reading after this call stops waiting, so call again once the editor has settled.`,
          );
        } finally {
          await server.stop();
        }
      },
      undefined,
      undefined,
      undefined,
      600,
    );
  } finally {
    sweep(project);
  }
}

/**
 * #935: the language server's answers count lines and columns from one, as the editor, the file
 * and the engine's own errors do, and name kinds and severities in words. The protocol counts from
 * zero, so `return no_such_name` on line 6 was answered at line 5, and a caller fixing the line it
 * was given edited the line above. The stand-in sends what Godot 4.7.2 sent for the reproduction,
 * and the positions a caller names are sent on counted from zero.
 */
export async function testLanguageServerAnswersCountFromOne(): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-lsp-from-one-'));
  try {
    writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
    // The thirteen lines the captured symbols describe, so a symbol's last line is held to the file
    // they were read from: Godot ended the class at line 15 of these thirteen.
    writeFileSync(
      join(project, 'probe.gd'),
      [
        'class_name Probe',
        'extends Node',
        '',
        'signal told(amount)',
        'var count: int = 0',
        '',
        '',
        'func _ready() -> void:',
        '\tpass',
        '',
        'class Inner:',
        '\tfunc deep() -> void:',
        '\t\tprint(1)',
        '',
      ].join('\n'),
    );
    const undeclared = 'Identifier "no_such_name" not declared in the current scope.';
    const unused = '(UNUSED_VARIABLE): The local variable "unused" is declared but never used in the block.';
    const seen: JsonRpcMessage[] = [];
    await withFakeLanguageServer(
      (uri) => uri,
      async (lspPort) => {
        const server = new ServerProcess({
          env: {
            GDHARNESS_BRIDGE_PORT: String(await reservePort()),
            GDHARNESS_LSP_PORT: String(lspPort),
            GODOT_PATH: join(tmpdir(), 'gdharness-no-such-godot'),
          },
        });
        try {
          await server.initialize('regression-test');
          const call = async (name: string, args: Record<string, unknown>): Promise<JsonRpcMessage> =>
            await server.request('tools/call', {
              name,
              arguments: { projectPath: project, scriptPath: 'probe.gd', ...args },
            });

          const diagnosed = parseTextContent(await call('script_diagnostics', {}));
          assert.deepEqual(
            {
              errors: get(diagnosed, 'errors'),
              warnings: get(diagnosed, 'warnings'),
              diagnostics: get(diagnosed, 'diagnostics'),
            },
            {
              errors: 1,
              warnings: 1,
              diagnostics: [
                { line: 6, column: 9, endLine: 6, endColumn: 21, severity: 'error', message: undeclared },
                { line: 5, column: 2, endLine: 5, endColumn: 17, severity: 'warning', message: unused },
              ],
            },
            JSON.stringify(diagnosed),
          );

          assert.deepEqual(get(parseTextContent(await call('script_info', { op: 'symbols' })), 'symbols'), [
            {
              name: 'Probe',
              kind: 'class',
              detail: 'class Probe',
              line: 1,
              column: 12,
              lastLine: 13,
              children: [
                {
                  name: 'told',
                  kind: 'event',
                  detail: 'signal told(amount)',
                  line: 4,
                  column: 8,
                  lastLine: 4,
                },
                {
                  name: 'count',
                  kind: 'variable',
                  detail: 'var count: int = 0',
                  line: 5,
                  column: 5,
                  lastLine: 5,
                },
                {
                  name: 'Inner',
                  kind: 'class',
                  detail: 'class Inner',
                  line: 11,
                  column: 7,
                  lastLine: 13,
                  children: [
                    {
                      name: 'deep',
                      kind: 'method',
                      detail: 'func deep() -> void',
                      line: 12,
                      column: 7,
                      lastLine: 13,
                    },
                  ],
                },
              ],
            },
          ]);

          // `count` on line 5 starts at column 5, the position symbols gave for it.
          const hover = parseTextContent(await call('script_info', { op: 'hover', line: 5, character: 5 }));
          assert.deepEqual(
            get(hover, 'hover'),
            {
              contents: { kind: 'markdown', value: '\tvar count: int = 0' },
              line: 5,
              column: 5,
              endLine: 5,
              endColumn: 5,
            },
            JSON.stringify(hover),
          );
          const completed = parseTextContent(
            await call('script_info', { op: 'completion', line: 5, character: 5 }),
          );
          assert.deepEqual(
            get(completed, 'completions'),
            [{ insertText: 'count', kind: 'property', label: 'count' }],
            JSON.stringify(completed),
          );
          assert.deepEqual(
            seen
              .filter(
                (message) =>
                  message.method === 'textDocument/hover' || message.method === 'textDocument/completion',
              )
              .map((message) => get(message.params, 'position')),
            [
              { line: 4, character: 4 },
              { line: 4, character: 4 },
            ],
            'and the position asked about is sent on as the protocol counts it',
          );

          const zero = textOf(await call('script_info', { op: 'hover', line: 0, character: 5 })) ?? '';
          assert.match(zero, /^script_info takes line of 1 or more, not 0\./, zero);
        } finally {
          await server.stop();
        }
      },
      seen,
      [
        { message: undeclared, line: 5, character: 8, endCharacter: 20, severity: 1 },
        { message: unused, line: 4, character: 1, endCharacter: 16, severity: 2 },
      ],
    );
  } finally {
    sweep(project);
  }
}

/**
 * A symbol's lastLine is the last line its range covers. The end of a protocol range is exclusive,
 * so a range ending at the start of a line ends on the line before it. Godot ends a script's own
 * class that way, one or two lines past the file, and the clamp to the file's length also covers
 * that. The ranges here end at the start of a line inside the file, and only the exclusive reading
 * handles those.
 */
export async function testASymbolEndingAtALinesStartEndsOnTheLineBefore(): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-lsp-last-line-'));
  try {
    writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
    writeFileSync(
      join(project, 'two.gd'),
      [
        'extends Node',
        '',
        '',
        'func first() -> void:',
        '\tpass',
        '',
        '',
        'func second() -> void:',
        '\tpass',
        '',
      ].join('\n'),
    );
    const method = (name: string, start: number, end: { line: number; character: number }) => ({
      kind: 6,
      name,
      detail: `func ${name}() -> void`,
      range: { start: { line: start, character: 0 }, end },
      selectionRange: {
        start: { line: start, character: 5 },
        end: { line: start, character: 5 + name.length },
      },
    });
    const symbols = [
      {
        kind: 5,
        name: 'two.gd',
        detail: 'class two.gd',
        range: { start: { line: 0, character: 0 }, end: { line: 9, character: 0 } },
        selectionRange: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
        children: [
          method('first', 3, { line: 5, character: 0 }),
          method('second', 7, { line: 8, character: 6 }),
        ],
      },
    ];
    const answer = await withFakeLanguageServer(
      (uri) => uri,
      async (port) => {
        const client = new GodotLSPClient(
          port,
          '127.0.0.1',
          { requestMs: 3000, referencesMs: 3000, initializeMs: 3000, listenMs: 3000 },
          () => true,
        );
        try {
          return lspPayload(
            await handleLSPTool(client, 'lsp_get_symbols', { projectPath: project, scriptPath: 'two.gd' }),
          );
        } finally {
          await client.disconnect();
        }
      },
      undefined,
      undefined,
      undefined,
      0,
      0,
      symbols,
    );
    const lastLines = (entries: unknown): unknown[] =>
      asArray(entries).flatMap((entry) => [
        [get(entry, 'name'), get(entry, 'lastLine')],
        ...lastLines(get(entry, 'children') ?? []),
      ]);
    assert.deepEqual(
      lastLines(get(answer, 'symbols')),
      [
        ['two.gd', 9],
        ['first', 5],
        ['second', 9],
      ],
      JSON.stringify(answer),
    );
  } finally {
    sweep(project);
  }
}

/**
 * A document left open is a dependency frozen at the version it had when it was opened.
 *
 * Godot answers about a file the client has opened from the copy the client handed it, and keeps
 * that parse alive for as long as the document is open. The parse holds the parses of everything
 * the file depends on, so a `class_name` script edited outside the editor stays at its old text
 * for every open file that uses it. A project hit this on 0.10.0 after adding a static method and
 * a constant to `parts.gd` from outside the editor: `script_diagnostics` on two files that
 * use them answered `Static function "first()" not found in base "Parts"` and four more of
 * the same shape, about code the engine had just compiled and run green.
 *
 * Nothing on the editor side reaches it. `editor_rescan` answered `ok` and changed nothing, and
 * asking again re-parsed only the file asked about while the other open document went on pinning
 * the stale copy, so the two files held each other's answer wrong.
 *
 * Closing after each answer is what releases it. Asserted on the wire rather than on a symbol,
 * because the stub has no analyser: what went wrong is that the client owned documents it was
 * not tracking changes to, and what fixes it is owning none between asks.
 */
export async function testDiagnosticsLeaveNoDocumentOpen(): Promise<void> {
  const seen: JsonRpcMessage[] = [];
  await withFakeLanguageServer(
    (uri) => uri,
    async (port) => {
      const script = join(tmpdir(), 'gdharness-lsp-close', 'set_test.gd');
      const client = new GodotLSPClient(port, '127.0.0.1');

      await client.getDiagnostics(script, 'extends Node\n');
      await client.getDiagnostics(script, 'extends Node\n');
      await client.disconnect();
    },
    seen,
  );

  const documentMethods = seen
    .map((message) => message.method)
    .filter((method) => typeof method === 'string' && method.startsWith('textDocument/'));

  assert.deepEqual(
    documentMethods,
    ['textDocument/didOpen', 'textDocument/didClose', 'textDocument/didOpen', 'textDocument/didClose'],
    'each ask opens the document and gives it back, so the server owns none between asks',
  );

  const opened = seen.find((message) => message.method === 'textDocument/didOpen');
  const closed = seen.find((message) => message.method === 'textDocument/didClose');
  assert.equal(
    get(closed?.params, 'textDocument', 'uri'),
    get(opened?.params, 'textDocument', 'uri'),
    'the close names the document that was opened',
  );
}

/**
 * Godot builds its own file URI rather than echoing the client's, and since 4.5 it encodes
 * per RFC 3986, which escapes characters Node's pathToFileURL leaves bare. On Windows the
 * real case is the drive colon: the client sends `file:///C:/game/player.gd` and Godot
 * answers `file:///C%3A/game/player.gd`. Both name the same file and are not equal as
 * strings, so a waiter keyed on one is never found under the other, the wait times out and
 * every file comes back with no problems.
 *
 * Re-encoding one character of the basename reproduces exactly that mismatch on any
 * platform, without needing a Windows drive letter to do it.
 */
export async function testDiagnosticsSurviveUriReEncoding(): Promise<void> {
  const reEncodeFirstLetter = (uri: string): string => {
    const at = uri.lastIndexOf('/') + 1;
    const code = uri.charCodeAt(at).toString(16).toUpperCase();
    return `${uri.slice(0, at)}%${code}${uri.slice(at + 1)}`;
  };

  await withFakeLanguageServer(reEncodeFirstLetter, async (port) => {
    const client = new GodotLSPClient(port, '127.0.0.1');
    const diagnostics = await client.getDiagnostics(
      join(tmpdir(), 'gdharness-lsp-regression', 'player.gd'),
      'extends Node\n',
    );

    assert.equal(
      diagnostics.length,
      1,
      'diagnostics published under a differently encoded but identical URI should still reach the caller',
    );
    await client.disconnect();
  });
}

/**
 * Windows hands out two names for the same directory, and Godot answers with the one it was
 * given while the server asks with the one the filesystem resolves to.
 *
 * A runner's TEMP holds the 8.3 name, so the editor publishes under `RUNNER~1` while the client
 * waits under `runneradmin`, and diagnostics simply never arrive: every other request answers,
 * and the caller is told the language server may not be running. Measured on a Windows runner,
 * and reproduced here by publishing under the short name of a real directory.
 */
export async function testDiagnosticsSurviveAnotherSpellingOfTheSamePath(): Promise<void> {
  if (process.platform !== 'win32') {
    console.log('path spelling diagnostics regression skipped (one spelling off Windows)');
    return;
  }

  const root = mkdtempSync(join(tmpdir(), 'gdharness-spelling-'));
  try {
    const scriptPath = join(root, 'player.gd');
    writeFileSync(scriptPath, 'extends Node\n');

    // Upper case here, the 8.3 name on a runner: either way it is a second spelling of the same
    // file, and a key that compares the strings finds neither.
    await withFakeLanguageServer(
      () => pathToFileURL(join(root, 'player.gd').toUpperCase()).href,
      async (port) => {
        const client = new GodotLSPClient(port, '127.0.0.1');
        const diagnostics = await client.getDiagnostics(scriptPath, 'extends Node\n');
        assert.equal(
          diagnostics.length,
          1,
          'diagnostics published under another spelling of the same path should still arrive',
        );
        await client.disconnect();
      },
    );
  } finally {
    sweep(root);
  }
}

/**
 * Godot publishes an empty diagnostics array for a file that really is clean, so a wait
 * that gives up must not answer with one too. Reporting a dead language server as a clean
 * file is the failure that hides itself.
 */
export async function testDiagnosticsTimeoutIsNotAnEmptyResult(): Promise<void> {
  await withFakeLanguageServer(
    () => null,
    async (port) => {
      const client = new GodotLSPClient(port, '127.0.0.1');
      await assert.rejects(
        () =>
          client.getDiagnostics(join(tmpdir(), 'gdharness-lsp-regression', 'silent.gd'), 'extends Node\n'),
        /published no diagnostics/,
        'a diagnostics wait that times out should fail rather than report an empty result',
      );
      await client.disconnect();
    },
  );
}

/**
 * Two asks about one file at once are two answers.
 *
 * The second ask replaced the first's diagnostics waiter, clearing its timer and settling nothing,
 * so the first call waited with no deadline for a publish that had gone to the second, and the
 * second found the document the first had opened and sent a change to it. The stand-in publishes
 * on an open only, so without the asks taking turns one of the two is left unanswered. Raced
 * against a deadline so a hang fails here rather than stalling the suite.
 */
export async function testTwoAsksAboutOneFileAreBothAnswered(): Promise<void> {
  const seen: JsonRpcMessage[] = [];
  await withFakeLanguageServer(
    (uri) => uri,
    async (port) => {
      const client = new GodotLSPClient(port, '127.0.0.1');
      const script = join(tmpdir(), 'gdharness-lsp-twice', 'twice.gd');
      const both = Promise.allSettled([
        client.getDiagnostics(script, 'extends Node\n'),
        client.getDiagnostics(script, 'extends Node\n'),
      ]);
      const settled = await Promise.race([both, delay(8000).then(() => 'still waiting' as const)]);
      await client.disconnect();
      if (settled === 'still waiting') {
        assert.fail('both asks are answered, and one was still waiting');
      }
      assert.deepEqual(
        settled.map((ask) => (ask.status === 'fulfilled' ? ask.value.length : String(ask.reason))),
        [1, 1],
        'both asks are answered, each with the diagnostics published for it',
      );
    },
    seen,
  );
  assert.deepEqual(
    seen.map((message) => message.method).filter((method) => String(method).startsWith('textDocument/')),
    ['textDocument/didOpen', 'textDocument/didClose', 'textDocument/didOpen', 'textDocument/didClose'],
    'one after the other, each opening the file and giving it back',
  );
}

/**
 * A language server belongs to one project, its editor's, and an editor of another project can hold
 * the port this server asks.
 *
 * Godot answers an initialize naming a root that is not its project by telling the client to
 * change to its own project, ahead of the answer. Measured on 4.7.2 against a headless editor.
 * The client went on and asked about this project's script, which that editor would read against
 * its own `res://` and classes. The stand-in names its project the way Godot does, so the answer
 * for the right project is also asserted, spelled differently enough that the stand-in sends the
 * change there too, and a directory that is no project is refused before anything is asked.
 */
export async function testTheLanguageServerOfAnotherProjectIsRefused(): Promise<void> {
  // The long name, which is the one the refusal gives: a runner's TEMP holds the 8.3 name, and the
  // server reads the project path through the filesystem.
  const root = mkdtempSync(join(realpathSync.native(tmpdir()), 'gdharness-lsp-project-'));
  const ours = join(root, 'ours');
  const theirs = join(root, 'theirs');
  const bare = join(root, 'bare');
  for (const directory of [ours, theirs, bare]) {
    mkdirSync(directory);
    writeFileSync(join(directory, 'hero.gd'), 'extends Node\n');
  }
  writeFileSync(join(ours, 'project.godot'), 'config_version=5\n');
  writeFileSync(join(theirs, 'project.godot'), 'config_version=5\n');
  const godotSpelling = (directory: string): string => directory.replaceAll('\\', '/');

  let serving = godotSpelling(theirs);
  const seen: JsonRpcMessage[] = [];
  try {
    await withFakeLanguageServer(
      (uri) => uri,
      async (lspPort) => {
        const server = new ServerProcess({
          env: {
            GDHARNESS_BRIDGE_PORT: String(await reservePort()),
            GDHARNESS_LSP_PORT: String(lspPort),
            GODOT_PATH: join(tmpdir(), 'gdharness-no-such-godot'),
          },
        });
        const diagnose = async (projectPath: string): Promise<JsonRpcMessage> =>
          await server.request('tools/call', {
            name: 'script_diagnostics',
            arguments: { projectPath, scriptPath: 'res://hero.gd' },
          });
        try {
          await server.initialize('regression-test');

          const refused = await diagnose(ours);
          const said = textOf(refused) ?? '';
          assert.equal(get(refused.result, 'isError'), true, `another project's server is refused: ${said}`);
          assert.ok(
            said.includes(`belongs to the editor of ${serving}. No editor of ${ours} answers there.`),
            `naming the project it serves and the one asked about: ${said}`,
          );
          assert.match(said, /editor_launch opens this project's own editor/, `with what to do: ${said}`);
          assert.doesNotMatch(
            said,
            /editor_status names the editor on the bridge/,
            `and not a status call, with no editor on the bridge for it to name: ${said}`,
          );
          assert.equal(
            seen.filter((message) => message.method === 'textDocument/didOpen').length,
            0,
            "and this project's script was not handed to it",
          );
          for (const [op, unavailable] of [
            ['symbols', 'Symbols'],
            ['hover', 'Hover'],
            ['completion', 'Completion'],
          ] as const) {
            // A position only where the op reads one: symbols refuses it as an argument it ignores.
            const at = op === 'symbols' ? {} : { line: 1, character: 1 };
            const asked = await server.request('tools/call', {
              name: 'script_info',
              arguments: { projectPath: ours, scriptPath: 'res://hero.gd', op, ...at },
            });
            const told = textOf(asked) ?? '';
            assert.equal(get(asked.result, 'isError'), true, `script_info ${op} is refused as well: ${told}`);
            assert.ok(
              told.startsWith(
                `${unavailable} unavailable: The language server on port ${String(lspPort)} belongs to the editor of ${serving}`,
              ),
              `saying what was unavailable and whose server it asked: ${told}`,
            );
            assert.match(told, /editor_launch opens this project's own editor/, `with what to do: ${told}`);
          }

          // Straight after the refusal, on the same connection, where Godot sends nothing at all:
          // what the other project's server said is about that initialize and no later one.
          serving = godotSpelling(ours);
          const same = await diagnose(ours);
          assert.equal(
            get(parseTextContent(same), 'errors'),
            1,
            `this project's own server answers: ${textOf(same)}`,
          );

          serving = `${godotSpelling(ours)}/`;
          const answered = await diagnose(ours);
          assert.equal(
            get(parseTextContent(answered), 'errors'),
            1,
            `and does however it spells the path: ${textOf(answered)}`,
          );
          assert.ok(
            seen.some((message) => message.method === 'textDocument/didOpen'),
            'with the script handed to it',
          );

          const notAProject = textOf(await diagnose(bare)) ?? '';
          assert.match(
            notAProject,
            /Not a Godot project: .*bare/,
            `a directory with no project.godot: ${notAProject}`,
          );
          assert.doesNotMatch(
            notAProject,
            /Ensure the Godot editor/,
            `which no editor would change: ${notAProject}`,
          );
        } finally {
          await server.stop();
        }
      },
      seen,
      undefined,
      () => serving,
    );
  } finally {
    sweep(root);
  }
}

/**
 * Every shape of character that separates a byte count from a code-unit count: 'é' and 'ü'
 * are two bytes and one UTF-16 unit, '字' and '幕' are three and one, and '🎮' is four bytes
 * and a surrogate pair. A body carrying these is longer in bytes than in units, which is the
 * gap that walks a stream framed by Content-Length off its own message boundaries.
 */
const MULTIBYTE = 'café 字幕 🎮 Ünterstützung';

/**
 * Content-Length is a count of bytes and every string index in JavaScript is a count of
 * UTF-16 code units, so a client that buffers decoded text reads the end of a message that
 * holds one accent in the wrong place. The body it hands to JSON.parse is short, the parse
 * fails, and the bytes it did not consume are read as the next message's header: the stream
 * is desynchronised from then on and never recovers.
 *
 * Two messages arrive in one write for that reason. The first carries the multi-byte text
 * and is one the client ignores. The second is the one under assertion, and it can only be
 * found at all if the first was measured in bytes.
 */
export async function testLspFramesBodiesByBytes(): Promise<void> {
  const diagnosticMessage = `Could not find type "${MULTIBYTE}" in the current scope.`;

  const respond: FramedPeerHandler = (message, socket) => {
    if (message['method'] === 'initialize') {
      socket.write(frameJsonRpc({ jsonrpc: '2.0', id: message['id'], result: { capabilities: {} } }));
      return;
    }

    if (message['method'] === 'textDocument/didOpen') {
      socket.write(
        Buffer.concat([
          frameJsonRpc({
            jsonrpc: '2.0',
            method: 'window/logMessage',
            params: { type: 3, message: MULTIBYTE.repeat(8) },
          }),
          frameJsonRpc({
            jsonrpc: '2.0',
            method: 'textDocument/publishDiagnostics',
            params: {
              uri: get(message['params'], 'textDocument', 'uri'),
              diagnostics: [
                {
                  range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
                  message: diagnosticMessage,
                  severity: 1,
                  source: 'gdscript',
                },
              ],
            },
          }),
        ]),
      );
    }
  };

  await withFramedPeer(respond, async (port) => {
    const client = new GodotLSPClient(port, '127.0.0.1');
    const diagnostics = await client.getDiagnostics(
      join(tmpdir(), 'gdharness-lsp-framing', 'player.gd'),
      'extends Node\n',
    );

    assert.equal(
      diagnostics.length,
      1,
      'a message following a multi-byte one must still be found, or the stream has desynchronised',
    );
    assert.equal(
      get(diagnostics[0], 'message'),
      diagnosticMessage,
      'a diagnostic quoting non-ASCII text must arrive with that text intact',
    );
    await client.disconnect();
  });
}

/**
 * The same pair, cut in two between the bytes of one character. TCP splits where it likes,
 * so a client has to hold bytes until the announced count is complete rather than decode
 * whatever a single read happened to deliver.
 *
 * The cut falls inside the body under assertion and the message before it is multi-byte, so
 * this fails on either fault: a body assembled wrongly across the chunk boundary, or a length
 * read in code units, which walks past the end of the first message and loses the second.
 */
export async function testLspReassemblesBodySplitMidCharacter(): Promise<void> {
  const diagnosticMessage = `Invalid operand "${MULTIBYTE}"`;

  const respond: FramedPeerHandler = (message, socket) => {
    if (message['method'] === 'initialize') {
      socket.write(frameJsonRpc({ jsonrpc: '2.0', id: message['id'], result: { capabilities: {} } }));
      return;
    }

    if (message['method'] === 'textDocument/didOpen') {
      const log = frameJsonRpc({
        jsonrpc: '2.0',
        method: 'window/logMessage',
        params: { type: 3, message: MULTIBYTE.repeat(8) },
      });
      const framed = Buffer.concat([
        log,
        frameJsonRpc({
          jsonrpc: '2.0',
          method: 'textDocument/publishDiagnostics',
          params: {
            uri: get(message['params'], 'textDocument', 'uri'),
            diagnostics: [{ message: diagnosticMessage, severity: 1, source: 'gdscript' }],
          },
        }),
      ]);

      // Two bytes into the four the emoji is spelled with, so neither half is valid UTF-8.
      const split = framed.indexOf(Buffer.from('🎮', 'utf8'), log.length) + 2;
      socket.write(framed.subarray(0, split));
      setTimeout(() => socket.write(framed.subarray(split)), 20);
    }
  };

  await withFramedPeer(respond, async (port) => {
    const client = new GodotLSPClient(port, '127.0.0.1');
    const diagnostics = await client.getDiagnostics(
      join(tmpdir(), 'gdharness-lsp-framing', 'split.gd'),
      'extends Node\n',
    );

    assert.equal(diagnostics.length, 1, 'a body split across two reads must still be assembled');
    assert.equal(
      get(diagnostics[0], 'message'),
      diagnosticMessage,
      'a character split across two reads must decode to itself, not to replacement characters',
    );
    await client.disconnect();
  });
}

/**
 * The debug adapter client frames identically and had the identical fault. Godot prints
 * through it, so the non-ASCII case here is an ordinary `print()` of a translated string.
 */
export async function testDapFramesBodiesByBytes(): Promise<void> {
  const outputLine = `print: ${MULTIBYTE}`;
  const marker = MULTIBYTE.repeat(8);

  const respond: FramedPeerHandler = (message, socket) => {
    if (message['command'] === 'initialize') {
      socket.write(
        Buffer.concat([
          frameJsonRpc({
            seq: 1,
            type: 'response',
            request_seq: message['seq'],
            command: 'initialize',
            success: true,
            body: { marker },
          }),
          frameJsonRpc({
            seq: 2,
            type: 'event',
            event: 'output',
            body: { category: 'console', output: `${outputLine}\n` },
          }),
        ]),
      );
      return;
    }

    socket.write(
      frameJsonRpc({
        seq: 3,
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
    const body = await client.initialize();

    assert.equal(get(body, 'marker'), marker, 'a response body holding non-ASCII text must arrive intact');
    assert.deepEqual(
      client.getOutput(),
      [outputLine],
      'an event following a multi-byte response must still be found, or the stream has desynchronised',
    );
    await client.abandon();
  });
}

/**
 * A peer that announces a body and never sends it. Buffering it away quietly is how a
 * process grows until it is killed with nothing on any log, so both clients cap what they
 * will hold and drop the connection with the size in the message.
 */
export async function testFramingCeilingFailsLoudly(): Promise<void> {
  const announceTooMuch: FramedPeerHandler = (_message, socket) => {
    socket.write(Buffer.from('Content-Length: 999999999\r\n\r\n', 'ascii'));
  };

  await withFramedPeer(announceTooMuch, async (port) => {
    const client = new GodotLSPClient(port, '127.0.0.1');
    await assert.rejects(
      () => client.initialize(tmpdir()),
      /exceeded the 33554432 byte ceiling/,
      'an LSP peer announcing more than the ceiling should fail the request, naming the size',
    );
    await client.disconnect();
  });

  await withFramedPeer(announceTooMuch, async (port) => {
    const client = new GodotDAPClient(port, '127.0.0.1');
    await assert.rejects(
      () => client.initialize(),
      /exceeded the 33554432 byte ceiling/,
      'a DAP adapter announcing more than the ceiling should fail the request, naming the size',
    );
  });
}

/**
 * A variables read says what it could not read, rather than answering it empty.
 *
 * The values of a scope come from the stopped game through the editor, and the adapter refuses
 * their reference as "unknown" until they have arrived. A wait that ran out answered `[]`, which is
 * what a scope with nothing in it says, and a frame id the stack no longer holds answered no scopes
 * at all as a success. The stand-in holds back the values of one scope for good, answers a frame
 * that is not in its stack, and in a second session never sends scopes.
 */
export async function testAVariablesReadSaysWhatItCouldNotRead(): Promise<void> {
  const adapter =
    (scopes: readonly Record<string, unknown>[]): FramedPeerHandler =>
    (message, socket) => {
      answerAVariablesReadRequest(message, socket, scopes);
    };

  const both = [
    { name: 'Locals', variablesReference: 1 },
    { name: 'Members', variablesReference: 2 },
  ];
  await withFramedPeer(adapter(both), async (port) => {
    const client = new GodotDAPClient(port, '127.0.0.1', { scopesMs: 1500 });
    try {
      const read = await handleDAPTool(client, 'dap_get_variables', {});
      const answer = JSON.parse(textOf({ jsonrpc: '2.0', result: read }) ?? '{}') as unknown;
      assert.deepEqual(
        get(answer, 'scopes'),
        [
          { name: 'Locals', variables: [{ name: 'health', value: '3' }] },
          { name: 'Members', variables: null },
        ],
        `the values that came are answered, and the ones that did not are not given as none: ${JSON.stringify(answer)}`,
      );
      assert.deepEqual(get(answer, 'valuesMissing'), ['Members'], 'naming the scope that went unanswered');
      assert.match(String(get(answer, 'note')), /unknown rather than empty/);

      const gone = await handleDAPTool(client, 'dap_get_variables', { frameId: 7 });
      const said = textOf({ jsonrpc: '2.0', result: gone }) ?? '';
      assert.equal(gone.isError, true, `a frame the stack does not hold is refused: ${said}`);
      assert.match(said, /has no frame 7\. Its frames are 0, 1\./, `naming the frames it does hold: ${said}`);
      assert.doesNotMatch(said, /editor_run/, `without sending the caller to start a game: ${said}`);
    } finally {
      await client.abandon();
    }
  });

  await withFramedPeer(adapter([]), async (port) => {
    const client = new GodotDAPClient(port, '127.0.0.1', { scopesMs: 1500 });
    try {
      const read = await handleDAPTool(client, 'dap_get_variables', {});
      const said = textOf({ jsonrpc: '2.0', result: read }) ?? '';
      assert.equal(read.isError, true, `scopes that never came are not an empty frame: ${said}`);
      assert.match(said, /The scopes of frame 0 did not arrive from the game within 1\.5s/, said);
    } finally {
      await client.abandon();
    }
  });
}

/** The stand-in adapter of the variables read: Locals answer, and any other reference is refused as unknown. */
function answerAVariablesReadRequest(
  message: Record<string, unknown>,
  socket: Socket,
  scopes: readonly Record<string, unknown>[],
): void {
  const command = String(message['command']);
  const answer = (success: boolean, body: Record<string, unknown>): void => {
    writeAdapterResponse(socket, message, success, body);
  };
  const reference = get(message['arguments'], 'variablesReference');
  if (command === 'threads') {
    answer(true, { threads: [{ id: 1, name: 'Main' }] });
  } else if (command === 'stackTrace') {
    answer(true, {
      stackFrames: [
        { id: 0, name: '_ready', line: 3 },
        { id: 1, name: '_enter', line: 9 },
      ],
    });
  } else if (command === 'scopes') {
    answer(true, { scopes });
  } else if (command === 'variables') {
    answer(reference === 1, reference === 1 ? { variables: [{ name: 'health', value: '3' }] } : {});
  } else {
    answer(true, {});
  }
}

/** Writes the response to [message] that a stand-in adapter gives: its body on success, otherwise the word unknown. */
function writeAdapterResponse(
  socket: Socket,
  message: Record<string, unknown>,
  success: boolean,
  body: Record<string, unknown>,
): void {
  socket.write(
    frameJsonRpc({
      seq: 1,
      type: 'response',
      request_seq: message['seq'],
      command: String(message['command']),
      success,
      ...(success ? { body } : { message: 'unknown' }),
    }),
  );
}

/**
 * An evaluate through the editor's adapter is asked only of a frame with an instance, and is asked
 * again until the game's answer has come (probe 159).
 *
 * Godot's adapter answers an evaluate with its own timeout until the game's reply has come, and a
 * request after the reply answers with it. The game
 * evaluates on the frame's instance and, in a frame with none, leaves its debug loop instead of
 * answering, which lets it run on. The stand-in answers the third evaluate, gives frame 1 no self,
 * and puts a for loop's compiler local beside frame 0's own. The third comes after the scopes'
 * patience has run out, as a game's first evaluate does in a large project, since it loads every
 * global class first, so the answer is waited for on the evaluate's own budget.
 */
export async function testAnEvaluateIsAskedOnlyWhereTheGameCanAnswer(): Promise<void> {
  const evaluated: number[] = [];
  const adapter: FramedPeerHandler = (message, socket) => {
    const command = String(message['command']);
    const answer = (body: Record<string, unknown>): void => {
      socket.write(
        frameJsonRpc({ seq: 1, type: 'response', request_seq: message['seq'], command, success: true, body }),
      );
    };
    const args = message['arguments'];
    if (command === 'threads') {
      answer({ threads: [{ id: 1, name: 'Main' }] });
    } else if (command === 'stackTrace') {
      answer({
        stackFrames: [
          { id: 0, name: 'add', line: 11 },
          { id: 1, name: 'tripled', line: 38 },
        ],
      });
    } else if (command === 'scopes') {
      const base = Number(get(args, 'frameId')) * 2;
      answer({
        scopes: [
          { name: 'Locals', variablesReference: base + 1 },
          { name: 'Members', variablesReference: base + 2 },
        ],
      });
    } else if (command === 'variables') {
      answer({ variables: variablesOfAFrameOfTheStandIn(Number(get(args, 'variablesReference'))) });
    } else if (command === 'evaluate') {
      evaluated.push(Number(get(args, 'frameId')));
      answerAnEvaluateOfTheStandIn(args, evaluated.length, answer, () => {
        socket.write(
          frameJsonRpc({
            seq: 1,
            type: 'response',
            request_seq: message['seq'],
            command,
            success: false,
            message: 'timeout',
          }),
        );
      });
    } else {
      answer({});
    }
  };
  await withFramedPeer(adapter, async (port) => {
    const client = new GodotDAPClient(port, '127.0.0.1', { scopesMs: 1500 });
    try {
      const read = await handleDAPTool(client, 'dap_get_variables', {});
      const scopes = get(JSON.parse(textOf({ jsonrpc: '2.0', result: read }) ?? '{}') as unknown, 'scopes');
      assert.deepEqual(
        get(scopes, 0, 'variables'),
        [{ name: 'amount', value: '5' }],
        `the compiler's own locals are left out: ${JSON.stringify(scopes)}`,
      );

      const worked = await handleDAPTool(client, 'dap_evaluate', { expression: 'amount * 3' });
      const workedSaid = textOf({ jsonrpc: '2.0', result: worked }) ?? '';
      assert.notEqual(worked.isError, true, workedSaid);
      assert.deepEqual(
        JSON.parse(workedSaid),
        { frame: 0, expression: 'amount * 3', value: '15', type: 'int' },
        'asked again once the game had answered',
      );
      assert.deepEqual(evaluated, [0, 0, 0], 'on the frame asked for');
      const nil = await handleDAPTool(client, 'dap_evaluate', { expression: 'missing' });
      assert.match(
        String(get(JSON.parse(textOf({ jsonrpc: '2.0', result: nil }) ?? '{}') as unknown, 'note')),
        /^null is also what an expression comes to when it does not parse or fails as it runs\. For a game the editor plays, why reaches only the editor's Debugger panel/,
        'a null through the adapter is not passed off as the value',
      );
      evaluated.pop();

      const static_ = await handleDAPTool(client, 'dap_evaluate', { expression: 'value', frameId: 1 });
      const said = textOf({ jsonrpc: '2.0', result: static_ }) ?? '';
      assert.equal(static_.isError, true, said);
      assert.match(
        said,
        /: Frame 1 has no instance of its script to evaluate on, as a static function called on its class has none/,
        said,
      );
      assert.deepEqual(evaluated, [0, 0, 0], `and the game is not asked there: ${said}`);
    } finally {
      await client.abandon();
    }
  });
}

/** The variables the stand-in adapter holds under [reference]: frame 0's locals with a compiler local, or its members. */
function variablesOfAFrameOfTheStandIn(reference: number): readonly Record<string, unknown>[] {
  if (reference === 1) {
    return [
      { name: 'amount', value: '5' },
      { name: '@counter_pos', value: '0' },
    ];
  }
  return reference === 2 ? [{ name: 'self', value: 'Main' }] : [];
}

/** The stand-in adapter's answer to an evaluate: null for `missing`, the value from the third ask on, its own timeout before. */
function answerAnEvaluateOfTheStandIn(
  args: unknown,
  asked: number,
  answer: (body: Record<string, unknown>) => void,
  timedOut: () => void,
): void {
  if (get(args, 'expression') === 'missing') {
    answer({ result: '<null>', type: 'Nil', variablesReference: 0 });
  } else if (asked > 2) {
    answer({ result: '15', type: 'int', variablesReference: 0 });
  } else {
    timedOut();
  }
}

/**
 * An evaluate whose value comes later than the old two-second poll is taken from the request that
 * sent it, so the game runs the expression once.
 *
 * Godot's adapter holds an evaluate until the game replies or five seconds pass, and gives the
 * value once. A request that reaches it after the value was given sends the expression to the game
 * again. The stand-in does the same, holding each request behind the one before, and the game's
 * value comes 2.5 seconds after the expression is sent.
 */
export async function testAnEvaluateAnsweredLateRunsOnce(): Promise<void> {
  let runs = 0;
  // What the adapter knows of the expression: sent and not yet answered, or the game's value.
  const game: { pending: boolean; stored: string | null } = { pending: false, stored: null };
  let held: Promise<void> = Promise.resolve();
  const evaluateLikeTheAdapter = async (
    reply: (body: Record<string, unknown> | null) => void,
  ): Promise<void> => {
    if (game.stored === null && !game.pending) {
      runs += 1;
      game.pending = true;
      setTimeout(() => {
        game.pending = false;
        game.stored = '15';
      }, 2500);
    }
    const until = Date.now() + 5000;
    while (game.stored === null && Date.now() < until) {
      await delay(20);
    }
    const value = game.stored;
    game.stored = null;
    reply(value === null ? null : { result: value, type: 'int', variablesReference: 0 });
  };
  const adapter: FramedPeerHandler = (message, socket) => {
    const command = String(message['command']);
    const reply = (body: Record<string, unknown> | null): void => {
      socket.write(
        frameJsonRpc({
          seq: 1,
          type: 'response',
          request_seq: message['seq'],
          command,
          success: body !== null,
          ...(body === null ? { message: 'timeout' } : { body }),
        }),
      );
    };
    const args = message['arguments'];
    if (command === 'evaluate') {
      held = held.then(() => evaluateLikeTheAdapter(reply));
    } else if (command === 'threads') {
      reply({ threads: [{ id: 1, name: 'Main' }] });
    } else if (command === 'stackTrace') {
      reply({ stackFrames: [{ id: 0, name: 'add', line: 11 }] });
    } else if (command === 'scopes') {
      reply({
        scopes: [
          { name: 'Locals', variablesReference: 1 },
          { name: 'Members', variablesReference: 2 },
        ],
      });
    } else if (command === 'variables') {
      reply({ variables: variablesOfAFrameOfTheStandIn(Number(get(args, 'variablesReference'))) });
    } else {
      reply({});
    }
  };
  await withFramedPeer(adapter, async (port) => {
    const client = new GodotDAPClient(port, '127.0.0.1', { scopesMs: 1500, evaluateMs: 9000 });
    try {
      const worked = await handleDAPTool(client, 'dap_evaluate', { expression: 'amount * 3' });
      const said = textOf({ jsonrpc: '2.0', result: worked }) ?? '';
      assert.notEqual(worked.isError, true, said);
      assert.equal(get(JSON.parse(said) as unknown, 'value'), '15', said);
      assert.equal(runs, 1, 'the game ran the expression once');
    } finally {
      await client.abandon();
    }
  });
}

/**
 * A step answers where the game stopped after it, and says so when it has not stopped.
 *
 * Godot's adapter answers `next` at once and the step lands after, told as a `stopped` event. A
 * stack read on the answer alone was a read of the frames before the step: measured in the editor
 * tier, where it answered the line the step left. The stand-in answers the same way, moving its
 * line only when it sends the stop, and in the last step never stops again, which is the branch
 * the engine case does not reach.
 */
export async function testAStepAnswersWhereItLanded(): Promise<void> {
  let line = 30;
  const adapter: FramedPeerHandler = (message, socket) => {
    const command = String(message['command']);
    const body =
      command === 'threads'
        ? { threads: [{ id: 1, name: 'Main' }] }
        : command === 'stackTrace'
          ? { stackFrames: [{ id: 0, name: '_ready', line }] }
          : {};
    const stop = (): void => {
      socket.write(
        frameJsonRpc({ seq: 2, type: 'event', event: 'stopped', body: { reason: 'step', threadId: 1 } }),
      );
    };
    // The first step stops after its answer. The second stops before it, which nothing in the
    // protocol rules out.
    if (command === 'next' && line === 31) {
      line = 32;
      stop();
    }
    socket.write(
      frameJsonRpc({ seq: 1, type: 'response', request_seq: message['seq'], command, success: true, body }),
    );
    if (command === 'next' && line === 30) {
      setTimeout(() => {
        line = 31;
        stop();
      }, 300);
    }
  };

  await withFramedPeer(adapter, async (port) => {
    const client = new GodotDAPClient(port, '127.0.0.1', { stepMs: 1000 });
    try {
      const over = await handleDAPTool(client, 'dap_step_over', {});
      const landed = JSON.parse(textOf({ jsonrpc: '2.0', result: over }) ?? '{}') as unknown;
      assert.equal(
        get(landed, 'heldAgain'),
        true,
        `the step stopped the game again: ${JSON.stringify(landed)}`,
      );
      assert.equal(
        get(landed, 'stack', 0, 'line'),
        31,
        `and its answer is the line it landed on: ${JSON.stringify(landed)}`,
      );

      const early = await handleDAPTool(client, 'dap_step_over', {});
      const ahead = JSON.parse(textOf({ jsonrpc: '2.0', result: early }) ?? '{}') as unknown;
      assert.equal(
        get(ahead, 'stack', 0, 'line'),
        32,
        `a stop told ahead of the step's answer is the step's: ${JSON.stringify(ahead)}`,
      );

      const into = await handleDAPTool(client, 'dap_step_into', {});
      const running = JSON.parse(textOf({ jsonrpc: '2.0', result: into }) ?? '{}') as unknown;
      assert.equal(
        get(running, 'heldAgain'),
        false,
        `a step with no stop after it: ${JSON.stringify(running)}`,
      );
      assert.equal(get(running, 'stack'), undefined, 'answers no stack, which would be the one from before');
      assert.match(String(get(running, 'note')), /had not stopped again 1s after the step/);
    } finally {
      await client.abandon();
    }
  });
}

/**
 * The adapter's console says what it no longer holds.
 *
 * The client keeps the adapter's last thousand lines, and a read on behalf of editor_output empties
 * it into the run's log. `debug_state output` answered the buffer's count as the console's, so a
 * run that had printed more answered its newest thousand as everything, and one read after a drain
 * answered what had come since, often nothing. The stand-in prints 1005 lines, then one more after a
 * draining read.
 */
export async function testTheAdaptersConsoleSaysWhatItNoLongerHolds(): Promise<void> {
  let peer: Socket | null = null;
  const print = (lines: readonly string[]): void => {
    peer?.write(
      frameJsonRpc({
        seq: 1,
        type: 'event',
        event: 'output',
        body: { category: 'stdout', output: lines.join('\n') },
      }),
    );
  };
  const respond: FramedPeerHandler = (message, socket) => {
    socket.write(
      frameJsonRpc({
        seq: 2,
        type: 'response',
        request_seq: message['seq'],
        command: message['command'],
        success: true,
        body: {},
      }),
    );
  };
  const read = async (client: GodotDAPClient): Promise<unknown> =>
    JSON.parse(
      textOf({ jsonrpc: '2.0', result: await handleDAPTool(client, 'dap_get_output', {}) }) ?? '{}',
    ) as unknown;

  await withFramedPeer(
    respond,
    async (port) => {
      const client = new GodotDAPClient(port, '127.0.0.1');
      try {
        await client.initialize();
        const quiet = await read(client);
        assert.equal(
          get(quiet, 'notShown'),
          undefined,
          `nothing printed is nothing missing: ${JSON.stringify(quiet)}`,
        );

        print(Array.from({ length: 1005 }, (_, index) => `line ${index}`));
        assert.ok(await cameTrue(() => client.getOutput().length === 1000), 'the lines should arrive');
        const full = await read(client);
        assert.equal(get(full, 'lines'), 1000);
        assert.equal(get(full, 'output', 0), 'line 5', 'the buffer holds the newest lines');
        assert.equal(
          get(full, 'notShown'),
          5,
          `and counts the ones it dropped: ${String(get(full, 'note'))}`,
        );
        assert.match(String(get(full, 'note')), /5 fell out of this buffer, which keeps the last 1000\./);

        client.getOutput(true);
        print(['after']);
        assert.ok(await cameTrue(() => client.getOutput().length === 1), 'the next line should arrive');
        const drained = await read(client);
        assert.deepEqual(get(drained, 'output'), ['after']);
        assert.equal(get(drained, 'notShown'), 1005, `a drain is counted too: ${JSON.stringify(drained)}`);
        assert.match(String(get(drained, 'note')), /1000 were moved into the run's log by an earlier read/);
      } finally {
        await client.abandon();
      }
    },
    (socket) => {
      peer = socket;
    },
  );
}

/**
 * Letting go of the debug adapter sends it nothing.
 *
 * Godot stops the game it is playing when this session sends the protocol's `disconnect`, and it
 * does so with `terminateDebuggee: false` on the request: the standard way of asking to be let go
 * without taking the debuggee with you is not one this adapter honours. This runs in the server's
 * own shutdown, which a harness performs on every reconnect, so saying goodbye politely was ending
 * an editor-played game every time somebody reconnected.
 *
 * Measured against a real editor by `testAPlayedRunOutlivesTheServerUnderIt` in the editor tier,
 * which is where the claim lives. This case holds the shape of it cheaply: the request is not sent
 * at all, and the transport closes anyway.
 *
 * The existing run-outlives-server case never reached this. It starts its run with no editor
 * connected, so the server spawns the game itself and there is no adapter session to say goodbye
 * to. Server-spawned and editor-played are two shapes and it covers one.
 */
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
  // The positive first: a session that never opened would send no disconnect either, and would
  // satisfy the absence below exactly as well as one that opened and then kept quiet.
  assert.ok(commands.includes('initialize'), `the session should have opened: ${commands.join(', ')}`);
  assert.deepEqual(
    commands.filter((command) => command === 'disconnect'),
    [],
    `letting go should tell the adapter nothing: ${commands.join(', ')}`,
  );
}

/**
 * A stop is known to the connection it was sent on, attached or not, and the reason it was sent
 * with is the one an attach afterwards keeps.
 *
 * The adapter sends `stopped` to every client connected when the game halts, and a server that has
 * played a scene through the editor is connected and nothing more: it attaches on its first stack
 * read. Counting the event only on an attached session sent every such server to the runtime for an
 * answer it had already been given, and the runtime's answer for a held game is "unanswered", which
 * is what the editor tier then read in place of "exception" on all three platforms. The attach that
 * follows has to keep what the connection was told, because asking the adapter again is answered
 * frames, and frames learned by asking say "attached" and not why. A connection opened after the
 * stop has to ask, since the adapter repeats nothing, and what a connection knew ends with it.
 *
 * The editor tier holds the same three states against a real adapter. This holds each line of the
 * client on its own, with the adapter's answers under the fixture's control.
 */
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
  // Only the first connection is there when the game stops. The ones after it arrive late.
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

      // Opened after the stop, while the holder is still there: asks, and is answered frames.
      const late = new GodotDAPClient(port, '127.0.0.1');
      await late.attach();
      assert.ok(commands.includes('stackTrace'), `a connection opened late asks: ${commands.join(', ')}`);
      assert.ok(late.holdIsKnown(), 'and frames are an answer');
      assert.equal(late.whereItStopped()?.reason, 'attached', 'which says how it came to know');
      await late.abandon();

      // Opened after the holder has gone: a thread and no frames, which is not an answer either way.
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

/**
 * A stop reported while the attach was asking about it is the answer, not the frames.
 *
 * The attach asks for the stack when the connection has been told nothing, and a game that reaches
 * its breakpoint between the question and the answer puts frames in the answer and its reason in an
 * event that lands in the same window. Frames learned by asking say "attached" and not why, so
 * taking them over the event replaced `breakpoint` with `attached` on the session that had been
 * told. Measured on macOS in the editor tier, where the first stack read after a play and the stop
 * at a breakpoint in `_ready` land close enough together to cross. The adapter here crosses them on
 * purpose, with the event written just ahead of the frames.
 */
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

/**
 * A game let go by somebody else is known here to be running.
 *
 * The session cleared its hold on its own `continue` request and on nothing else, on the strength
 * of a comment saying the adapter sends no `continued`. It does: measured on 4.7.2, a second client
 * sending `continue` put a `continued` event on the connection of the session that had been told
 * of the stop, and that session went on answering held about a game that was running, since the
 * editor's own debugger and any other client resume the game without asking it. This holds the
 * event's effect against a scripted adapter. The editor tier holds its arrival from a real one.
 */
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

      // Somebody else lets the game go. Nothing here asked for it.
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

/**
 * Every breakpoint held is sent again before a play, whoever set it, and a file the adapter will
 * not take back is reported rather than allowed to stop the play.
 *
 * Measured on 4.7.2: a breakpoint set through the adapter stops the play after it and not the one
 * after that, and sending it again before the play is what makes the second play stop. Held by the
 * editor tier against a real adapter. This holds what the client sends, and the two things the
 * real one cannot show on demand. Breakpoints taken on from a note are sent nowhere until a play
 * asks for them, since a server that has just started has no play to send them for, and a file
 * the adapter refuses is dropped from the set with its reason in the answer, because a script the
 * project no longer has is no reason to keep the play from starting.
 */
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
    // Taken on from a note, as a successor does: nothing is sent for it yet.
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

    // A line the adapter refuses is not held either: the set is what the editor has taken.
    const held = session.breakpointsHeld().length;
    await assert.rejects(() => session.setBreakpoint('/game/gone.gd', 2), /Unable to find file/);
    assert.equal(session.breakpointsHeld().length, held, 'a refused set leaves the set as it was');
    await session.abandon();
  });
}

/** A project with a script that spins on line 7, which a breakpoint stops on. */
function writeSpinningProject(prefix: string): string {
  const path = mkdtempSync(join(realpathSync(tmpdir()), prefix));
  writeFileSync(
    join(path, 'project.godot'),
    '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Beside"\nrun/main_scene="res://main.tscn"\n',
  );
  writeFileSync(
    join(path, 'main.gd'),
    'extends Node\n\n\nfunc _ready() -> void:\n\tvar spent: int = 0\n\twhile true:\n\t\tspent += 1\n\t\tOS.delay_usec(1000)\n',
  );
  writeFileSync(
    join(path, 'main.tscn'),
    '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n' +
      '[node name="Main" type="Node"]\nscript = ExtResource("1")\n',
  );
  return path;
}

/** The debug adapter connections a fixture's server made, and what it sent down them. */
interface AdapterTraffic {
  connections: number;
  sent: string;
}

/**
 * A fixture for breakpoints of a project beside an editor of another: the editor has project A open
 * and the calls name B. [param body] gets each call's parsed answer and the traffic the editor's
 * adapter saw.
 */
async function withAnEditorBesideABreakpointProject(
  body: (stage: {
    readonly editorProject: string;
    readonly otherProject: string;
    readonly traffic: AdapterTraffic;
    readonly toolsAsked: string[];
    readonly call: (
      name: string,
      args: Record<string, unknown>,
    ) => Promise<{ said: string; answer: unknown }>;
  }) => Promise<void>,
): Promise<void> {
  const traffic: AdapterTraffic = { connections: 0, sent: '' };
  const toolsAsked: string[] = [];
  const otherProject = writeSpinningProject('gdharness-beside-other-');
  try {
    await withAPlayingEditor(
      () => (tool) => {
        toolsAsked.push(tool);
        return { ok: true };
      },
      async ({ server, project }) => {
        writeFileSync(
          join(project, 'main.gd'),
          'extends Node\n\n\nfunc _ready() -> void:\n\tvar spent: int = 0\n\twhile true:\n\t\tspent += 1\n\t\tOS.delay_usec(1000)\n',
        );
        const call = async (
          name: string,
          args: Record<string, unknown>,
        ): Promise<{ said: string; answer: unknown }> => {
          const answered = await server.request(
            'tools/call',
            { name, arguments: args },
            ENGINE_CALL_TIMEOUT_MS,
          );
          return {
            said: textOf(answered) ?? JSON.stringify(answered),
            answer: get(answered, 'result', 'isError') === true ? null : parseTextContent(answered),
          };
        };
        toolsAsked.length = 0;
        await body({ editorProject: project, otherProject, traffic, toolsAsked, call });
      },
      {
        onAdapter: (socket) => {
          traffic.connections += 1;
          socket.on('data', (chunk: Buffer) => {
            traffic.sent += chunk.toString('latin1');
          });
        },
      },
    );
  } finally {
    sweep(otherProject);
  }
}

/**
 * A breakpoint naming a project other than the connected editor's is held here, as with no editor.
 * The editor refuses a path outside its own project with wrong_path, so it was asked and the set
 * was answered with that refusal.
 */
export async function testABreakpointOnAnotherProjectIsHeldBesideAnEditor(): Promise<void> {
  await withAnEditorBesideABreakpointProject(async ({ otherProject, traffic, toolsAsked, call }) => {
    const set = await call('debug_breakpoint', {
      projectPath: otherProject,
      op: 'set',
      scriptPath: 'main.gd',
      line: 7,
    });
    assert.equal(get(set.answer, 'set'), true, set.said);
    assert.deepEqual(get(set.answer, 'held'), [{ scriptPath: 'res://main.gd', lines: [7] }], set.said);
    assert.equal(get(set.answer, 'setInEditor'), undefined, set.said);
    assert.match(
      text(get(set.answer, 'note')),
      /^The connected editor has another project open \(.+\), so the breakpoints under held are kept here/,
      set.said,
    );
    assert.deepEqual(
      [traffic.connections, traffic.sent, toolsAsked],
      [0, '', []],
      'the editor was asked nothing',
    );
  });
}

/**
 * A class created in a project other than the connected editor's is not scanned for in that
 * editor. It was asked for its scan state and then to scan, which it cannot do for a project it
 * has not open, so the answer carried that refusal as a note on a create that had gone well.
 */
export async function testAClassCreatedBesideAnotherProjectsEditorIsNotScannedThere(): Promise<void> {
  await withAnEngineBesideAnEditorOfAnotherProject(async ({ otherProject, toolsAsked, call, openEditor }) => {
    await openEditor();
    const created = await call('script_edit', {
      projectPath: otherProject,
      op: 'create',
      scriptPath: 'res://beside_class.gd',
      className: 'BesideClass',
      extends: 'RefCounted',
    });
    assert.deepEqual(
      [
        get(created.answer, 'registered'),
        get(created.answer, 'editorRescanned'),
        get(created.answer, 'editorRescanNote'),
      ],
      [true, undefined, undefined],
      created.said,
    );
    assert.match(text(get(created.answer, 'classesUnchecked')), /open on .*not this one/, created.said);
    assert.deepEqual(toolsAsked, [], 'the editor was asked nothing');
  });
}

/**
 * A class renamed in a project other than the connected editor's is settled on disk, as with no
 * editor: its class list rebuilt and its changed scripts compiled. The editor was asked to scan
 * the files instead, refused, and the rename answered that nothing had been scanned or compiled.
 */
export async function testAClassRenamedBesideAnotherProjectsEditorIsSettledOnDisk(): Promise<void> {
  await withAnEngineBesideAnEditorOfAnotherProject(async ({ otherProject, toolsAsked, call, openEditor }) => {
    await openEditor();
    writeFileSync(
      join(otherProject, 'told.gd'),
      'class_name Told\nextends RefCounted\n\n\nfunc say() -> String:\n\treturn "told"\n',
    );
    writeFileSync(join(otherProject, 'teller.gd'), 'extends Node\n\nvar typed: Told = Told.new()\n');
    const renamed = await call('script_edit', {
      projectPath: otherProject,
      op: 'rename',
      scriptPath: 'res://told.gd',
      symbol: 'Told',
      newName: 'Phrasing',
    });
    assert.deepEqual(
      [
        get(renamed.answer, 'ok'),
        get(renamed.answer, 'editor'),
        get(renamed.answer, 'classCache', 'added'),
        get(renamed.answer, 'compiled', 'failed'),
      ],
      [true, undefined, ['Phrasing'], []],
      renamed.said,
    );
    assert.equal(
      readFileSync(join(otherProject, 'teller.gd'), 'utf8'),
      'extends Node\n\nvar typed: Phrasing = Phrasing.new()\n',
    );
    assert.deepEqual(toolsAsked, [], 'the editor was asked nothing');
  });
}

/**
 * A class that left the cache of a project other than the connected editor's is put back without
 * a word on that editor. The rebuild said the editor holding this project had written the cache
 * short and recorded its pid as the one to restart, of an editor that has another project open.
 */
export async function testAClassLostBesideAnotherProjectsEditorIsNotLaidOnThatEditor(): Promise<void> {
  await withAnEngineBesideAnEditorOfAnotherProject(async ({ otherProject, toolsAsked, call, openEditor }) => {
    await openEditor();
    const refresh = async (): Promise<{ said: string; answer: unknown }> =>
      await call('project_import', { projectPath: otherProject, op: 'refresh_classes' });
    const cache = join(otherProject, '.godot', 'global_script_class_cache.cfg');
    await refresh();
    const withoutSquire = readFileSync(cache, 'utf8');
    writeFileSync(join(otherProject, 'squire.gd'), 'class_name Squire\nextends RefCounted\n');
    const first = await refresh();
    assert.deepEqual(asArray(get(first.answer, 'added') ?? []).map(String), ['Squire'], first.said);

    writeFileSync(cache, withoutSquire);
    const second = await refresh();
    assert.deepEqual(asArray(get(second.answer, 'added') ?? []).map(String), ['Squire'], second.said);
    assert.deepEqual(
      [
        get(second.answer, 'lostSinceLastRebuild'),
        get(second.answer, 'note'),
        readClassNote(otherProject)?.shortListEditorPid,
      ],
      [undefined, undefined, undefined],
      second.said,
    );
    assert.deepEqual(toolsAsked, [], 'the editor was asked nothing');
  });
}

/**
 * A remove or a list naming a project other than the connected editor's acts on that project's
 * held set, and a list naming the editor's project still asks the editor.
 */
export async function testBreakpointRemoveAndListBesideAnEditorActOnTheNamedProject(): Promise<void> {
  await withAnEditorBesideABreakpointProject(async ({ editorProject, otherProject, traffic, call }) => {
    const on = (op: string, projectPath: string | undefined, extra: Record<string, unknown> = {}) =>
      call('debug_breakpoint', {
        ...(projectPath === undefined ? {} : { projectPath }),
        op,
        ...extra,
      });
    const line = { scriptPath: 'main.gd', line: 7 };
    await on('set', otherProject, line);
    const listed = await on('list', otherProject);
    assert.deepEqual(get(listed.answer, 'held'), [{ scriptPath: 'res://main.gd', lines: [7] }], listed.said);
    assert.equal(get(listed.answer, 'setInEditor'), undefined, listed.said);
    const removed = await on('remove', otherProject, line);
    assert.equal(get(removed.answer, 'removed'), true, removed.said);
    assert.deepEqual(get(removed.answer, 'held'), [], removed.said);
    const again = await on('remove', otherProject, line);
    assert.equal(get(again.answer, 'removed'), false, again.said);
    assert.match(
      text(get(again.answer, 'why')),
      /^No breakpoint was held on line 7 of res:\/\/main\.gd/,
      again.said,
    );
    assert.equal(traffic.connections, 0, 'none of those reached the editor');

    const mine = await on('list', editorProject);
    assert.deepEqual(get(mine.answer, 'held'), [], mine.said);
    assert.deepEqual(get(mine.answer, 'setInEditor'), [], `the editor's own set is listed: ${mine.said}`);
  });
}

/**
 * A set naming the editor's own project is handed to the editor's adapter, and so is a remove,
 * with the project spelt in every way that names the same folder.
 */
export async function testABreakpointOnTheEditorsProjectStillGoesToTheEditor(): Promise<void> {
  await withAnEditorBesideABreakpointProject(async ({ editorProject, traffic, call }) => {
    const spellings: string[] = [
      editorProject,
      editorProject.replaceAll('\\', '/'),
      `${editorProject}${sep}`,
    ];
    if (process.platform === 'win32') {
      spellings.push(editorProject.toUpperCase(), editorProject.toLowerCase());
    }
    for (const named of spellings) {
      const before = traffic.sent.split('setBreakpoints').length;
      const set = await call('debug_breakpoint', {
        projectPath: named,
        op: 'set',
        scriptPath: 'main.gd',
        line: 7,
      });
      const label = `${named}: ${set.said}`;
      assert.notEqual(set.answer, null, label);
      assert.ok(get(set.answer, 'setInEditor') !== undefined, label);
      assert.ok(traffic.sent.split('setBreakpoints').length > before, `the adapter was asked for ${label}`);
      const removed = await call('debug_breakpoint', {
        projectPath: named,
        op: 'remove',
        scriptPath: 'main.gd',
        line: 7,
      });
      assert.ok(get(removed.answer, 'setInEditor') !== undefined, `${named}: ${removed.said}`);
    }
  });
}

/**
 * What a fixture with a real engine and a fake editor of another project is handed. The editor can
 * be opened and closed while the server runs.
 */
interface EditorBesideStage {
  readonly otherProject: string;
  readonly editorProject: string;
  readonly traffic: AdapterTraffic;
  /** The tools the editor was asked for since it greeted. */
  readonly toolsAsked: string[];
  readonly call: (name: string, args: Record<string, unknown>) => Promise<{ said: string; answer: unknown }>;
  readonly openEditor: () => Promise<void>;
}

async function withAnEngineBesideAnEditorOfAnotherProject(
  body: (stage: EditorBesideStage) => Promise<void>,
): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('breakpoint beside an editor regression skipped (Godot not found)');
    return;
  }
  const editorProject = writeSpinningProject('gdharness-beside-editor-');
  const otherProject = writeSpinningProject('gdharness-beside-game-');
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-beside-rt-'));
  const port = await reservePort();
  const traffic: AdapterTraffic = { connections: 0, sent: '' };
  const toolsAsked: string[] = [];
  const server = new ServerProcess({
    env: { GODOT_PATH: engine, GDHARNESS_RUNTIME_DIR: runtimeDir, GDHARNESS_BRIDGE_PORT: String(port) },
  });
  const call = async (
    name: string,
    args: Record<string, unknown>,
  ): Promise<{ said: string; answer: unknown }> => {
    const answered = await server.request('tools/call', { name, arguments: args }, ENGINE_CALL_TIMEOUT_MS);
    return {
      said: textOf(answered) ?? JSON.stringify(answered),
      answer: get(answered, 'result', 'isError') === true ? null : parseTextContent(answered),
    };
  };
  const editor: { socket: WebSocket | null } = { socket: null };
  try {
    await server.initialize('regression-test');
    await withFramedPeer(
      (message, socket) => {
        socket.write(
          frameJsonRpc({
            seq: Number(message['seq']) + 1000,
            type: 'response',
            request_seq: message['seq'],
            command: String(message['command']),
            success: true,
            body: message['command'] === 'threads' ? { threads: [] } : {},
          }),
        );
      },
      async (adapter) => {
        const openEditor = async (): Promise<void> => {
          const socket = new WebSocket(`ws://127.0.0.1:${port}/godot`);
          editor.socket = socket;
          socket.on('error', () => {});
          await new Promise<void>((settle, reject) => {
            socket.once('open', () => {
              settle();
            });
            socket.once('error', reject);
          });
          socket.on('message', (raw: Buffer) => {
            const message: unknown = JSON.parse(String(raw));
            if (isRecord(message) && message['type'] === 'tool_invoke') {
              toolsAsked.push(String(message['tool']));
              socket.send(
                JSON.stringify({
                  type: 'tool_result',
                  id: message['id'],
                  success: true,
                  result: { ok: true },
                }),
              );
            }
          });
          socket.send(
            JSON.stringify(greeting(editorProject, { dap_port: adapter, editor_pid: FAKE_EDITOR_PID })),
          );
          let greeted = false;
          for (let waited = 0; waited < 10_000 && !greeted; waited += 100) {
            await delay(100);
            const seen = parseTextContent(
              await server.request('tools/call', { name: 'editor_status', arguments: {} }),
            );
            greeted = text(get(seen, 'editor', 'projectPath')) === editorProject;
          }
          assert.ok(greeted, 'the fake editor should have been greeted');
          toolsAsked.length = 0;
        };
        await body({ otherProject, editorProject, traffic, toolsAsked, call, openEditor });
      },
      (socket) => {
        traffic.connections += 1;
        socket.on('data', (chunk: Buffer) => {
          traffic.sent += chunk.toString('latin1');
        });
      },
    );
  } finally {
    editor.socket?.terminate();
    await server.request(
      'tools/call',
      { name: 'editor_run', arguments: { projectPath: otherProject, op: 'stop' } },
      ENGINE_CALL_TIMEOUT_MS,
    );
    await server.stop();
    sweep(editorProject, otherProject, runtimeDir);
  }
}

/** The stack of the held game, read until the game has stopped, or null. */
async function stackOfTheHeldGame(
  call: EditorBesideStage['call'],
): Promise<{ said: string; answer: unknown }> {
  let stopped = await call('debug_state', { op: 'stack' });
  for (let waited = 0; waited < 15_000 && stopped.answer === null; waited += 250) {
    await delay(250);
    stopped = await call('debug_state', { op: 'stack' });
  }
  return stopped;
}

/**
 * A breakpoint set on another project's script beside an editor is handed to the next game this
 * server starts on that project while the editor stays connected, and stops it on its line.
 */
export async function testABreakpointHeldBesideAnEditorStopsTheNextGameOfItsProject(): Promise<void> {
  await withAnEngineBesideAnEditorOfAnotherProject(async (stage) => {
    await stage.openEditor();
    const set = await stage.call('debug_breakpoint', {
      projectPath: stage.otherProject,
      op: 'set',
      scriptPath: 'main.gd',
      line: 7,
    });
    assert.equal(get(set.answer, 'set'), true, set.said);
    assert.equal(stage.traffic.connections, 0, 'the editor was asked nothing');
    const start = await stage.call('editor_run', {
      projectPath: stage.otherProject,
      op: 'start',
      headless: true,
      runtimeWaitMs: 1000,
    });
    assert.equal(get(start.answer, 'started'), true, start.said);
    assert.deepEqual(
      get(start.answer, 'breakpoints'),
      [{ scriptPath: 'res://main.gd', lines: [7] }],
      start.said,
    );
    const stopped = await stackOfTheHeldGame(stage.call);
    assert.deepEqual(
      [get(stopped.answer, 'stack', 0, 'line'), get(stopped.answer, 'stack', 0, 'script')],
      [7, 'res://main.gd'],
      stopped.said,
    );
  });
}

/**
 * A game of a project already running here through its keeper is told a breakpoint set on that
 * project beside an editor of another, and stops on it.
 */
export async function testABreakpointSetBesideAnEditorReachesTheRunningGameOfItsProject(): Promise<void> {
  await withAnEngineBesideAnEditorOfAnotherProject(async (stage) => {
    const start = await stage.call('editor_run', {
      projectPath: stage.otherProject,
      op: 'start',
      headless: true,
      runtimeWaitMs: 1000,
    });
    assert.equal(get(start.answer, 'started'), true, start.said);
    await stage.openEditor();
    const set = await stage.call('debug_breakpoint', {
      projectPath: stage.otherProject,
      op: 'set',
      scriptPath: 'main.gd',
      line: 7,
    });
    assert.equal(get(set.answer, 'set'), true, set.said);
    assert.match(text(get(set.answer, 'runningGame')), /^Told to the running game/, set.said);
    assert.equal(stage.traffic.connections, 0, 'the editor was asked nothing');
    const stopped = await stackOfTheHeldGame(stage.call);
    assert.deepEqual(
      [get(stopped.answer, 'stack', 0, 'line'), get(stopped.answer, 'stack', 0, 'script')],
      [7, 'res://main.gd'],
      stopped.said,
    );
  });
}

/**
 * A line clicked off in the editor's gutter leaves the editor project's note even after a
 * breakpoint call named another project, whose own note keeps its line. Before, the client held
 * the other project's set by then, and the line came back on the editor project's next play.
 */
export async function testAGutterRemovalAfterACallOnAnotherProjectLeavesTheEditorsNote(): Promise<void> {
  const other = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-gutter-other-'));
  writeFileSync(join(other, 'project.godot'), 'config_version=5\n\n[application]\nconfig/name="Other"\n');
  writeFileSync(
    join(other, 'main.gd'),
    'extends Node\n\n\nfunc _ready() -> void:\n\tpass\n\tpass\n\tpass\n\tpass\n',
  );
  const adapters: Socket[] = [];
  let sent = '';
  try {
    await withAPlayingEditor(
      () => () => ({ ok: true }),
      async ({ server, project }) => {
        writeFileSync(
          join(project, 'main.gd'),
          'extends Node\n\n\nfunc _ready() -> void:\n\tpass\n\tpass\n\tpass\n',
        );
        const call = async (args: Record<string, unknown>): Promise<unknown> => {
          const answered = await server.request(
            'tools/call',
            { name: 'debug_breakpoint', arguments: args },
            ENGINE_CALL_TIMEOUT_MS,
          );
          return JSON.parse(textOf(answered) ?? '{}') as unknown;
        };
        await call({ projectPath: project, op: 'set', scriptPath: 'main.gd', line: 7 });
        const spelled = /"source":\{"path":"((?:[^"\\]|\\.)*)"/.exec(sent)?.[1];
        assert.ok(spelled !== undefined, `the adapter was sent a path: ${sent}`);
        const path: unknown = JSON.parse(`"${spelled}"`);
        assert.equal(typeof path, 'string', spelled);
        await call({ projectPath: other, op: 'set', scriptPath: 'main.gd', line: 8 });
        adapters.at(-1)?.write(
          frameJsonRpc({
            seq: 1,
            type: 'event',
            event: 'breakpoint',
            body: {
              reason: 'removed',
              breakpoint: {
                id: 7,
                verified: true,
                line: 7,
                source: { path },
              },
            },
          }),
        );
        await delay(1000);
        assert.deepEqual(
          get(await call({ projectPath: project, op: 'list' }), 'held'),
          [],
          'the editor project',
        );
        assert.deepEqual(
          get(await call({ projectPath: other, op: 'list' }), 'held', 0, 'lines'),
          [8],
          'the other project keeps its line',
        );
      },
      {
        onAdapter: (socket) => {
          adapters.push(socket);
          socket.on('data', (chunk: Buffer) => {
            sent += chunk.toString('utf8');
          });
        },
      },
    );
  } finally {
    sweep(other);
  }
}

/**
 * A breakpoint set on one project is not told to a running game of another, which has a script of
 * the same name and would stop on it.
 */
export async function testABreakpointIsNotToldToARunningGameOfAnotherProject(): Promise<void> {
  await withAnEngineBesideAnEditorOfAnotherProject(async (stage) => {
    const start = await stage.call('editor_run', {
      projectPath: stage.editorProject,
      op: 'start',
      headless: true,
      runtimeWaitMs: 1000,
    });
    assert.equal(get(start.answer, 'started'), true, start.said);
    await stage.openEditor();
    const set = await stage.call('debug_breakpoint', {
      projectPath: stage.otherProject,
      op: 'set',
      scriptPath: 'main.gd',
      line: 7,
    });
    assert.equal(get(set.answer, 'set'), true, set.said);
    assert.equal(get(set.answer, 'runningGame'), undefined, set.said);
    await delay(1500);
    const stack = await stage.call('debug_state', { op: 'stack', projectPath: stage.editorProject });
    assert.equal(stack.answer, null, `the game of the editor's project runs on: ${stack.said}`);
    const stopped = await stage.call('editor_run', { op: 'stop', projectPath: stage.editorProject });
    assert.equal(get(stopped.answer, 'stopped'), true, stopped.said);
  });
}

/**
 * Held breakpoints belong to the project that set them. A list or a game start naming another
 * project answers that project's own note, in either order, and the first project's lines come
 * back when it is named again.
 */
export async function testHeldBreakpointsBelongToTheirProject(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('per-project breakpoint regression skipped (Godot not found)');
    return;
  }
  const runtimeDir = mkdtempSync(join(tmpdir(), 'gdharness-held-per-project-rt-'));
  const makeProject = (name: string): string => {
    const path = mkdtempSync(join(tmpdir(), `gdharness-held-${name}-`));
    writeFileSync(
      join(path, 'project.godot'),
      `; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Held${name}"\nrun/main_scene="res://main.tscn"\n`,
    );
    writeFileSync(
      join(path, 'main.gd'),
      'extends Node\n\n\nfunc _ready() -> void:\n\tvar spent: int = 0\n\twhile true:\n\t\tspent += 1\n\t\tOS.delay_usec(1000)\n',
    );
    writeFileSync(
      join(path, 'main.tscn'),
      '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n' +
        '[node name="Main" type="Node"]\nscript = ExtResource("1")\n',
    );
    return path;
  };
  const a = makeProject('a');
  const b = makeProject('b');
  const server = new ServerProcess({
    env: { GODOT_PATH: engine, GDHARNESS_RUNTIME_DIR: runtimeDir, GDHARNESS_PROJECT: a },
  });
  const call = async (
    name: string,
    args: Record<string, unknown>,
  ): Promise<{ said: string; answer: unknown }> => {
    const answered = await server.request('tools/call', { name, arguments: args }, ENGINE_CALL_TIMEOUT_MS);
    const said = textOf(answered) ?? JSON.stringify(answered);
    return { said, answer: get(answered, 'result', 'isError') === true ? null : parseTextContent(answered) };
  };
  const heldOn = async (projectPath: string): Promise<unknown> =>
    get((await call('debug_breakpoint', { projectPath, op: 'list' })).answer, 'held');
  let started = false;
  try {
    await server.initialize('regression-test');
    const set = await call('debug_breakpoint', { projectPath: a, op: 'set', scriptPath: 'main.gd', line: 5 });
    assert.deepEqual(get(set.answer, 'held'), [{ scriptPath: 'res://main.gd', lines: [5] }], set.said);
    assert.deepEqual(await heldOn(b), [], "another project's list does not answer the first project's lines");
    const second = await call('debug_breakpoint', {
      projectPath: b,
      op: 'set',
      scriptPath: 'main.gd',
      line: 7,
    });
    assert.deepEqual(get(second.answer, 'held'), [{ scriptPath: 'res://main.gd', lines: [7] }], second.said);
    assert.deepEqual(
      await heldOn(a),
      [{ scriptPath: 'res://main.gd', lines: [5] }],
      "the first project gets its own note back, not the second's",
    );
    assert.deepEqual(
      await heldOn(b),
      [{ scriptPath: 'res://main.gd', lines: [7] }],
      'and the second keeps its own in the other order',
    );
    // A game on the second project is handed the second project's lines and none of the first's.
    const again = await call('debug_breakpoint', {
      projectPath: a,
      op: 'set',
      scriptPath: 'main.gd',
      line: 6,
    });
    assert.deepEqual(get(again.answer, 'held'), [{ scriptPath: 'res://main.gd', lines: [5, 6] }], again.said);
    const start = await call('editor_run', {
      projectPath: b,
      op: 'start',
      headless: true,
      runtimeWaitMs: 1000,
    });
    started = true;
    assert.equal(get(start.answer, 'started'), true, start.said);
    assert.deepEqual(
      get(start.answer, 'breakpoints'),
      [{ scriptPath: 'res://main.gd', lines: [7] }],
      `a game started on one project is handed its own lines and none of another's: ${start.said}`,
    );
  } finally {
    if (started) {
      await server.request(
        'tools/call',
        { name: 'editor_run', arguments: { op: 'stop' } },
        ENGINE_CALL_TIMEOUT_MS,
      );
    }
    await server.stop();
    sweep(a, b, runtimeDir);
  }
}

/**
 * Setting a breakpoint here never takes away the ones set in the editor by hand, and a breakpoint
 * of this side's clicked off there is not held here either.
 *
 * The adapter takes a file's whole list and removes what is not in it, so a list carrying only
 * this side's lines cleared the user's own breakpoints in that file. With breakpoint syncing on,
 * the editor names every breakpoint to a session as it opens and echoes every toggle after, as
 * `breakpoint` events, so what is sent is the union of the two, less the one being removed, and
 * removing a line here clears it whoever set it. What the editor said is learned per connection,
 * and a removal it reports takes the line out of what is held and tells the note.
 */
export async function testABreakpointSetHereKeepsTheEditorsOwn(): Promise<void> {
  const sent: { path: string; lines: number[] }[] = [];
  let peer: Socket | null = null;
  const toggled = (path: string, line: number, reason: 'new' | 'removed'): Buffer =>
    frameJsonRpc({
      seq: 1,
      type: 'event',
      event: 'breakpoint',
      body: { reason, breakpoint: { id: line, verified: true, line, source: { path } } },
    });
  const respond: FramedPeerHandler = (message, socket) => {
    const command = String(message['command']);
    const arguments_ = isRecord(message['arguments']) ? message['arguments'] : {};
    const source = isRecord(arguments_['source']) ? arguments_['source'] : {};
    const path = text(source['path']);
    const lines =
      command === 'setBreakpoints'
        ? asArray(arguments_['breakpoints']).map((one) => Number(get(one, 'line')))
        : [];
    if (command === 'setBreakpoints') {
      sent.push({ path, lines });
    }
    socket.write(
      frameJsonRpc({
        seq: Number(message['seq']) + 100,
        type: 'response',
        request_seq: message['seq'],
        command,
        success: true,
        body: {},
      }),
    );
    // Echoed the way Godot echoes a toggle, after the answer.
    for (const line of lines) {
      socket.write(toggled(path, line, 'new'));
    }
  };

  await withFramedPeer(
    respond,
    async (port) => {
      const session = new GodotDAPClient(port, '127.0.0.1');
      const noted: HeldBreakpoint[][] = [];
      session.setBreakpointsSink((held) => {
        noted.push(held);
      });
      await session.connect();
      assert.ok(
        await cameTrue(() => session.breakpointsInEditor().length === 1),
        'the editor names its own breakpoints to a session as it opens',
      );
      assert.deepEqual(session.breakpointsInEditor(), [{ scriptPath: '/game/main.gd', lines: [5, 9] }]);

      await session.setBreakpoint('/game/main.gd', 12);
      assert.deepEqual(
        sent.at(-1),
        { path: '/game/main.gd', lines: [5, 9, 12] },
        `setting a line sends the editor's own lines with it: ${JSON.stringify(sent)}`,
      );
      assert.deepEqual(
        session.breakpointsHeld(),
        [{ scriptPath: '/game/main.gd', lines: [12] }],
        'held: mine',
      );
      assert.deepEqual(
        session.breakpointsInEditor(),
        [{ scriptPath: '/game/main.gd', lines: [5, 9] }],
        "and the editor's own stay the editor's, echo or no echo",
      );

      await session.removeBreakpoint('/game/main.gd', 9);
      assert.deepEqual(
        sent.at(-1),
        { path: '/game/main.gd', lines: [5, 12] },
        `removing a line clears it whoever set it: ${JSON.stringify(sent)}`,
      );
      assert.deepEqual(session.breakpointsInEditor(), [{ scriptPath: '/game/main.gd', lines: [5] }]);

      // The user clicks this side's breakpoint off in the gutter: the editor says so, and it is
      // not held here any more, which the note is told.
      assert.ok(peer !== null, 'the adapter holds the connection it will send the event on');
      peer.write(toggled('/game/main.gd', 12, 'removed'));
      assert.ok(
        await cameTrue(() => session.breakpointsHeld().length === 0),
        'a breakpoint of this side clicked off in the editor is not held here',
      );
      assert.deepEqual(noted.at(-1), [], 'and the note is told the set is empty');
      const before = sent.length;
      const again = await session.reapplyBreakpoints();
      assert.equal(sent.length, before, 'so nothing is sent for it before the next play');
      assert.deepEqual(again.applied, []);

      await session.abandon();
      assert.deepEqual(session.breakpointsInEditor(), [], 'what the editor said ends with the connection');
    },
    (socket) => {
      peer = socket;
      socket.write(toggled('/game/main.gd', 5, 'new'));
      socket.write(toggled('/game/main.gd', 9, 'new'));
    },
  );
}

/**
 * A breakpoint the adapter refuses is refused about the editor and the file, not about a game.
 *
 * Every debug tool's failure closed with "start one with editor_run", and a breakpoint is set on
 * the editor's adapter with no game running: a caller whose script the adapter could not find was
 * sent to start a game that would not have helped. The stack tools keep the sentence, since a
 * session is what they need.
 */
export async function testABreakpointRefusalNamesTheEditor(): Promise<void> {
  const respond: FramedPeerHandler = (message, socket) => {
    const command = String(message['command']);
    const refused = command === 'setBreakpoints' || command === 'attach';
    socket.write(
      frameJsonRpc({
        seq: Number(message['seq']) + 100,
        type: 'response',
        request_seq: message['seq'],
        command,
        success: !refused,
        ...(refused
          ? { message: command === 'attach' ? 'Not running' : 'Unable to find file at: gone.gd' }
          : { body: {} }),
      }),
    );
  };
  await withFramedPeer(respond, async (port) => {
    const client = new GodotDAPClient(port, '127.0.0.1');
    const missing = await handleDAPTool(client, 'dap_set_breakpoint', {
      scriptPath: '/game/gone.gd',
      line: 3,
    });
    assert.equal(missing.isError, true, JSON.stringify(missing));
    assert.match(
      text(missing.content[0]?.text),
      /Unable to find file at: gone\.gd/,
      "the adapter's own words",
    );
    assert.match(
      text(missing.content[0]?.text),
      /Breakpoints need the editor open, not a running game/,
      `and the cure is about the editor and the file: ${missing.content[0]?.text}`,
    );
    const noGame = await handleDAPTool(client, 'dap_get_stack_trace', {});
    assert.equal(noGame.isError, true, JSON.stringify(noGame));
    assert.match(
      text(noGame.content[0]?.text),
      /start one with editor_run/,
      `a stack read with no game is still sent to start one: ${noGame.content[0]?.text}`,
    );
    await client.abandon();
  });
}

/**
 * The breakpoint note round-trips through the project and refuses what is not the project's.
 *
 * Kept relative so the note is the project's rather than this machine's, read back resolved the
 * way the adapter wants it, taken down when nothing is held, and a script written into it from
 * outside the project, or by a hand editing the file, is not one a play is told to stop on.
 */
export function testTheBreakpointNoteIsTheProjects(): void {
  // Spelt the way the adapter spells them, with every symlink and short name resolved, which on a
  // Windows runner turns RUNNER~1 into the account's name: the note compares against that spelling
  // and hands it back, and a fixture comparing against the other one is testing its own temp dir.
  const project = realpathSync.native(mkdtempSync(join(tmpdir(), 'gdharness-breakpoints-')));
  const elsewhere = realpathSync.native(mkdtempSync(join(tmpdir(), 'gdharness-elsewhere-')));
  try {
    writeBreakpointNote(project, [
      { scriptPath: join(project, 'scripts', 'main.gd'), lines: [30, 12] },
      { scriptPath: join(elsewhere, 'theirs.gd'), lines: [1] },
      { scriptPath: join(project, 'empty.gd'), lines: [] },
    ]);
    const written = JSON.parse(readFileSync(breakpointNotePath(project), 'utf8')) as unknown;
    assert.deepEqual(
      get(written, 'breakpoints'),
      [{ script: 'scripts/main.gd', lines: [30, 12] }],
      "the note holds the project's own files, relative and forward-slashed, and nothing outside",
    );
    assert.deepEqual(
      readBreakpointNote(project),
      [{ scriptPath: join(project, 'scripts', 'main.gd'), lines: [30, 12] }],
      'and reads back spelt for the adapter',
    );

    // Hand-written, or written by something else: a path that leaves the project is dropped, and
    // so is a line that is not one.
    writeFileSync(
      breakpointNotePath(project),
      JSON.stringify({
        breakpoints: [
          { script: '../theirs.gd', lines: [1] },
          { script: '/abs/theirs.gd', lines: [1] },
          { script: 'main.gd', lines: [0, -1, 'seven', 7] },
          { script: 'none.gd', lines: [] },
        ],
      }),
    );
    assert.deepEqual(
      readBreakpointNote(project),
      [{ scriptPath: join(project, 'main.gd'), lines: [7] }],
      'only lines inside the project, on positive whole lines, are taken on',
    );
    writeFileSync(breakpointNotePath(project), 'not json');
    assert.deepEqual(readBreakpointNote(project), [], 'a note that cannot be read holds nothing');

    writeBreakpointNote(project, []);
    assert.equal(existsSync(breakpointNotePath(project)), false, 'nothing held takes the note down');
    assert.deepEqual(readBreakpointNote(project), [], 'and a missing note holds nothing');
  } finally {
    sweep(project);
    sweep(elsewhere);
  }
}

/**
 * Completions are narrowed to the part of a name written before the position, and capped.
 *
 * Godot's language server offers the whole scope and leaves narrowing to the editor, so passed
 * through, a completion after "pow" was the entire global list, 239 thousand characters. The
 * branches a live editor case does not reach: an entry narrowed by its filterText rather than its
 * label, a name in letters outside ASCII, case, and more matches than one answer carries.
 */
export function testCompletionsAreNarrowedToWhatWasTyped(): void {
  const source = 'extends Node\n\nfunc go() -> void:\n\tvar größe := 1\n\tprint(grö\n\tPOW\n';
  assert.equal(typedBefore(source, 4, 10), 'grö', 'a name in any letters');
  assert.equal(typedBefore(source, 5, 4), 'POW');
  assert.equal(typedBefore(source, 3, 1), '', 'nothing typed just past the tab');
  assert.equal(typedBefore(source, 40, 3), '', 'and nothing on a line past the end');

  const offered = [
    { label: 'größe', kind: 6 },
    { label: 'grow()', filterText: 'grow', kind: 3 },
    { label: 'pow', kind: 3 },
    { label: 'power', kind: 10 },
    { label: 'print', kind: 3 },
  ];
  assert.deepEqual(narrowedCompletions(offered, 'gr'), {
    typed: 'gr',
    completions: [
      { label: 'größe', kind: 'variable' },
      { label: 'grow()', filterText: 'grow', kind: 'function' },
    ],
    total: 2,
  });
  assert.deepEqual(
    asArray(narrowedCompletions(offered, 'POW')['completions'], 'completions').map((one) =>
      get(one, 'label'),
    ),
    ['pow', 'power'],
    'regardless of case',
  );
  const many = Array.from({ length: 250 }, (_, at) => ({ label: `name${at}`, kind: 6 }));
  const capped = narrowedCompletions(many, '');
  assert.equal(asArray(capped['completions'], 'completions').length, 100);
  assert.equal(capped['total'], 250);
  assert.equal(capped['omitted'], 150);
  assert.match(String(capped['note']), /150 more are offered here/);
  assert.equal(capped['typed'], undefined, 'and nothing said to be typed when nothing was');
}

/**
 * A breakpoint line is one Godot's compiler marks: a statement's first line, a match branch, or a
 * member variable with a type or a value.
 *
 * Found by a probe session: a set on a func line was answered set, and the game ran through the
 * function without stopping, as the engine stops only on marked lines.
 */
export function testABreakpointLineIsOneTheEngineMarks(): void {
  const source = [
    '@tool',
    'extends Node',
    'class_name Probe',
    'signal went(n: int)',
    'enum Mood { CALM, CROSS }',
    'const LIMIT := 3',
    'var bare',
    'var typed: int',
    'var valued = 4',
    '@export var shown: int = 2',
    '@onready var later = $A',
    '',
    'func walk(a: int,',
    '\t\tb: int) -> int:',
    '\tvar total := a + \\',
    '\t\tb',
    '\tif total > LIMIT:',
    '\t\treturn total',
    '\telif total < 0:',
    '\t\treturn 0',
    '\telse:',
    '\t\tpass',
    '\tvar f := func(x: int) -> int:',
    '\t\treturn x * 2',
    '\tcall_deferred("x", func():',
    '\t\tprint(1)',
    '\t)',
    '\tvar list := [',
    '\t\t1,',
    '\t\t2,',
    '\t]',
    '\tmatch total:',
    '\t\t1:',
    '\t\t\treturn 1',
    '\tconst LOCAL := 2',
    '\tvar local',
    '\treturn f.call(total) + LOCAL + list.size()',
    '',
    'func one() -> void: pass',
    '',
    'class Inner:',
    '\tvar inner_bare',
    '\tvar inner_typed: int',
    '\tfunc go() -> void:',
    '\t\tvar stays',
    '\t\tpass',
    '',
    'var prop: int:',
    '\tget:',
    '\t\tvar inside',
    '\t\treturn 1',
    '\tset(value):',
    '\t\tset_meta("p", value)',
  ].join('\n');
  const read = (line: number): string => {
    const never = neverStopsOn(source, line);
    return never === null ? 'stops' : never.kind === 'continuation' ? `continues ${never.of}` : never.kind;
  };
  const never = (kind: string, ...lines: number[]): Array<[number, string]> =>
    lines.map((line) => [line, kind]);
  const expected = new Map<number, string>([
    ...never('declaration', 1, 2, 3, 4, 5, 6, 7, 13, 41, 42, 44, 49, 52),
    [14, 'continues 13'],
    [16, 'continues 15'],
    [21, 'else'],
    [27, 'continues 25'],
    ...never('continues 28', 29, 30, 31),
    ...never(
      'stops',
      8,
      9,
      10,
      11,
      15,
      17,
      18,
      19,
      20,
      22,
      23,
      24,
      25,
      26,
      28,
      32,
      33,
      34,
      35,
      36,
      37,
      39,
      43,
      45,
      46,
      48,
      50,
      51,
      53,
    ),
  ]);
  const lines = source.split('\n').length;
  assert.deepEqual(
    [...expected.keys()].toSorted((a, b) => a - b),
    Array.from({ length: lines }, (_, at) => at + 1).filter((line) => source.split('\n')[line - 1] !== ''),
    'every line holding code is read',
  );
  for (const [line, kind] of expected) {
    assert.equal(read(line), kind, `line ${line}: ${source.split('\n')[line - 1]}`);
  }
  // The class's own line is marked for a call of _static_init.
  const initialised = 'extends Node\n\n\nstatic func _static_init() -> void:\n\tpass\n';
  assert.equal(neverStopsOn(initialised, 1), null, 'extends with a _static_init');
  assert.equal(neverStopsOn(initialised, 4)?.kind, 'declaration', 'and its header still never stops');
}

export async function testAGameThisServerStartedIsDebugged(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('kept game debugger regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(tmpdir(), 'gdharness-kept-debugger-'));
  const runtimeDir = mkdtempSync(join(tmpdir(), 'gdharness-kept-debugger-rt-'));
  writeFileSync(
    join(project, 'project.godot'),
    '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Debugged"\nrun/main_scene="res://main.tscn"\n',
  );
  // Line 8 is the breakpoint, lines 9 to 11 the loop the game never leaves, and lines 2 and 4 hold no
  // code.
  writeFileSync(
    join(project, 'main.gd'),
    [
      'extends Node',
      '# Waits for a file nobody writes.',
      'var waited: int = 0',
      '',
      '',
      'func _ready() -> void:',
      '\tvar path: String = "res://never.tres"',
      '\tprint("waiting for ", path)',
      '\twhile true:',
      '\t\twaited += 1',
      '\t\tOS.delay_usec(1000)',
      '',
    ].join('\n'),
  );
  writeFileSync(
    join(project, 'main.tscn'),
    '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n' +
      '[node name="Main" type="Node"]\nscript = ExtResource("1")\n',
  );
  const server = new ServerProcess({
    env: { GODOT_PATH: engine, GDHARNESS_RUNTIME_DIR: runtimeDir, GDHARNESS_PROJECT: project },
  });
  const call = async (
    name: string,
    args: Record<string, unknown>,
  ): Promise<{ said: string; answer: unknown }> => {
    const answered = await server.request('tools/call', { name, arguments: args }, ENGINE_CALL_TIMEOUT_MS);
    const said = textOf(answered) ?? JSON.stringify(answered);
    return { said, answer: get(answered, 'result', 'isError') === true ? null : parseTextContent(answered) };
  };
  const lineOf = (answer: unknown): unknown => get(answer, 'stack', 0, 'line');
  let started = false;
  try {
    await server.initialize('regression-test');
    // A line past the end of the script, or a script that is not there, is held and kept in the
    // project's set without ever stopping anything, so it is refused. The last line is a line, and
    // a breakpoint on a script that has gone can still be taken off.
    const beyond = await call('debug_breakpoint', {
      projectPath: project,
      op: 'set',
      scriptPath: 'main.gd',
      line: 12,
    });
    assert.equal(beyond.said, 'res://main.gd has 11 lines, so there is no line 12 to stop on.');
    // A comment or a blank line has nothing the engine stops on, and was answered verified.
    for (const [line, next] of [
      [2, 3],
      [4, 7],
    ]) {
      const empty = await call('debug_breakpoint', {
        projectPath: project,
        op: 'set',
        scriptPath: 'main.gd',
        line,
      });
      assert.equal(
        empty.said,
        `res://main.gd line ${line} holds no code, so nothing stops there. The next line it stops on is ${next}.`,
      );
    }
    // Nor does the engine stop on a declaration: the func line was answered set, and the game ran
    // through the function.
    for (const [line, next] of [
      [1, 3],
      [6, 7],
    ]) {
      const declared = await call('debug_breakpoint', {
        projectPath: project,
        op: 'set',
        scriptPath: 'main.gd',
        line,
      });
      assert.equal(
        declared.said,
        `res://main.gd line ${line} declares rather than runs, and the engine stops only on statements and on member variables with a type or a value, so nothing stops there. The next line it stops on is ${next}.`,
      );
    }
    const nowhere = await call('debug_breakpoint', {
      projectPath: project,
      op: 'set',
      scriptPath: 'mian.gd',
      line: 5,
    });
    assert.equal(
      nowhere.said,
      "Script file does not exist: res://mian.gd. The project's .gd files are res://main.gd.",
    );
    const last = await call('debug_breakpoint', {
      projectPath: project,
      op: 'set',
      scriptPath: 'main.gd',
      line: 11,
    });
    assert.deepEqual(get(last.answer, 'held'), [{ scriptPath: 'res://main.gd', lines: [11] }], last.said);
    const listed = await call('debug_breakpoint', { projectPath: project, op: 'list' });
    assert.deepEqual(
      listed.answer,
      { held: [{ scriptPath: 'res://main.gd', lines: [11] }] },
      `a list reads the set without changing it: ${listed.said}`,
    );
    const taken = await call('debug_breakpoint', {
      projectPath: project,
      op: 'remove',
      scriptPath: 'main.gd',
      line: 11,
    });
    assert.deepEqual([get(taken.answer, 'removed'), get(taken.answer, 'held')], [true, []], taken.said);
    const again = await call('debug_breakpoint', {
      projectPath: project,
      op: 'remove',
      scriptPath: 'main.gd',
      line: 11,
    });
    assert.deepEqual(
      [get(again.answer, 'removed'), get(again.answer, 'why')],
      [
        false,
        'No breakpoint was held on line 11 of res://main.gd, so there was nothing to remove. held lists the ones that are.',
      ],
      `a second remove is not a second success: ${again.said}`,
    );
    // A script deleted since its breakpoint was set can still have the breakpoint taken off.
    writeFileSync(join(project, 'gone.gd'), 'extends Node\nvar kept: int = 0\n');
    const toGo = await call('debug_breakpoint', {
      projectPath: project,
      op: 'set',
      scriptPath: 'gone.gd',
      line: 2,
    });
    assert.deepEqual(get(toGo.answer, 'held'), [{ scriptPath: 'res://gone.gd', lines: [2] }], toGo.said);
    rmSync(join(project, 'gone.gd'));
    const deleted = await call('debug_breakpoint', {
      projectPath: project,
      op: 'remove',
      scriptPath: 'gone.gd',
      line: 2,
    });
    assert.deepEqual([get(deleted.answer, 'removed'), get(deleted.answer, 'held')], [true, []], deleted.said);
    assert.equal(
      get(deleted.answer, 'note'),
      'No editor is connected and no breakpoint is held here, so the next game this server starts and the next editor to connect are given none.',
      deleted.said,
    );

    const set = await call('debug_breakpoint', {
      projectPath: project,
      op: 'set',
      scriptPath: 'main.gd',
      line: 8,
    });
    assert.deepEqual(get(set.answer, 'held'), [{ scriptPath: 'res://main.gd', lines: [8] }], set.said);
    assert.match(
      text(get(set.answer, 'note')),
      /No editor is connected, so the breakpoints under held are kept here/,
      set.said,
    );

    const start = await call('editor_run', {
      projectPath: project,
      op: 'start',
      headless: true,
      runtimeWaitMs: 1000,
    });
    started = true;
    assert.equal(get(start.answer, 'started'), true, start.said);
    assert.deepEqual(
      get(start.answer, 'breakpoints'),
      [{ scriptPath: 'res://main.gd', lines: [8] }],
      `the start says what the game was handed to stop on: ${start.said}`,
    );
    let stopped = await call('debug_state', { op: 'stack' });
    for (let waited = 0; waited < 15_000 && stopped.answer === null; waited += 250) {
      await delay(250);
      stopped = await call('debug_state', { op: 'stack' });
    }
    assert.deepEqual(
      [
        lineOf(stopped.answer),
        get(stopped.answer, 'stack', 0, 'script'),
        get(stopped.answer, 'held', 'reason'),
      ],
      [8, 'res://main.gd', 'Breakpoint'],
      `the breakpoint set before the start stops the game on its line: ${stopped.said}`,
    );
    // A held game cannot end, so a wait answers where it is held rather than sitting out its time.
    const waitAsked = Date.now();
    const heldWait = await call('editor_run', { op: 'wait', timeoutMs: 60_000 });
    const heldWaitMs = Date.now() - waitAsked;
    assert.deepEqual(
      [get(heldWait.answer, 'running'), get(heldWait.answer, 'heldAt', 'reason')],
      [true, 'breakpoint'],
      heldWait.said,
    );
    assert.ok(heldWaitMs < 15_000, `the wait answered in ${heldWaitMs}ms: ${heldWait.said}`);
    assert.match(
      text(get(heldWait.answer, 'note')),
      /The wait answered after \d+ms because the game is held by its debugger/,
      heldWait.said,
    );
    // And the run's output says where it is held, as it does for a game the editor plays: it said
    // heldAt null while the stack above was read.
    const heldOutput = await call('editor_output', { projectPath: project, op: 'run' });
    assert.equal(get(heldOutput.answer, 'heldAt', 'reason'), 'breakpoint', heldOutput.said);
    assert.match(
      text(get(heldOutput.answer, 'heldAt', 'description')),
      /^held by its debugger at res:\/\/main\.gd:8 in _ready \(Breakpoint\)$/,
      heldOutput.said,
    );
    const scopes = await call('debug_state', { op: 'variables' });
    const locals = asArray(get(asArray(get(scopes.answer, 'scopes'))[0], 'variables'));
    assert.deepEqual(
      locals.map((one) => [get(one, 'name'), get(one, 'value'), get(one, 'type')]),
      [['path', 'res://never.tres', 'String']],
      `the frame's locals with their values: ${scopes.said}`,
    );
    // Values inside a container are shown as the engine prints them, and a typed array by the type
    // it was declared with: the engine sends both, and the text read the key "4" as the key 4.
    const shown = await call('debug_state', {
      op: 'evaluate',
      expression: '[1.0, StringName("sn"), NodePath("a/b"), "4", {"4": 2, 4: 3}]',
    });
    assert.equal(get(shown.answer, 'value'), '[1.0, &"sn", ^"a/b", "4", {"4": 2, 4: 3}]', shown.said);
    const typed = await call('debug_state', {
      op: 'evaluate',
      // 4 is TYPE_STRING, which an expression cannot name.
      expression: 'Array(["ash"], 4, StringName(), null)',
    });
    assert.deepEqual(
      [get(typed.answer, 'value'), get(typed.answer, 'type')],
      ['["ash"]', 'Array[String]'],
      typed.said,
    );

    const removed = await call('debug_breakpoint', {
      projectPath: project,
      op: 'remove',
      scriptPath: 'main.gd',
      line: 8,
    });
    assert.match(text(get(removed.answer, 'runningGame')), /^Told to the running game/, removed.said);
    const going = await call('debug_control', { op: 'continue' });
    assert.equal(get(going.answer, 'continued'), true, going.said);
    const running = await call('debug_state', { op: 'stack' });
    assert.match(
      running.said,
      /The game is running, not held/,
      `a game let go has no stack: ${running.said}`,
    );
    // Each refusal names what was asked for: a read of variables was refused as a read of the stack.
    const unheldReads = [
      await call('debug_state', { op: 'stack' }),
      await call('debug_state', { op: 'variables' }),
      await call('debug_state', { op: 'evaluate', expression: 'waited' }),
    ].map((one) => /^The game is running, not held, so it has no ([^:]+):/m.exec(one.said)?.[1] ?? one.said);
    assert.deepEqual(
      unheldReads,
      ['stack to read', 'frame whose variables could be read', 'frame to work an expression out in'],
      'each read of a running game is refused for what it asked',
    );
    const goingOutput = await call('editor_output', { projectPath: project, op: 'run' });
    assert.deepEqual(
      [get(goingOutput.answer, 'running'), get(goingOutput.answer, 'heldAt')],
      [true, null],
      goingOutput.said,
    );

    // The hang itself: a main thread that never returns from _ready, broken into where it spins.
    const paused = await call('debug_control', { op: 'pause' });
    assert.equal(get(paused.answer, 'paused'), true, paused.said);
    // The engine reports the stop after its step as a breakpoint, the one just removed.
    assert.equal(get(paused.answer, 'held', 'reason'), 'Paused', paused.said);
    assert.ok(
      [9, 10, 11].includes(Number(lineOf(paused.answer))) &&
        get(paused.answer, 'stack', 0, 'name') === '_ready',
      `paused on the loop it spins in: ${paused.said}`,
    );
    const stepped = await call('debug_control', { op: 'step_over' });
    assert.ok(
      get(stepped.answer, 'heldAgain') === true && [9, 10, 11].includes(Number(lineOf(stepped.answer))),
      `a step stops on the loop's next line: ${stepped.said}`,
    );
    assert.equal(get(stepped.answer, 'held', 'reason'), 'Stepped', stepped.said);
    const members = asArray(
      get(asArray(get((await call('debug_state', { op: 'variables' })).answer, 'scopes'))[1], 'variables'),
    );
    const waited = members.find((one) => get(one, 'name') === 'waited');
    assert.ok(
      Number(get(waited, 'value')) > 0,
      `the member the loop counts in has counted: ${JSON.stringify(members)}`,
    );

    // Set and removed while it runs, on a line the loop passes every millisecond. Set, it stops the
    // game there. Removed, the game runs on and stops nowhere.
    const live = await call('debug_breakpoint', {
      projectPath: project,
      op: 'set',
      scriptPath: 'main.gd',
      line: 10,
    });
    assert.match(text(get(live.answer, 'runningGame')), /^Told to the running game/, live.said);
    await call('debug_control', { op: 'continue' });
    let atLive = await call('debug_state', { op: 'stack' });
    for (let tries = 0; tries < 20 && atLive.answer === null; tries += 1) {
      await delay(250);
      atLive = await call('debug_state', { op: 'stack' });
    }
    assert.deepEqual(
      [lineOf(atLive.answer), get(atLive.answer, 'held', 'reason')],
      [10, 'Breakpoint'],
      `a breakpoint set while the game runs stops it: ${atLive.said}`,
    );
    await call('debug_breakpoint', { projectPath: project, op: 'remove', scriptPath: 'main.gd', line: 10 });
    await call('debug_control', { op: 'continue' });
    await delay(500);
    const free = await call('debug_state', { op: 'stack' });
    assert.match(
      free.said,
      /The game is running, not held/,
      `and removed, it lets the game run: ${free.said}`,
    );

    // The console lives in the game's debugger. Once the game has ended, the read fell through to
    // the editor's adapter, which held nothing of this run, and answered no lines as if none had
    // been printed.
    const kept = await call('debug_state', { op: 'output' });
    assert.ok(asArray(get(kept.answer, 'output')).includes('waiting for res://never.tres'), kept.said);
    const stop = await call('editor_run', { projectPath: project, op: 'stop' });
    started = false;
    assert.equal(get(stop.answer, 'stopped'), true, stop.said);
    const ended = await call('debug_state', { op: 'output' });
    assert.equal(ended.answer, null, ended.said);
    assert.match(
      ended.said,
      /^The game this server started has ended, and its debugger, which held its console output, ended with it\.[\s\S]*editor_output reads what the game printed/,
      ended.said,
    );
    const printed = await call('editor_output', { projectPath: project, op: 'run' });
    assert.match(printed.said, /waiting for res:\/\/never\.tres/, printed.said);
  } finally {
    if (started) {
      await server.request(
        'tools/call',
        { name: 'editor_run', arguments: { op: 'stop' } },
        ENGINE_CALL_TIMEOUT_MS,
      );
    }
    await server.stop();
    sweep(project, runtimeDir);
  }
}

/** [param value] in Godot's binary Variant format, for the values a stand-in snapshot holds. */
function encodedSnapshotValue(value: unknown): Buffer {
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
    // An object as the debugger sends one, as its id.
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

/**
 * A snapshot as the engine's collector deflates it: a header, then each object's id, engine class,
 * properties and the extra the collector adds. Each object holds a random text, so the snapshot
 * does not deflate below the size [param count] objects make.
 */
function standInSnapshot(count: number, script: string, kind: 'ref_count' | 'node_name'): Buffer {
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

/**
 * An object whose script has no file, as an inner class's has none, is counted under its native
 * class, and the answers of every snapshot holding such objects say how many.
 */
export function testAnInnerClassIsCountedUnderItsNativeClass(): void {
  const snapshotOf = (inner: number): Buffer => {
    const all: unknown[] = [{ mem_usage: 1 }];
    all.push(1, 'Node', [['script', 24, 17, 'Script', 6, 'res://main.gd']], { node_name: 'Main' });
    for (let at = 0; at < inner; at += 1) {
      all.push(
        at + 2,
        'RefCounted',
        [['script', 24, 17, 'Script', 6, { objectId: 0x8000_0000_0000_0042n }]],
        {
          ref_count: 1,
        },
      );
    }
    return deflateSync(encodedSnapshotValue(all));
  };
  const store = new SnapshotStore();
  const none = store.keep('run', 1, countSnapshot(snapshotOf(0)), '');
  const two = store.keep('run', 1, countSnapshot(snapshotOf(2)), '');
  assert.equal(snapshotAnswer(none)['note'], undefined, 'a snapshot with none says nothing of them');
  const answered = snapshotAnswer(two);
  assert.deepEqual(answered['classes'], [
    { class: 'RefCounted', kind: 'RefCounted', count: 2 },
    { class: 'res://main.gd', kind: 'Node', count: 1, engineClass: 'Node' },
  ]);
  assert.equal(
    answered['note'],
    "2 objects have a script with no file, such as an inner class's, which the game names only by an id, so they are counted under their native class.",
  );
  assert.equal(
    diffAnswer(none, two)['note'],
    "Objects of s1 (0) and of s2 (2) have a script with no file, such as an inner class's, which the game names only by an id, so they are counted under their native class.",
  );
}

/**
 * A stand-in game dialled into a new keeper, returned once the keeper has taken the connection. The
 * game's own `connect` comes as the handshake ends, which can be before the keeper's accept has run.
 * [param beforeDialling] asks the keeper whatever it is asked with no game yet. `taken` settles once
 * the keeper has taken the next message of that name, as an observer is told only after it has.
 */
async function aStandInGame(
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

/**
 * Two snapshots asked for together each get their own, and a snapshot that takes several slices
 * comes back whole.
 *
 * The game answers every snapshot message with the id it was asked for, and nothing else tells two
 * apart. So the stand-in game answers the second request first, and slices them in turns.
 */
export async function testObjectSnapshotsAskedTogetherGetTheirOwnAnswers(): Promise<void> {
  const big = standInSnapshot(5000, 'res://item.gd', 'ref_count');
  const small = standInSnapshot(3, 'res://mob.gd', 'node_name');
  assert.ok(big.length > 2 * SNAPSHOT_SLICE_BYTES, `the big one takes several slices: ${big.length}`);
  const { peer, game } = await aStandInGame();
  try {
    const stream = new DebuggerStream();
    const asked: number[] = [];
    const held = new Map<number, Buffer>();
    const prepare = (id: number): void => {
      asked.push(id);
      held.set(id, asked.length === 1 ? big : small);
      for (const one of asked.length === 2 ? asked.toReversed() : []) {
        game.write(framedCommand('snapshot:snapshot_prepared', [one, held.get(one)?.length ?? 0]));
      }
    };
    const answer = (message: string, [id = 0, begin = 0, end = 0]: number[]): void => {
      if (message === 'snapshot:request_prepare_snapshot') {
        prepare(id);
      } else if (message === 'snapshot:request_snapshot_chunk') {
        const part = [...(held.get(id) ?? Buffer.alloc(0)).subarray(begin, end)];
        game.write(framedCommand('snapshot:snapshot_chunk', [id, part]));
      }
    };
    game.on('data', (chunk: Buffer) => {
      for (const received of stream.push(chunk)) {
        if ('message' in received) {
          answer(received.message, received.data.map(Number));
        }
      }
    });
    const [first, second] = await Promise.all([peer.ask({ op: 'snapshot' }), peer.ask({ op: 'snapshot' })]);
    assert.deepEqual(
      [first, second],
      [
        {
          classes: [{ engineClass: 'Resource', script: 'res://item.gd', kind: 'RefCounted', count: 5000 }],
          bytes: big.length,
          unnamed: 0,
          memoryBytes: 1234,
        },
        {
          classes: [{ engineClass: 'Node', script: 'res://mob.gd', kind: 'Node', count: 3 }],
          bytes: small.length,
          unnamed: 0,
          memoryBytes: 1234,
        },
      ],
      'each request reads the snapshot asked for under its own id, whole',
    );
  } finally {
    game.destroy();
    peer.close();
  }
}

/**
 * Each reason the keeper gives for no snapshot comes with its own fix. A game that never connected,
 * or that exited part way through sending, is started again. Neither is told to change its engine,
 * which a game that had begun to send plainly has the snapshot in.
 */
export async function testEachSnapshotRefusalNamesItsOwnFix(): Promise<void> {
  const { peer, game } = await aStandInGame(async (keeper) => {
    const unconnected = await keeper.ask({ op: 'snapshot' });
    assert.match(String(unconnected['refused']), /^The game never connected to its debugger/);
    assert.equal(unconnected['next'], SPAWNING_START);
  });
  try {
    const stream = new DebuggerStream();
    game.on('data', (chunk: Buffer) => {
      for (const received of stream.push(chunk)) {
        if ('message' in received && received.message === 'snapshot:request_prepare_snapshot') {
          game.end(framedCommand('snapshot:snapshot_prepared', [Number(received.data[0]), 1000]));
        }
      }
    });
    const exited = await peer.ask({ op: 'snapshot' });
    assert.deepEqual(exited, {
      refused: 'The game stopped sending its snapshot after 0 of 1000 bytes, as it exited.',
      next: SPAWNING_START,
    });
  } finally {
    peer.close();
  }
}

/**
 * Why a game gave no snapshot is told from what it answered, in the order it answers.
 * - A game that answers the inspection asked right after the request, then sends its next frame
 *   with no answer to the request, has an engine without the snapshot, since the engine drops a
 *   message for a capture it lacks. That is known at that frame.
 * - One whose main thread stops at a breakpoint after that answer is told to let it go on first,
 *   since a break inside a prepare reads the same.
 * - One that has sent no frame since it connected is refused at the answer, saying a snapshot
 *   still being prepared reads the same and naming the call that sends frames.
 * - One whose frames stop after that answer is refused at the end of the wait, saying so, and
 *   naming that call as what to try if the game turned its profiler off.
 * - A game that answers neither while its frames go on has no debug features at all.
 * - A game that sends nothing more was busy. The frames it had sent before it read the request,
 *   which arrive together as the request goes out, do not count as frames past it.
 */
export async function testASnapshotTellsAnEngineWithoutItFromABusyGame(): Promise<void> {
  type Game = 'inspects' | 'breaks' | 'silent' | 'stops' | 'frames' | 'busy';
  const answerOf = async (kind: Game): Promise<{ answer: DebugAnswer; ms: number }> => {
    const { peer, game } = await aStandInGame();
    const frame = (): boolean => game.write(framedCommand('performance:profile_frame', [[1, 2, 3]]));
    let asked = false;
    // What each game without the snapshot sends after its answer to the inspection.
    const afterInspection: Partial<Record<Game, () => unknown>> = {
      inspects: frame,
      breaks: () => game.write(framedCommand('debug_enter', [true, 'Breakpoint', true])),
      silent: () => undefined,
      stops: () => undefined,
    };
    const reply = (message: string): void => {
      asked ||= message === 'snapshot:request_prepare_snapshot';
      const after = afterInspection[kind];
      if (after !== undefined && message === 'scene:inspect_object') {
        game.write(framedCommand('scene:inspect_object', []));
        after();
      }
      // What was sent before the request was read, still on its way as the request goes out.
      if (kind === 'busy' && message === 'snapshot:request_prepare_snapshot') {
        Array.from({ length: 5 }).forEach(frame);
      }
    };
    const stream = new DebuggerStream();
    game.on('data', (chunk: Buffer) => {
      for (const received of stream.push(chunk)) {
        if ('message' in received) {
          reply(received.message);
        }
      }
    });
    const ticking = setInterval(() => (kind === 'frames' || (kind === 'stops' && !asked)) && frame(), 200);
    try {
      if (kind === 'silent') {
        await delay(3500);
      }
      const began = Date.now();
      const answer = await peer.ask({ op: 'snapshot' });
      return { answer, ms: Date.now() - began };
    } finally {
      clearInterval(ticking);
      game.destroy();
      peer.close();
    }
  };
  const [inspected, breaks, silent, stops, frames, busy] = await Promise.all([
    answerOf('inspects'),
    answerOf('breaks'),
    answerOf('silent'),
    answerOf('stops'),
    answerOf('frames'),
    answerOf('busy'),
  ]);
  const noSnapshot =
    'The game answered a question asked after the snapshot request and not the request, so its engine has no snapshot. Only an engine built with debug features has it, as the editor and the debug export templates are.';
  const debugEngine =
    'editor_run start with godot naming an editor build or a debug export template runs a game that has the snapshot';
  assert.deepEqual(inspected.answer, { refused: noSnapshot, next: debugEngine });
  assert.deepEqual(breaks.answer, {
    refused:
      "The game's main thread stopped at a breakpoint as it was asked for the snapshot, and a held main thread finishes no snapshot until it goes on.",
    next: 'debug_control resume lets the held thread go, then debug_objects snapshot asks again',
  });
  assert.deepEqual(silent.answer, {
    refused: `${noSnapshot} It has sent no performance frame since its debugger connected either, so a snapshot still being prepared cannot be told apart from a missing one.`,
    next: 'EngineDebugger.profiler_enable("performance", true) in the game sends its performance frames again, then debug_objects snapshot asks again',
  });
  for (const [name, known] of Object.entries({ inspected, breaks, silent })) {
    assert.ok(known.ms < 2000, `${name} is known from the order, not the wait: ${known.ms} ms`);
  }
  assert.deepEqual(stops.answer, {
    refused: `${noSnapshot} It sent no frame in the 20 s after that answer either, which a game still preparing a snapshot that large does too.`,
    next: 'debug_objects snapshot asks again, after EngineDebugger.profiler_enable("performance", true) in the game if it turned its performance profiler off',
  });
  assert.match(
    String(frames.answer['refused']),
    /^The game answered neither the snapshot request nor the inspection asked after it within 20 s, while its frames went on/,
  );
  assert.match(String(frames.answer['next']), /godot naming an editor build or a debug export template/);
  assert.deepEqual(busy.answer, {
    refused:
      'The game answered no object snapshot within 20 s, and the frames a running game sends each second stopped meanwhile, so it was busy.',
    next: 'debug_objects snapshot asks again, which the game answers once its frames go on',
  });
}

/**
 * A running game can answer the inspection asked after a snapshot request while it still prepares
 * the snapshot: reading its objects runs their script, and every 2048 lines of script the engine
 * reads and answers the messages waiting. Its snapshot is taken all the same:
 * - also when it was asked while a continue was on its way, and the game left its break before
 *   reading the request;
 * - also after a hold of over three seconds, with no frame sent until the one the game sends as it
 *   goes on, just before it reads the request;
 * - also from a game whose frames come more than three seconds apart, which prepares for a while
 *   after its answer.
 * A main thread held at a breakpoint reads nothing during a prepare, so there an inspection
 * answered with no snapshot before it is refused at once, with no frame to wait for.
 */
export async function testASnapshotPreparedAfterItsInspectionIsTaken(): Promise<void> {
  const prepared = standInSnapshot(3, 'res://mob.gd', 'node_name');
  type Game = 'running' | 'held' | 'continued' | 'continuedLate' | 'slow';
  const frame = framedCommand('performance:profile_frame', [[1, 2, 3]]);
  const answerOf = async (kind: Game): Promise<{ answer: DebugAnswer; ms: number }> => {
    const { peer, game, taken } = await aStandInGame();
    const held = kind === 'held';
    const goesOn = kind === 'continued' || kind === 'continuedLate';
    let id = 0;
    let continued = (): void => undefined;
    const toldToGoOn = new Promise<void>((settle) => {
      continued = settle;
    });
    const sizeAndFrame = (): Uint8Array[] => [
      framedCommand('snapshot:snapshot_prepared', [id, prepared.length]),
      frame,
    ];
    const replies: Record<string, (data: number[]) => void> = {
      continue: () => {
        continued();
      },
      'snapshot:request_prepare_snapshot': ([asked = 0]) => {
        id = asked;
        // Its break was left as the continue came, and that news reaches the keeper only now, with
        // the frame its main loop sends before it reads the request.
        if (goesOn) {
          game.write(
            Buffer.concat([framedCommand('debug_exit', []), ...(kind === 'continuedLate' ? [frame] : [])]),
          );
        }
      },
      'scene:inspect_object': () => {
        const after = held || kind === 'slow' ? [] : sizeAndFrame();
        game.write(Buffer.concat([framedCommand('scene:inspect_object', []), ...after]));
        if (kind === 'slow') {
          setTimeout(() => game.write(Buffer.concat(sizeAndFrame())), 500);
        }
      },
      'snapshot:request_snapshot_chunk': ([asked = 0, begin = 0, end = 0]) => {
        game.write(framedCommand('snapshot:snapshot_chunk', [asked, [...prepared.subarray(begin, end)]]));
      },
    };
    const stream = new DebuggerStream();
    game.on('data', (chunk: Buffer) => {
      for (const received of stream.push(chunk)) {
        if ('message' in received) {
          replies[received.message]?.(received.data.map(Number));
        }
      }
    });
    try {
      if (held || goesOn) {
        const entered = taken('debug_enter');
        game.write(framedCommand('debug_enter', [true, 'Breakpoint', true]));
        await entered;
      }
      if (kind === 'slow') {
        game.write(frame);
      }
      // Past the three seconds in which a game with its profiler on sends a frame.
      await delay({ slow: 3500, continuedLate: 3500 }[kind as string] ?? 0);
      const going = goesOn ? peer.ask({ op: 'resume', how: 'continue' }) : undefined;
      if (going !== undefined) {
        await toldToGoOn;
      }
      const began = Date.now();
      const answer = await peer.ask({ op: 'snapshot' });
      const ms = Date.now() - began;
      assert.deepEqual(await going, going === undefined ? undefined : { continued: true }, kind);
      return { answer, ms };
    } finally {
      game.destroy();
      peer.close();
    }
  };
  const [running, held, continued, continuedLate, slow] = await Promise.all([
    answerOf('running'),
    answerOf('held'),
    answerOf('continued'),
    answerOf('continuedLate'),
    answerOf('slow'),
  ]);
  const counts = {
    classes: [{ engineClass: 'Node', script: 'res://mob.gd', kind: 'Node', count: 3 }],
    bytes: prepared.length,
    unnamed: 0,
    memoryBytes: 1234,
  };
  assert.deepEqual(running.answer, counts, 'the snapshot prepared after its inspection is taken');
  assert.deepEqual(continued.answer, counts, 'a snapshot asked as a continue goes out is taken');
  assert.deepEqual(continuedLate.answer, counts, 'a snapshot asked as a long hold ends is taken');
  assert.deepEqual(slow.answer, counts, 'a snapshot of a game with seconds between frames is taken');
  assert.deepEqual(held.answer, {
    refused:
      'The game answered a question asked after the snapshot request and not the request, so its engine has no snapshot. Only an engine built with debug features has it, as the editor and the debug export templates are.',
    next: 'editor_run start with godot naming an editor build or a debug export template runs a game that has the snapshot',
  });
  assert.ok(held.ms < 2000, `a held main thread is known from the order: ${held.ms} ms`);
}

/**
 * A pause asked beside a snapshot of a running game stops it inside the prepare, after it answered
 * the inspection. The snapshot is refused for the break, with the resume that lets the prepare
 * finish, and the pause still gets the break it asked for.
 */
export async function testAPauseAskedBesideASnapshotGetsItsBreak(): Promise<void> {
  const { peer, game } = await aStandInGame();
  const replies: Record<string, () => void> = {
    'scene:inspect_object': () => game.write(framedCommand('scene:inspect_object', [])),
    break: () => game.write(framedCommand('debug_enter', [true, '', true])),
    get_stack_dump: () => game.write(framedCommand('stack_dump', [1, 'res://main.gd', 8, '@tally_getter'])),
  };
  const stream = new DebuggerStream();
  game.on('data', (chunk: Buffer) => {
    for (const received of stream.push(chunk)) {
      if ('message' in received) {
        replies[received.message]?.();
      }
    }
  });
  try {
    const [snapshot, pause] = await Promise.all([peer.ask({ op: 'snapshot' }), peer.ask({ op: 'pause' })]);
    assert.deepEqual(snapshot, {
      refused:
        "The game's main thread stopped at a breakpoint as it was asked for the snapshot, and a held main thread finishes no snapshot until it goes on.",
      next: 'debug_control resume lets the held thread go, then debug_objects snapshot asks again',
    });
    assert.equal(pause['paused'], true, JSON.stringify(pause));
  } finally {
    game.destroy();
    peer.close();
  }
}

/** The thread a stand-in game holds at a breakpoint. */
const HELD_WORKER = 5;

/**
 * A stand-in game with thread [constant HELD_WORKER] held at a breakpoint. Each message the keeper
 * sends goes to [param reply] with the thread it was addressed to, and is tallied by name.
 */
async function aGameWithAHeldWorker(
  reply: (message: string, data: number[], thread: number) => void,
): Promise<{ peer: GameDebugger; game: Socket; got: Map<string, number> }> {
  const { peer, game, taken } = await aStandInGame();
  const got = new Map<string, number>();
  const stream = new DebuggerStream();
  game.on('data', (chunk: Buffer) => {
    for (const received of stream.push(chunk)) {
      if ('message' in received) {
        got.set(received.message, (got.get(received.message) ?? 0) + 1);
        reply(received.message, received.data.map(Number), received.thread);
      }
    }
  });
  const entered = taken('debug_enter');
  game.write(framedCommand('debug_enter', [true, 'Breakpoint', true, HELD_WORKER], HELD_WORKER));
  await entered;
  return { peer, game, got };
}

/**
 * A snapshot asked while a worker is held is asked once, even when the answer to it, the answer to
 * the inspection after it and the worker leaving its break all arrive in one read. A request sent
 * twice is answered twice, and the spare answers make the next snapshot read as refused.
 */
export async function testASnapshotAskedOnceAsAHeldWorkerLeaves(): Promise<void> {
  const taken = standInSnapshot(3, 'res://mob.gd', 'node_name');
  const prepared: number[] = [];
  const { peer, game, got } = await aGameWithAHeldWorker((message, [id = 0, begin = 0, end = 0], thread) => {
    if (message === 'snapshot:request_prepare_snapshot') {
      prepared.push(id);
      if (prepared.length > 1) {
        game.write(framedCommand('snapshot:snapshot_prepared', [id, taken.length], thread));
      }
    } else if (message === 'scene:inspect_object' && got.get(message) === 1) {
      game.write(
        Buffer.concat([
          framedCommand('snapshot:snapshot_prepared', [prepared[0] ?? 0, taken.length], thread),
          framedCommand('scene:inspect_object', [], thread),
          framedCommand('debug_exit', [], HELD_WORKER),
        ]),
      );
    } else if (message === 'scene:inspect_object') {
      game.write(framedCommand('scene:inspect_object', [], thread));
    } else if (message === 'snapshot:request_snapshot_chunk') {
      game.write(framedCommand('snapshot:snapshot_chunk', [id, [...taken.subarray(begin, end)]], thread));
    }
  });
  try {
    const counts = {
      classes: [{ engineClass: 'Node', script: 'res://mob.gd', kind: 'Node', count: 3 }],
      bytes: taken.length,
      unnamed: 0,
      memoryBytes: 1234,
    };
    assert.deepEqual(await peer.ask({ op: 'snapshot' }), counts, 'the snapshot is taken');
    assert.deepEqual(await peer.ask({ op: 'snapshot' }), counts, 'the next snapshot is taken too');
    // Whatever the first sent reached the game before the second's answers came back.
    assert.deepEqual(
      [got.get('snapshot:request_prepare_snapshot'), got.get('scene:inspect_object')],
      [2, 2],
      'each snapshot and its inspection are asked once',
    );
  } finally {
    game.destroy();
    peer.close();
  }
}

/**
 * A command is taken once the thread it went to answers the inspection sent after it. Another
 * thread's answer is not that one. A worker that leaves its break drops the inspections it never
 * read, so the next one sent to it after it is held again is its first.
 */
export async function testACommandIsTakenWhenTheThreadItWentToAnswers(): Promise<void> {
  let answerOn: number | null = null;
  const { peer, game } = await aGameWithAHeldWorker((message, _data, thread) => {
    if (message === 'scene:inspect_object' && thread === HELD_WORKER && answerOn !== null) {
      game.write(framedCommand('scene:inspect_object', [], answerOn));
    }
  });
  const breakpoint = { op: 'breakpoint', script: 'res://main.gd', line: 3, set: true } as const;
  try {
    answerOn = 0;
    assert.deepEqual(
      await peer.ask(breakpoint),
      { sent: true, taken: false },
      'the main thread answering is not the worker answering',
    );
    answerOn = null;
    game.write(framedCommand('debug_exit', [], HELD_WORKER));
    game.write(framedCommand('debug_enter', [true, 'Breakpoint', true, HELD_WORKER], HELD_WORKER));
    await delay(200);
    answerOn = HELD_WORKER;
    assert.deepEqual(
      await peer.ask(breakpoint),
      { sent: true, taken: true },
      'what the worker dropped as it left is not owed',
    );
  } finally {
    game.destroy();
    peer.close();
  }
}

/**
 * Two snapshots asked together of an engine without the snapshot, while a worker is held, are both
 * refused as soon as the inspections are answered. The worker leaves its break with what was asked
 * of it unread, which must not leave either waiting the full 20 s.
 */
export async function testSnapshotsOfAnEngineWithoutItAreRefusedWhileAWorkerIsHeld(): Promise<void> {
  let toWorker = 0;
  const { peer, game } = await aGameWithAHeldWorker((message, _data, thread) => {
    if (thread === HELD_WORKER) {
      toWorker += 1;
      if (toWorker === 4) {
        game.write(framedCommand('debug_exit', [], HELD_WORKER));
      }
    } else if (message === 'scene:inspect_object') {
      game.write(framedCommand('scene:inspect_object', [], thread));
      game.write(framedCommand('performance:profile_frame', [[1, 2, 3]]));
    }
  });
  try {
    const began = Date.now();
    const answers = await Promise.all([peer.ask({ op: 'snapshot' }), peer.ask({ op: 'snapshot' })]);
    const ms = Date.now() - began;
    const refused = {
      refused:
        'The game answered a question asked after the snapshot request and not the request, so its engine has no snapshot. Only an engine built with debug features has it, as the editor and the debug export templates are.',
      next: 'editor_run start with godot naming an editor build or a debug export template runs a game that has the snapshot',
    };
    assert.deepEqual(answers, [refused, refused], 'both are refused for the engine');
    assert.ok(ms < 2000, `both are refused at once: ${ms} ms`);
  } finally {
    game.destroy();
    peer.close();
  }
}

/**
 * A main loop waiting on a held worker answers nothing. The refusal names the worker and the resume
 * that lets the main loop go on, since asking again changes nothing while the worker stays held.
 */
export async function testASnapshotStalledByAHeldWorkerNamesTheResume(): Promise<void> {
  const { peer, game } = await aGameWithAHeldWorker(() => undefined);
  try {
    assert.deepEqual(await peer.ask({ op: 'snapshot' }), {
      refused: `The game answered no object snapshot within 20 s, and the frames a running game sends each second stopped meanwhile, so it was busy. Thread ${HELD_WORKER} is held at a breakpoint, and a main loop that waits on it stops too, while the main loop is what answers a snapshot.`,
      next: 'debug_control resume lets the held thread go, then debug_objects snapshot asks again',
    });
  } finally {
    game.destroy();
    peer.close();
  }
}

/**
 * A snapshot asked as soon as a large one is answered is taken too. The game sends a frame each
 * second while the keeper reads and counts the first, and those frames are still unread as the
 * second request goes out. Counted as frames past it, they read as an engine without the snapshot.
 */
export async function testASnapshotRightAfterALargeOneIsTaken(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('snapshot after a large one regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-snapshot-backlog-'));
  writeFileSync(
    join(project, 'project.godot'),
    'config_version=5\n\n[application]\nconfig/name="Backlog"\nrun/main_scene="res://main.tscn"\n',
  );
  writeFileSync(
    join(project, 'main.gd'),
    'extends Node\n\nvar kept: Array[Resource] = []\n\n\nfunc _ready() -> void:\n' +
      '\tfor at: int in 200000:\n\t\tvar one: Resource = Resource.new()\n\t\tone.resource_name = str(at)\n\t\tkept.append(one)\n',
  );
  writeFileSync(
    join(project, 'main.tscn'),
    '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n' +
      '[node name="Main" type="Node"]\nscript = ExtResource("1")\n',
  );
  let running = (): void => undefined;
  const ran = new Promise<boolean>((settle) => {
    running = () => {
      settle(true);
    };
    setTimeout(() => {
      settle(false);
    }, 60_000).unref();
  });
  const peer = await GameDebugger.open(
    [],
    [
      {
        connected: () => undefined,
        message: (received) => {
          if ('message' in received && received.message === 'performance:profile_frame') {
            running();
          }
        },
      },
    ],
  );
  const game = spawnHidden(engine, ['--headless', '--path', project, ...peer.engineArguments], {
    stdio: 'ignore',
  });
  try {
    assert.ok(await ran, 'the game runs and sends its frames');
    const first = await peer.ask({ op: 'snapshot' });
    const second = await peer.ask({ op: 'snapshot' });
    for (const [which, answer] of [
      ['first', first],
      ['second', second],
    ] as const) {
      assert.ok(
        isSnapshotCounts(answer) &&
          answer.classes.some((one) => one.engineClass === 'Resource' && one.count >= 200000),
        `the ${which} snapshot is taken: ${JSON.stringify(answer).slice(0, 600)}`,
      );
    }
  } finally {
    game.kill();
    peer.close();
    await delay(300);
    sweep(project);
  }
}

/**
 * A snapshot asked while a worker thread is held at a breakpoint comes back whole when the worker
 * leaves its break before the first slice is asked. A worker drops what it has not read as it
 * leaves, so every snapshot message goes to the main loop, which never does.
 */
export async function testASnapshotOfAThreadLetGoMidFetchComesBackWhole(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('snapshot of a thread let go regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-snapshot-thread-'));
  const script = [
    'extends Node',
    '',
    'var kept: Array[Resource] = []',
    'var worker: Thread = null',
    '',
    '',
    'func _ready() -> void:',
    '\tfor at: int in 20000:',
    '\t\tvar one: Resource = Resource.new()',
    '\t\tone.resource_name = str(at)',
    '\t\tkept.append(one)',
    '',
    '',
    'func _process(_delta: float) -> void:',
    '\tif worker == null and Time.get_ticks_msec() > 2000:',
    '\t\tworker = Thread.new()',
    '\t\tworker.start(work)',
    '',
    '',
    'func work() -> void:',
    '\tvar held: int = 2',
    '\tprint(held)',
  ];
  writeFileSync(join(project, 'main.gd'), `${script.join('\n')}\n`);
  writeFileSync(
    join(project, 'project.godot'),
    'config_version=5\n\n[application]\nconfig/name="Thread"\nrun/main_scene="res://main.tscn"\n',
  );
  writeFileSync(
    join(project, 'main.tscn'),
    '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n' +
      '[node name="Main" type="Node"]\nscript = ExtResource("1")\n',
  );
  const seen = { worker: -1, letGo: false };
  let leftNow = (): void => undefined;
  const left = new Promise<boolean>((settle) => {
    leftNow = () => {
      settle(true);
    };
    setTimeout(() => {
      settle(false);
    }, 60_000).unref();
  });
  let heldNow = (): void => undefined;
  const held = new Promise<boolean>((settle) => {
    heldNow = () => {
      settle(true);
    };
    setTimeout(() => {
      settle(false);
    }, 60_000).unref();
  });
  const peer = await GameDebugger.open(
    [`res://main.gd:${script.indexOf('\tvar held: int = 2') + 1}`],
    [
      {
        connected: () => undefined,
        message: (received, send) => {
          if (!('message' in received)) {
            return;
          }
          if (received.message === 'debug_enter' && seen.worker === -1) {
            seen.worker = received.thread;
            heldNow();
          }
          // Let go as the size arrives, before the snapshot's first slice is asked.
          if (received.message === 'snapshot:snapshot_prepared' && !seen.letGo) {
            seen.letGo = true;
            send('continue', [], seen.worker);
          }
          if (received.message === 'debug_exit' && received.thread === seen.worker) {
            leftNow();
          }
        },
      },
    ],
  );
  const game = spawnHidden(engine, ['--headless', '--path', project, ...peer.engineArguments], {
    stdio: 'ignore',
  });
  try {
    assert.ok(await held, 'the worker stops on its breakpoint');
    const answer = await peer.ask({ op: 'snapshot' });
    assert.ok(seen.letGo, 'the worker was let go mid-fetch');
    assert.ok(await left, 'the worker left its break');
    assert.ok(
      isSnapshotCounts(answer) &&
        answer.classes.some((one) => one.engineClass === 'Resource' && one.count >= 20000),
      `the snapshot comes back whole: ${JSON.stringify(answer).slice(0, 600)}`,
    );
  } finally {
    game.kill();
    peer.close();
    await delay(300);
    sweep(project);
  }
}

/**
 * A snapshot with no game running says how to start one, and a diff names the ids it does have.
 */
export async function testAnObjectSnapshotNeedsAGameThisServerStarted(): Promise<void> {
  await withStdioServer(async (call) => {
    assert.match(
      await call('debug_objects', { op: 'snapshot' }),
      /^No game is running, so there are no objects to count\.[\s\S]*editor_run start/,
    );
    assert.match(
      await call('debug_objects', { op: 'diff', before: 's1', after: 's2' }),
      /^No snapshot is kept as "s1"\. None has been taken since this server started\.[\s\S]*debug_objects snapshot/,
    );
  });
}

/**
 * A game the editor plays is refused with why and with the start that makes one this server can
 * snapshot: the editor is its debugger, and its own profiler takes the snapshot messages.
 */
export async function testAnObjectSnapshotOfAPlayedGameIsRefused(): Promise<void> {
  await withAPlayingEditor(
    ({ adapter }) =>
      (tool) =>
        tool === 'play_scene' || tool === 'playing_status'
          ? { ok: true, playing: true, scenePath: 'res://main.tscn', debugPort: adapter }
          : { ok: true },
    async ({ server, start }) => {
      await start(300);
      const said = textOf(
        await server.request('tools/call', { name: 'debug_objects', arguments: { op: 'snapshot' } }, 30_000),
      );
      assert.match(
        said ?? '',
        /^The game is one the editor plays, so the editor is its debugger, and the editor's ObjectDB Profiler answers every snapshot such a game sends in its own way\.[\s\S]*editor_run stop, then editor_run start with headless: true and any of args, engineArgs, env or savesIn\. The editor cannot hand a game any of them, so this server starts it/,
      );
    },
  );
}

/**
 * Every start a snapshot refusal names is spawned by this server, even in a project whose run
 * arguments already make the editor's games headless. There the editor plays a start asking only
 * for headless or silent itself, and its debugger is the editor's.
 */
export async function testTheStartASnapshotRefusalNamesIsSpawnedHere(): Promise<void> {
  const tools: string[] = [];
  await withAPlayingEditor(
    ({ adapter }) =>
      (tool) => {
        tools.push(tool);
        return tool === 'play_scene' || tool === 'playing_status'
          ? { ok: true, playing: tool === 'play_scene', scenePath: 'res://main.tscn', debugPort: adapter }
          : { ok: true };
      },
    async ({ server, project }) => {
      const asked = async (name: string, args: Record<string, unknown>): Promise<string> =>
        textOf(await server.request('tools/call', { name, arguments: args }, 60_000)) ?? '';
      const named = await asked('debug_objects', { op: 'snapshot' });
      const spawning = /editor_run start with headless: true and any of args, engineArgs, env or savesIn\./;
      assert.match(named, new RegExp(`^No game is running[\\s\\S]*${spawning.source}`));
      // The keeper's fix for a game whose debugger is gone names the same start.
      const keeper = await GameDebugger.open([]);
      try {
        assert.match(String((await keeper.ask({ op: 'snapshot' }))['next']), spawning);
      } finally {
        keeper.close();
      }
      const starts: Record<string, unknown>[] = [
        { args: ['--level=1'] },
        { engineArgs: ['--verbose'] },
        { env: { SNAPSHOT_RUN: '1' } },
        { savesIn: join(project, 'saves') },
      ];
      for (const start of starts) {
        tools.length = 0;
        const said = await asked('editor_run', {
          projectPath: project,
          op: 'start',
          headless: true,
          runtimeWaitMs: 300,
          ...start,
        });
        assert.ok(
          !tools.includes('play_scene'),
          `${JSON.stringify(start)} is not played by the editor: ${said}`,
        );
        await asked('editor_run', { op: 'stop' });
      }
      // The two the editor does play here, which a refusal must not name on their own.
      for (const start of [{ headless: true }, { headless: false, silent: true }]) {
        tools.length = 0;
        await asked('editor_run', { projectPath: project, op: 'start', runtimeWaitMs: 300, ...start });
        assert.ok(tools.includes('play_scene'), `${JSON.stringify(start)} is played by the editor here`);
        await asked('editor_run', { op: 'stop' });
      }
    },
  );
}

/**
 * On a real engine, a hundred Resources kept by one call show as +100 of their class_name between
 * a snapshot before and one after, and the classes the call did not touch do not move. Objects of
 * inner classes, nested ones too, are counted under their native class with a note. A fresh game's counts keep
 * RefCounted and Node apart, thousands of objects come back whole over several slices, and a
 * snapshot of an earlier run is refused for a diff.
 *
 * The root's getter runs more than 2048 lines each time a snapshot reads it, so the engine answers
 * the inspection sent after every request while it still prepares that request's snapshot.
 */
export async function testObjectSnapshotsShowWhatAnActionKept(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('object snapshot regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-snapshots-'));
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-snapshots-rt-'));
  writeFileSync(
    join(project, 'project.godot'),
    'config_version=5\n\n[application]\nconfig/name="Snapshots"\nrun/main_scene="res://main.tscn"\n\n' +
      '[autoload]\n\nGdharnessRuntime="*res://addons/gdharness_runtime/runtime_autoload.gd"\n',
  );
  writeFileSync(
    join(project, 'item.gd'),
    'class_name Item\nextends Resource\n\n@export var label: String = ""\n',
  );
  writeFileSync(
    join(project, 'note.gd'),
    'class_name Note\nextends Resource\n\n@export var text: String = ""\n',
  );
  writeFileSync(
    join(project, 'main.gd'),
    [
      'extends Node',
      '',
      'const ITEM: GDScript = preload("res://item.gd")',
      'const NOTE: GDScript = preload("res://note.gd")',
      '',
      'var items: Array[Resource] = []',
      'var notes: Array[Resource] = []',
      'var inners: Array[RefCounted] = []',
      'var tally: int:',
      '\tget:',
      '\t\tvar total: int = 0',
      '\t\tfor at: int in 2100:',
      '\t\t\ttotal += at',
      '\t\treturn total',
      '',
      '',
      'class Inner extends RefCounted:',
      '\tclass Deep extends RefCounted:',
      '\t\tvar depth: int = 1',
      '',
      '\tvar at: int = 0',
      '',
      '',
      'func keep_inners(count: int) -> void:',
      '\tfor at: int in count:',
      '\t\tinners.append(Inner.new())',
      '\t\tif at % 2 == 0:',
      '\t\t\tinners.append(Inner.Deep.new())',
      '',
      '',
      'func keep_items(count: int) -> void:',
      '\tfor at: int in count:',
      '\t\tvar item: Resource = ITEM.new()',
      '\t\titem.set("label", str(at))',
      '\t\titems.append(item)',
      '',
      '',
      'func keep_notes(count: int) -> void:',
      '\tfor at: int in count:',
      '\t\tvar note: Resource = NOTE.new()',
      '\t\tnote.set("text", "%x%x%x%x%x%x" % [randi(), randi(), randi(), randi(), randi(), randi()])',
      '\t\tnotes.append(note)',
      '',
    ].join('\n'),
  );
  writeFileSync(
    join(project, 'main.tscn'),
    '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n' +
      '[node name="Main" type="Node"]\nscript = ExtResource("1")\n\n' +
      '[node name="Marker" type="Marker2D" parent="."]\n',
  );
  cpSync(join('src', 'godot', 'addons', 'gdharness_runtime'), join(project, 'addons', 'gdharness_runtime'), {
    recursive: true,
  });
  const server = new ServerProcess({
    env: { GODOT_PATH: engine, GDHARNESS_RUNTIME_DIR: runtimeDir, GDHARNESS_PROJECT: project },
  });
  const call = async (
    name: string,
    args: Record<string, unknown>,
  ): Promise<{ said: string; answer: unknown }> => {
    const answered = await server.request('tools/call', { name, arguments: args }, ENGINE_CALL_TIMEOUT_MS);
    const said = textOf(answered) ?? JSON.stringify(answered);
    return { said, answer: get(answered, 'result', 'isError') === true ? null : parseTextContent(answered) };
  };
  const classOf = (answer: unknown, name: string): unknown =>
    asArray(get(answer, 'classes')).find((one) => get(one, 'class') === name);
  const play = async (): Promise<void> => {
    const start = await call('editor_run', {
      projectPath: project,
      op: 'start',
      headless: true,
      runtimeWaitMs: 30_000,
    });
    assert.equal(get(start.answer, 'started'), true, start.said);
  };
  try {
    await server.initialize('regression-test');
    await play();

    // A fresh game: the scripted root under its script's path, the plain node under its class,
    // and RefCounted and Node totalled apart.
    const fresh = await call('debug_objects', { op: 'snapshot' });
    assert.equal(get(fresh.answer, 'snapshot'), 's1', fresh.said);
    assert.deepEqual(
      [
        classOf(fresh.answer, 'res://main.gd'),
        classOf(fresh.answer, 'Marker2D'),
        classOf(fresh.answer, 'Item'),
      ],
      [
        { class: 'res://main.gd', kind: 'Node', count: 1, engineClass: 'Node' },
        { class: 'Marker2D', kind: 'Node', count: 1 },
        undefined,
      ],
      fresh.said,
    );
    const counted = (field: string): number => Number(get(fresh.answer, field));
    assert.ok(counted('nodes') >= 3 && counted('refCounted') > 0, fresh.said);
    assert.ok(counted('objects') > counted('nodes') + counted('refCounted'), fresh.said);

    // A game that exits and one whose debugger frame is too large both read as a closed debugger
    // connection, and only how the run ended tells them apart.
    const told = async (said: string): Promise<string> => {
      const output = await call('editor_output', {});
      return `${said}\nThe run's output: ${output.said.slice(-3000)}\nServer stderr tail:\n${server.stderr.slice(-2000)}`;
    };
    const keptItems = await call('runtime_invoke', {
      op: 'call',
      nodePath: '/root/Main',
      method: 'keep_items',
      args: [100],
    });
    if (keptItems.answer === null) {
      assert.fail(await told(keptItems.said));
    }
    const kept = await call('debug_objects', { op: 'diff', before: 's1' });
    if (get(kept.answer, 'after') !== 's2') {
      assert.fail(await told(kept.said));
    }
    const changed = asArray(get(kept.answer, 'changed'));
    assert.deepEqual(
      changed.find((one) => get(one, 'class') === 'Item'),
      { class: 'Item', kind: 'RefCounted', before: 0, after: 100, change: 100 },
      kept.said,
    );
    for (const untouched of ['res://main.gd', 'Marker2D', 'Note']) {
      assert.equal(
        changed.find((one) => get(one, 'class') === untouched),
        undefined,
        `${untouched} did not move: ${kept.said}`,
      );
    }
    assert.ok(Number(get(kept.answer, 'unchangedClasses')) > 10, kept.said);

    // An inner class's script has no file, so the game names it only by an id. Its objects go
    // under their native class, and the note counts them.
    await call('runtime_invoke', { op: 'call', nodePath: '/root/Main', method: 'keep_inners', args: [40] });
    const inner = await call('debug_objects', { op: 'diff', before: 's2' });
    const [, then = '', later = ''] =
      /^Objects of s2 \((\d+)\) and of s3 \((\d+)\) have a script with no file/.exec(
        String(get(inner.answer, 'note')),
      ) ?? [];
    assert.deepEqual(
      [
        Number(later) - Number(then),
        asArray(get(inner.answer, 'changed')).some((one) => String(get(one, 'class')).includes('::')),
      ],
      [60, false],
      inner.said,
    );

    // Thousands of objects, each with text that does not deflate, come back whole over slices.
    await call('runtime_invoke', { op: 'call', nodePath: '/root/Main', method: 'keep_notes', args: [6000] });
    const [many, alongside] = await Promise.all([
      call('debug_objects', { op: 'snapshot' }),
      call('debug_objects', { op: 'snapshot' }),
    ]);
    for (const one of [many, alongside]) {
      assert.deepEqual(
        classOf(one.answer, 'Note'),
        { class: 'Note', kind: 'RefCounted', count: 6000, engineClass: 'Resource' },
        one.said,
      );
      assert.ok(Number(get(one.answer, 'bytes')) > 2 * SNAPSHOT_SLICE_BYTES, one.said);
    }
    assert.deepEqual(
      [get(many.answer, 'snapshot'), get(alongside.answer, 'snapshot')].toSorted((a, b) =>
        String(a).localeCompare(String(b)),
      ),
      ['s4', 's5'],
      'two snapshots asked together are kept apart',
    );

    await call('editor_run', { op: 'stop' });
    await play();
    const refused = await call('debug_objects', { op: 'diff', before: 's1' });
    assert.equal(refused.answer, null, refused.said);
    assert.match(
      refused.said,
      /^s1 was taken in an earlier run of the game than s6 \(process \d+, then \d+\)\.[\s\S]*in the same run/,
    );
    // Two snapshots of one earlier run still compare, since both counts are of the same objects.
    const earlier = await call('debug_objects', { op: 'diff', before: 's1', after: 's2' });
    assert.equal(get(earlier.answer, 'changed', 0, 'class'), 'Item', earlier.said);
  } finally {
    await server.request(
      'tools/call',
      { name: 'editor_run', arguments: { op: 'stop' } },
      ENGINE_CALL_TIMEOUT_MS,
    );
    await server.stop();
    sweep(project, runtimeDir);
  }
}

/**
 * An evaluate in a project with a global class that does not parse names the class, and says the
 * held game's stack cannot be read until it next stops.
 *
 * Found by a probe session: the engine loads every global class for an evaluate, and the parse error
 * of the broken one was reported as the stack from then on. The next evaluate was refused for a
 * static function, and the errors the load printed made the run unclean.
 */
export async function testAnEvaluateNamesAGlobalClassThatDoesNotParse(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('unparsed global class regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(tmpdir(), 'gdharness-unparsed-class-'));
  const runtimeDir = mkdtempSync(join(tmpdir(), 'gdharness-unparsed-class-rt-'));
  writeFileSync(
    join(project, 'project.godot'),
    'config_version=5\n\n[application]\nconfig/name="Unparsed"\nrun/main_scene="res://main.tscn"\n',
  );
  writeFileSync(
    join(project, 'main.gd'),
    [
      'extends Node',
      '',
      'var count: int = 0',
      '',
      '',
      'func _process(_delta: float) -> void:',
      '\tcount += 1',
      '\tif count == 3:',
      '\t\tlook("at 3")',
      '',
      '',
      'func look(text: String) -> void:',
      '\tprint(text, count)',
      '',
      '',
      'const LIMIT: int = 7',
      '',
    ].join('\n'),
  );
  writeFileSync(
    join(project, 'broken.gd'),
    'class_name Broken\nextends Node\n\n\nfunc _ready() -> void:\n\tvar missing: int = undefined_name + 1\n\tprint(missing)\n',
  );
  writeFileSync(
    join(project, 'main.tscn'),
    '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n' +
      '[node name="Main" type="Node"]\nscript = ExtResource("1")\n',
  );
  // The class list a game reads its global classes from, as an editor scan writes it.
  mkdirSync(join(project, '.godot'));
  writeFileSync(
    join(project, '.godot', 'global_script_class_cache.cfg'),
    'list=[{\n"base": &"Node",\n"class": &"Broken",\n"icon": "",\n"is_abstract": false,\n"is_tool": false,\n' +
      '"language": &"GDScript",\n"path": "res://broken.gd"\n}]\n',
  );
  const server = new ServerProcess({
    env: { GODOT_PATH: engine, GDHARNESS_RUNTIME_DIR: runtimeDir, GDHARNESS_PROJECT: project },
  });
  const call = async (
    name: string,
    args: Record<string, unknown>,
  ): Promise<{ said: string; answer: unknown }> => {
    const answered = await server.request('tools/call', { name, arguments: args }, ENGINE_CALL_TIMEOUT_MS);
    const said = textOf(answered) ?? JSON.stringify(answered);
    return { said, answer: get(answered, 'result', 'isError') === true ? null : parseTextContent(answered) };
  };
  const unreadable =
    /so loaded res:\/\/broken\.gd, which does not parse\. Since then the engine reports that parse error as this held game's stack/;
  // Only a run's first load of the class fails this way: the engine keeps the script it could not
  // load, so each case starts a game of its own.
  const heldOn = async (line: number): Promise<void> => {
    await call('debug_breakpoint', { projectPath: project, op: 'set', scriptPath: 'main.gd', line });
    const start = await call('editor_run', { projectPath: project, op: 'start', headless: true });
    game.started = get(start.answer, 'started') === true;
    assert.equal(game.started, true, start.said);
    const waited = await call('editor_run', { projectPath: project, op: 'wait', timeoutMs: 20_000 });
    assert.match(
      text(get(waited.answer, 'heldAt', 'description')),
      new RegExp(`main\\.gd:${line} `),
      waited.said,
    );
    await call('debug_breakpoint', { projectPath: project, op: 'remove', scriptPath: 'main.gd', line });
  };
  const raisedIn = async (by: string): Promise<void> => {
    await call('debug_control', { op: 'continue' });
    const output = await call('editor_output', { projectPath: project, op: 'run' });
    assert.equal(get(output.answer, 'errors'), 0, output.said);
    assert.ok(
      asArray(get(output.answer, 'entries')).some(
        (entry) =>
          get(entry, 'severity') === 'info' &&
          get(entry, 'raisedBy') === by &&
          text(get(entry, 'text')).startsWith('Parse Error: Identifier "undefined_name"'),
      ),
      `the parse error is ${by}'s: ${output.said}`,
    );
    await call('editor_run', { op: 'stop' });
    game.started = false;
  };
  // An object, since the cases set it from inside the helpers above.
  const game = { started: false };
  try {
    await server.initialize('regression-test');

    // A step out of a function the engine called tells its calls apart with an evaluate, which breaks
    // the stack the same way, and still lands on a line whose stack reads true.
    await heldOn(7);
    const out = await call('debug_control', { op: 'step_out' });
    assert.equal(get(out.answer, 'heldAgain'), true, out.said);
    const outStack = await call('debug_state', { op: 'stack' });
    assert.equal(get(outStack.answer, 'stack', 0, 'script'), 'res://main.gd', outStack.said);
    await raisedIn('debug_control step_out');

    await heldOn(13);

    // The evaluate itself is answered from the frame, and says what it did to the stack.
    const evaluated = await call('debug_state', { op: 'evaluate', expression: 'text' });
    assert.deepEqual(
      [get(evaluated.answer, 'value'), get(evaluated.answer, 'type')],
      ['at 3', 'String'],
      evaluated.said,
    );
    assert.match(text(get(evaluated.answer, 'note')), unreadable, evaluated.said);
    for (const [op, args] of [
      ['stack', {}],
      ['variables', {}],
      ['evaluate', { expression: 'count' }],
    ] as const) {
      const read = await call('debug_state', { op, ...args });
      assert.equal(read.answer, null, `${op} is refused: ${read.said}`);
      assert.match(read.said, unreadable, `${op} names why: ${read.said}`);
    }

    // The next stop reads the stack afresh, as the refusal says.
    const stepped = await call('debug_control', { op: 'step_over' });
    assert.equal(get(stepped.answer, 'heldAgain'), true, stepped.said);
    const after = await call('debug_state', { op: 'stack' });
    assert.equal(get(after.answer, 'stack', 0, 'script'), 'res://main.gd', after.said);
    // The engine keeps the script it could not load, so a later evaluate leaves the stack alone.
    const again = await call('debug_state', { op: 'evaluate', expression: 'count' });
    assert.deepEqual([get(again.answer, 'value'), get(again.answer, 'note')], ['3', undefined], again.said);
    // The engine lists a script's variables as its members and not its constants, which an evaluate
    // reads by name, as the tool's reference says.
    const read = await call('debug_state', { op: 'variables' });
    const members = asArray(get(asArray(get(read.answer, 'scopes'))[1], 'variables')).map((one) =>
      get(one, 'name'),
    );
    assert.ok(members.includes('count') && !members.includes('LIMIT'), read.said);
    const limit = await call('debug_state', { op: 'evaluate', expression: 'LIMIT' });
    assert.equal(get(limit.answer, 'value'), '7', limit.said);
    await raisedIn('debug_state evaluate');
  } finally {
    if (game.started) {
      await server.request(
        'tools/call',
        { name: 'editor_run', arguments: { op: 'stop' } },
        ENGINE_CALL_TIMEOUT_MS,
      );
    }
    await server.stop();
    sweep(project, runtimeDir);
  }
}

/**
 * A call held at a breakpoint is said to be with the game, and an idle game pauses in its next frame.
 *
 * The runtime queued its welcome when it took a connection and wrote it after reading the request
 * that came with it, so a call that stopped on a breakpoint held the game with the welcome unsent,
 * and the pending answer said the game had not taken the request while its stack showed the call.
 * And a pause that lands between frames, where no script runs, let the game go with a step over,
 * which counts lines only at the depth it began from: outside any script that is none, so an idle
 * game ran on and the pause answered paused false. Found by probe 116 on a game whose only script
 * work is a short _process. The pause then stopped in the runtime addon's _process, which runs
 * first, and passed here on the function's name until a Windows runner caught one in note_frame.
 */
export async function testAGameHeldInACallHasTheCall(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('held call regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-held-call-'));
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-held-call-rt-'));
  writeFileSync(
    join(project, 'project.godot'),
    '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Held call"\n' +
      'run/main_scene="res://main.tscn"\n\n[autoload]\n\n' +
      'GdharnessRuntime="*res://addons/gdharness_runtime/runtime_autoload.gd"\n',
  );
  // Nothing uses this class, so the game first loads it when it evaluates: the engine puts every
  // global class in scope by loading its script, and this one's static variable takes longer than
  // any other read of a held game is waited for.
  writeFileSync(
    join(project, 'slow_to_load.gd'),
    'class_name SlowToLoad\nextends RefCounted\n\nstatic var ready_at: int = _wait()\n\n\n' +
      'static func _wait() -> int:\n\tOS.delay_msec(6000)\n\treturn 1\n',
  );
  // Line 7 is the only script line a frame runs, line 11 the breakpoint inside add, line 17 the
  // script error that ends explode, line 27 the line after noted's push_error, and line 38 the loop
  // inside tripled, a static function.
  writeFileSync(
    join(project, 'main.gd'),
    [
      'extends Node',
      '',
      'var frames: int = 0',
      '',
      '',
      'func _process(_delta: float) -> void:',
      '\tframes += 1',
      '',
      '',
      'func add(amount: int) -> int:',
      '\tvar doubled: int = amount * 2',
      '\treturn frames + doubled',
      '',
      '',
      'func explode() -> int:',
      '\tvar missing: Node = null',
      '\treturn missing.get_child_count()',
      '',
      '',
      'func survives() -> int:',
      '\tvar counted: int = explode()',
      '\treturn counted + 1',
      '',
      '',
      'func noted() -> int:',
      '\tpush_error("noted on the way")',
      '\treturn 3',
      '',
      '',
      'func load() -> int:',
      '\tvar _gone: Resource = ResourceLoader.load("res://nope.tres")',
      '\treturn 4',
      '',
      '',
      'static func tripled(value: int) -> int:',
      '\tvar sum: int = 0',
      '\tfor step: int in value:',
      '\t\tsum += 3',
      '\treturn sum',
      '',
    ].join('\n'),
  );
  writeFileSync(
    join(project, 'main.tscn'),
    '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n' +
      '[node name="Main" type="Node"]\nscript = ExtResource("1")\n',
  );
  cpSync(join('src', 'godot', 'addons', 'gdharness_runtime'), join(project, 'addons', 'gdharness_runtime'), {
    recursive: true,
  });
  const server = new ServerProcess({
    env: { GODOT_PATH: engine, GDHARNESS_RUNTIME_DIR: runtimeDir, GDHARNESS_PROJECT: project },
  });
  const call = async (
    name: string,
    args: Record<string, unknown>,
  ): Promise<{ said: string; answer: unknown }> => {
    const answered = await server.request('tools/call', { name, arguments: args }, ENGINE_CALL_TIMEOUT_MS);
    const said = textOf(answered) ?? JSON.stringify(answered);
    return { said, answer: get(answered, 'result', 'isError') === true ? null : parseTextContent(answered) };
  };
  let started = false;
  try {
    await server.initialize('regression-test');
    await call('debug_breakpoint', { projectPath: project, op: 'set', scriptPath: 'main.gd', line: 11 });
    const start = await call('editor_run', {
      projectPath: project,
      op: 'start',
      headless: true,
      runtimeWaitMs: 30_000,
    });
    started = get(start.answer, 'started') === true;
    assert.ok(started, start.said);

    const asked = await call('runtime_invoke', {
      op: 'call',
      nodePath: '/root/Main',
      method: 'add',
      args: [5],
      timeoutMs: 2_000,
    });
    assert.equal(get(asked.answer, 'pending'), true, `the held call is pending: ${asked.said}`);
    // The debugger holding it is this server's keeper, so where it is held is known, not guessed,
    // and said in the shape editor_output gives heldAt in.
    assert.deepEqual(
      get(asked.answer, 'heldAt'),
      {
        reason: 'breakpoint',
        description: 'held by its debugger at res://main.gd:11 in add (Breakpoint)',
        text: '',
      },
      asked.said,
    );
    assert.match(
      text(get(asked.answer, 'note')),
      /^The game is held by its debugger at res:\/\/main\.gd:11 in add \(Breakpoint\), so it answers once it goes on: debug_control continue lets it go, and runtime_invoke op result with requestId \d+ then answers/,
      asked.said,
    );
    const held = await call('debug_state', { op: 'stack' });
    assert.deepEqual(
      [get(held.answer, 'stack', 0, 'name'), get(held.answer, 'stack', 0, 'line')],
      ['add', 11],
      `held inside the call: ${held.said}`,
    );
    // Worked out by the held game on the frame's instance, with its locals: amount is the 5 given.
    // The first evaluate also waits out the slow class's load.
    const evaluating = Date.now();
    const evaluated = await call('debug_state', {
      op: 'evaluate',
      expression: 'amount * 3 + get_child_count()',
    });
    const evaluateTook = Date.now() - evaluating;
    assert.deepEqual(
      [get(evaluated.answer, 'value'), get(evaluated.answer, 'type'), get(evaluated.answer, 'frame')],
      ['15', 'int', 0],
      evaluated.said,
    );
    assert.ok(evaluateTook >= 6000, `the evaluate is the one that loaded the slow class: ${evaluateTook}ms`);
    // A failed expression and a null value both come back as null, and only the error the engine
    // sends after it tells them apart, so a probe read a missing name as a variable holding null.
    const unparsed = await call('debug_state', { op: 'evaluate', expression: 'amount +' });
    assert.deepEqual(
      [get(unparsed.answer, 'value'), get(unparsed.answer, 'failed'), get(unparsed.answer, 'note')],
      ['null', 'There was previously a parse error: Expected expression..', undefined],
      unparsed.said,
    );
    const unnamed = await call('debug_state', { op: 'evaluate', expression: 'self.no_such_member' });
    assert.match(text(get(unnamed.answer, 'failed')), /no_such_member/, unnamed.said);
    const nothing = await call('debug_state', { op: 'evaluate', expression: 'null' });
    assert.deepEqual(
      [get(nothing.answer, 'value'), get(nothing.answer, 'failed'), get(nothing.answer, 'note')],
      ['null', undefined, undefined],
      `a null that is the value is not said to have failed, after the failures before it: ${nothing.said}`,
    );
    const beside = await call('runtime_inspect', {
      op: 'property',
      nodePath: '/root/Main',
      property: 'frames',
    });
    assert.equal(beside.answer, null, beside.said);
    assert.match(
      beside.said,
      /^The game \(pid \d+\) is held by its debugger at res:\/\/main\.gd:11 in add \(Breakpoint\), and answers no runtime call while it is\./,
      `a call to the held game is refused at once rather than waiting out its timeout: ${beside.said}`,
    );
    await call('debug_breakpoint', { projectPath: project, op: 'remove', scriptPath: 'main.gd', line: 11 });
    await call('debug_control', { op: 'continue' });
    let collected: unknown = null;
    for (let waited = 0; waited < 20_000; waited += 250) {
      collected = (await call('runtime_invoke', { op: 'result', requestId: get(asked.answer, 'requestId') }))
        .answer;
      if (get(collected, 'pending') !== true) {
        break;
      }
      await delay(250);
    }
    assert.ok(
      Number(get(collected, 'result')) >= 10,
      `and answered once let go: ${JSON.stringify(collected)}`,
    );
    assert.equal(
      get(collected, 'elapsedNote'),
      'The game was held by its debugger while this call ran, and elapsed_usec runs from the start of the call to its end, so it counts the time held as well as the call.',
      JSON.stringify(collected),
    );
    // add itself raises nothing. The unparsed expression's error is handed to the call it was held in.
    assert.deepEqual(
      [
        asArray(get(collected, 'errors')).some((one) => String(one).includes('parse error')),
        get(collected, 'errorsNote'),
      ],
      [
        true,
        "debug_state evaluate ran while the game was held inside this call, and the game counts what an evaluate raises as raised by the call it is held in, so errors can hold an expression's failure as well as the call's own.",
      ],
      JSON.stringify(collected),
    );

    // A call held and let go answers with its own error, and is left uncollected while the next
    // hold below evaluates: that evaluate was not raised inside it.
    await call('debug_breakpoint', { projectPath: project, op: 'set', scriptPath: 'main.gd', line: 27 });
    const noting = await call('runtime_invoke', {
      op: 'call',
      nodePath: '/root/Main',
      method: 'noted',
      timeoutMs: 2_000,
    });
    assert.equal(get(noting.answer, 'pending'), true, noting.said);
    const unheld = await call('debug_breakpoint', {
      projectPath: project,
      op: 'remove',
      scriptPath: 'main.gd',
      line: 27,
    });
    assert.match(
      text(get(unheld.answer, 'runningGame')),
      /^Told to the running game \(pid \d+\), which this server started, and taken by it: it no longer stops on that line\.$/,
      unheld.said,
    );
    await call('debug_control', { op: 'continue' });
    const goneOn = await call('runtime_inspect', {
      op: 'property',
      nodePath: '/root/Main',
      property: 'frames',
    });
    assert.notEqual(goneOn.answer, null, `the game answers again once let go: ${goneOn.said}`);
    await delay(500);

    // A static function called on its class runs with no instance, and the engine evaluating in its
    // frame lets the game go on instead of answering, so it is refused and the game stays held. Its
    // loop keeps compiler locals that no source names.
    const inTripled = await call('debug_breakpoint', {
      projectPath: project,
      op: 'set',
      scriptPath: 'main.gd',
      line: 38,
    });
    // Taken before the set answers: a call sent at once ran tripled straight past the line.
    assert.match(
      text(get(inTripled.answer, 'runningGame')),
      /^Told to the running game \(pid \d+\), which this server started, and taken by it: anything it runs from now on stops there\.$/,
      inTripled.said,
    );
    const tripling = await call('runtime_invoke', {
      op: 'call',
      nodePath: 'res://main.gd',
      method: 'tripled',
      args: [4],
      timeoutMs: 2_000,
    });
    assert.equal(get(tripling.answer, 'pending'), true, tripling.said);
    const inStatic = await call('debug_state', { op: 'variables' });
    assert.deepEqual(
      asArray(get(asArray(get(inStatic.answer, 'scopes'))[0], 'variables'))
        .map((one) => String(get(one, 'name')))
        .toSorted(),
      ['step', 'sum', 'value'],
      inStatic.said,
    );
    const noSelf = await call('debug_state', { op: 'evaluate', expression: 'value' });
    assert.equal(
      noSelf.said,
      "Frame 0 has no instance of its script to evaluate on, as a static function called on its class has none, and the engine lets the game go on rather than answer one there, so it was not asked. Evaluate in a frame below it, or read this one's locals with debug_state variables.",
    );
    const stillHeld = await call('debug_state', { op: 'stack' });
    assert.deepEqual(
      [get(stillHeld.answer, 'stack', 0, 'name'), get(stillHeld.answer, 'stack', 0, 'line')],
      ['tripled', 38],
      `and the game is still held where it was: ${stillHeld.said}`,
    );
    await call('debug_breakpoint', { projectPath: project, op: 'remove', scriptPath: 'main.gd', line: 38 });
    await call('debug_control', { op: 'continue' });
    let triple: unknown = null;
    for (let waited = 0; waited < 20_000; waited += 250) {
      triple = (await call('runtime_invoke', { op: 'result', requestId: get(tripling.answer, 'requestId') }))
        .answer;
      if (get(triple, 'pending') !== true) {
        break;
      }
      await delay(250);
    }
    // The evaluate in tripled was refused before the game saw it, so nothing was handed to the call.
    assert.deepEqual(
      [get(triple, 'result'), get(triple, 'errorsNote')],
      [12, undefined],
      JSON.stringify(triple),
    );
    const notedLate = (
      await call('runtime_invoke', { op: 'result', requestId: get(noting.answer, 'requestId') })
    ).answer;
    assert.deepEqual(
      [get(notedLate, 'result'), get(notedLate, 'errors'), get(notedLate, 'errorsNote')],
      [3, ['noted on the way'], undefined],
      JSON.stringify(notedLate),
    );

    // A script error ends the function it is raised in, which returns its type's default: explode's
    // 0 is not a count. survives goes on past the 0 explode gave it, so its own result is one it
    // returned, beside the same error.
    const exploded = await call('runtime_invoke', { op: 'call', nodePath: '/root/Main', method: 'explode' });
    assert.deepEqual(
      [get(exploded.answer, 'result'), get(exploded.answer, 'ended_by_error_at')],
      [0, 'res://main.gd:17'],
      exploded.said,
    );
    const survived = await call('runtime_invoke', { op: 'call', nodePath: '/root/Main', method: 'survives' });
    assert.deepEqual(
      [
        get(survived.answer, 'result'),
        get(survived.answer, 'ended_by_error_at'),
        asArray(get(survived.answer, 'errors')).length,
      ],
      [1, undefined, 1],
      survived.said,
    );
    // push_error reports and goes on, so the method that called it returned what it says.
    const noted = await call('runtime_invoke', { op: 'call', nodePath: '/root/Main', method: 'noted' });
    assert.deepEqual(
      [get(noted.answer, 'result'), get(noted.answer, 'ended_by_error_at'), get(noted.answer, 'errors')],
      [3, undefined, ['noted on the way']],
      noted.said,
    );
    // An engine error is reported under the engine's function, and the loader's is load: a game's
    // own load that met it went on and returned 4.
    const loaded = await call('runtime_invoke', { op: 'call', nodePath: '/root/Main', method: 'load' });
    assert.deepEqual(
      [
        get(loaded.answer, 'result'),
        get(loaded.answer, 'ended_by_error_at'),
        asArray(get(loaded.answer, 'errors')).length > 0,
      ],
      [4, undefined, true],
      loaded.said,
    );

    // Nearly all of an idle game's time is outside script, so a pause lands between frames, and the
    // runtime addon's _process runs before the game's in each. Asked several times, so the odd pause
    // taken partway through the addon's lines is met too.
    for (let pause = 0; pause < 5; pause += 1) {
      const paused = await call('debug_control', { op: 'pause' });
      assert.deepEqual(
        [
          get(paused.answer, 'paused'),
          get(paused.answer, 'stack', 0, 'script'),
          get(paused.answer, 'stack', 0, 'line'),
        ],
        [true, 'res://main.gd', 7],
        `an idle game pauses in the next line of its own script: ${paused.said}`,
      );
      const going = await call('debug_control', { op: 'continue' });
      assert.equal(get(going.answer, 'continued'), true, going.said);
    }

    // Line 7 is _process's last, so a step into from it runs into the next thing the game does,
    // which is the runtime addon's _process at the top of the next frame, and goes on to line 7
    // there. The engine names that stop Breakpoint either way, so the answer says the line holds
    // one, and says nothing once it is removed.
    await call('debug_breakpoint', { projectPath: project, op: 'set', scriptPath: 'main.gd', line: 7 });
    await call('debug_control', { op: 'pause' });
    for (const [step, onBreakpoint] of [
      ['first', true],
      ['second', true],
      ['removed', undefined],
    ] as const) {
      if (step === 'removed') {
        await call('debug_breakpoint', {
          projectPath: project,
          op: 'remove',
          scriptPath: 'main.gd',
          line: 7,
        });
      }
      const into = await call('debug_control', { op: 'step_into' });
      assert.deepEqual(
        [
          get(into.answer, 'heldAgain'),
          get(into.answer, 'stack', 0, 'script'),
          get(into.answer, 'stack', 0, 'line'),
          get(into.answer, 'held', 'reason'),
          get(into.answer, 'held', 'onBreakpoint'),
        ],
        [true, 'res://main.gd', 7, 'Stepped', onBreakpoint],
        `the ${step} step into from the last line of _process stops in the game's own script: ${into.said}`,
      );
    }
    await call('debug_control', { op: 'continue' });
  } finally {
    if (started) {
      await server.request(
        'tools/call',
        { name: 'editor_run', arguments: { op: 'stop' } },
        ENGINE_CALL_TIMEOUT_MS,
      );
    }
    await server.stop();
    sweep(project, runtimeDir);
  }
}

/**
 * A step out of a function the engine called stops at the next line of script, and an expression's
 * failure is not counted as the game's error.
 *
 * The engine's own step out stops at the first line run below the function's depth. _process
 * returns to depth 0 and every function after it is entered a level below that, so a step out of
 * one ran the game on for good. Two nodes share the script, so the next line is the same function
 * in another call. And the engine printed a mistyped evaluate's error as the game's, so the run
 * read as unclean. Found by probe 407.
 */
export async function testAStepOutOfWhatTheEngineCalledStops(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('step out regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-step-out-'));
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-step-out-rt-'));
  writeFileSync(
    join(project, 'project.godot'),
    '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Step out"\n' +
      'run/main_scene="res://main.tscn"\n\n[autoload]\n\n' +
      'GdharnessRuntime="*res://addons/gdharness_runtime/runtime_autoload.gd"\n',
  );
  // Line 7 is the breakpoint, line 8 the last line of _process, and line 12 a real error.
  writeFileSync(
    join(project, 'walker.gd'),
    [
      'extends Node',
      '',
      'var steps: int = 0',
      '',
      '',
      'func _process(_delta: float) -> void:',
      '\tsteps += 1',
      '\tsteps += 2',
      '',
      '',
      'func fail() -> void:',
      '\tpush_error("walker failed")',
      '',
    ].join('\n'),
  );
  writeFileSync(
    join(project, 'main.tscn'),
    '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://walker.gd" id="1"]\n\n' +
      '[node name="Main" type="Node"]\n\n' +
      '[node name="First" type="Node" parent="."]\nscript = ExtResource("1")\n\n' +
      '[node name="Second" type="Node" parent="."]\nscript = ExtResource("1")\n',
  );
  cpSync(join('src', 'godot', 'addons', 'gdharness_runtime'), join(project, 'addons', 'gdharness_runtime'), {
    recursive: true,
  });
  const server = new ServerProcess({
    env: { GODOT_PATH: engine, GDHARNESS_RUNTIME_DIR: runtimeDir, GDHARNESS_PROJECT: project },
  });
  const call = async (
    name: string,
    args: Record<string, unknown>,
  ): Promise<{ said: string; answer: unknown }> => {
    const answered = await server.request('tools/call', { name, arguments: args }, ENGINE_CALL_TIMEOUT_MS);
    const said = textOf(answered) ?? JSON.stringify(answered);
    return { said, answer: get(answered, 'result', 'isError') === true ? null : parseTextContent(answered) };
  };
  const named = async (): Promise<unknown> =>
    get((await call('debug_state', { op: 'evaluate', expression: 'name' })).answer, 'value');
  let started = false;
  try {
    await server.initialize('regression-test');
    const start = await call('editor_run', {
      projectPath: project,
      op: 'start',
      headless: true,
      runtimeWaitMs: 30_000,
    });
    started = get(start.answer, 'started') === true;
    assert.ok(started, start.said);

    await call('debug_breakpoint', { projectPath: project, op: 'set', scriptPath: 'walker.gd', line: 7 });
    // The pause lands in whichever node's _process runs first after it is taken.
    const paused = await call('debug_control', { op: 'pause' });
    const first = await named();
    assert.deepEqual(
      [get(paused.answer, 'stack', 0, 'script'), get(paused.answer, 'stack', 0, 'line')],
      ['res://walker.gd', 7],
      paused.said,
    );
    assert.ok(first === 'First' || first === 'Second', `held in one of the two: ${String(first)}`);
    await call('debug_breakpoint', { projectPath: project, op: 'remove', scriptPath: 'walker.gd', line: 7 });

    // First's _process returns, and Second's is the next script the frame runs. Second's returns,
    // and the runtime addon's _process, which the step goes on through, comes before First's in
    // the next frame.
    const other = first === 'First' ? 'Second' : 'First';
    for (const next of [other, first, other]) {
      const out = await call('debug_control', { op: 'step_out' });
      assert.deepEqual(
        [
          get(out.answer, 'heldAgain'),
          Array.isArray(get(out.answer, 'stack')) ? asArray(get(out.answer, 'stack')).length : null,
          get(out.answer, 'stack', 0, 'script'),
          get(out.answer, 'stack', 0, 'line'),
          get(out.answer, 'note'),
          await named(),
        ],
        [true, 1, 'res://walker.gd', 7, undefined, next],
        `a step out of _process stops in ${next}'s: ${out.said}`,
      );
    }

    const mistyped = await call('debug_state', { op: 'evaluate', expression: 'no_such_member' });
    assert.deepEqual(
      [get(mistyped.answer, 'failed'), get(mistyped.answer, 'raised')],
      ["Invalid named index 'no_such_member' for base type Object", undefined],
      mistyped.said,
    );
    await call('debug_control', { op: 'continue' });
    const failed = await call('runtime_invoke', { op: 'call', nodePath: '/root/Main/First', method: 'fail' });
    assert.deepEqual(get(failed.answer, 'errors'), ['walker failed'], failed.said);

    const printed = await call('editor_output', { projectPath: project, severity: 'info' });
    const raised = asArray(get(printed.answer, 'entries')).filter(
      (entry) => get(entry, 'text') === "Invalid named index 'no_such_member' for base type Object",
    );
    assert.deepEqual(
      raised.map((entry) => [get(entry, 'severity'), get(entry, 'raisedBy')]),
      [['info', 'debug_state evaluate']],
      printed.said,
    );

    const stopped = await call('editor_run', { op: 'stop' });
    started = false;
    assert.deepEqual(
      [
        get(stopped.answer, 'errors'),
        get(stopped.answer, 'clean'),
        asArray(get(stopped.answer, 'entries')).map((entry) => get(entry, 'text')),
      ],
      [1, false, ['walker failed']],
      `the game's own error counts and the expression's does not: ${stopped.said}`,
    );
  } finally {
    if (started) {
      await server.request(
        'tools/call',
        { name: 'editor_run', arguments: { op: 'stop' } },
        ENGINE_CALL_TIMEOUT_MS,
      );
    }
    await server.stop();
    sweep(project, runtimeDir);
  }
}

/**
 * A breakpoint on a script since deleted is taken off, by the server that set it and by its successor.
 *
 * The breakpoint was held under the script's real path and looked up for the remove under the path
 * resolved only when the whole of it existed, so once the script was gone the remove used the
 * spelling given. Wherever the project sits behind a link, the two differ: the remove answered
 * that nothing was held there while listing the breakpoint under held, on the macOS and Windows
 * engine legs, whose temporary directories are reached through `/var` and an 8.3 short name. The
 * project is reached through a link here so the case does not depend on where the machine keeps
 * its temporary files.
 */
export async function testABreakpointOnADeletedScriptIsTakenOff(): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-gone-breakpoint-'));
  const linked = `${project}-linked`;
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-gone-breakpoint-rt-'));
  symlinkSync(project, linked, 'junction');
  writeFileSync(join(project, 'project.godot'), 'config_version=5\n\n[application]\nconfig/name="Gone"\n');
  writeFileSync(join(project, 'gone.gd'), 'var first: int = 0\n\n\nvar second: int = 1\n');
  const serve = (): ServerProcess =>
    new ServerProcess({ env: { GDHARNESS_RUNTIME_DIR: runtimeDir, GDHARNESS_PROJECT: linked } });
  const breakpoint = async (server: ServerProcess, op: string, line?: number): Promise<unknown> =>
    parseTextContent(
      await server.request('tools/call', {
        name: 'debug_breakpoint',
        arguments: {
          projectPath: linked,
          op,
          ...(line === undefined ? {} : { scriptPath: 'gone.gd', line }),
        },
      }),
    );
  try {
    const setter = serve();
    try {
      await setter.initialize('regression-test');
      await breakpoint(setter, 'set', 1);
      const set = await breakpoint(setter, 'set', 4);
      assert.deepEqual(
        get(set, 'held'),
        [{ scriptPath: 'res://gone.gd', lines: [1, 4] }],
        JSON.stringify(set),
      );
      rmSync(join(project, 'gone.gd'));
      const removed = await breakpoint(setter, 'remove', 1);
      assert.deepEqual(
        [get(removed, 'removed'), get(removed, 'held')],
        [true, [{ scriptPath: 'res://gone.gd', lines: [4] }]],
        `the server that set it takes it off: ${JSON.stringify(removed)}`,
      );
    } finally {
      await setter.stop();
    }

    // Spawned once the note is written, so it starts from what the first server left.
    const successor = serve();
    try {
      await successor.initialize('regression-test');
      const listed = await breakpoint(successor, 'list');
      assert.deepEqual(
        get(listed, 'held'),
        [{ scriptPath: 'res://gone.gd', lines: [4] }],
        `the successor holds what was left: ${JSON.stringify(listed)}`,
      );
      const removed = await breakpoint(successor, 'remove', 4);
      assert.deepEqual(
        [get(removed, 'removed'), get(removed, 'held')],
        [true, []],
        `and takes it off as well: ${JSON.stringify(removed)}`,
      );
    } finally {
      await successor.stop();
    }
    assert.equal(
      realAsFarAsItExists(join(linked, 'missing', 'gone.gd')),
      join(realpathSync.native(project), 'missing', 'gone.gd'),
      'the part of a path that exists is resolved, and the rest kept as written',
    );
  } finally {
    // Not recursive, which would go through the link into the project it names.
    rmSync(linked, { force: true });
    sweep(project, runtimeDir);
  }
}

/**
 * A running game's enum property is set and waited for by name, and a value outside what the
 * property declares is written with a note saying so.
 *
 * The runtime fitted a value to the property's type alone, so "ANGRY" into an enum was refused as a
 * String that cannot become an int, with no word of the names, and 11 into a property exported with
 * a range of 0 to 10 answered as any other write while the game held a value its script never
 * expected. The headless and editor writes already took the names and said so. Found by probe 118.
 */
export async function testARunningGamesEnumIsSetByName(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('running enum regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-running-enum-'));
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-running-enum-rt-'));
  writeFileSync(
    join(project, 'project.godot'),
    '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Running enum"\n' +
      'run/main_scene="res://main.tscn"\n\n[autoload]\n\n' +
      'GdharnessRuntime="*res://addons/gdharness_runtime/runtime_autoload.gd"\n',
  );
  writeFileSync(
    join(project, 'main.gd'),
    'extends Node\n\nenum Mood { CALM, BUSY, ANGRY }\n\n@export var mood: Mood = Mood.CALM\n' +
      '@export_range(0, 10) var level: int = 3\n',
  );
  writeFileSync(
    join(project, 'main.tscn'),
    '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n' +
      '[node name="Main" type="Node"]\nscript = ExtResource("1")\n',
  );
  cpSync(join('src', 'godot', 'addons', 'gdharness_runtime'), join(project, 'addons', 'gdharness_runtime'), {
    recursive: true,
  });
  const server = new ServerProcess({
    env: { GODOT_PATH: engine, GDHARNESS_RUNTIME_DIR: runtimeDir, GDHARNESS_PROJECT: project },
  });
  const call = async (
    name: string,
    args: Record<string, unknown>,
  ): Promise<{ said: string; answer: unknown }> => {
    const answered = await server.request('tools/call', { name, arguments: args }, ENGINE_CALL_TIMEOUT_MS);
    const said = textOf(answered) ?? JSON.stringify(answered);
    return { said, answer: get(answered, 'result', 'isError') === true ? null : parseTextContent(answered) };
  };
  const set = (property: string, value: unknown): Promise<{ said: string; answer: unknown }> =>
    call('runtime_invoke', { op: 'set', nodePath: '/root/Main', property, value });
  let started = false;
  try {
    await server.initialize('regression-test');
    const start = await call('editor_run', {
      projectPath: project,
      op: 'start',
      headless: true,
      runtimeWaitMs: 30_000,
    });
    started = get(start.answer, 'started') === true;
    assert.ok(started, start.said);

    const angry = await set('mood', 'ANGRY');
    assert.deepEqual(
      [get(angry.answer, 'new_value'), get(angry.answer, 'outside_declared')],
      [2, undefined],
      `an enum takes the name of a value: ${angry.said}`,
    );
    const waited = await call('runtime_wait', {
      op: 'until',
      nodePath: '/root/Main',
      property: 'mood',
      value: 'angry',
      timeoutMs: 2_000,
    });
    assert.equal(get(waited.answer, 'met'), true, `and is waited for by it: ${waited.said}`);
    const furious = await set('mood', 'Furious');
    assert.equal(furious.answer, null, furious.said);
    assert.match(
      furious.said,
      /^\/root\/Main\.mood is an enum, and Furious is none of its values: send CALM \(0\), BUSY \(1\), ANGRY \(2\) by name or by number/,
      `a name none of its values has is refused naming them: ${furious.said}`,
    );
    const unwaited = await call('runtime_wait', {
      op: 'until',
      nodePath: '/root/Main',
      property: 'mood',
      value: 'Furious',
      timeoutMs: 500,
    });
    assert.match(unwaited.said, /Furious is none of its values: send CALM \(0\)/, unwaited.said);

    const within = await set('level', 5);
    assert.deepEqual(
      [get(within.answer, 'new_value'), get(within.answer, 'outside_declared')],
      [5, undefined],
      `a value inside the range says nothing more: ${within.said}`,
    );
    const past = await set('level', 11);
    assert.equal(get(past.answer, 'new_value'), 11, past.said);
    assert.match(
      text(get(past.answer, 'outside_declared')),
      /^11 is outside the range level declares, 0 to 10, which the inspector holds it to\. The engine stores it as given\.$/,
      `a value past the range is written and said to be: ${past.said}`,
    );
    const unnamed = await set('mood', 7);
    assert.match(
      text(get(unnamed.answer, 'outside_declared')),
      /^7 is none of the values mood declares: CALM \(0\), BUSY \(1\), ANGRY \(2\)\.$/,
      `as is a number no value of the enum has: ${unnamed.said}`,
    );
    // A wait for such a number goes ahead, as the game may hold one, and says what it is waiting on.
    const until = async (property: string, value: unknown): Promise<{ answer: unknown; said: string }> =>
      await call('runtime_wait', { op: 'until', nodePath: '/root/Main', property, value, timeoutMs: 500 });
    const unnamedWait = await until('mood', 7);
    assert.deepEqual(
      [get(unnamedWait.answer, 'met'), get(unnamedWait.answer, 'outside_declared')],
      [true, '7 is none of the values mood declares: CALM (0), BUSY (1), ANGRY (2).'],
      `a wait for a number no value has says so: ${unnamedWait.said}`,
    );
    const pastWait = await until('level', 11);
    assert.match(
      text(get(pastWait.answer, 'outside_declared')),
      /^11 is outside the range level declares, 0 to 10, which the inspector holds it to\. The engine stores it as given\.$/,
      `as does one past the range: ${pastWait.said}`,
    );
    const namedWait = await until('mood', 'BUSY');
    assert.deepEqual(
      [
        get(namedWait.answer, 'met'),
        get(namedWait.answer, 'value'),
        get(namedWait.answer, 'outside_declared'),
      ],
      [false, 7, undefined],
      `a value of the enum says nothing more: ${namedWait.said}`,
    );
  } finally {
    if (started) {
      await server.request(
        'tools/call',
        { name: 'editor_run', arguments: { op: 'stop' } },
        ENGINE_CALL_TIMEOUT_MS,
      );
    }
    await server.stop();
    sweep(project, runtimeDir);
  }
}

/**
 * A block with no usable length, or a body of the wrong length, costs only its own message: the
 * messages after it arrive. A length too large for a number is over the ceiling, not absent.
 */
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

/** A thrown value that is not an Error never reads as "[object Object]" and never throws when read. */
export function testAThrownNonErrorReadsAsTheFallback(): void {
  assert.equal(errorMessage({ code: 1 }), 'Unknown error');
  assert.equal(errorMessage(Object.create(null)), 'Unknown error');
  assert.equal(errorMessage(Symbol('x'), 'gone'), 'gone');
  assert.equal(errorMessage('plain'), 'plain');
  assert.equal(errorMessage(7), '7');
  assert.equal(errorMessage(new Error('')), 'Unknown error');
  assert.equal(errorCode(Object.assign(new Error('x'), { code: 'EEXIST' })), 'EEXIST');
  assert.equal(errorCode({ code: 'EEXIST' }), undefined);
  const own = new Error('kept');
  assert.equal(toError(own), own, 'an Error passes through with its own stack');
  const wrapped = toError({ code: 1 });
  assert.equal(wrapped.message, 'Unknown error');
  assert.deepEqual(wrapped.cause, { code: 1 }, 'the thrown value is kept on cause');
  assert.equal(toError('plain').message, 'plain');
}

/**
 * A breakpoint on a script behind a link out of the project is held without the script being read,
 * the answer says the line went unchecked and names the link, and the script is spelt as the engine
 * loads it: through the link, in the disk's case. A link whose target is gone is refused.
 */
export async function testABreakpointBehindALinkOutIsSetUnchecked(): Promise<void> {
  const sandbox = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-bp-link-'));
  const project = join(sandbox, 'project');
  const outside = join(sandbox, 'outside');
  const alias = join(sandbox, 'alias');
  const lines = (count: number): string =>
    `${Array.from({ length: count }, (_, at) => `var ${'xyz'[at] ?? 'w'} := ${at + 1}`).join('\n')}\n`;
  writeTree(project, {
    'project.godot': 'config_version=5\n',
    'a.gd': lines(3),
    'player.gd': lines(2),
    'real/r.gd': lines(2),
  });
  // A folder named like a script, so that any read of it throws.
  mkdirSync(join(outside, 'o.gd'), { recursive: true });
  mkdirSync(join(project, 'dir.gd'));
  writeTree(outside, { 'f.gd': lines(2) });
  const junction = (target: string, at: string): void => {
    symlinkSync(target, at, 'junction');
  };
  junction(join(project, 'real'), join(project, 'link'));
  junction(outside, join(project, 'shared'));
  junction(outside, join(project, 'my shared'));
  junction(join(outside, 'later'), join(project, 'later'));
  junction(join(project, 'ring2'), join(project, 'ring1'));
  junction(join(project, 'ring1'), join(project, 'ring2'));
  junction(join(project, 'real'), join(outside, 'back'));
  junction(project, alias);
  junction(project, join(project, 'loop'));
  let fileLinks = true;
  try {
    symlinkSync(join(outside, 'f.gd'), join(project, 'linked.gd'), 'file');
    symlinkSync(join(outside, 'made.gd'), join(project, 'made.gd'), 'file');
  } catch {
    fileLinks = false;
    console.log('  skipped the file links: the platform refuses one');
  }
  const ignoresCase = existsSync(join(project, 'A.GD'));
  const realProject = realpathSync.native(project);
  const linkOutAnswer = (script: string, link: string, line: number): string =>
    `Line ${line} of ${script} was not checked, since the script lies behind the link ${link}, which leads out of the project.`;
  try {
    // A short name is the long one, read on the system drive, which is where 8.3 names are made.
    if (process.platform === 'win32' && existsSync('C:\\PROGRA~1')) {
      assert.equal(listedSpelling('C:\\', 'PROGRA~1/Common Files'), 'Program Files/Common Files');
      // A path under the project's short name is taken as the folders list it.
      const shortened = resolveWithinProject('C:\\Program Files', 'C:\\PROGRA~1\\COMMON~1', {
        forTheEngine: true,
      });
      assert.ok(shortened.ok && shortened.relativePath === 'Common Files', JSON.stringify(shortened));
    } else {
      console.log('  skipped the short name: no 8.3 names here');
    }
    await withStdioServer(
      async (call) => {
        const answer = async (
          scriptPath: string,
          line: number,
          op = 'set',
          projectPath = project,
        ): Promise<string> => await call('debug_breakpoint', { op, projectPath, scriptPath, line });
        // A refusal or a crash is text, and says so where it is read as an answer.
        const parsed = (said: string): unknown => {
          assert.ok(said.startsWith('{'), said);
          return JSON.parse(said) as unknown;
        };
        const heldIn = (said: string): string[] =>
          asArray(get(parsed(said), 'held')).map(
            (one) => `${asString(get(one, 'scriptPath'))}:${asArray(get(one, 'lines')).join(',')}`,
          );
        const noted = (): Map<string, number[]> => {
          assert.ok(existsSync(breakpointNotePath(project)), 'the project keeps a note of what is held');
          return new Map(
            asArray(
              get(JSON.parse(readFileSync(breakpointNotePath(project), 'utf8')) as unknown, 'breakpoints'),
            ).map((one) => [asString(get(one, 'script')), asArray(get(one, 'lines')).map(Number)]),
          );
        };

        // A folder link out: the answer names the link once, and nothing reads the script.
        const behind = await answer('res://shared/o.gd', 2);
        assert.equal(get(parsed(behind), 'set'), true, behind);
        assert.equal(
          get(parsed(behind), 'lineNotChecked'),
          linkOutAnswer('res://shared/o.gd', 'res://shared/', 2),
        );
        assert.equal(behind.split('the link res://shared/').length - 1, 1, behind);
        assert.ok(heldIn(behind).includes('res://shared/o.gd:2'), behind);
        assert.deepEqual(noted().get('shared/o.gd'), [2]);
        assert.deepEqual(
          readBreakpointNote(project).find((one) => one.scriptPath.endsWith('o.gd'))?.scriptPath,
          join(realProject, 'shared', 'o.gd'),
          'spelt through the link, not by the file under outside',
        );

        // In another case, the disk's case is held, noted and said.
        if (ignoresCase) {
          const cased = await answer('res://Shared/O.gd', 2);
          assert.ok(heldIn(cased).includes('res://shared/o.gd:2'), cased);
          assert.ok(!heldIn(cased).some((one) => one.startsWith('res://Shared')), cased);
          assert.deepEqual(
            [...noted().keys()].filter((one) => /^shared/i.test(one)),
            ['shared/o.gd'],
          );
          assert.equal(
            get(parsed(cased), 'lineNotChecked'),
            linkOutAnswer('res://shared/o.gd', 'res://shared/', 2),
          );
          const player = await answer('res://Player.gd', 1);
          assert.ok(heldIn(player).includes('res://player.gd:1'), player);
          assert.deepEqual(noted().get('player.gd'), [1]);
        } else {
          console.log('  skipped the case cases: this file system tells case apart');
        }

        // A link that stays inside the project is read and spelt through the link.
        assert.equal(
          await answer('res://link/r.gd', 9),
          'res://link/r.gd has 2 lines, so there is no line 9 to stop on.',
        );
        const inside = await answer('res://link/r.gd', 1);
        assert.equal(get(parsed(inside), 'lineNotChecked'), undefined, inside);
        assert.ok(heldIn(inside).includes('res://link/r.gd:1'), inside);
        assert.deepEqual(noted().get('link/r.gd'), [1]);

        assert.equal(
          await answer('res://a.gd', 4),
          'res://a.gd has 3 lines, so there is no line 4 to stop on.',
        );

        // A link whose target is gone is refused, and nothing is held for it.
        const dangling = await answer('res://later/x.gd', 1);
        assert.ok(dangling.includes('through the link res://later/'), dangling);
        const listed = await call('debug_breakpoint', { op: 'list', projectPath: project });
        assert.ok(!heldIn(listed).some((one) => one.startsWith('res://later/')), listed);

        // A script missing behind a live link is a missing script.
        const typo = await answer('res://shared/typo.gd', 1);
        assert.ok(typo.includes('Script file does not exist: res://shared/typo.gd'), typo);
        assert.ok(!typo.includes('leads out of the project'), typo);

        // A step that is a file lists nothing, and neither does a ring of links.
        for (const folder of ['a.gd', 'ring1']) {
          const removed = parsed(await answer(`res://${folder}/x.gd`, 1, 'remove'));
          assert.equal(get(removed, 'removed'), false);
          assert.ok(
            asString(get(removed, 'why')).includes(
              `No breakpoint was held on line 1 of res://${folder}/x.gd`,
            ),
          );
          const missing = await answer(`res://${folder}/x.gd`, 1);
          assert.ok(missing.includes(`Script file does not exist: res://${folder}/x.gd`), missing);
        }

        // Out and back in through a second link is read, so its line is checked.
        assert.equal(
          await answer('res://shared/back/r.gd', 9),
          'res://shared/back/r.gd has 2 lines, so there is no line 9 to stop on.',
        );

        // A link with a space in its name.
        const spaced = await answer('res://my shared/o.gd', 1);
        assert.equal(
          get(parsed(spaced), 'lineNotChecked'),
          linkOutAnswer('res://my shared/o.gd', 'res://my shared/', 1),
        );
        assert.ok(heldIn(spaced).includes('res://my shared/o.gd:1'), spaced);

        // A link to a file out of the project, and one whose target is gone.
        if (fileLinks) {
          const file = await answer('res://linked.gd', 2);
          assert.equal(
            get(parsed(file), 'lineNotChecked'),
            linkOutAnswer('res://linked.gd', 'res://linked.gd', 2),
          );
          assert.ok(heldIn(file).includes('res://linked.gd:2'), file);
          const gone = await answer('res://made.gd', 1);
          assert.ok(gone.includes('through the link res://made.gd'), gone);
          assert.ok(
            !heldIn(await call('debug_breakpoint', { op: 'list', projectPath: project })).some((one) =>
              one.startsWith('res://made.gd'),
            ),
          );
        }

        // The project opened through a junction, and on Windows in upper case, answers as under its path.
        const named = [alias];
        if (process.platform === 'win32') {
          named.push(project.toUpperCase());
        }
        const before = heldIn(await call('debug_breakpoint', { op: 'list', projectPath: project }));
        const noteBefore = readFileSync(breakpointNotePath(project), 'utf8');
        for (const root of named) {
          const through = await answer('res://shared/o.gd', 2, 'set', root);
          assert.deepEqual(heldIn(through), before, root);
          assert.equal(
            get(parsed(through), 'lineNotChecked'),
            linkOutAnswer('res://shared/o.gd', 'res://shared/', 2),
            root,
          );
          assert.equal(readFileSync(breakpointNotePath(project), 'utf8'), noteBefore, root);
        }
        // An absolute path spelt through the project's other name answers as the res:// spelling does.
        for (const [projectPath, script] of [
          [alias, join(project, 'shared', 'o.gd')],
          [project, join(alias, 'shared', 'o.gd')],
        ] as const) {
          const mixed = await answer(script, 2, 'set', projectPath);
          assert.equal(
            get(parsed(mixed), 'lineNotChecked'),
            linkOutAnswer('res://shared/o.gd', 'res://shared/', 2),
            `${projectPath} ${script}`,
          );
        }
        const backIn = await answer(join(alias, 'link', 'r.gd'), 1, 'set', project);
        assert.ok(heldIn(backIn).includes('res://link/r.gd:1'), backIn);
        assert.ok(!heldIn(backIn).includes('res://real/r.gd:1'), backIn);

        // A link back to the project root is a step like any other, whichever name the project has.
        for (const through of [project, alias]) {
          const looped = await answer(join(through, 'loop', 'real', 'r.gd'), 1, 'set', project);
          assert.ok(heldIn(looped).includes('res://loop/real/r.gd:1'), `${through}: ${looped}`);
          assert.ok(!heldIn(looped).includes('res://real/r.gd:1'), `${through}: ${looped}`);
        }
        // Through the other name, the tail is in the case the folders list.
        if (ignoresCase) {
          const cased = resolveWithinProject(project, join(alias, 'REAL', 'R.GD'), { forTheEngine: true });
          assert.ok(cased.ok && cased.relativePath === 'real/r.gd', JSON.stringify(cased));
        }

        // A folder named like a script is no script.
        assert.equal(await answer('res://dir.gd', 1), 'res://dir.gd is a folder, not a script.');
        assert.ok(existsSync(join(project, 'a.gd')), 'the project is intact');
      },
      { GODOT_PATH: standInEngine() },
    );
  } finally {
    sweep(sandbox);
  }
}
