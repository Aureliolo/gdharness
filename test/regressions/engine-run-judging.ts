import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WALK_BEGAN, WALK_ENDED, WALK_STOPPED_SENTENCE, walkStoppedPartWay } from '../../src/engine-leaks.js';
import { howItEnded } from '../../src/engine-run.js';
import type { LogEntry } from '../../src/game-log.js';
import { CRASH_HEADER, caseLineOf, GameLog, suiteOpenedBy } from '../../src/game-log.js';
import { parseJUnit, suitesPrinted } from '../../src/junit.js';
import {
  COMPILED_SAID,
  exitNamed,
  judgeCompile,
  judgeEngine,
  readExpected,
  rowsAcross,
  withNestedErrors,
} from '../../src/suite-judge.js';
import { importEnd, importFault, reportsFault } from '../../src/suite-run.js';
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

  // An engine that printed nothing says so, and one that died on a Windows exception says how much
  // memory was free as it ended, which tells a machine that ran out from a fault in the engine.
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

  // Under the function, which is what the constant is keyed by, and not the row that printed it.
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

  // A windowed engine on a Windows runner without a Vulkan surface: Godot probes the driver, says
  // so in two errors and a fallback, and runs its cases on the next one.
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

  // A warning a case prints is judged as an error is, against its own declarations: Godot answers
  // some refused changes with nothing else, and the run that printed this one passed while the root
  // went on embedding windows for every later suite.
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
  // Outside every suite a warning is the project's, from an autoload or a session hook, unless the
  // engine's platform layer or a driver raised it, which is the machine: a macOS runner's virtual
  // GPU warns as the display server starts.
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
  // The import engine opens no suite, so everything it warns is outside one.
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
  // The reports are turned off by marking their hooks, and only a file in the reports folder shows
  // that gdUnit4 stopped reading the mark.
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
  // Credited as an error is: one printed after a case's verdict is that case's while another follows.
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
  // As the engine words them now, one instance in the singular. A RID made through a server and
  // never freed is reported by the server alone, with no object counted beside it.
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
  // A verbose engine names what it held: objects counted by class, most first, and the resources
  // still in use with the project's own before its addons', eight named and the rest counted.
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
  // The one RefCounted a threaded load still running at quit leaves is no fault, alone or named.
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

  // Below 4.8 the runner's markers say whether the engine's shutdown cleared every script. One that
  // stopped part way reports what it never reached, so its leaks are noted and not counted. A walk
  // that went whole, or a run without the markers, as on 4.8, counts them.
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

  // No suite opened, as an engine handed none prints: one that opened a suite it was not handed
  // is a fault of its own.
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

/**
 * A crash is read from the report Godot's crash handler printed rather than from the exit code: a
 * windowed engine on Windows that crashed this way exited 5, and the run was said to have called
 * quit(5). A crash inside the engine's report on its call queue overflowing is named as the
 * overflow, from the frames of the build that has them or from the line only that report prints.
 */
/**
 * The judge names what went wrong where no reading of the handed suites reaches it: a suite the
 * engine ran unasked, a row tried again, a case the engine ended in, a line of a size that stalled
 * the reader, and a project error quoting the engine's leak report.
 */
