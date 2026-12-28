import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { watchedEngine } from '../../src/engine-launch.js';
import type { EngineRun } from '../../src/engine-run.js';
import { crashedAtStart, ENGINE_STARTS, howItEnded, startedUntilItRuns } from '../../src/engine-run.js';
import { GameLog } from '../../src/game-log.js';
import { diedAsItStarted, linesAsPrinted } from '../../src/start-race.js';
import { judgeEngine } from '../../src/suite-judge.js';
import { ENGINE_BANNER_LINE } from '../support/crashing-engine.js';
import { readRun } from '../support/regression/console-reports.js';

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

  const windowed = [
    'Godot Engine v4.7.2.stable.official.ed1daf0bf - https://godotengine.org',
    'WARNING: Your video card drivers seem not to support the required OpenGL 3.3 version, switching to ANGLE.',
    '     at: DisplayServerWindows (platform/windows/display_server_windows.cpp:8227)',
    'OpenGL API OpenGL ES 3.0 (ANGLE 2.1.1 git hash: aaebda1c5a40) - Compatibility - Using Device: Google Inc.',
  ].join('\n');
  assert.deepEqual(
    [
      crashedAtStart(run(0xc06d007f, printed(windowed))),
      crashedAtStart(run(0xc06d007f, printed(`${windowed}\nready`))),
      crashedAtStart(run(0xc0000005, printed(windowed))),
      diedAsItStarted(0xc06d007f, linesAsPrinted(windowed)),
      diedAsItStarted(
        0xc06d007f,
        linesAsPrinted(
          `${ENGINE_BANNER_LINE}\nVulkan 1.3.280 - Forward+ - Using Device #0: NVIDIA - GeForce`,
        ),
      ),
    ],
    [true, false, false, true, true],
    'a window prints its display driver before the project runs, so a race after those lines is still a start',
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
        'It died as it started once, before printing past its start-up lines, and was started again.',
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

function runThatPrinted(printed: string, exitCode: number, crashedStarts: number): EngineRun {
  const log = new GameLog();
  log.append('stdout', Buffer.from(printed));
  log.finish();
  return { log, exitCode, exitSignal: null, failure: null, crashedStarts };
}

export function testTheEndOfAStartedAgainEngineSaysWhatEachStartDid(): void {
  const banner = `${ENGINE_BANNER_LINE}\n`;
  const raced = howItEnded(runThatPrinted(banner, START_RACE_STATUS, 2));
  assert.equal(
    raced,
    "exit code 0xC06D007F, a start that failed on a missing procedure, and died as it started on each of its 3 starts, printing nothing past its start-up lines. Either the engine's start race or a library the project loads causes that",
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
    'exit code 1, and the start before it died as it started, printing nothing past its start-up lines',
    'the last start printed, so only the one before it is described',
  );
  assert.equal(
    howItEnded(runThatPrinted(`${banner}more\n`, 1, 2)),
    'exit code 1, and the 2 starts before it died as they started, printing nothing past its start-up lines',
    'the earlier starts are counted',
  );
  assert.equal(
    howItEnded(runThatPrinted(`${banner}more\n`, START_RACE_STATUS, 1)),
    'exit code 0xC06D007F, a start that failed on a missing procedure, and the start before it died as it started, printing nothing past its start-up lines',
    'a last start that died past its banner is not called a banner-alone death',
  );
  assert.equal(
    howItEnded(runThatPrinted(banner, 1, 0)),
    'exit code 1',
    'a run started once says nothing of starts',
  );
}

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

export async function testAnEngineStartedAgainOnlyOnTheStatusAndOutputItWas(): Promise<void> {
  if (process.platform === 'win32') {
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
