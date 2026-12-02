import assert from 'node:assert/strict';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { WebSocket } from 'ws';
import { alive } from '../../src/alive.js';
import { engineJobName } from '../../src/desktop.js';
import { howTheEditorEnded } from '../../src/editor-end.js';
import { editorExitPath, editorLogPath, readEditorLogNote } from '../../src/editor-log.js';
import { watchedEngine } from '../../src/engine-launch.js';
import type { EngineRun } from '../../src/engine-run.js';
import {
  crashedAtStart,
  ENGINE_STARTS,
  exitCodeText,
  howItEnded,
  runEngine,
  startedUntilItRuns,
} from '../../src/engine-run.js';
import type { Sample } from '../../src/engine-spent.js';
import { nowSeconds } from '../../src/engine-spent.js';
import { GameLog } from '../../src/game-log.js';
import { runOperation } from '../../src/headless.js';
import { readRunRecord } from '../../src/run-record.js';
import { spawnSyncHidden } from '../../src/spawn.js';
import { diedAsItStarted, linesAsPrinted } from '../../src/start-race.js';
import { judgeEngine } from '../../src/suite-judge.js';
import { prepareWholeExits } from '../../src/whole-exit.js';
import { crashingEngine, ENGINE_BANNER_LINE } from '../support/crashing-engine.js';
import { greeting } from '../support/greeting.js';
import { asArray, asNumber, get } from '../support/json.js';
import { parseTextContent, textOf } from '../support/json-rpc.js';
import { MetProcesses } from '../support/met.js';
import { readRun } from '../support/regression/console-reports.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { commandTestEngines } from '../support/regression/run-results.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { writeTree } from '../support/regression/scene-trees.js';
import { withStdioServer } from '../support/regression/stdio-server.js';
import { commandTestProject } from '../support/regression/test-command-projects.js';
import { answeredWithin, delay, isAlive } from '../support/regression/waiting.js';
import { reservePort, ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

/**
 * A headless operation that never answers is ended at its ceiling, and its answer says so.
 *
 * No operation had one, so an engine whose dependency walk never answered spun a core for nearly
 * four hours, and the call waited on it the whole time. The stand-in script logs that it began and
 * then never writes an answer. It quits by itself after twenty seconds, so with the ceiling gone
 * the run still ends, as one that produced no result rather than one that was ended.
 */
export async function testAnOperationThatNeverAnswersIsEnded(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('operation ceiling regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-ceiling-'));
  const scripts = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-ceiling-script-'));
  writeFileSync(
    join(project, 'project.godot'),
    'config_version=5\n\n[application]\n\nconfig/name="Ceiling"\n',
  );
  const script = join(scripts, 'never_answers.gd');
  writeFileSync(
    script,
    'extends SceneTree\n\nvar _left: float = 20.0\n\n\nfunc _init() -> void:\n\tprint("[INFO] walking")\n\n\n' +
      'func _process(delta: float) -> bool:\n\t_left -= delta\n\treturn _left <= 0.0\n',
  );
  try {
    const began = Date.now();
    const outcome = await runOperation(
      // A quiet machine, where the ceiling is the clock's.
      {
        godotPath,
        script,
        debug: false,
        ceiling: { ms: 3_000, said: 'three seconds' },
        sample: () => Promise.resolve({ at: nowSeconds(), machine: 0, processors: null }),
      },
      'get_dependencies',
      { resource_path: 'res://project.godot' },
      project,
    );
    const took = Date.now() - began;
    assert.match(
      'message' in outcome ? outcome.message : `answered ${JSON.stringify(outcome)}`,
      /^get_dependencies failed \(.*because it ran past its three seconds\)/,
      JSON.stringify(outcome),
    );
    assert.ok(took < 15_000, `ended at its ceiling, not when it quit by itself: ${String(took)} ms`);
  } finally {
    sweep(project, scripts);
  }
}

/**
 * An engine's ceiling counts its own processor time while other work crowds the machine, up to
 * eight times the ceiling on the clock. A gate's add_autoload, on a machine
 * 94% busy, was ended at ten minutes while it worked. The machine is read through a stand-in here.
 */
export async function testAnEngineCeilingCountsItsOwnTimeOnACrowdedMachine(): Promise<void> {
  class NoneUsed extends Map<number, number> {
    override get(): number {
      return 0;
    }
  }
  const quiet = (): Promise<Sample> => Promise.resolve({ at: nowSeconds(), machine: 0, processors: null });
  const crowdedMachine = (): Promise<Sample> => {
    const at = nowSeconds();
    return Promise.resolve({ at, machine: at * availableParallelism(), processors: new NoneUsed() });
  };
  const timed = async (
    sample: () => Promise<Sample>,
    sleepMs: number,
  ): Promise<{ ran: Awaited<ReturnType<typeof runEngine>>; took: number }> => {
    const began = Date.now();
    const ran = await runEngine(process.execPath, ['-e', `setTimeout(() => {}, ${String(sleepMs)})`], {
      timeout: { ms: 1000, said: 'second' },
      sample,
    });
    return { ran, took: Date.now() - began };
  };
  const onQuiet = await timed(quiet, 6000);
  assert.equal(onQuiet.ran.failure, 'it ran past its second', howItEnded(onQuiet.ran));
  assert.ok(onQuiet.took < 5000, `ended near its second: ${String(onQuiet.took)} ms`);
  const starved = await timed(crowdedMachine, 4000);
  assert.equal(starved.ran.failure, null, `a starved engine runs on to its end: ${howItEnded(starved.ran)}`);
  assert.equal(starved.ran.exitCode, 0, howItEnded(starved.ran));
  const stuck = await timed(crowdedMachine, 60_000);
  assert.match(
    stuck.ran.failure ?? '',
    /^it ran past its second, 8 times over on the clock \(\d+ s\), the machine kept busy by other work$/,
    howItEnded(stuck.ran),
  );
  assert.ok(stuck.took < 20_000, `and one that never ends is ended on the clock: ${String(stuck.took)} ms`);
}

/**
 * An engine run says how it ended, and a run that talks a lot is not ended for it.
 *
 * A timeout kills with a signal and leaves no code, and a program that never started has none
 * either, and answering either as exit code -1 names a code a program can exit with.
 * The output case is the one execFile got wrong: it killed a process printing past a mebibyte and
 * reported Node's reason as the process failing, which is what a healthy import pass over a large
 * project does. The processes are real ones, because how they end is what is being read.
 */