export function testAJudgedRunNamesWhatNoHandedSuiteShows(): void {
  const clean = { code: 0, signal: null, ended: null };
  const header = 'Godot Engine v4.7.2.stable.official - https://godotengine.org';
  const handed = (cases: readonly string[], expected: Record<string, readonly string[]> = {}) => ({
    suites: [{ path: S_TEST, cases }],
    expected: { errors: { [S_TEST]: expected }, warnings: {} },
  });

  const other = 'res://tests/other_test.gd';
  const closed = (verdict: string): string =>
    `Statistics: 1 test cases | 0 errors | 0 failures | 0 flaky | 0 skipped | 0 orphans | ${verdict} 5ms`;
  const unasked = [
    header,
    `Run Test Suite: ${S_TEST}`,
    caseLine(S_TEST, 'test_a', 'STARTED'),
    caseLine(S_TEST, 'test_a', 'PASSED', '5ms'),
    closed('PASSED'),
    `Run Test Suite: ${other}`,
    caseLine(other, 'test_b', 'STARTED'),
    caseLine(other, 'test_b', 'FAILED', '5ms'),
    closed('FAILED'),
    '',
    'Executed test suites: (2/2)',
    'Executed test cases : (2/2)',
    ' Exit code: 100',
  ].join('\r\n');
  const ranUnasked = judgeEngine(readRun(unasked), handed(['test_a']), { ...clean, code: 100 });
  assert.deepEqual(
    ranUnasked.faults,
    [`${other} ran here, which gdharness did not hand this engine, so its plan of the suites was wrong`],
    'a suite nothing handed the engine fails the run it ran in',
  );
  assert.equal(ranUnasked.passed, false);
  assert.deepEqual(ranUnasked.passedSuites, [S_TEST], 'and the suite that was handed still passed');

  const row = 'test_p:0 (1)';
  const retried = readRun(
    cannedRun([
      caseLine(S_TEST, row, 'STARTED'),
      caseLine(S_TEST, row, 'FAILED (retry 1)', '3ms'),
      caseLine(S_TEST, row, 'STARTED'),
      caseLine(S_TEST, row, 'PASSED', '3ms'),
    ]),
  );
  assert.deepEqual(
    retried.suites.get(S_TEST)?.cases.map((ran) => [ran.row, ran.verdict]),
    [
      [0, 'FAILED'],
      [0, 'PASSED'],
    ],
    'both tries of the row are read',
  );
  const dealtRows = [{ path: S_TEST, cases: ['test_p'], rows: { test_p: { only: [0] } } }];
  assert.deepEqual(
    rowsAcross([{ handed: dealtRows, printed: retried }]),
    [],
    'a row one engine tried twice ran in one engine',
  );
  assert.deepEqual(
    rowsAcross([
      { handed: dealtRows, printed: retried },
      { handed: dealtRows, printed: retried },
    ]).map((fault) => fault.fault),
    [`${S_TEST} > test_p ran row 0 in more than one engine`],
    'and a row two engines ran is still said',
  );

  const endedIn = (...printed: string[]): string =>
    [header, `Run Test Suite: ${S_TEST}`, caseLine(S_TEST, 'test_a', 'STARTED'), ...printed].join('\r\n');
  const killed = { code: null, signal: 'SIGSEGV', ended: null };
  const ended = [
    'the engine was ended by SIGSEGV',
    'the run wrote no JUnit report',
    `${S_TEST} never finished`,
  ];
  assert.deepEqual(
    judgeEngine(
      readRun(endedIn('ERROR: the store is closed')),
      handed(['test_a'], { test_a: ['the store is closed', 'said later'] }),
      killed,
    ).faults,
    ended,
    'a case the engine ended in printed what it declares, and owes nothing it had yet to print',
  );
  assert.deepEqual(
    judgeEngine(readRun(endedIn('ERROR: nobody declared this')), handed(['test_a']), killed).faults,
    [
      ...ended,
      `an engine error in ${S_TEST} > test_a: nobody declared this. If the suite prints it on purpose, list its text under "test_a" in the suite's GDHARNESS_EXPECTED_ERRORS`,
    ],
    'and an error it does not declare is still said',
  );

  const long = (line: string): { printed: ReturnType<typeof readRun>; ms: number } => {
    const began = performance.now();
    const printed = readRun(
      cannedRun([caseLine(S_TEST, 'test_a', 'STARTED'), line, caseLine(S_TEST, 'test_a', 'PASSED', '5ms')]),
    );
    return { printed, ms: performance.now() - began };
  };
  // Seconds where each took the better part of a minute, and far inside them on any machine.
  // Blanks with a letter after them: the pattern that stalled tried every blank as the text's end.
  const spaced = `said${' '.repeat(200_000)}x`;
  const blanks = long(`ERROR: ${spaced}   `);
  assert.deepEqual(
    blanks.printed.errors.map((error) => [error.text === spaced, error.text.length, error.during]),
    [[true, spaced.length, 'test_a']],
    'an error is read whole, without the blanks after it',
  );
  assert.ok(blanks.ms < 5000, `a line of 200,000 blanks is read in ${blanks.ms.toFixed(0)} ms`);
  const warned = long(`WARNING: ${spaced}   `);
  assert.deepEqual(
    warned.printed.errors.map((error) => [error.text === spaced, error.warning]),
    [[true, true]],
    'and a warning as an error is',
  );
  assert.ok(warned.ms < 5000, `a warning of 200,000 blanks is read in ${warned.ms.toFixed(0)} ms`);
  const paths = long(`${'res://a.gd > '.repeat(20_000)}x`);
  assert.deepEqual(
    paths.printed.suites.get(S_TEST)?.cases.map((ran) => ran.name),
    ['test_a'],
    'a line naming a script many times and closing on no verdict is no case',
  );
  assert.ok(paths.ms < 5000, `a line naming a script 20,000 times is read in ${paths.ms.toFixed(0)} ms`);
  assert.deepEqual(
    readRun(
      cannedRun([
        caseLine(S_TEST, 'test PASSED once', 'STARTED'),
        `  ${S_TEST} > test PASSED once FAILED (retry 2) 1min 2s 3ms   `,
      ]),
    )
      .suites.get(S_TEST)
      ?.cases.map((ran) => [ran.name, ran.verdict, ran.seconds]),
    [['test PASSED once', 'FAILED', 62.003]],
    'a case line is read from its end, so a name holding a verdict is the name',
  );

  const quoting = 'the editor said: 2 resources still in use at exit';
  const leak = 'ERROR: 2 resources still in use at exit (run with --verbose for details).';
  const quoted = (after: readonly string[]): string =>
    [
      cannedRun([
        caseLine(S_TEST, 'test_a', 'STARTED'),
        `ERROR: ${quoting}`,
        caseLine(S_TEST, 'test_a', 'PASSED', '5ms'),
      ]),
      ...after,
    ].join('\r\n');
  assert.deepEqual(
    judgeEngine(readRun(quoted([])), handed(['test_a'], { test_a: [quoting] }), clean).faults,
    [],
    "a project's error quoting the engine's report is the error its case declares",
  );
  const leaked = judgeEngine(readRun(quoted([leak])), handed(['test_a'], { test_a: [quoting] }), clean);
  assert.deepEqual(
    leaked.faults.map((fault) => fault.slice(0, 60 + leak.length)),
    [`the engine exited holding what it should have freed: ${leak}`.slice(0, 60 + leak.length)],
    "and the engine's own line is still what it held",
  );
}

