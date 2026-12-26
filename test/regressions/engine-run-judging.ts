import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { exitNamed } from '../../src/engine-end.js';
import { WALK_BEGAN, WALK_ENDED, WALK_STOPPED_SENTENCE, walkStoppedPartWay } from '../../src/engine-leaks.js';
import { parseJUnit } from '../../src/junit.js';
import { reportsFault } from '../../src/suite-engine.js';
import { importEnd, importFault } from '../../src/suite-import.js';
import { judgeEngine } from '../../src/suite-judge.js';
import { cannedRun, caseLine, readRun, S_TEST } from '../support/regression/console-reports.js';
import { writeTree } from '../support/regression/scene-trees.js';
import { sweep } from '../support/sweep.js';

export function testAnEngineRunIsJudgedOnEverythingItPrinted(): void {
  const clean = { code: 0, signal: null, ended: null };
  const handed = (
    cases: readonly string[],
    expected: Record<string, readonly string[]> = {},
    warned: Record<string, readonly string[]> = {},
  ) => ({
    suites: [{ path: S_TEST, cases }],
    expected: { errors: { [S_TEST]: expected }, warnings: { [S_TEST]: warned } },
  });
  const rows = (printedPerRow: readonly number[]): string =>
    cannedRun([
      caseLine(S_TEST, 'test_a', 'STARTED'),
      caseLine(S_TEST, 'test_a', 'PASSED', '5ms'),
      ...printedPerRow.flatMap((times, row) => [
        caseLine(S_TEST, `test_p:${String(row)} (${String(row + 1)})`, 'STARTED'),
        ...Array.from({ length: times }, () => 'ERROR: row said'),
        caseLine(S_TEST, `test_p:${String(row)} (${String(row + 1)})`, 'PASSED', '3ms'),
      ]),
    ]);
  const declaredRows = handed(['test_a', 'test_p'], { test_p: ['row said'] });

  const mute = judgeEngine(readRun('\n\n'), handed(['test_a']), clean).faults;
  assert.deepEqual(
    mute,
    ['the engine printed nothing at all', 'the run wrote no JUnit report', `${S_TEST} never started`],
    'a silent engine says so, and that no summary came and no suite started',
  );
  const crashed = judgeEngine(readRun(rows([1, 1, 1])), declaredRows, {
    code: 0xc0000005,
    signal: null,
    ended: null,
    freeBytes: 2.5 * 1024 ** 3,
  }).faults;
  assert.deepEqual(
    crashed,
    ['the engine exited 0xC0000005 (STATUS_ACCESS_VIOLATION), with 2.5 GB of memory free as it ended'],
    crashed.join('\n'),
  );

  const passing = judgeEngine(readRun(rows([1, 1, 1])), declaredRows, clean);
  assert.deepEqual(passing.faults, [], 'a declared error once a row passes');
  assert.equal(passing.passed, true);
  assert.deepEqual(passing.passedSuites, [S_TEST], 'and the suite passed whole');
  assert.deepEqual(passing.shown, [], 'a passing run shows nothing');

  const declareIt = `. If the suite prints it on purpose, list its text under "test_p" in the suite's GDHARNESS_EXPECTED_ERRORS`;
  const twice = judgeEngine(readRun(rows([1, 2, 1])), declaredRows, clean);
  assert.deepEqual(
    twice.faults,
    [`an engine error in ${S_TEST} > test_p:1 (2): row said${declareIt}`],
    'a row printing it once more than declared',
  );
  assert.deepEqual(twice.passedSuites, [], 'fails its suite');
  assert.match(twice.shown.join('\n'), /^ERROR: row said$/m, 'and shows the line');

  const silent = judgeEngine(readRun(rows([1, 0, 1])), declaredRows, clean);
  assert.deepEqual(
    silent.faults,
    [`${S_TEST} > test_p:1 (2) declares the error "row said", which it never printed`],
    'a row that stopped printing what it declares',
  );

  const undeclared = judgeEngine(readRun(rows([1])), handed(['test_a', 'test_p']), clean);
  assert.deepEqual(
    undeclared.faults,
    [`an engine error in ${S_TEST} > test_p:0 (1): row said${declareIt}`],
    'an error nothing declared fails a passing case',
  );

  const probed = (fallback: boolean, after: readonly string[] = []): string =>
    rows([1]).replace(
      'https://godotengine.org',
      [
        'https://godotengine.org',
        'ERROR: Required Vulkan instance extension VK_KHR_surface not found.',
        '   at: _initialize_instance_extensions (drivers/vulkan/rendering_context_driver_vulkan.cpp:494)',
        'ERROR: Condition "err != OK" is true. Returning: err',
        '   at: initialize (drivers/vulkan/rendering_context_driver_vulkan.cpp:915)',
        ...(fallback
          ? [
              'WARNING: Your video card drivers seem not to support Vulkan, switching to Direct3D 12.',
              '     at: DisplayServerWindows (platform/windows/display_server_windows.cpp:7000)',
            ]
          : []),
        ...after,
      ].join('\n'),
    );
  assert.deepEqual(
    judgeEngine(readRun(probed(true)), declaredRows, clean).faults,
    [],
    'a driver the engine probed and gave up on',
  );
  assert.deepEqual(
    judgeEngine(readRun(probed(false)), declaredRows, clean).faults,
    [
      'an engine error outside every suite: Required Vulkan instance extension VK_KHR_surface not found.',
      'an engine error outside every suite: Condition "err != OK" is true. Returning: err',
    ],
    'the same errors with no fallback after them',
  );
  assert.deepEqual(
    judgeEngine(readRun(probed(true, ['ERROR: an autoload said this'])), declaredRows, clean).faults,
    ['an engine error outside every suite: an autoload said this'],
    "and an error after the fallback is the project's",
  );
  const lateNotice = rows([1]).replace(
    'ERROR: row said',
    'ERROR: row said\nWARNING: Your video card drivers seem not to support Vulkan, switching to Direct3D 12.',
  );
  assert.deepEqual(
    judgeEngine(readRun(lateNotice), handed(['test_a', 'test_p']), clean).faults,
    [`an engine error in ${S_TEST} > test_p:0 (1): row said${declareIt}`],
    'a notice printed once the suites run excuses nothing',
  );

  const refused =
    'Can\'t change "gui_embed_subwindows" while a child window is displayed. Consider hiding all child windows before changing this value.';
  const warnedRun = (body: readonly string[]): string =>
    cannedRun([caseLine(S_TEST, 'test_a', 'STARTED'), ...body, caseLine(S_TEST, 'test_a', 'PASSED', '5ms')]);
  const refusedLines = [
    `WARNING: ${refused}`,
    '   at: set_embedding_subwindows (scene/main/viewport.cpp:4331)',
    '   GDScript backtrace (most recent call first):',
    `       [0] after_test (${S_TEST}:24)`,
  ];
  const warnAdvice = `If the suite prints it on purpose, list its text under "test_a" in the suite's GDHARNESS_EXPECTED_WARNINGS`;
  const warnIt = `. ${warnAdvice}`;
  const warnedUndeclared = judgeEngine(readRun(warnedRun(refusedLines)), handed(['test_a']), clean);
  assert.deepEqual(
    warnedUndeclared.faults,
    [`an engine warning in ${S_TEST} > test_a: ${refused} ${warnAdvice}`],
    'a warning nothing declared fails a passing case',
  );
  assert.deepEqual(warnedUndeclared.passedSuites, [], 'and its suite');
  assert.match(warnedUndeclared.shown.join('\n'), /^WARNING: Can't change "gui_embed_subwindows"/m, 'shown');
  assert.match(warnedUndeclared.shown.join('\n'), /at: set_embedding_subwindows/, 'with where it came from');
  assert.deepEqual(
    judgeEngine(readRun(warnedRun(refusedLines)), handed(['test_a'], {}, { test_a: [refused] }), clean)
      .faults,
    [],
    'a declared warning',
  );
  assert.deepEqual(
    judgeEngine(readRun(warnedRun(refusedLines)), handed(['test_a'], { test_a: [refused] }), clean).faults,
    [
      `an engine warning in ${S_TEST} > test_a: ${refused} ${warnAdvice}`,
      `${S_TEST} > test_a declares the error "${refused}", which it never printed`,
    ],
    'a warning declared as an error is neither',
  );
  assert.deepEqual(
    judgeEngine(readRun(warnedRun([])), handed(['test_a'], {}, { test_a: ['the till is open'] }), clean)
      .faults,
    [`${S_TEST} > test_a declares the warning "the till is open", which it never printed`],
    'a declared warning the case stopped printing',
  );
  assert.deepEqual(
    judgeEngine(readRun(warnedRun(['USER WARNING: pushed from the case'])), handed(['test_a']), clean).faults,
    [`an engine warning in ${S_TEST} > test_a: pushed from the case${warnIt}`],
    'a warning a script pushes',
  );
  const machineWarned = [
    'WARNING: Virtual Machine detected, switching to ANGLE.',
    '     at: DisplayServerMacOS (platform/macos/display_server_macos.mm:3837)',
    'WARNING: a driver said this',
    '     at: initialize (drivers/vulkan/rendering_context_driver_vulkan.cpp:915)',
  ];
  const engineOwn = warnedRun([]).replace(
    'https://godotengine.org',
    [
      'https://godotengine.org',
      ...machineWarned,
      'WARNING: an autoload said this as it started',
      '     at: _ready (scene/main/node.cpp:300)',
    ].join('\n'),
  );
  const outside = judgeEngine(
    readRun(`${engineOwn}\r\nUSER WARNING: and a session hook this as it ended`),
    handed(['test_a']),
    clean,
  );
  assert.deepEqual(
    outside.faults,
    [
      'an engine warning outside every suite: an autoload said this as it started',
      'an engine warning outside every suite: and a session hook this as it ended',
    ],
    'warnings outside every suite',
  );
  assert.deepEqual(outside.passedSuites, [S_TEST], 'charged to no suite');
  const machineInACase = judgeEngine(
    readRun(warnedRun(machineWarned.slice(0, 2))),
    handed(['test_a']),
    clean,
  );
  assert.deepEqual(
    machineInACase.faults,
    [`an engine warning in ${S_TEST} > test_a: Virtual Machine detected, switching to ANGLE. ${warnAdvice}`],
    "a case's own warning is judged wherever the engine raised it",
  );
  const imported = (lines: readonly string[]): string =>
    ['Godot Engine v4.7.2.stable.official.ed1daf0bf - https://godotengine.org', ...lines].join('\n');
  assert.equal(importFault(readRun(imported(['[ 100% ] first_scan_filesystem']))), null, 'a clean import');
  assert.equal(importEnd({ code: 0, signal: null, ended: null }), null, 'an import engine that exited 0');
  assert.equal(
    importEnd({ code: null, signal: 'SIGKILL', ended: null }),
    'the engine was ended by SIGKILL',
    'one ended by a signal has no exit code, and did not exit 0',
  );
  assert.equal(importEnd({ code: null, signal: null, ended: null }), 'the engine was ended by a signal');
  assert.equal(importEnd({ code: 101, signal: null, ended: null }), `the engine exited ${exitNamed(101)}`);
  assert.equal(
    importEnd({ code: 0, signal: null, ended: 'it printed nothing for 300 s' }),
    'it printed nothing for 300 s',
  );
  assert.equal(
    importFault(readRun(imported(['WARNING: res://dot.svg: the image is larger than it can import']))),
    'it printed an engine warning, the first warning "res://dot.svg: the image is larger than it can import"',
    'an import that only warned',
  );
  assert.equal(
    importFault(readRun(imported(['WARNING: first', 'ERROR: second', 'ERROR: third']))),
    'it printed 2 engine errors and an engine warning, the first warning "first"',
    'both, counted apart',
  );
  const reports = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-reports-'));
  try {
    assert.equal(reportsFault(join(reports, 'none')), null, 'a folder never made');
    mkdirSync(join(reports, 'report_1'), { recursive: true });
    assert.equal(reportsFault(reports), null, 'a folder made with nothing in it');
    writeTree(reports, { 'report_1/index.html': '<html/>', 'report_1/results.xml': '<x/>' });
    const turnedOff = `a report the runner had turned off, so the gdUnit4 installed no longer honours a session hook marked off. Report it to gdharness with gdUnit4's version`;
    assert.equal(
      reportsFault(reports),
      `gdUnit4 wrote 2 files into ${reports} (report_1/index.html, report_1/results.xml), ${turnedOff}`,
      'a report written',
    );
    writeTree(reports, { 'report_1/css/a.css': '', 'report_1/css/b.css': '' });
    assert.equal(
      reportsFault(reports),
      `gdUnit4 wrote 4 files into ${reports} (report_1/css/a.css, report_1/css/b.css, report_1/index.html and 1 more), ${turnedOff}`,
      'the first few of many',
    );
  } finally {
    sweep(reports);
  }
  const afterVerdict = cannedRun([
    caseLine(S_TEST, 'test_a', 'STARTED'),
    caseLine(S_TEST, 'test_a', 'PASSED', '5ms'),
    'WARNING: left for a later frame',
    caseLine(S_TEST, 'test_b', 'STARTED'),
    caseLine(S_TEST, 'test_b', 'PASSED', '5ms'),
  ]);
  assert.deepEqual(
    judgeEngine(
      readRun(afterVerdict),
      handed(['test_a', 'test_b'], {}, { test_a: ['left for a later frame'] }),
      clean,
    ).faults,
    [],
    'a warning a case left for a later frame',
  );

  assert.deepEqual(
    judgeEngine(readRun(rows([1])), declaredRows, { code: 0xc0000005, signal: null, ended: null }).faults,
    ['the engine exited 0xC0000005 (STATUS_ACCESS_VIOLATION)'],
    "Windows' status by name",
  );
  assert.equal(exitNamed(-1073741819), '0xC0000005 (STATUS_ACCESS_VIOLATION)', 'signed as well');
  assert.deepEqual(
    judgeEngine(readRun(rows([1])), declaredRows, { code: 100, signal: null, ended: null }).faults,
    ["the engine exited 100 (gdUnit4's code for a case that failed or errored)"],
    "gdUnit4's own code by its meaning, so it does not read as a crash",
  );
  assert.equal(exitNamed(101), "101 (gdUnit4's code for orphan nodes left behind)", 'orphans');
  assert.equal(
    exitNamed(5),
    "5 (a code neither Godot nor gdUnit4 ends with, so most likely a quit(5) in the project's code the engine ran)",
    'a small code nothing of ours ends with is the project asking for it',
  );
  assert.equal(exitNamed(1), '1', "the engine's own failure stays a number");
  assert.equal(exitNamed(255), '255', 'and so does its failure at start');
  assert.equal(exitNamed(70000), '70000', 'a code nothing names stays a number');
  assert.equal(
    judgeEngine(readRun(rows([1])), declaredRows, { code: 0xc000012d, signal: null, ended: null }).starved,
    true,
    'the commit limit is the machine running out',
  );
  const starved = judgeEngine(
    readRun(`${rows([1])}\nERROR: Parameter "mem" is null.\n   at: alloc_static (core/os/memory.cpp:75)`),
    declaredRows,
    clean,
  );
  assert.equal(starved.starved, true, "the allocator's null is too");
  assert.ok(starved.faults.includes('the engine ran out of memory'), starved.faults.join('\n'));
  const sandboxStarved = (printed: string): readonly string[] => readRun(`${rows([1])}\n${printed}`).starved;
  const sandboxLine = 'ERROR: Sandbox construction exception: std::bad_alloc';
  assert.equal(
    sandboxStarved(`${sandboxLine}\n   at: load (src/sandbox.cpp:1039)`).length,
    1,
    'godot-sandbox failing to allocate, LF',
  );
  assert.equal(
    sandboxStarved(
      `${sandboxLine.replace('std::bad_alloc', 'bad allocation')}\r\n   at: load (src\\sandbox.cpp:1039)\r\n`,
    ).length,
    1,
    "MSVC's wording, CRLF and backslashes",
  );
  assert.equal(
    sandboxStarved(`${sandboxLine}\r\n   at: load (src/sandbox.cpp:1039)`).length,
    1,
    'std::bad_alloc, CRLF',
  );
  assert.deepEqual(
    sandboxStarved(`${sandboxLine}\n   at: push_error (core/variant/variant_utility.cpp:1118)`),
    [],
    "another file's location",
  );
  assert.deepEqual(sandboxStarved('caught std::bad_alloc'), [], 'the words alone');
  assert.deepEqual(
    sandboxStarved('ERROR: Sandbox construction exception: invalid ELF\n   at: load (src/sandbox.cpp:1039)'),
    [],
    'an exception that is not an allocation',
  );

  const leaked = judgeEngine(
    readRun(
      `${rows([1])}\nWARNING: ObjectDB instances leaked at exit (run with --verbose for details).\nERROR: 2 resources still in use at exit (run with --verbose for details).`,
    ),
    declaredRows,
    clean,
  );
  assert.deepEqual(
    leaked.faults,
    [
      'the engine exited holding what it should have freed: WARNING: ObjectDB instances leaked at exit (run with --verbose for details).',
      'the engine exited holding what it should have freed: ERROR: 2 resources still in use at exit (run with --verbose for details).',
    ],
    'leaks at exit, each once and not again as an engine error',
  );
  for (const said of [
    'WARNING: 2 ObjectDB instances were leaked at exit (run with `--verbose` for details).',
    'ERROR: 1 resources still in use at exit (run with --verbose for details).',
    'WARNING: 1 RID of type "CanvasItem" was leaked.',
    'WARNING: 3 RIDs of type "CanvasItem" were leaked.',
  ]) {
    assert.deepEqual(
      judgeEngine(readRun(`${rows([1])}\n${said}`), declaredRows, clean).faults,
      [`the engine exited holding what it should have freed: ${said}`],
      said,
    );
  }
  const cycled = [{ script: 'res://cycled.gd', className: 'Cycled', property: 'parts' }];
  const leakedCycled = judgeEngine(
    readRun(
      `${rows([1])}\nWARNING: ObjectDB instances leaked at exit (run with --verbose for details).\nERROR: 2 resources still in use at exit (run with --verbose for details).`,
    ),
    { ...declaredRows, selfTyped: cycled },
    clean,
  );
  assert.deepEqual(
    leakedCycled.faults,
    [
      'the engine exited holding what it should have freed: WARNING: ObjectDB instances leaked at exit (run with --verbose for details).',
      'the engine exited holding what it should have freed: ERROR: 2 resources still in use at exit (run with --verbose for details). Godot never frees a script exporting an array or dictionary typed with its own class once a run has loaded it, and reports it as leaked at exit: res://cycled.gd (Cycled.parts) does, so a run loading it ends with this report whatever else it frees. Typed with a class it extends instead, as Array[Resource], it is freed.',
    ],
    'a script the engine never frees is named once, after the last of the lines it can account for',
  );
  assert.deepEqual(
    judgeEngine(readRun(rows([1])), { ...declaredRows, selfTyped: cycled }, clean).faults,
    [],
    'and a run that reported nothing held at exit says nothing of it',
  );
  const addonScripts = Array.from({ length: 8 }, (_, at) => `res://addons/kit/part_${String(at)}.gd`);
  const REFCOUNTED_SAID =
    'A RefCounted alive at exit is held by a cycle of references (two holding each other, or one holding a lambda that captures it) or by an Object never freed, rather than by a node left out of the tree. A WeakRef on one side of the cycle, or clearing the reference once done, frees it.';
  const verboseLeak = [
    rows([1]),
    'WARNING: 4 ObjectDB instances were leaked at exit (run with `--verbose` for details).',
    'Leaked instance: GDScript:9223372121294505547 - Reference count: 3',
    'Leaked instance: RefCounted:9223372050695979775 - Reference count: 1',
    'Leaked instance: RefCounted:9223372050695979776 - Reference count: 2',
    'Leaked instance: RefCounted:9223372050695979777 - Reference count: 1',
    'Hint: Leaked instances typically happen when nodes are removed from the scene tree.',
    ...addonScripts.slice(0, 4).map((path) => `Resource still in use: ${path} (GDScript)`),
    'Resource still in use: res://game/guide.gd (GDScript)',
    ...addonScripts.slice(4).map((path) => `Resource still in use: ${path} (GDScript)`),
    'Resource still in use: res://game/book.gd (GDScript)',
    'ERROR: 10 resources still in use at exit.',
  ].join('\n');
  assert.deepEqual(
    judgeEngine(readRun(verboseLeak), declaredRows, clean).faults,
    [
      'the engine exited holding what it should have freed: WARNING: 4 ObjectDB instances were leaked at exit.',
      `the engine exited holding what it should have freed: ERROR: 10 resources still in use at exit. The engine named them: objects left alive: 3 RefCounted, 1 GDScript; resources still in use: res://game/guide.gd, res://game/book.gd, ${addonScripts.slice(0, 6).join(', ')}, and 2 more. ${REFCOUNTED_SAID}`,
    ],
    'a verbose run names what was held after the last count',
  );
  for (const said of [
    'WARNING: 1 ObjectDB instance was leaked at exit (run with `--verbose` for details).',
    'WARNING: 1 ObjectDB instance was leaked at exit (run with `--verbose` for details).\nLeaked instance: RefCounted:1 - Reference count: 1',
  ]) {
    assert.deepEqual(judgeEngine(readRun(`${rows([1])}\n${said}`), declaredRows, clean).faults, [], said);
  }
  assert.deepEqual(
    judgeEngine(
      readRun(
        `${rows([1])}\nWARNING: 1 ObjectDB instance was leaked at exit.\nERROR: 1 resources still in use at exit.`,
      ),
      declaredRows,
      clean,
    ).faults,
    ['the engine exited holding what it should have freed: ERROR: 1 resources still in use at exit.'],
    'and what else the engine held still fails',
  );
  assert.deepEqual(
    judgeEngine(
      readRun(
        `${rows([1])}\nWARNING: 1 ObjectDB instance was leaked at exit (run with \`--verbose\` for details).\nLeaked instance: Node:1 - Reference count: 0`,
      ),
      declaredRows,
      clean,
    ).faults,
    [
      'the engine exited holding what it should have freed: WARNING: 1 ObjectDB instance was leaked at exit. The engine named them: objects left alive: 1 Node.',
    ],
    'and says what holds a RefCounted only when one was left',
  );

  const leakLines =
    'WARNING: 1331 ObjectDB instances were leaked at exit (run with `--verbose` for details).\nERROR: 391 resources still in use at exit (run with --verbose for details).';
  const stopped = judgeEngine(readRun(`${rows([1])}\n${WALK_BEGAN}\n${leakLines}`), declaredRows, clean);
  assert.deepEqual(
    [stopped.passed, stopped.faults, stopped.notes],
    [
      true,
      [],
      [
        `${WALK_STOPPED_SENTENCE} It said: WARNING: 1331 ObjectDB instances were leaked at exit (run with \`--verbose\` for details). ERROR: 391 resources still in use at exit (run with --verbose for details).`,
      ],
    ],
    'a walk that stopped part way notes its leaks',
  );
  assert.match(WALK_STOPPED_SENTENCE, /godot#117991, fixed in 4\.8 by godot#120976/);
  for (const [said, around] of [
    ['a walk that cleared every script', `${WALK_BEGAN}\n${leakLines}\n${WALK_ENDED}`],
    ['a run without the markers', leakLines],
    ['the oldest marker alone', `${leakLines}\n${WALK_ENDED}`],
  ] as const) {
    const judged = judgeEngine(readRun(`${rows([1])}\n${around}`), declaredRows, clean);
    assert.deepEqual(
      [judged.passed, judged.faults.length, judged.notes],
      [false, 2, []],
      `${said} counts its leaks: ${judged.faults.join('\n')}`,
    );
  }
  assert.deepEqual(
    judgeEngine(readRun(`${rows([1])}\n${WALK_BEGAN}`), declaredRows, clean).notes,
    [],
    'and a stopped walk with nothing reported notes nothing',
  );
  assert.deepEqual(
    [
      walkStoppedPartWay([WALK_BEGAN]),
      walkStoppedPartWay([WALK_BEGAN, WALK_ENDED]),
      walkStoppedPartWay([WALK_ENDED, WALK_BEGAN]),
      walkStoppedPartWay([]),
    ],
    [true, false, false, false],
  );

  const shortOfCases = judgeEngine(readRun(rows([1])), handed(['test_a', 'test_c'], {}), clean);
  assert.deepEqual(
    shortOfCases.faults,
    [
      `${S_TEST} closed without running test_c`,
      `${S_TEST} ran test_p, which gdharness did not read as cases of it to run here, so its plan of the cases was wrong`,
      `an engine error in ${S_TEST} > test_p:0 (1): row said${declareIt}`,
    ],
    'a case planned and never run, and one run unplanned',
  );

  const elsewhere = judgeEngine(
    readRun(rows([1])),
    {
      suites: [...declaredRows.suites, { path: 'res://tests/other_test.gd', cases: ['test_x'] }],
      expected: declaredRows.expected,
    },
    clean,
  );
  assert.deepEqual(
    elsewhere.faults,
    ['res://tests/other_test.gd never started'],
    'a suite handed over and never opened',
  );
  assert.deepEqual(elsewhere.passedSuites, [S_TEST], 'the other one still passed');

  const hooked = judgeEngine(
    readRun(
      cannedRun(
        [caseLine(S_TEST, 'test_a', 'STARTED'), caseLine(S_TEST, 'test_a', 'PASSED', '5ms')],
        'FAILED',
      ),
    ),
    handed(['test_a']),
    clean,
  );
  assert.deepEqual(
    hooked.faults,
    [`${S_TEST} reported FAILED with every case passing, so a hook failed`],
    'a failing before or after',
  );

  const failing = judgeEngine(
    readRun(
      cannedRun(
        [
          caseLine(S_TEST, 'test_a', 'STARTED'),
          caseLine(S_TEST, 'test_a', 'FAILED', '5ms'),
          '  Report:',
          '  Expecting: 2 but was 1',
          '',
          'an unrelated line',
        ],
        'FAILED',
      ),
    ),
    handed(['test_a']),
    { code: 100, signal: null, ended: null },
  );
  assert.deepEqual(
    failing.faults,
    [`${S_TEST} > test_a failed: FAILED: ${S_TEST}:1`],
    "gdUnit4's 100 beside a failed case adds nothing to the case's own failure",
  );

  const nothing = judgeEngine(
    readRun(
      [
        'Godot Engine v4.7.2.stable.official - https://godotengine.org',
        'Executed test suites: (0/0)',
        'Executed test cases : (0/0)',
        ' Exit code: 0',
      ].join('\r\n'),
      [parseJUnit('<testsuites></testsuites>')],
    ),
    { suites: [], expected: { errors: {}, warnings: {} } },
    clean,
  );
  assert.deepEqual(nothing.faults, ['the run executed no test case at all, whatever it exited with']);

  const unloadable = judgeEngine(
    readRun(
      [
        'Script errors were detected during test discovery!',
        '  Parse Error: Unexpected "}".',
        '  at res://tests/bad_test.gd:3',
        'Executed test cases : (0/0)',
      ].join('\n'),
      [parseJUnit('<testsuites></testsuites>')],
    ),
    { suites: [], expected: { errors: {}, warnings: {} } },
    { code: 105, signal: null, ended: null },
  );
  assert.deepEqual(unloadable.faults, [
    "the engine exited 105 (gdUnit4's code for scripts that did not compile)",
    'gdUnit4 could not load res://tests/bad_test.gd:3: Parse Error: Unexpected "}"., so it ran nothing',
    'the run executed no test case at all, whatever it exited with',
  ]);

  const ended = judgeEngine(
    readRun([`Run Test Suite: ${S_TEST}`, caseLine(S_TEST, 'test_a', 'STARTED')].join('\n')),
    handed(['test_a']),
    { code: 1, signal: null, ended: 'the engine printed nothing for 300 s, so it was ended' },
  );
  assert.deepEqual(ended.faults, [
    'the engine printed nothing for 300 s, so it was ended',
    'the run wrote no JUnit report',
    `${S_TEST} never finished`,
  ]);
  assert.match(ended.shown.join('\n'), /test_a STARTED$/, 'a run cut short shows how it ended');
}
