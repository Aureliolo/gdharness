import assert from 'node:assert/strict';
import { createConnection } from 'node:net';
import { GameDebugger } from '../../src/game-debugger.js';
import { ALREADY_HELD, forAnswer, GameLog, raisedMark } from '../../src/game-log.js';
import { callSitesOf, Lines, shapeOf as scriptShapeOf } from '../../src/gdscript-source.js';
import { framedCommand } from '../../src/godot-variant.js';
import { delay } from '../support/regression/waiting.js';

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