export function testACrashIsReadFromTheCrashHandlersReport(): void {
  const handed = {
    suites: [{ path: S_TEST, cases: ['test_a', 'test_b'] }],
    expected: { errors: {}, warnings: {} },
  };
  const report = (build: string, frames: readonly string[]): string[] => [
    '================================================================',
    'CrashHandlerException: Program crashed with signal 11',
    `Engine version: Godot Engine v4.7.2.stable.official (${build})`,
    'Dumping the backtrace. Please include this when reporting the bug on: https://github.com/godotengine/godot/issues',
    'Load address: 7ff557fc0000',
    '[1] 7ff69c094d61 (main+40d4d61) - no debug info in PE/COFF executable',
    ...frames.map(
      (frame, at) => `[${String(at + 2)}] 7ff69baeb734 (${frame}) - no debug info in PE/COFF executable`,
    ),
    '-- END OF C++ BACKTRACE --',
    '================================================================',
  ];
  // Cut off in its second case, as a crash leaves it: no suite statistics and no summary.
  const ran = (...after: string[]): string =>
    [
      'Godot Engine v4.7.2.stable.official - https://godotengine.org',
      `\u001b[38;2;0;206;209mRun Test Suite: \u001b[0m\u001b[38;2;250;235;215m${S_TEST}\u001b[0m`,
      caseLine(S_TEST, 'test_a', 'STARTED'),
      caseLine(S_TEST, 'test_a', 'PASSED', '5ms'),
      caseLine(S_TEST, 'test_b', 'STARTED'),
      ...after,
    ].join('\r\n');
  const exited5 = { code: 5, signal: null, ended: null, freeBytes: 2.5 * 1024 ** 3 };
  const during = `while ${S_TEST} > test_b ran`;
  const overflow = `the engine's call queue overflowed ${during}: something queued deferred calls without end within one frame, most often a layout that changes the size it is laid out from in a deferred handler, so the frame never ends`;

  const official = 'ed1daf0bf001b61586d9930840f2f1394092c079';
  const queueFrames = ['main+3b2b734', 'main+3e0f4aa', 'main+3e1082a', 'main+3e0e831'];
  const inTheReport = judgeEngine(readRun(ran(...report(official, queueFrames))), handed, exited5).faults;
  assert.ok(
    inTheReport.includes(
      `the engine crashed ${during}, its crash handler reporting signal 11, with 2.5 GB of memory free as it ended`,
    ),
    inTheReport.join('\n'),
  );
  // The report is the crash, whatever code reached the judge: one cut to its low byte can read 0.
  const exited0 = { code: 0, signal: null, ended: null };
  const reportedBesideZero = judgeEngine(readRun(ran(...report(official, queueFrames))), handed, exited0);
  assert.ok(
    reportedBesideZero.faults.includes(`the engine crashed ${during}, its crash handler reporting signal 11`),
    reportedBesideZero.faults.join('\n'),
  );
  assert.deepEqual(
    judgeCompile(readRun([COMPILED_SAID, ...report(official, queueFrames)].join('\r\n')), exited0),
    ['the engine crashed, its crash handler reporting signal 11'],
    'and a compile check that crashed after compiling is no clean one',
  );
  assert.ok(
    inTheReport.includes(`${overflow}, and the engine crashed reporting the overflow`),
    inTheReport.join('\n'),
  );
  assert.ok(!inTheReport.some((fault) => fault.includes('quit(5)')), inTheReport.join('\n'));
  // Windows' handler for an exception names no signal.
  const unsignalled = report(official, []).map((line) =>
    line.replace('Program crashed with signal 11', 'Program crashed'),
  );
  const exception = judgeEngine(readRun(ran(...unsignalled)), handed, exited5).faults;
  assert.deepEqual(
    exception.filter((fault) => fault.startsWith('the engine')),
    [`the engine crashed ${during}, with 2.5 GB of memory free as it ended`],
    exception.join('\n'),
  );

  // The same frames under another build are other code, so only the crash is said.
  const elsewhere = judgeEngine(readRun(ran(...report('0'.repeat(40), queueFrames))), handed, exited5).faults;
  assert.ok(
    elsewhere.some((fault) => fault.startsWith(`the engine crashed ${during}`)),
    elsewhere.join('\n'),
  );
  assert.ok(!elsewhere.some((fault) => fault.includes('call queue')), elsewhere.join('\n'));
  // And one of the two frames alone is a crash somewhere else in the build.
  const oneFrame = judgeEngine(readRun(ran(...report(official, ['main+3e0f4aa']))), handed, exited5).faults;
  assert.ok(!oneFrame.some((fault) => fault.includes('call queue')), oneFrame.join('\n'));

  // A queue of callables the report does not crash on overflows for ever, printing the line only
  // that report prints, until the engine is ended for it.
  const silence = 'the engine printed nothing for 60 s';
  const endless = judgeEngine(readRun(ran('Object was deleted while awaiting a callback.')), handed, {
    code: null,
    signal: null,
    ended: silence,
  }).faults;
  assert.ok(endless.includes(silence), endless.join('\n'));
  assert.ok(endless.includes(overflow), endless.join('\n'));
}