export async function testAnEngineRunSaysHowItEnded(): Promise<void> {
  const node = (script: string, options?: Parameters<typeof runEngine>[2]): Promise<EngineRun> =>
    runEngine(process.execPath, ['-e', script], options);

  // On a quiet machine, so the words are the clock's whatever else runs beside it.
  const late = await node('setTimeout(() => {}, 20000)', {
    timeout: { ms: 300, said: 'a moment' },
    sample: () => Promise.resolve({ at: nowSeconds(), machine: 0, processors: null }),
  });
  assert.deepEqual(
    [late.exitCode, late.exitSignal, late.failure, howItEnded(late)],
    [null, 'SIGTERM', 'it ran past its a moment', 'ended by SIGTERM, because it ran past its a moment'],
    'a run past its timeout was killed, has no code, and says why',
  );

  const lines = 40000;
  const talkative = await node(
    `for (let i = 0; i < ${lines}; i++) console.log("line " + i + " " + "x".repeat(40)); console.error("ERROR: last words");`,
  );
  assert.deepEqual(
    [talkative.exitCode, talkative.failure],
    [0, null],
    `two mebibytes of output is not a failure: ${howItEnded(talkative)}`,
  );
  assert.equal(talkative.log.all.length, lines + 1, 'and every line reached the log, the last included');
  // By stream rather than by position: the two pipes are read apart, and on the Windows leg the
  // stderr line landed before the end of stdout, so which comes last in the log is not defined.
  const bySource = (source: string) => talkative.log.all.filter((entry) => entry.source === source);
  assert.deepEqual(
    bySource('stderr').map((entry) => [entry.severity, entry.text]),
    [['error', 'last words']],
    'stderr is read as the engine writes it',
  );
  assert.equal(
    bySource('stdout').at(-1)?.text,
    `line ${lines - 1} ${'x'.repeat(40)}`,
    'and stdout to its end',
  );

  const three = await node('process.exit(3)');
  assert.deepEqual(
    [three.exitCode, three.exitSignal, three.failure, howItEnded(three)],
    [3, null, null, 'exit code 3'],
    'a code the process exited with is its own',
  );

  // Rendered rather than raised: a crashing child under Bun, which runs the suites, reports only
  // the low byte of the status, and the server reads the whole of it under Node.
  const ended = (exitCode: number | null) => howItEnded({ exitCode, exitSignal: null, failure: null });
  assert.deepEqual(
    [
      ended(0xc0000005),
      ended(0xc00000fd),
      ended(0xc0000135),
      ended(0xc0000001),
      ended(0xbfffffff),
      ended(null),
    ],
    [
      'exit code 0xC0000005, a crash on an access violation',
      'exit code 0xC00000FD, a crash on a stack overflow',
      'exit code 0xC0000135, a start that failed on a missing library',
      'exit code 0xC0000001, a Windows error status',
      'exit code 3221225471',
      'exit code unknown',
    ],
    'a Windows exception status is named in hex with what it means, and an ordinary code is left as it is',
  );

  // Raced against a deadline, because Node emits no `exit` for a start that failed, and a run
  // settled on it would wait for good rather than fail.
  const missing = await Promise.race([
    runEngine(join(tmpdir(), 'gdharness-no-such-engine'), []),
    delay(10_000).then(() => assert.fail('a run that never started should still settle')),
  ]);
  assert.equal(missing.exitCode, null, 'a program that never started has no exit code');
  assert.match(missing.failure ?? '', /^it could not be started: /, String(missing.failure));
}

/**
 * An engine that dies as it starts, with a Windows exception status before its banner, is started
 * again, and nothing else is. Godot on a loaded Windows machine exits 0xC06D007F that way now and
 * then, and a resource_edit failed on it with "no output at all".
 */
export async function testAnEngineThatCrashesAsItStartsIsStartedAgain(): Promise<void> {
  const printed = (line: string): GameLog => {
    const log = new GameLog();
    log.append('stdout', Buffer.from(`${line}\n`));
    log.finish();
    return log;
  };
  const silent = (): GameLog => {
    const log = new GameLog();
    log.finish();
    return log;
  };
  const run = (
    exitCode: number | null,
    log: GameLog = silent(),
    extra: Partial<EngineRun> = {},
  ): EngineRun => ({
    log,
    exitCode,
    exitSignal: null,
    failure: null,
    ...extra,
  });
  assert.deepEqual(
    [
      crashedAtStart(run(0xc06d007f)),
      crashedAtStart(run(0xc0000005)),
      crashedAtStart(run(0xc06d007f, printed('Godot Engine v4.7.2.stable.official'))),
      crashedAtStart(run(0xc000013a)),
      crashedAtStart(run(0xc0000135)),
      crashedAtStart(run(1)),
      crashedAtStart(run(0)),
      crashedAtStart(run(0xc06d007f, silent(), { failure: 'it ran past its ten minutes' })),
      crashedAtStart(run(null, silent(), { exitSignal: 'SIGTERM' })),
    ],
    [true, true, false, false, false, false, false, false, false],
    'only an exception status before the banner, and not Ctrl+C, a missing library or an end this server made',
  );

  const sequence = async (
    runs: readonly EngineRun[],
    signal?: AbortSignal,
  ): Promise<{ ran: EngineRun; starts: number; waits: number[] }> => {
    let starts = 0;
    const waits: number[] = [];
    const ran = await startedUntilItRuns(
      () => {
        const next = runs[Math.min(starts, runs.length - 1)] ?? run(0);
        starts += 1;
        return Promise.resolve(next);
      },
      signal,
      crashedAtStart,
      (ms) => {
        waits.push(ms);
        return Promise.resolve();
      },
    );
    return { ran, starts, waits };
  };
  const answered = run(0, printed('Godot Engine v4.7.2.stable.official'));
  const crashedOnce = await sequence([run(0xc06d007f), answered]);
  assert.deepEqual(
    [crashedOnce.starts, crashedOnce.waits, crashedOnce.ran.exitCode, crashedOnce.ran.crashedStarts],
    [2, [500], 0, 1],
    'a start crash is started again, and the run says how many crashed',
  );
  const always = await sequence([run(0xc06d007f)]);
  assert.deepEqual([always.starts, always.waits], [ENGINE_STARTS, [500, 1000]], 'up to its starts in all');
  assert.equal(
    howItEnded(always.ran),
    'exit code 0xC06D007F, a start that failed on a missing procedure, and printed nothing on any of its 3 starts',
  );
  const failed = await sequence([run(1, printed('ERROR: no such scene'))]);
  assert.deepEqual(
    [failed.starts, failed.ran.crashedStarts],
    [1, undefined],
    'a run that printed is its answer',
  );
  const cancelled = new AbortController();
  cancelled.abort();
  assert.equal(
    (await sequence([run(0xc06d007f)], cancelled.signal)).starts,
    1,
    'a cancelled call is not started again',
  );

  // A test run's engine is started again the same way: a run failed on 0xC06D007F with every suite
  // unrun. A stand-in prints nothing and exits with that status at its first start, and its banner at
  // the next. Windows only, since the status is one.
  if (process.platform !== 'win32') {
    return;
  }
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-start-crash-'));
  try {
    const marker = join(scratch, 'started');
    const directory = join(scratch, 'engine');
    mkdirSync(join(directory, 'user'), { recursive: true });
    const lock = join(scratch, '0.held');
    writeFileSync(lock, '');
    const log = join(directory, 'engine.log');
    const end = await watchedEngine(
      {
        godotPath: join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'cmd.exe'),
        projectPath: scratch,
        deadlineSeconds: 60,
        running: new Set(),
        cores: null,
      },
      lock,
      [
        '/d',
        '/c',
        `if exist ${marker} (echo Godot Engine) else (type nul > ${marker} & exit /b -1066598273)`,
      ],
      directory,
      log,
      30,
    );
    assert.deepEqual(
      [end.code, end.crashedStarts, readFileSync(log, 'utf8').trim()],
      [0, 1, 'Godot Engine'],
      `a test run's engine that died as it started is started again: ${JSON.stringify(end)}`,
    );
    const verdict = judgeEngine(readRun(''), { suites: [], expected: { errors: {}, warnings: {} } }, end);
    assert.ok(
      verdict.notes.includes(
        'It died as it started once, before printing past its banner, and was started again.',
      ),
      `and its run says so: ${verdict.notes.join(' | ')}`,
    );
    const printedFirst = await watchedEngine(
      {
        godotPath: join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'cmd.exe'),
        projectPath: scratch,
        deadlineSeconds: 60,
        running: new Set(),
        cores: null,
      },
      lock,
      ['/d', '/c', 'echo Godot Engine & exit /b -1066598273'],
      directory,
      log,
      30,
    );
    assert.deepEqual(
      [printedFirst.code, printedFirst.crashedStarts],
      [0xc06d007f, undefined],
      'one that printed before it died is its own answer',
    );
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

