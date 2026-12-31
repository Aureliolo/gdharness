import assert from 'node:assert/strict';
import { createConnection } from 'node:net';
import { GameDebugger } from '../../src/game-debugger.js';
import { ALREADY_HELD, forAnswer, GameLog, raisedMark } from '../../src/game-log.js';
import { callSitesOf } from '../../src/gdscript-calls.js';
import { Lines } from '../../src/gdscript-regions.js';
import { shapeOf as scriptShapeOf } from '../../src/gdscript-shape.js';
import { framedCommand } from '../../src/godot-variant.js';
import { assertHolds } from '../support/json.js';
import { withStdioServer } from '../support/regression/stdio-server.js';
import { delay } from '../support/regression/waiting.js';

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

export function testCallSitesUseTheReadTheyAreHanded(): void {
  const source = 'func a() -> void:\n\tb()\n\t# b()\n\n\nfunc b() -> void:\n\tpass\n';
  const lines = (found: { line: number }[]): number[] => found.map((one) => one.line);
  assert.deepEqual(lines(callSitesOf(source, 'b')), [2], 'read on its own, a comment is blanked');
  const handed = { regions: [], shape: scriptShapeOf(source), lines: new Lines(source) };
  assert.ok(lines(callSitesOf(source, 'b', false, {}, handed)).includes(3), 'the handed regions are used');
}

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
  const lookalike = new GameLog();
  lookalike.append('transcript', `gdharness: runtime_invoke raised from x.cpp: ${raised}\n`);
  assert.deepEqual(
    lookalike.all.map((entry) => [entry.severity, entry.text]),
    [['info', `gdharness: runtime_invoke raised from x.cpp: ${raised}`]],
  );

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
  const screen = new GameLog();
  screen.append(
    'stdout',
    `${String.fromCharCode(0x1b)}[2J${String.fromCharCode(0x1b)}[HERROR: boom\n   at: f (res://a.gd:1)\n`,
  );
  assert.deepEqual(
    screen.all.map((entry) => [entry.severity, entry.text, entry.detail]),
    [['error', 'boom', ['at: f (res://a.gd:1)']]],
  );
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

export async function testDebugToolsRefuseWithoutASession(): Promise<void> {
  await withStdioServer(async (call) => {
    for (const [tool, args] of [
      ['debug_state', { op: 'stack' }],
      ['debug_state', { op: 'variables' }],
      ['debug_control', { op: 'continue' }],
      ['debug_control', { op: 'step_over' }],
      ['debug_control', { op: 'step_into' }],
      ['debug_control', { op: 'step_out' }],
      ['debug_control', { op: 'pause' }],
    ] as [string, Record<string, unknown>][]) {
      assert.match(
        await call(tool, args),
        /No game is running[\s\S]*editor_run start/,
        `${tool} ${JSON.stringify(args)} should refuse and name the command that starts one`,
      );
    }

    assertHolds(
      await call('debug_state', { op: 'output' }),
      { lines: 0, output: [] },
      'the buffered console is readable without a session, because it outlives the game',
    );
  });
}