/**
 * A row gdUnit4 skips because its data does not fit the case fails the run. gdUnit4 prints the row
 * passed and then a report saying it was skipped, and a run with other cases passing beside it was
 * called passed. The lines are gdUnit4's own, captured from a real run of rows a function returned.
 */
export function testARowSkippedForItsDataIsNoPass(): void {
  const clean = { code: 0, signal: null, ended: null };
  const handed = {
    suites: [{ path: S_TEST, cases: ['test_a', 'test_p'] }],
    expected: { errors: {}, warnings: {} },
  };
  const row = (index: number, value: number, skipped: boolean): string[] => [
    caseLine(S_TEST, `test_p:${String(index)} (${String(value)})`, 'STARTED'),
    caseLine(S_TEST, `test_p:${String(index)} (${String(value)})`, 'PASSED', '0ms'),
    ...(skipped
      ? [
          '  \u001b[38;2;0;206;209m\u001b[1m\u001b[4mReport:\u001b[0m',
          '  \u001b[38;2;128;128;128m\u001b[38;2;255;69;0mThis test is skipped!\u001b[0m',
          "  Reason: '\u001b[38;2;30;144;255m",
          `The test data set at index (${String(index)}) does not match the expected test parameters:`,
          '\ttest function: \u001b[38;2;255;250;250mfunc test...(a: int,b: int)\u001b[0m\u001b[38;2;30;144;255m',
          `\ttest input values: \u001b[38;2;255;250;250m[${String(value)}]\u001b[0m\u001b[38;2;30;144;255m`,
          "\u001b[0m'",
          '\u001b[0m\u001b[38;2;128;128;128m\u001b[0m',
        ]
      : []),
  ];
  const run = (skipped: boolean): string =>
    cannedRun([
      caseLine(S_TEST, 'test_a', 'STARTED'),
      caseLine(S_TEST, 'test_a', 'PASSED', '5ms'),
      ...row(0, 1, skipped),
      ...row(1, 3, skipped),
    ]);
  const fitting = judgeEngine(readRun(run(false)), handed, clean);
  assert.deepEqual([fitting.faults, fitting.passedSuites], [[], [S_TEST]], 'rows that ran pass');
  const reason = (index: number, value: number): string =>
    `The test data set at index (${String(index)}) does not match the expected test parameters:\n\ttest function: func test...(a: int,b: int)\n\ttest input values: [${String(value)}]`;
  assert.deepEqual(
    readRun(run(true)).mismatched,
    [
      { suite: S_TEST, name: 'test_p:0 (1)', reason: reason(0, 1) },
      { suite: S_TEST, name: 'test_p:1 (3)', reason: reason(1, 3) },
    ],
    'each skipped row with the reason gdUnit4 gave',
  );
  const skipped = judgeEngine(readRun(run(true)), handed, clean);
  assert.deepEqual(
    skipped.faults,
    [
      `${S_TEST} > test_p:0 (1) never ran: gdUnit4 skipped it, saying "${reason(0, 1)}"`,
      `${S_TEST} > test_p:1 (3) never ran: gdUnit4 skipped it, saying "${reason(1, 3)}"`,
    ],
    'rows skipped beside a case that passed',
  );
  assert.deepEqual(skipped.passedSuites, [], 'and the suite did not pass');

  // A case gdUnit4 cannot run as declared is printed the same way with its reason on one line, and
  // a case skipped with do_skip prints its own reason there, which is no pass either.
  const declaredRun = (skipReason: string): string =>
    cannedRun([
      caseLine(S_TEST, 'test_a', 'STARTED'),
      caseLine(S_TEST, 'test_a', 'PASSED', '0ms'),
      '  \u001b[38;2;0;206;209m\u001b[1m\u001b[4mReport:\u001b[0m',
      '  \u001b[38;2;128;128;128m\u001b[38;2;255;69;0mThis test is skipped!\u001b[0m',
      `  Reason: '\u001b[38;2;30;144;255m${skipReason}\u001b[0m'`,
      '\u001b[0m\u001b[38;2;128;128;128m\u001b[0m',
      caseLine(S_TEST, 'test_p', 'STARTED'),
      caseLine(S_TEST, 'test_p', 'PASSED', '5ms'),
    ]);
  const typo = `Unknown test case argument's ["value"] found.`;
  const unrunnable = judgeEngine(readRun(declaredRun(typo)), handed, clean);
  assert.deepEqual(
    [unrunnable.faults, unrunnable.passedSuites],
    [[`${S_TEST} > test_a never ran: gdUnit4 skipped it, saying "${typo}"`], []],
    'a case gdUnit4 cannot run as declared',
  );
  const onPurpose = judgeEngine(readRun(declaredRun('not yet')), handed, clean);
  assert.deepEqual(
    [onPurpose.faults, onPurpose.passedSuites],
    [[`${S_TEST} > test_a never ran: gdUnit4 skipped it, saying "not yet"`], []],
    'a case skipped with do_skip',
  );

  // The reason belongs to the case it is printed under. After the suite's statistics line no case is
  // open, so the same lines are no one's skip, and the line is read as the stray it is.
  const afterClose = readRun(
    [
      `Run Test Suite: ${S_TEST}`,
      caseLine(S_TEST, 'test_a', 'STARTED'),
      caseLine(S_TEST, 'test_a', 'PASSED', '0ms'),
      'Statistics: 1 test cases | 0 errors | 0 failures | 0 flaky | 0 skipped | 0 orphans | PASSED 1ms',
      `  Reason: '${typo}'`,
      "  The test data set at index (0) does not match the expected test parameters: a, b\n'",
      'ERROR: said after the close',
    ].join('\n'),
  );
  assert.deepEqual(
    [afterClose.unrunnable, afterClose.mismatched, afterClose.errors.map((error) => error.suite)],
    [[], [], [null]],
    'a skip reason printed after the suite closed',
  );
}