const START_RACE_STATUS = 0xc06d007f;

/**
 * Godot's input library hook can make an engine die with 0xC06D007F in its constructor while its
 * main thread goes on to print the banner. That start is started again, and only that start: a line
 * past the banner, a status the race does not raise and a status of a closed console or a missing
 * library are each the engine's own answer.
 */
export function testAnEngineThatDiesAfterItsBannerIsStartedAgain(): void {
  const esc = String.fromCharCode(0x1b);
  const dies = (code: number | null, printed: string): boolean =>
    diedAsItStarted(code, linesAsPrinted(printed));
  const banner = `${ENGINE_BANNER_LINE}\n`;
  assert.deepEqual(
    [
      dies(START_RACE_STATUS, banner),
      dies(START_RACE_STATUS, ENGINE_BANNER_LINE),
      dies(START_RACE_STATUS, `${ENGINE_BANNER_LINE}\r\n`),
      dies(START_RACE_STATUS, `${banner}\n`),
      dies(
        START_RACE_STATUS,
        `${esc}[38;5;39mGodot Engine${esc}[0m v4.7.2.stable.official.ed1daf0bf - ${esc}[4mhttps://godotengine.org${esc}[0m\n`,
      ),
      dies(
        START_RACE_STATUS,
        'Godot Engine v4.7.2.stable.official.ed1daf0bf (2026-11-06 08:00:00 UTC) - https://godotengine.org\n',
      ),
      dies(START_RACE_STATUS, ''),
    ],
    [true, true, true, true, true, true, true],
    'the banner alone, as the engine prints it, with or without its newline, colour codes or build time',
  );
  assert.deepEqual(
    [
      dies(START_RACE_STATUS, `${banner}ERROR: no such scene\n`),
      dies(START_RACE_STATUS, `${banner}${banner}`),
      dies(START_RACE_STATUS, 'Godot Engine v4.7.2.stable.official\n'),
      dies(START_RACE_STATUS, 'Godot Engine v4.7.2.stable.official.ed1daf0bf - https://example.com\n'),
      dies(
        START_RACE_STATUS,
        'a game said: Godot Engine v4.7.2.stable.official.ed1daf0bf - https://godotengine.org\n',
      ),
      dies(START_RACE_STATUS, 'ready\n'),
    ],
    [false, false, false, false, false, false],
    'any other line makes the run its own answer, and the banner is matched whole',
  );
  assert.deepEqual(
    [
      dies(0xc0000005, banner),
      dies(0xc0000005, ''),
      dies(0xc000013a, ''),
      dies(0xc0000135, ''),
      dies(0xc000013a, banner),
      dies(0xc0000135, banner),
      dies(1, banner),
      dies(0, banner),
      dies(null, banner),
    ],
    [false, true, false, false, false, false, false, false, false],
    'another exception status is started again only before its banner, since the race is the one status seen to print it first',
  );
  const run = (exitCode: number | null, printed: string, extra: Partial<EngineRun> = {}): EngineRun => {
    const log = new GameLog();
    log.append('stdout', Buffer.from(printed));
    log.finish();
    return { log, exitCode, exitSignal: null, failure: null, ...extra };
  };
  assert.deepEqual(
    [
      crashedAtStart(run(START_RACE_STATUS, banner)),
      crashedAtStart(run(START_RACE_STATUS, `${banner}ERROR: x\n`)),
      crashedAtStart(run(START_RACE_STATUS, `ERROR: ${ENGINE_BANNER_LINE}\n`)),
      crashedAtStart(run(START_RACE_STATUS, banner, { failure: 'it ran past its ten minutes' })),
      crashedAtStart(run(START_RACE_STATUS, banner, { exitSignal: 'SIGTERM' })),
      crashedAtStart(run(START_RACE_STATUS, '')),
    ],
    [true, false, false, false, false, true],
    'a run is read as its log keeps it, and one this server ended is never started again',
  );
}

/** A run whose log holds [param printed], ended with [param exitCode] after [param crashedStarts] earlier starts. */
function runThatPrinted(printed: string, exitCode: number, crashedStarts: number): EngineRun {
  const log = new GameLog();
  log.append('stdout', Buffer.from(printed));
  log.finish();
  return { log, exitCode, exitSignal: null, failure: null, crashedStarts };
}

/** What an engine started again says of its starts is true of the last one too. */
export function testTheEndOfAStartedAgainEngineSaysWhatEachStartDid(): void {
  const banner = `${ENGINE_BANNER_LINE}\n`;
  const raced = howItEnded(runThatPrinted(banner, START_RACE_STATUS, 2));
  assert.equal(
    raced,
    "exit code 0xC06D007F, a start that failed on a missing procedure, and died as it started on each of its 3 starts, printing nothing past its banner. Either the engine's start race or a library the project loads causes that",
    'every start died with the banner alone: both causes are named',
  );
  assert.equal(
    howItEnded(runThatPrinted('', 0xc0000005, 1)),
    'exit code 0xC0000005, a crash on an access violation, and printed nothing on any of its 2 starts',
    'starts that printed nothing at all keep their plain wording, for any status',
  );
  assert.equal(
    howItEnded(runThatPrinted('', START_RACE_STATUS, 2)),
    'exit code 0xC06D007F, a start that failed on a missing procedure, and printed nothing on any of its 3 starts',
    'and so does the race status with nothing printed',
  );
  assert.equal(
    howItEnded(runThatPrinted(`${banner}the operation failed\n`, 1, 1)),
    'exit code 1, and the start before it died as it started, printing nothing past the banner',
    'the last start printed, so only the one before it is described',
  );
  assert.equal(
    howItEnded(runThatPrinted(`${banner}more\n`, 1, 2)),
    'exit code 1, and the 2 starts before it died as they started, printing nothing past the banner',
    'the earlier starts are counted',
  );
  assert.equal(
    howItEnded(runThatPrinted(`${banner}more\n`, START_RACE_STATUS, 1)),
    'exit code 0xC06D007F, a start that failed on a missing procedure, and the start before it died as it started, printing nothing past the banner',
    'a last start that died past its banner is not called a banner-alone death',
  );
  assert.equal(
    howItEnded(runThatPrinted(banner, 1, 0)),
    'exit code 1',
    'a run started once says nothing of starts',
  );
}

/** [param said] run by cmd.exe as a watched engine in [param scratch]. */
async function watchedCmd(scratch: string, said: string): ReturnType<typeof watchedEngine> {
  const directory = join(scratch, 'engine');
  mkdirSync(join(directory, 'user'), { recursive: true });
  const lock = join(scratch, '0.held');
  writeFileSync(lock, '');
  return await watchedEngine(
    {
      godotPath: join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'cmd.exe'),
      projectPath: scratch,
      deadlineSeconds: 60,
      running: new Set<() => void>(),
      cores: null,
    },
    lock,
    ['/d', '/c', said],
    directory,
    join(directory, 'engine.log'),
    30,
  );
}