/**
 * The console lines of gdUnit4 and the engine's crash handler are known once, and every reader of
 * one answers alike: the judge, the progress reader and the game log.
 */
export function testEveryReaderOfTheConsoleKnowsALineAlike(): void {
  const clean = { code: 0, signal: null, ended: null };
  const lines: readonly [string, string, string | null][] = [
    ['  res://tests/s_test.gd > test_a FAILED 5ms', 'test_a', 'FAILED'],
    ['  res://tests/s_test.gd > test_a:1 (x, y) FAILED (retry 2) 1min 2s 30ms', 'test_a:1 (x, y)', 'FAILED'],
    ['  res://tests/s_test.gd > test_a FLAKY (2 retries) 9ms', 'test_a', 'FLAKY'],
    ['  res://tests/s_test.gd > test_a WARNING 5ms', 'test_a', 'WARNING'],
    ['  res://tests/s_test.gd > test_a ERROR 5ms', 'test_a', null],
    ['  res://tests/S_Test.cs > test_a FAILED 5ms', 'test_a', null],
  ];
  for (const [line, name, verdict] of lines) {
    const read = caseLineOf(line);
    assert.deepEqual(
      [read?.name, read?.verdict ?? null],
      verdict === null ? [undefined, null] : [name, verdict],
      `the case line ${line}`,
    );
    const progress = suitesPrinted([
      `Run Test Suite: ${S_TEST}`,
      line,
      'Statistics: 1 test cases | 0 errors | 1 failures | 0 flaky | 0 skipped | 0 orphans | FAILED 5ms',
    ]).finished[0]?.failed;
    assert.deepEqual(
      progress,
      verdict === 'FAILED' ? [name] : [],
      `the progress reader reads ${line} as the shared reader does`,
    );
    const log = new GameLog();
    log.append('stderr', `ERROR: bad\n${line}\n`);
    assert.deepEqual(
      log.all[0]?.detail ?? [],
      verdict === null ? [line.trim()] : [],
      `the game log takes ${line} as detail of the error above it only when it is no case line`,
    );
  }

  const coloured = '\u001b[38;2;0;206;209mRun Test Suite: \u001b[0mres://my tests/ticket_test.gd';
  assert.equal(
    suiteOpenedBy(coloured),
    null,
    'a line holding the colour codes is not stripped by the reader',
  );
  assert.deepEqual(
    [
      suiteOpenedBy('Run Test Suite: res://my tests/ticket_test.gd'),
      suiteOpenedBy('Run Test Suite: res://a.cs'),
    ],
    ['res://my tests/ticket_test.gd', null],
    'a suite path holding a space, and a script that is no GDScript',
  );
  assert.deepEqual(
    [...readRun(`${coloured}\n`).suites.keys()],
    ['res://my tests/ticket_test.gd'],
    'the judge opens the suite of a line the progress reader opens',
  );
  assert.deepEqual(
    suitesPrinted([
      'prefix Run Test Suite: res://a_test.gd',
      'Statistics: 0 test cases | 0 errors | 0 failures',
    ]).finished.map((suite) => suite.path),
    ['res://a_test.gd'],
    'and the progress reader opens the suite of a line after other text, which the judge does too',
  );
  assert.deepEqual([...readRun('x Run Test Suite: res://a_test.gd\n').suites.keys()], ['res://a_test.gd']);

  const handed = { suites: [{ path: S_TEST, cases: ['test_a'] }], expected: { errors: {}, warnings: {} } };
  for (const header of [
    'CrashHandlerException: Program crashed with signal 11',
    'handle_crash: Program crashed with signal 11',
  ]) {
    const crashed = judgeEngine(readRun(`${header}\nbacktrace\n`), handed, clean).faults[0];
    assert.equal(
      crashed,
      'the engine crashed, its crash handler reporting signal 11',
      `the judge knows ${header}`,
    );
    const log = new GameLog();
    log.append('stderr', `${header}\n  frame 1\n`);
    assert.deepEqual(
      [log.all.length, log.all[0]?.severity, log.all[0]?.detail],
      [1, 'error', ['frame 1']],
      `the game log knows ${header}`,
    );
  }
  assert.ok(CRASH_HEADER.test('handle_crash: Program crashed'), 'a handler naming no signal');
  assert.ok(!CRASH_HEADER.test('segfault_handler: Program crashed'), 'and no other handler');
  const other = new GameLog();
  other.append('stderr', 'segfault_handler: Program crashed with signal 11\n');
  assert.equal(other.count('error'), 0, 'the game log and the judge agree on a handler neither knows');
  assert.ok(
    !judgeEngine(readRun('segfault_handler: Program crashed with signal 11\n'), handed, clean).faults.some(
      (fault) => fault.includes('crash handler'),
    ),
  );
}

/**
 * A Windows exit status is named once. The judge names it in hex with its name, and a sentence about
 * an engine that ended with it says what it means, whichever side of the pair knew it first.
 */
export function testAWindowsExitStatusIsNamedTheSameEverywhere(): void {
  const statuses: readonly [number, string, string][] = [
    [0xc0000005, 'STATUS_ACCESS_VIOLATION', 'a crash on an access violation'],
    [0xc00000fd, 'STATUS_STACK_OVERFLOW', 'a crash on a stack overflow'],
    [0xc0000374, 'STATUS_HEAP_CORRUPTION', 'a crash on a corrupted heap'],
    [0xc0000017, 'STATUS_NO_MEMORY', 'a crash with no memory left'],
    [0xc0000142, 'STATUS_DLL_INIT_FAILED', 'a start that failed in a library it needs'],
    [
      0xc06d007e,
      'a module that could not be found (VcppException)',
      'a start that failed on a missing module',
    ],
  ];
  for (const [code, name, meaning] of statuses) {
    const hex = `0x${code.toString(16).toUpperCase()}`;
    assert.equal(exitNamed(code), `${hex} (${name})`, `the judge names ${hex}`);
    assert.equal(exitNamed(Math.trunc(code)), `${hex} (${name})`, `and ${hex} signed`);
    assert.equal(
      howItEnded({ exitCode: code, exitSignal: null, failure: null }),
      `exit code ${hex}, ${meaning}`,
      `a sentence about the run names ${hex}`,
    );
  }
  assert.equal(exitNamed(0xc0000123), '3221225763', 'a status neither names is left as a number');
  assert.equal(
    howItEnded({ exitCode: 0xc0000123, exitSignal: null, failure: null }),
    'exit code 0xC0000123, a Windows error status',
  );
}