/** A blank-only log is output to a watched engine for every status, as it was, and the banner alone is the race's. */
export async function testAnEngineStartedAgainOnlyOnTheStatusAndOutputItWas(): Promise<void> {
  if (process.platform === 'win32') {
    // Through the real watch, so the reading of a blank-only log is the one watchedEngine uses.
    const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-blank-watched-'));
    try {
      for (const [said, status] of [
        ['echo.& exit /b -1073741819', 0xc0000005],
        ['echo.& exit /b -1066598273', 0xc06d007f],
      ] as const) {
        const blank = await watchedCmd(scratch, said);
        assert.deepEqual(
          [blank.code, blank.crashedStarts],
          [status, undefined],
          `a blank line is output, so a start that printed only one is not started again: ${JSON.stringify(blank)}`,
        );
      }
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }
  const asLogged = (status: number, printed: string): boolean =>
    diedAsItStarted(status, linesAsPrinted(printed));
  const banner = `${ENGINE_BANNER_LINE}\n`;
  assert.deepEqual(
    [
      asLogged(0xc0000005, '\n'),
      asLogged(0xc06d007f, '\n'),
      asLogged(0xc0000005, `${String.fromCharCode(0x1b)}[0m`),
      asLogged(0xc0000005, ''),
      asLogged(0xc06d007f, ''),
      asLogged(0xc06d007f, banner),
      asLogged(0xc06d007f, `${banner}\n`),
      asLogged(0xc0000005, banner),
    ],
    [false, false, false, true, true, true, true, false],
    'any byte of output stops a start again, except the race status with the banner alone',
  );
}

/** How many starts [param marker] noted whose arguments held [param part]. */
function startsNoted(marker: string, part: string): number {
  return existsSync(`${marker}.log`)
    ? readFileSync(`${marker}.log`, 'utf8')
        .split('\n')
        .filter((line) => line.includes(part)).length
    : 0;
}

/** A headless call's engine that dies after its banner is started again on its own slot. */
export async function testAHeadlessEngineThatDiesAfterItsBannerIsStartedAgain(): Promise<void> {
  if (process.platform !== 'win32') {
    return;
  }
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-banner-crash-'));
  const marker = join(scratch, 'marker');
  const before = { ...process.env };
  Object.assign(process.env, { GDH_CRASH_MARKER: marker, GDH_CRASH_WHEN: '--headless' });
  // The server and the command prepare this as they start. Without it Bun reports the low byte.
  await prepareWholeExits();
  try {
    const ran = await runEngine(await crashingEngine(), ['--headless']);
    assert.deepEqual(
      [ran.exitCode, ran.crashedStarts, startsNoted(marker, '--headless')],
      [0, 1, 2],
      `the engine is started again after its banner and a crash: ${JSON.stringify(ran)}`,
    );
    const printedMore = join(scratch, 'more');
    Object.assign(process.env, { GDH_CRASH_MARKER: printedMore, GDH_CRASH_STATUS: '3221225477' });
    const another = await runEngine(await crashingEngine(), ['--headless']);
    assert.deepEqual(
      [another.exitCode, another.crashedStarts, startsNoted(printedMore, '--headless')],
      [0xc0000005, undefined, 1],
      "an access violation after the banner is the engine's own answer",
    );
  } finally {
    for (const key of ['GDH_CRASH_MARKER', 'GDH_CRASH_WHEN', 'GDH_CRASH_STATUS']) {
      if (before[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = before[key];
      }
    }
    sweep(scratch);
  }
}

/** A test run's engine, watched, that dies after its banner is started again. */
export async function testAWatchedEngineThatDiesAfterItsBannerIsStartedAgain(): Promise<void> {
  if (process.platform !== 'win32') {
    return;
  }
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-banner-watched-'));
  try {
    const marker = join(scratch, 'started');
    const directory = join(scratch, 'engine');
    mkdirSync(join(directory, 'user'), { recursive: true });
    const lock = join(scratch, '0.held');
    writeFileSync(lock, '');
    const log = join(directory, 'engine.log');
    const launch = {
      godotPath: join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'cmd.exe'),
      projectPath: scratch,
      deadlineSeconds: 60,
      running: new Set<() => void>(),
      cores: null,
    };
    const end = await watchedEngine(
      launch,
      lock,
      [
        '/d',
        '/c',
        `if exist ${marker} (echo Godot Engine & echo ready) else (type nul > ${marker} & echo ${ENGINE_BANNER_LINE}& exit /b -1066598273)`,
      ],
      directory,
      log,
      30,
    );
    assert.deepEqual(
      [end.code, end.crashedStarts],
      [0, 1],
      `an engine that printed its banner and died is started again: ${JSON.stringify(end)}`,
    );
    const other = await watchedEngine(
      launch,
      lock,
      ['/d', '/c', `echo ${ENGINE_BANNER_LINE}& echo ERROR: no scene& exit /b -1066598273`],
      directory,
      log,
      30,
    );
    assert.deepEqual(
      [other.code, other.crashedStarts],
      [0xc06d007f, undefined],
      'one that printed a line past its banner is its own answer',
    );
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/**
 * A kept run whose first start dies after its banner is started again whole, from the call that
 * asked for it. The answer names the start that lives, its note holds no restart, and its debugger
 * connection is made: the dead start had dialled the first keeper's port before its banner.
 */
export async function testAKeptRunThatDiesAfterItsBannerIsStartedAgain(): Promise<void> {
  if (process.platform !== 'win32') {
    return;
  }
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-banner-kept-'));
  const runtime = join(scratch, 'runtime');
  const project = join(scratch, 'project');
  const marker = join(scratch, 'marker');
  const met = new MetProcesses();
  mkdirSync(project);
  mkdirSync(runtime);
  writeFileSync(
    join(project, 'project.godot'),
    'config_version=5\n\n[application]\nconfig/name="Kept"\nrun/main_scene="res://main.tscn"\n',
  );
  writeFileSync(join(project, 'main.tscn'), '[gd_scene format=3]\n\n[node name="Main" type="Node"]\n');
  mkdirSync(join(project, 'addons', 'gdharness_runtime'), { recursive: true });
  writeFileSync(join(project, 'addons', 'gdharness_runtime', 'runtime_autoload.gd'), 'extends Node\n');
  const server = new ServerProcess({
    env: {
      GODOT_PATH: await crashingEngine(),
      GDHARNESS_PROJECT: project,
      GDHARNESS_RUNTIME_DIR: runtime,
      GDH_CRASH_MARKER: marker,
      GDH_CRASH_WHEN: '--remote-debug',
      GDH_HOLD: '1',
    },
  });
  try {
    await server.initialize('regression-test');
    // The death comes inside the wait the call makes for the runtime, which is the only wait a
    // start has to start again in.
    const answer = parseTextContent(
      await server.request(
        'tools/call',
        {
          name: 'editor_run',
          arguments: { projectPath: project, op: 'start', headless: true, runtimeWaitMs: 2000 },
        },
        ENGINE_CALL_TIMEOUT_MS,
      ),
    );
    const pid = asNumber(get(answer, 'pid'));
    await met.meet(pid);
    const note = readRunRecord(project, [runtime]);
    assert.deepEqual(
      [
        isAlive(pid),
        note?.pid,
        note?.restartedFrom,
        startsNoted(marker, '--remote-debug'),
        existsSync(`${marker}.debug`) ? readFileSync(`${marker}.debug`, 'utf8').trim().split('\n') : [],
      ],
      [true, pid, undefined, 2, ['connected', 'connected']],
      `the answer names the start that lives, with a note of its own and a debugger: ${JSON.stringify([answer, note])}`,
    );
    await server.request(
      'tools/call',
      { name: 'editor_run', arguments: { op: 'stop' } },
      ENGINE_CALL_TIMEOUT_MS,
    );
  } finally {
    await met.end();
    await server.stop();
    sweep(scratch);
  }
}

/** A kept project the stand-in engine starts, with the runtime addon's script so a start waits for it. */
function projectOfAKeptStandIn(scratch: string, name: string): string {
  const project = join(scratch, 'project');
  mkdirSync(project);
  writeFileSync(
    join(project, 'project.godot'),
    `config_version=5\n\n[application]\nconfig/name="${name}"\nrun/main_scene="res://main.tscn"\n`,
  );
  writeFileSync(join(project, 'main.tscn'), '[gd_scene format=3]\n\n[node name="Main" type="Node"]\n');
  mkdirSync(join(project, 'addons', 'gdharness_runtime'), { recursive: true });
  writeFileSync(join(project, 'addons', 'gdharness_runtime', 'runtime_autoload.gd'), 'extends Node\n');
  return project;
}

/**
 * A start that printed only a blank line and died with an access violation is its own answer, even
 * inside the wait for the runtime: any byte is output, and only the banner alone is read as the
 * race's.
 */
export async function testABlankOnlyStartIsNotStartedAgainByAKeptRun(): Promise<void> {
  if (process.platform !== 'win32') {
    return;
  }
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-blank-start-'));
  const project = projectOfAKeptStandIn(scratch, 'Blank');
  const marker = join(scratch, 'kept');
  const server = new ServerProcess({
    env: {
      GODOT_PATH: await crashingEngine(),
      GDHARNESS_PROJECT: project,
      GDHARNESS_RUNTIME_DIR: join(scratch, 'runtime'),
      GDH_CRASH_STATUS: '3221225477',
      GDH_BLANK: '1',
      GDH_CRASH_MARKER: marker,
      GDH_CRASH_WHEN: '--remote-debug',
    },
  });
  try {
    await server.initialize('regression-test');
    await server.request(
      'tools/call',
      {
        name: 'editor_run',
        arguments: { projectPath: project, op: 'start', headless: true, runtimeWaitMs: 2000 },
      },
      ENGINE_CALL_TIMEOUT_MS,
    );
    assert.equal(startsNoted(marker, '--remote-debug'), 1, 'a kept run is not started again');
  } finally {
    await server.stop();
    sweep(scratch);
  }
}

/**
 * A start waits for nothing it was not asked to wait for. With runtimeWaitMs of 1 the call answers
 * as soon as the engine is started, whether the engine prints past its banner or stays quiet, so a
 * quiet headless game is not held back to see whether it died as it started.
 */
export async function testAQuietStartAnswersAsSoonAsAChattyOne(): Promise<void> {
  if (process.platform !== 'win32') {
    return;
  }
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-quiet-start-'));
  const project = projectOfAKeptStandIn(scratch, 'Quiet');
  const runtime = join(scratch, 'runtime');
  const standIn = await crashingEngine();
  const timeOfAStart = async (chatty: boolean): Promise<number> => {
    const server = new ServerProcess({
      env: {
        GODOT_PATH: standIn,
        GDHARNESS_PROJECT: project,
        GDHARNESS_RUNTIME_DIR: runtime,
        GDH_HOLD: '1',
        ...(chatty ? { GDH_CHATTY: '1' } : {}),
      },
    });
    try {
      await server.initialize('regression-test');
      const began = performance.now();
      const answer = parseTextContent(
        await server.request(
          'tools/call',
          {
            name: 'editor_run',
            arguments: { projectPath: project, op: 'start', headless: true, runtimeWaitMs: 1 },
          },
          ENGINE_CALL_TIMEOUT_MS,
        ),
      );
      const took = performance.now() - began;
      assert.equal(get(answer, 'started'), true, `the start answers: ${JSON.stringify(answer)}`);
      await server.request(
        'tools/call',
        { name: 'editor_run', arguments: { op: 'stop' } },
        ENGINE_CALL_TIMEOUT_MS,
      );
      return took;
    } finally {
      await server.stop();
    }
  };
  try {
    // The wall time of calls that start processes. The better of two each, so a stall is not held
    // against either.
    const chatty = Math.min(await timeOfAStart(true), await timeOfAStart(true));
    const quiet = Math.min(await timeOfAStart(false), await timeOfAStart(false));
    console.log(`quiet start ${quiet.toFixed(0)}ms, chatty start ${chatty.toFixed(0)}ms`);
    assert.ok(
      quiet < chatty + 1500,
      `a quiet start took ${quiet.toFixed(0)}ms against ${chatty.toFixed(0)}ms for a chatty one`,
    );
  } finally {
    sweep(scratch);
  }
}

/**
 * A hidden stand-in editor opened by the server, and a call that needs an editor, which waits for it.
 * The editor addon is enabled so that a call waits at all.
 */
async function aCallWaitingOnAStandInEditor(
  scratch: string,
  env: Record<string, string>,
  asked = true,
): Promise<{
  answer: string;
  /** How long the first call took, in milliseconds. */
  tookMs: number;
  opened: number;
  project: string;
  marker: string;
  port: number;
  server: ServerProcess;
  again: () => Promise<string>;
  stop: () => Promise<void>;
}> {
  const port = await reservePort();
  const project = join(scratch, 'project');
  const marker = join(scratch, 'marker');
  mkdirSync(join(project, 'addons', 'gdharness_editor'), { recursive: true });
  writeFileSync(
    join(project, 'project.godot'),
    'config_version=5\n\n[application]\nconfig/name="StandIn"\n\n[editor_plugins]\nenabled=PackedStringArray("res://addons/gdharness_editor/plugin.cfg")\n',
  );
  const server = new ServerProcess({
    env: {
      GODOT_PATH: await crashingEngine(),
      GDHARNESS_PROJECT: project,
      GDHARNESS_BRIDGE_PORT: String(port),
      GDHARNESS_RUNTIME_DIR: join(scratch, 'runtime'),
      GDHARNESS_EDITOR_RESTART_TIMEOUT_MS: '4000',
      GDH_CRASH_MARKER: marker,
      GDH_CRASH_WHEN: '--gdharness-hidden',
      // The editor goes while the call below waits for it.
      GDH_CRASH_AFTER_MS: '1500',
      ...env,
    },
  });
  await server.initialize('regression-test');
  const opened = parseTextContent(
    await server.request('tools/call', {
      name: 'editor_launch',
      arguments: { op: 'open', projectPath: project, hidden: true },
    }),
  );
  // A rebind needs the editor and waits for the one this server opened, as a call to the bridge does.
  const rebind = async (): Promise<string> =>
    textOf(
      await server.request('tools/call', { name: 'editor_launch', arguments: { op: 'rebind' } }, 60_000),
    ) ?? '';
  const began = performance.now();
  const answer = asked ? await rebind() : '';
  return {
    answer,
    tookMs: performance.now() - began,
    opened: asNumber(get(opened, 'pid'), 'pid'),
    project,
    marker,
    port,
    server,
    again: rebind,
    stop: async () => {
      await server.stop();
    },
  };
}

/**
 * The refusal for an editor that exited before it connected names its exit status and what it
 * printed: nothing, its banner alone, or more with the last line.
 */
export async function testTheRefusalForAnEditorThatWentNamesItsStatusAndOutput(): Promise<void> {
  if (process.platform !== 'win32') {
    return;
  }
  const cases: ReadonlyArray<readonly [Record<string, string>, RegExp]> = [
    [
      { GDH_SILENT: '1', GDH_CRASH_STATUS: '3' },
      /exited without reaching the bridge: exit code 3, and it printed nothing\./,
    ],
    [
      { GDH_CRASH_STATUS: '3221225477' },
      /exited without reaching the bridge: exit code 0xC0000005, .*, and it printed only its banner\./,
    ],
    [
      { GDH_CHATTY: '1' },
      /exited without reaching the bridge: exit code 0xC06D007F, .*, and it printed 2 lines, the last "ready"\./,
    ],
  ];
  for (const [env, expected] of cases) {
    const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-editor-end-'));
    try {
      const waited = await aCallWaitingOnAStandInEditor(scratch, env);
      try {
        assert.match(waited.answer, expected, `${JSON.stringify(env)}: ${waited.answer}`);
        assert.equal(
          startsNoted(waited.marker, '--gdharness-hidden'),
          1,
          'it died some other way than the race',
        );
        // Asked again once the editor has gone, the generic refusal says how it went as well.
        const later = await waited.again();
        assert.match(
          later,
          /^Editor not connected: no Godot editor .* The editor this server opened on .*, pid \d+, exited before it connected: exit code /,
          later,
        );
      } finally {
        await waited.stop();
      }
    } finally {
      sweep(scratch);
    }
  }
}

/**
 * An opened editor that dies after its banner with the start race's status, while a call waits for
 * it, is opened again whole by that call. The call then waits for the editor that lives, and names it.
 */
export async function testACallWaitingForAnEditorThatDiesAfterItsBannerOpensItAgain(): Promise<void> {
  if (process.platform !== 'win32') {
    return;
  }
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-editor-again-'));
  const met = new MetProcesses();
  try {
    // A deadline with room for the wait, the backoff and the open the retry needs.
    const waited = await aCallWaitingOnAStandInEditor(scratch, {
      GDH_HOLD: '1',
      GDHARNESS_EDITOR_RESTART_TIMEOUT_MS: '8000',
    });
    try {
      const lives = readEditorLogNote(waited.project)?.pid;
      assert.ok(lives !== undefined, 'the second editor is the one the console names');
      await met.meet(lives);
      assert.deepEqual(
        [lives === waited.opened, startsNoted(waited.marker, '--gdharness-hidden')],
        [false, 2],
        waited.answer,
      );
      assert.ok(
        waited.answer.startsWith(
          `Editor not connected: the editor this server opened on ${waited.project}, pid ${lives}, is still running`,
        ),
        `the call waited for the editor that lives and named it: ${waited.answer}`,
      );
    } finally {
      await waited.stop();
    }
  } finally {
    await met.end();
    sweep(scratch);
  }
}

/**
 * An editor that connected and then went is not said to have exited before it connected: the
 * refusal says it connected and has since exited, with its status.
 */
export async function testAnEditorThatConnectedAndWentIsNotSaidToHaveGoneBeforeConnecting(): Promise<void> {
  if (process.platform !== 'win32') {
    return;
  }
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-editor-connected-'));
  // The stand-in holds a start whose marker exists, so it stays up until it is ended here.
  writeFileSync(join(scratch, 'marker'), '');
  const met = new MetProcesses();
  let socket: WebSocket | null = null;
  try {
    const waited = await aCallWaitingOnAStandInEditor(scratch, { GDH_HOLD: '1' }, false);
    try {
      await met.meet(waited.opened);
      socket = new WebSocket(`ws://127.0.0.1:${waited.port}/godot`);
      const dialled = socket;
      await new Promise<void>((settle, reject) => {
        dialled.once('open', () => {
          settle();
        });
        dialled.once('error', reject);
      });
      socket.send(JSON.stringify(greeting(waited.project, { editor_pid: waited.opened })));
      const connected = async (): Promise<unknown> =>
        get(
          parseTextContent(
            await waited.server.request('tools/call', { name: 'editor_status', arguments: {} }),
          ),
          'editor',
          'connected',
        );
      for (let waits = 0; waits < 100 && (await connected()) !== true; waits += 1) {
        await delay(100);
      }
      assert.equal(await connected(), true, 'the editor connected');
      process.kill(waited.opened);
      socket.close();
      for (let waits = 0; waits < 100 && (await connected()) !== false; waits += 1) {
        await delay(100);
      }
      const refused = await waited.again();
      assert.match(
        refused,
        /^Editor not connected: no Godot editor .* has reached this server\. The editor this server opened on .*, pid \d+, connected and has since exited: exit code /,
        refused,
      );
      assert.doesNotMatch(refused, /before it connected/, refused);
    } finally {
      socket?.close();
      await waited.stop();
    }
  } finally {
    await met.end();
    sweep(scratch);
  }
}

/**
 * A call that waits for an editor never runs past its deadline by more than the slack. A start race
 * death with too little time left for a fresh open gets the refusal with the status, at the deadline.
 *
 * The slack is 1500 ms: the call reads the process table before its wait begins, which takes a few
 * hundred milliseconds on Windows, then one 250 ms poll for the exit note, and the machine is loaded.
 */
export async function testAWaitingCallIsNotHeldPastItsDeadlineByARetry(): Promise<void> {
  if (process.platform !== 'win32') {
    return;
  }
  const deadlineMs = 2500;
  const slackMs = 1500;
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-editor-deadline-'));
  try {
    const waited = await aCallWaitingOnAStandInEditor(scratch, {
      GDHARNESS_EDITOR_RESTART_TIMEOUT_MS: String(deadlineMs),
      GDH_CRASH_AFTER_MS: '2000',
      GDH_HOLD: '1',
    });
    try {
      assert.match(
        waited.answer,
        /exited without reaching the bridge: exit code 0xC06D007F, .*, and it printed only its banner\./,
        'too little time was left to open it again, so the refusal names the status',
      );
      assert.equal(startsNoted(waited.marker, '--gdharness-hidden'), 1, 'and it was not opened again');
      assert.ok(
        waited.tookMs < deadlineMs + slackMs,
        `the call took ${Math.round(waited.tookMs)}ms against a deadline of ${deadlineMs}ms`,
      );
    } finally {
      await waited.stop();
    }
  } finally {
    sweep(scratch);
  }
}

/**
 * The words for an editor's console agree with the rule that starts it again, and an exit note is
 * read only for the pid it names.
 */
export function testTheWordsForAnEditorsEndAgreeWithTheRuleAndTheNoteNamesItsPid(): void {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-editor-words-'));
  try {
    mkdirSync(join(project, '.godot'), { recursive: true });
    const status = 0xc0000005;
    const settle = (console: string | null, pid: number, noted: string | null): [string, boolean] => {
      rmSync(editorLogPath(project), { force: true });
      rmSync(editorExitPath(project), { force: true });
      if (console !== null) {
        writeFileSync(editorLogPath(project), console);
      }
      if (noted !== null) {
        writeFileSync(editorExitPath(project), noted);
      }
      const printed = console === null ? [] : linesAsPrinted(console);
      return [howTheEditorEnded(project, pid), diedAsItStarted(status, printed)];
    };
    assert.deepEqual(
      [settle('\n\n', 7, `7 ${status}`), settle('', 7, `7 ${status}`), settle(null, 7, `7 ${status}`)],
      [
        [`${exitCodeText(status)}, and it printed only blank lines`, false],
        [`${exitCodeText(status)}, and it printed nothing`, true],
        [`${exitCodeText(status)}, and it wrote no console`, true],
      ],
      'blank lines are output to the rule and to the words, and an empty console is neither',
    );
    assert.deepEqual(
      [
        settle(ENGINE_BANNER_LINE, 8, '9 3')[0],
        settle(ENGINE_BANNER_LINE, 8, '8 3')[0],
        settle(ENGINE_BANNER_LINE, 8, null)[0],
      ],
      [
        'its exit status was not recorded, and it printed only its banner',
        'exit code 3, and it printed only its banner',
        'its exit status was not recorded, and it printed only its banner',
      ],
      'a note left by another pid is not this editor’s',
    );
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

/** An `editor_run check` boot that dies after its banner is started again. */
export async function testABootCheckThatDiesAfterItsBannerIsStartedAgain(): Promise<void> {
  const real = resolveGodotPath();
  if (process.platform !== 'win32' || real === null) {
    if (process.env['GDHARNESS_REQUIRE_GODOT'] && real === null) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    return;
  }
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-banner-boot-'));
  const project = join(scratch, 'project');
  const marker = join(scratch, 'marker');
  try {
    mkdirSync(project);
    writeFileSync(
      join(project, 'project.godot'),
      'config_version=5\n\n[application]\nconfig/name="Boot"\nrun/main_scene="res://main.tscn"\n',
    );
    writeFileSync(join(project, 'main.tscn'), '[gd_scene format=3]\n\n[node name="Main" type="Node"]\n');
    const crashingStandIn = await crashingEngine();
    await withStdioServer(
      async (call) => {
        const checked: unknown = JSON.parse(
          await call('editor_run', { projectPath: project, op: 'check' }, ENGINE_CALL_TIMEOUT_MS),
        );
        assert.deepEqual(
          [get(checked, 'booted'), get(checked, 'exitCode'), startsNoted(marker, '--quit-after')],
          [true, 0, 2],
          `the boot is started again after its banner and a crash: ${JSON.stringify(checked)}`,
        );
      },
      {
        GODOT_PATH: crashingStandIn,
        GDH_REAL_ENGINE: real,
        GDH_CRASH_MARKER: marker,
        GDH_CRASH_WHEN: '--quit-after',
      },
    );
  } finally {
    sweep(scratch);
  }
}

/**
 * An engine the helper cannot start, after it answered `--version`, is answered by a boot check at
 * once with the helper's reason and no exit code, and not after the call's whole limit.
 */
export async function testAHelperFailureIsAnsweredAtOnceWithItsReasonByABootCheck(): Promise<void> {
  if (process.platform !== 'win32') {
    return;
  }
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-helper-failure-'));
  const engine = join(scratch, 'engine dir', 'godot engine.exe');
  const user = process.env['USERNAME'] ?? '';
  try {
    mkdirSync(dirname(engine));
    cpSync(await crashingEngine(), engine);
    const project = join(scratch, 'project');
    writeTree(project, {
      'project.godot':
        'config_version=5\n\n[application]\nconfig/name="Failure"\nrun/main_scene="res://main.tscn"\n',
      'main.tscn': '[gd_scene format=3]\n\n[node name="Main" type="Node"]\n',
    });
    await withStdioServer(
      async (call) => {
        const check = async (): Promise<{ said: unknown; ms: number }> => {
          const began = Date.now();
          const said: unknown = JSON.parse(
            await call(
              'editor_run',
              { projectPath: project, op: 'check', frames: 10, timeoutMs: 60_000 },
              ENGINE_CALL_TIMEOUT_MS,
            ),
          );
          return { said, ms: Date.now() - began };
        };
        const first = await check();
        assert.equal(
          get(first.said, 'booted'),
          true,
          `the engine boots before it is denied: ${JSON.stringify(first.said)}`,
        );
        const acl = spawnSyncHidden('icacls', [engine, '/deny', `${user}:(X)`], { encoding: 'utf8' });
        assert.equal(acl.status, 0, `the engine is made unstartable: ${acl.stdout}${acl.stderr}`);
        const failed = await check();
        const answer = JSON.stringify(failed.said);
        assert.ok(
          failed.ms < 30_000,
          `the boot check answers at once, not at its limit: ${String(failed.ms)} ms`,
        );
        assert.equal(get(failed.said, 'hung'), false, `and does not call it a hang: ${answer}`);
        assert.match(
          answer,
          /could not be started: CreateProcessW .*Access is denied/u,
          `and says why: ${answer}`,
        );
        assert.equal(
          get(failed.said, 'exitCode'),
          null,
          `an engine that never ran has no exit code, and the helper's is not its: ${answer}`,
        );
      },
      { GODOT_PATH: engine },
    );
  } finally {
    // Harmless where nothing was denied.
    spawnSyncHidden('icacls', [engine, '/remove:d', user], { encoding: 'utf8' });
    sweep(scratch);
  }
}

/**
 * A test run whose own engine the helper cannot start, after the class cache, the import and the
 * rest were done by engines that started, is answered at once with the helper's reason. The
 * stand-in makes itself unstartable at the start before the test engine's.
 */
export async function testATestRunsEngineThatCannotBeStartedIsAnsweredAtOnce(): Promise<void> {
  const engines = commandTestEngines();
  if (engines === null || process.platform !== 'win32') {
    return;
  }
  const { project, slots, checkouts } = commandTestProject(engines.godotPath, engines.gdunit);
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-test-denied-'));
  const engine = join(scratch, 'engine dir', 'godot engine.exe');
  const marker = join(project, 'marker');
  try {
    mkdirSync(dirname(engine));
    cpSync(await crashingEngine(), engine);
    await withStdioServer(
      async (_call, request) => {
        const response = await request(
          'tools/call',
          {
            name: 'project_test',
            arguments: { projectPath: project, path: 'res://tests/ok_test.gd', timeoutMs: 60_000 },
          },
          ENGINE_CALL_TIMEOUT_MS * 3,
        );
        const blocks = asArray(get(response, 'result', 'content')).map((block) => String(get(block, 'text')));
        const said = blocks.join('\n');
        assert.doesNotMatch(said, /exit code 1\b/u, `and names no exit code of the helper's: ${said}`);
        const answered = JSON.parse(blocks.find((one) => one.trimStart().startsWith('{')) ?? '{}') as unknown;
        assert.equal(
          get(answered, 'hung'),
          false,
          `the test run is not left to its limit and called a hang: ${said}`,
        );
        assert.match(
          said,
          /could not be started: CreateProcessW .*Access is denied/u,
          `and says why, from the test engine's own start: ${said}`,
        );
        assert.doesNotMatch(said, /refresh_class_cache|import failed/u, `not from an earlier step: ${said}`);
        assert.equal(get(answered, 'exitCode'), null, `with no exit code, the engine never ran: ${said}`);
      },
      {
        GODOT_PATH: engine,
        GDH_REAL_ENGINE: engines.godotPath,
        GDH_CRASH_MARKER: marker,
        GDH_DENY_AFTER: '4',
      },
    );
  } finally {
    spawnSyncHidden('icacls', [engine, '/remove:d', process.env['USERNAME'] ?? ''], { encoding: 'utf8' });
    sweep(project, slots, checkouts, scratch);
  }
}

/**
 * A helper program the system will not run is answered as a start that failed, by the server, a
 * headless start and the keeper launcher alike, with the helper's path and the system's reason and
 * no exit code. It leaves no scratch folder behind, so a server that lives on does not collect one
 * for every call.
 */
export async function testAHelperThatCannotBeRunLeavesNoScratchFolder(): Promise<void> {
  if (process.platform !== 'win32') {
    return;
  }
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-helper-denied-'));
  const temp = join(scratch, 'temp');
  const engine = join(scratch, 'engine dir', 'godot engine.exe');
  const user = process.env['USERNAME'] ?? '';
  const helper = (): string | undefined =>
    readdirSync(temp).find((name) => /^gdharness-desktop-[0-9a-f]+\.exe$/u.test(name));
  try {
    mkdirSync(temp);
    mkdirSync(dirname(engine));
    cpSync(await crashingEngine(), engine);
    const project = join(scratch, 'project');
    writeTree(project, {
      'project.godot':
        'config_version=5\n\n[application]\nconfig/name="Denied"\nrun/main_scene="res://main.tscn"\n',
      'main.tscn': '[gd_scene format=3]\n\n[node name="Main" type="Node"]\n',
    });
    // A server keeps its helper running, so one that was started before the program was made
    // unrunnable still serves. The refusal is met by the servers started after it.
    await withStdioServer(
      async (call) => {
        const first = await call(
          'editor_run',
          { projectPath: project, op: 'check', frames: 10 },
          ENGINE_CALL_TIMEOUT_MS,
        );
        assert.match(first, /"booted": true/u, `the first start runs, and compiles the helper: ${first}`);
        const program = helper();
        assert.ok(
          program !== undefined,
          `the helper is in the server's temp folder: ${readdirSync(temp).join(' ')}`,
        );
        const acl = spawnSyncHidden('icacls', [join(temp, program), '/deny', `${user}:(X)`], {
          encoding: 'utf8',
        });
        assert.equal(acl.status, 0, `the helper is made unrunnable: ${acl.stdout}${acl.stderr}`);
      },
      { GODOT_PATH: engine, TEMP: temp, TMP: temp },
    );
    await withStdioServer(
      async (call) => {
        const check = async (): Promise<string> =>
          await call('editor_run', { projectPath: project, op: 'check', frames: 10 }, ENGINE_CALL_TIMEOUT_MS);
        // A system that refuses to run a program, as a policy allowing only some would, is no
        // defect of the server's: the start failed, and the answer says so and why.
        const refused = await check();
        assert.doesNotMatch(refused, /defect|does not handle/iu, `no defect banner: ${refused}`);
        assert.match(
          refused,
          /the desktop helper could not be run: .*gdharness-desktop-[0-9a-f]+\.exe/u,
          `the helper's path and the system's reason: ${refused}`,
        );
        assert.match(refused, /"exitCode": null/u, `and no exit code: ${refused}`);
        for (let again = 0; again < 2; again += 1) {
          await check();
        }
        const own = { env: { ...process.env, TEMP: temp, TMP: temp }, encoding: 'utf8' as const };
        const run = spawnSyncHidden(
          process.execPath,
          [join(process.cwd(), 'test', 'support', 'run-engine-once.ts')],
          { ...own, timeout: 120_000 },
        );
        const ranOnce: unknown = JSON.parse(run.stdout.trim().split('\n').at(-1) ?? '{}');
        assert.equal(get(ranOnce, 'exitCode'), null, `a headless start has no exit code: ${run.stdout}`);
        assert.match(
          String(get(ranOnce, 'failure')),
          /^the desktop helper could not be run: .*gdharness-desktop-[0-9a-f]+\.exe/u,
          `and names the helper and the reason: ${run.stdout}${run.stderr}`,
        );
        const launched = spawnSyncHidden(process.execPath, [resolve('build', 'keeper.js'), 'launch'], {
          ...own,
          input: JSON.stringify({
            command: engine,
            args: [],
            envChanges: {},
            run: { transcript: join(scratch, 'run.log'), startedAt: Date.now(), projectPath: scratch },
          }),
          timeout: 120_000,
        });
        assert.match(
          launched.stdout,
          /^error the desktop helper could not be run: .*gdharness-desktop-[0-9a-f]+\.exe/u,
          `the launcher says the same: ${launched.stdout}${launched.stderr}`,
        );
        const left = readdirSync(temp).filter((name) => /^gdharness-desktop-\d+-/u.test(name));
        assert.deepEqual(left, [], 'no scratch folder is left behind three failed starts');
      },
      { GODOT_PATH: engine, TEMP: temp, TMP: temp },
    );
  } finally {
    const program = existsSync(temp) ? helper() : undefined;
    if (program !== undefined) {
      spawnSyncHidden('icacls', [join(temp, program), '/remove:d', user], { encoding: 'utf8' });
    }
    sweep(scratch);
  }
}

/**
 * A boot check the server runs for a caller, on the desktop in use, has its engine in the named job
 * while it runs, and its being cut off at the timeout ends the engine.
 */
export async function testAServersBootCheckEngineRunsInANamedJobAndEndsWithItsCut(): Promise<void> {
  const real = resolveGodotPath();
  if (process.platform !== 'win32' || real === null) {
    if (process.env['GDHARNESS_REQUIRE_GODOT'] && real === null) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    return;
  }
  const { openJob } = await import('../support/job-objects.js');
  const { pidsWithCommandLine } = await import('../support/windows.js');
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-boot-job-'));
  const project = join(scratch, 'project');
  try {
    mkdirSync(project);
    writeFileSync(
      join(project, 'project.godot'),
      'config_version=5\n\n[application]\nconfig/name="BootJob"\nrun/main_scene="res://main.tscn"\n',
    );
    writeFileSync(join(project, 'main.tscn'), '[gd_scene format=3]\n\n[node name="Main" type="Node"]\n');
    await withStdioServer(
      async (call) => {
        const cut = call(
          'editor_run',
          { projectPath: project, op: 'check', frames: 1_000_000_000, timeoutMs: 20_000 },
          ENGINE_CALL_TIMEOUT_MS,
        );
        let engine: number | undefined;
        for (let look = 0; engine === undefined && look < 15; look += 1) {
          engine = (await pidsWithCommandLine('Godot', project))[0];
        }
        assert.ok(engine !== undefined, 'the engine is running');
        const job = openJob(engineJobName(engine));
        assert.ok(job !== null, `the job gdharness-engine-${String(engine)} exists while the engine runs`);
        assert.ok(job.holds(engine), 'and holds the engine');
        job.close();
        const checked: unknown = JSON.parse(await cut);
        assert.equal(
          get(checked, 'booted'),
          false,
          `the cut-off boot is not a boot: ${JSON.stringify(checked)}`,
        );
        assert.equal(
          await answeredWithin(() => (alive(engine) ? undefined : true), 30_000),
          true,
          'and the engine is gone once the check is cut off',
        );
      },
      { GODOT_PATH: real },
    );
  } finally {
    sweep(scratch);
  }
}

/** A `project_test` run whose engine dies after its banner is started again. */
export async function testATestRunThatDiesAfterItsBannerIsStartedAgain(): Promise<void> {
  const engines = commandTestEngines();
  if (engines === null || process.platform !== 'win32') {
    return;
  }
  const { project, slots, checkouts } = commandTestProject(engines.godotPath, engines.gdunit);
  const marker = join(project, 'marker');
  try {
    const crashingStandIn = await crashingEngine();
    await withStdioServer(
      async (_call, request) => {
        const response = await request(
          'tools/call',
          { name: 'project_test', arguments: { projectPath: project, path: 'res://tests/ok_test.gd' } },
          ENGINE_CALL_TIMEOUT_MS * 3,
        );
        const blocks = asArray(get(response, 'result', 'content')).map((block) => String(get(block, 'text')));
        const answer = JSON.parse(blocks.find((one) => one.trimStart().startsWith('{')) ?? '{}') as unknown;
        assert.deepEqual(
          [get(answer, 'verdict'), startsNoted(marker, '--suites-in')],
          ['passed', 2],
          `the suites are run again after the engine's banner and a crash: ${blocks.join('\n')}`,
        );
      },
      {
        GODOT_PATH: crashingStandIn,
        GDH_REAL_ENGINE: engines.godotPath,
        GDH_CRASH_MARKER: marker,
        GDH_CRASH_WHEN: '--suites-in',
      },
    );
  } finally {
    sweep(project, slots, checkouts);
  }
}