/**
 * How an engine's end is told: by the signal that ended it, by what stopped it, by the orphans the
 * runner named and by the version it printed, in the run and in the compile check alike.
 */
export function testAnEnginesEndIsJudgedByItsSignalItsOrphansAndItsVersion(): void {
  const handed = {
    suites: [{ path: S_TEST, cases: ['test_a'] }],
    expected: { errors: {}, warnings: {} },
  };
  const passing = [caseLine(S_TEST, 'test_a', 'STARTED'), caseLine(S_TEST, 'test_a', 'PASSED', '5ms')];
  const printed = readRun(cannedRun(passing, 'PASSED', 1));
  const judged = (end: Partial<{ code: number | null; signal: string | null; ended: string | null }>) =>
    judgeEngine(printed, handed, { code: null, signal: null, ended: null, ...end });
  assert.deepEqual(judged({ signal: 'SIGSEGV' }).faults, ['the engine was ended by SIGSEGV']);
  assert.deepEqual(judged({}).faults, ['the engine was ended by a signal'], 'a signal that is not named');
  assert.deepEqual(
    judgeEngine(printed, handed, { code: null, signal: 'SIGSEGV', ended: null, freeBytes: 2.5 * 1024 ** 3 })
      .faults,
    ['the engine was ended by SIGSEGV, with 2.5 GB of memory free as it ended'],
  );
  assert.deepEqual(
    judged({ signal: 'SIGKILL', ended: 'it printed nothing for 30 s, so it was ended' }).faults,
    ['it printed nothing for 30 s, so it was ended'],
    'what gdharness ended it for is said instead of the signal that followed',
  );
  assert.deepEqual(judged({ code: 0 }).faults, [], 'an engine that exited 0 after passing');

  const orphan =
    'gdharness orphans: res://tests/s_test.gd > test_a left 2: Timer, Node "Board" of res://board.gd';
  const leaking = readRun(cannedRun([...passing, orphan], 'PASSED', 1));
  const left = judgeEngine(leaking, handed, { code: 101, signal: null, ended: null });
  assert.deepEqual(
    [left.faults, left.passedSuites, left.passed],
    [
      [
        `${S_TEST} > test_a left 2 nodes neither freed nor in the tree, which gdUnit4 counts as orphans: Timer, Node "Board" of res://board.gd. Free each one, or make it with auto_free(), which frees it once the case is over.`,
      ],
      [],
      false,
    ],
    'the orphans the runner named explain gdUnit4 ending on 101, so the exit adds no fault',
  );
  assert.deepEqual(
    judged({ code: 101 }).faults,
    ["the engine exited 101 (gdUnit4's code for orphan nodes left behind)"],
    'a 101 with no orphan named is a fault of its own',
  );
  assert.deepEqual(
    judged({ code: 100 }).faults,
    ["the engine exited 100 (gdUnit4's code for a case that failed or errored)"],
    'and so is a 100 with no case failed',
  );

  const version = (said: string | null) =>
    judgeEngine(
      readRun(
        said === null
          ? cannedRun(passing, 'PASSED', 1).split('\r\n').slice(1).join('\r\n')
          : cannedRun(passing, 'PASSED', 1).replace('v4.7.2.stable.official', `v${said}`),
      ),
      { ...handed, godotVersion: '4.7.2' },
      { code: 0, signal: null, ended: null },
    ).faults;
  assert.deepEqual(version('4.7.2.stable.official'), [], 'a build of the version asked for');
  assert.deepEqual(version('4.6.1.stable.official'), [
    'the engine that ran is Godot 4.6.1.stable.official, not the 4.7.2 --godot-version asks for',
  ]);
  assert.deepEqual(version(null), [
    'the engine printed no version as it started, so it cannot be told to be Godot 4.7.2',
  ]);

  const compiled = (lines: readonly string[]) => readRun(`${lines.join('\n')}\n`);
  const compiledOk = [COMPILED_SAID];
  const none = { code: 0, signal: null, ended: null };
  assert.deepEqual(judgeCompile(compiled(compiledOk), none), [], 'a clean compile');
  assert.deepEqual(judgeCompile(compiled(compiledOk), { code: null, signal: 'SIGKILL', ended: null }), [
    'the engine was ended by SIGKILL',
  ]);
  assert.deepEqual(judgeCompile(compiled(compiledOk), { code: null, signal: null, ended: null }), [
    'the engine was ended by a signal',
  ]);
  assert.deepEqual(judgeCompile(compiled(compiledOk), { code: 0xc0000005, signal: null, ended: null }), [
    'the engine exited 0xC0000005 (STATUS_ACCESS_VIOLATION)',
  ]);
  assert.deepEqual(
    judgeCompile(compiled(compiledOk), { code: 3, signal: null, ended: 'it ran past its limit' }),
    ['it ran past its limit'],
    'what ended it is said instead of its code',
  );
  assert.deepEqual(
    judgeCompile(compiled(['CrashHandlerException: Program crashed with signal 11', COMPILED_SAID]), none),
    ['the engine crashed, its crash handler reporting signal 11'],
    'a crash report beside an exit of 0',
  );
  assert.deepEqual(judgeCompile(compiled([]), none), ['it never said it had compiled them']);
  assert.deepEqual(judgeCompile(compiled([...compiledOk, 'ERROR: boom']), none), ['an engine error: boom']);
  assert.deepEqual(
    judgeCompile(compiled([...compiledOk, 'WARNING: 4 ObjectDB instances were leaked at exit.']), none),
    [
      'the engine exited holding what it should have freed: WARNING: 4 ObjectDB instances were leaked at exit.',
    ],
    'what the engine held at exit',
  );
}

/**
 * The errors Godot raised while printing another reach the verdict from the log of the streams, and
 * the errors a suite declares are read from the file the runner wrote.
 */
export function testNestedErrorsAndDeclaredErrorsAreRead(): void {
  const entry = (severity: LogEntry['severity'], said: string, index: number): LogEntry => ({
    index,
    severity,
    source: 'stderr',
    text: said,
    detail: [],
  });
  const nested = 'While attempting to print an error, another error was printed:';
  const printed = readRun(
    cannedRun(
      [caseLine(S_TEST, 'test_a', 'STARTED'), caseLine(S_TEST, 'test_a', 'PASSED', '5ms')],
      'PASSED',
      1,
    ),
  );
  assert.equal(withNestedErrors(printed, []), printed, 'a log with none leaves the run as it was');
  assert.equal(
    withNestedErrors(printed, [entry('info', nested, 0), entry('info', 'Stack overflow', 1)]),
    printed,
    'a pair whose second entry is no error',
  );
  const joined = withNestedErrors(printed, [
    entry('info', nested, 0),
    entry('error', 'Stack overflow', 1),
    entry('info', 'something else', 2),
    entry('error', 'not nested', 3),
    entry('info', ` ${nested} `, 4),
    entry('error', 'Second overflow', 5),
  ]);
  assert.deepEqual(
    joined.errors.map((error) => [error.text, error.suite, error.during, error.warning, error.at]),
    [
      ['Stack overflow', null, null, false, printed.lines.length],
      ['Second overflow', null, null, false, printed.lines.length],
    ],
    'each pair adds one error that belongs to no suite',
  );
  const verdict = judgeEngine(
    joined,
    { suites: [{ path: S_TEST, cases: ['test_a'] }], expected: { errors: {}, warnings: {} } },
    { code: 0, signal: null, ended: null },
  );
  assert.deepEqual(
    [verdict.faults, verdict.unattributed],
    [
      [
        'an engine error outside every suite: Stack overflow',
        'an engine error outside every suite: Second overflow',
      ],
      true,
    ],
    'and fails the run',
  );

  const directory = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-expected-'));
  try {
    const written = (name: string, body: string): string => {
      const file = join(directory, name);
      writeFileSync(file, body);
      return file;
    };
    assert.deepEqual(
      readExpected(
        written(
          'good.json',
          JSON.stringify({
            errors: { [S_TEST]: { test_a: ['one', 'two'], test_b: ['x'] } },
            warnings: { [S_TEST]: { test_a: ['careful'] }, 'res://other.gd': {} },
          }),
        ),
      ),
      {
        errors: { [S_TEST]: { test_a: ['one', 'two'], test_b: ['x'] } },
        warnings: { [S_TEST]: { test_a: ['careful'] }, 'res://other.gd': {} },
      },
      'the errors and warnings each suite declares, by function',
    );
    assert.deepEqual(
      readExpected(
        written(
          'odd.json',
          JSON.stringify({
            errors: { [S_TEST]: { test_a: 'not a list', test_b: [1, 2], test_c: ['kept'] }, 'res://x.gd': 5 },
            warnings: [],
          }),
        ),
      ),
      { errors: { [S_TEST]: { test_c: ['kept'] }, 'res://x.gd': {} }, warnings: {} },
      'a part that is not the shape the runner writes declares nothing',
    );
    const nothing = { errors: {}, warnings: {} };
    assert.deepEqual(readExpected(written('broken.json', '{"errors": ')), nothing, 'a file cut short');
    assert.deepEqual(readExpected(written('array.json', '[1]')), nothing, 'a file that is no object');
    assert.deepEqual(readExpected(join(directory, 'missing.json')), nothing, 'no file');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}
