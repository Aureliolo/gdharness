import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { availableParallelism, constants, getPriority, setPriority, tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { text as pipedText } from 'node:stream/consumers';
import { pathToFileURL } from 'node:url';
import { alive, exitOf } from '../../src/alive.js';
import { CompiledHelper } from '../../src/compiled-helper.js';
import type { DesktopStart } from '../../src/desktop.js';
import {
  engineJobName,
  ensureHelperCompiled,
  HELPER_SOURCE,
  HIDDEN_DESKTOP,
  helperAssembly,
  helperExit,
  helperFailure,
  helperStep,
  helperPid as pidTheHelperWrote,
  retireHelper,
  spawnOnDesktop,
  throughHelper,
  windowsCommandLine,
} from '../../src/desktop.js';
import { HelpedChild, helperFor, ServedHelper } from '../../src/desktop-process.js';
import { editorHelperOutputPath } from '../../src/editor-log.js';
import { editorDesktopOf } from '../../src/editor-open.js';
import { watchedEngine } from '../../src/engine-launch.js';
import type { EngineRun } from '../../src/engine-run.js';
import { howItEnded, runEngine } from '../../src/engine-run.js';
import { SLOT_COUNT_VARIABLE } from '../../src/engine-slots.js';
import { GameLog } from '../../src/game-log.js';
import { askTheKeepersDebugger, askTheKeeperToStop } from '../../src/keeper-channel.js';
import { claimRun, orphanedSince } from '../../src/orphaned-run.js';
import type { SentSpec } from '../../src/outside.js';
import { readLaunched, receivedSpec, sendSpec, withChanges } from '../../src/outside.js';
import type { RunRecord } from '../../src/run-record.js';
import { readRunRecord, runRecordPath, writeRunRecord } from '../../src/run-record.js';
import { gameTheEditorPlays } from '../../src/server/editor-play.js';
import { editorPickedUpRun } from '../../src/server/game-adopt.js';
import { boxThatEndedTheGame } from '../../src/server/game-start.js';
import { untilStoppedEngineGone } from '../../src/server/test-run.js';
import type { ChildProcess, SpawnOptions } from '../../src/spawn.js';
import { runHidden, runSyncHidden, spawnHidden, spawnShown, spawnSyncHidden } from '../../src/spawn.js';
import { holdExit, prepareWholeExits } from '../../src/whole-exit.js';
import {
  BOX_GAME_RAN_ON,
  BOX_GAME_TEXT,
  BOX_GAME_TITLE,
  boxGame,
  boxGameConsole,
} from '../support/box-game.js';
import { consoleProbe } from '../support/console-probe.js';
import { endEnginesUnder } from '../support/engines.js';
import { HIDDEN_SPAWN_PRELUDE } from '../support/hidden-spawn.js';
import { asNumber, get, text } from '../support/json.js';
import { isRecord, parseTextContent, textOf } from '../support/json-rpc.js';
import { MetProcesses } from '../support/met.js';
import {
  ENGINE_CALL_TIMEOUT_MS,
  WINDOWED_BOOT_MS,
  windowedRunRefused,
} from '../support/regression/played-games.js';
import { commandTestEngines } from '../support/regression/run-results.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { withStdioServer } from '../support/regression/stdio-server.js';
import { commandTestProject } from '../support/regression/test-command-projects.js';
import { answeredWithin, delay, isAlive, sweepAKeeperCase } from '../support/regression/waiting.js';
import { REAL_ENGINE_VARIABLE, rendererLessEngine } from '../support/renderer-less-engine.js';
import { ServerProcess } from '../support/server.js';
import { slotCountForEngines, suiteSlotCount, TEST_ENGINES_VARIABLE } from '../support/slots.js';
import { sweep } from '../support/sweep.js';
import { WINDOWS_ASK_STAND_IN } from '../support/windows-ask-stand-in.js';

/**
 * What the launcher is sent and what it answers are read strictly: a spec comes back as it was
 * sent, a malformed one is refused whole, a variable is set or taken away by name, and the first
 * line a launcher prints is its answer.
 */
export async function testALauncherSpecIsReadBackAsSentAndAnAnswerByItsFirstLine(): Promise<void> {
  const sent: SentSpec = {
    command: 'godot',
    args: ['--path', 'my game'],
    envChanges: { KEPT: 'a', GONE: null },
    run: {
      transcript: 'out.log',
      startedAt: 5,
      projectPath: 'p',
      servedBy: 'q',
      profile: 'prof',
      breakpoints: ['res://a.gd:3'],
      debugged: false,
      slot: { lock: 'l' },
    },
    desktop: 'desk',
    noActivate: true,
  };
  // Only the stdin of a child is written to, so a pipe in its place will do.
  const pipe = new PassThrough();
  sendSpec({ stdin: pipe }, sent);
  const written = await pipedText(pipe);
  const received = async (body: string): Promise<SentSpec> => {
    const real = Object.getOwnPropertyDescriptor(process, 'stdin');
    Object.defineProperty(process, 'stdin', { value: Readable.from([body]), configurable: true });
    try {
      return await receivedSpec();
    } finally {
      if (real !== undefined) {
        Object.defineProperty(process, 'stdin', real);
      }
    }
  };
  assert.deepEqual(await received(written), sent, 'a spec comes back as it was sent');
  assert.deepEqual(
    await received(JSON.stringify({ command: 'x', args: [], envChanges: {} })),
    { command: 'x', args: [], envChanges: {} },
    'a spec with only the required parts has no others made up',
  );
  const base = { command: 'x', args: [], envChanges: {} };
  for (const [name, spoiled] of [
    ['no command', { ...base, command: undefined }],
    ['a command that is a number', { ...base, command: 3 }],
    ['an argument that is a number', { ...base, args: ['a', 4] }],
    ['arguments that are a string', { ...base, args: 'a' }],
    ['an environment change that is a number', { ...base, envChanges: { A: 1 } }],
    ['an environment that is a list', { ...base, envChanges: [] }],
    ['a run with no transcript', { ...base, run: { startedAt: 1, projectPath: 'p' } }],
    ['a run started at a string', { ...base, run: { transcript: 't', startedAt: '1', projectPath: 'p' } }],
    [
      'a run with a slot whose lock is a number',
      { ...base, run: { transcript: 't', startedAt: 1, projectPath: 'p', slot: { lock: 3 } } },
    ],
    [
      'breakpoints that are not text',
      { ...base, run: { transcript: 't', startedAt: 1, projectPath: 'p', breakpoints: [1] } },
    ],
    ['a desktop that is a number', { ...base, desktop: 7 }],
    ['a noActivate that is a string', { ...base, noActivate: 'yes' }],
  ] as const) {
    await assert.rejects(
      received(JSON.stringify(spoiled)),
      /is not a spec a server sends/u,
      `${name} is refused`,
    );
  }
  await assert.rejects(received('[]'), /is not a spec a server sends/u, 'a list is no spec');

  const env = { KEPT: 'old', GONE: 'x', OTHER: 'y' };
  assert.deepEqual(
    withChanges(env, { KEPT: 'new', GONE: null, ADDED: 'z' }),
    { KEPT: 'new', OTHER: 'y', ADDED: 'z' },
    'a change sets or removes a variable and leaves the rest',
  );
  assert.deepEqual(
    env,
    { KEPT: 'old', GONE: 'x', OTHER: 'y' },
    'and the environment it was given is not touched',
  );
  assert.deepEqual(withChanges(env, {}), env, 'no change is the same environment');

  assert.deepEqual(readLaunched('pid 12\n'), { pid: 12 });
  assert.deepEqual(
    readLaunched('\n  \n  pid 7  \nmore\n'),
    { pid: 7 },
    'blank lines before the answer are skipped',
  );
  assert.deepEqual(readLaunched('error no such file\n'), { error: 'no such file' });
  assert.deepEqual(readLaunched(''), { error: 'the launcher said nothing' });
  assert.deepEqual(readLaunched('  \n'), { error: 'the launcher said nothing' });
  assert.deepEqual(
    readLaunched('warning: x\npid 9\n'),
    { error: 'warning: x' },
    'the first line is the answer, so a line before the pid is an error naming it',
  );
  assert.deepEqual(readLaunched('pid abc'), { error: 'pid abc' }, 'a pid that is no number is an error');
}

/**
 * A keeper that cannot write its run's note goes on holding the run.
 *
 * The note is written after the game has started, so a keeper that ended over a failed write left
 * the game running with nothing holding it and gave the server no pid either: the launcher answered
 * that the keeper had ended before it said anything. The note's path is made a directory, which no
 * write can replace, and a stand-in is launched through the launcher and keeper the server uses.
 */
export async function testAKeeperHoldsARunWhoseNoteItCannotWrite(): Promise<void> {
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-unwritable-note-'));
  const runtime = join(scratch, 'runtime');
  const project = join(scratch, 'project');
  const met = new MetProcesses();
  try {
    mkdirSync(project);
    mkdirSync(runRecordPath(project, runtime), { recursive: true });
    const answer = join(scratch, 'launched.json');
    const launcher = join(scratch, 'launch.mjs');
    const spec = {
      command: process.execPath,
      args: ['-e', 'setTimeout(() => {}, 60000)'],
      run: { transcript: join(runtime, 'runs', 'run-1.log'), startedAt: Date.now(), projectPath: project },
    };
    writeFileSync(
      launcher,
      [
        `import { writeFileSync } from 'node:fs';`,
        `import { launchOutsideTheTree } from ${JSON.stringify(pathToFileURL(resolve('build', 'outside.js')).href)};`,
        `const launched = await launchOutsideTheTree(${JSON.stringify(spec)}, process.execPath, ${JSON.stringify(resolve('build', 'keeper.js'))});`,
        `writeFileSync(${JSON.stringify(answer)}, JSON.stringify(launched));`,
      ].join('\n'),
    );
    const ran = spawnSyncHidden(process.execPath, [launcher], {
      encoding: 'utf8',
      timeout: 60_000,
      env: { ...process.env, GDHARNESS_RUNTIME_DIR: runtime },
    });
    const said: unknown = existsSync(answer) ? JSON.parse(readFileSync(answer, 'utf8')) : null;
    const pid = get(said, 'pid');
    assert.ok(
      typeof pid === 'number',
      `the launch answers with the run's pid: ${JSON.stringify(said)} ${ran.stdout} ${ran.stderr}`,
    );
    await met.meet(pid);
    assert.ok(isAlive(pid), `and the run is going: pid ${String(pid)}`);
    assert.ok(statSync(runRecordPath(project, runtime)).isDirectory(), 'with no note written in its place');
  } finally {
    await met.end();
    sweep(scratch);
  }
}

/**
 * A run whose server has gone and which no other server took over is ended by its keeper, so its
 * engine slot is given back (#1705). A run whose server is still there is left alone, and the
 * limit is shortened for the test.
 */
export async function testAKeeperEndsARunWhoseServerHasGone(): Promise<void> {
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-orphaned-run-'));
  const runtime = join(scratch, 'runtime');
  const met = new MetProcesses();
  const before = process.env['GDHARNESS_ORPHANED_AFTER_MS'];
  process.env['GDHARNESS_ORPHANED_AFTER_MS'] = '1500';
  const servers: ReturnType<typeof spawnHidden>[] = [];
  try {
    const started = async (
      name: string,
    ): Promise<{ pid: number; server: ReturnType<typeof spawnHidden> }> => {
      const server = spawnHidden(process.execPath, ['-e', 'setTimeout(() => {}, 120000)'], {
        stdio: 'ignore',
      });
      servers.push(server);
      const project = join(scratch, name);
      const launched = launchedThroughTheKeeper(project, runtime, {
        command: process.execPath,
        args: ['-e', 'setTimeout(() => {}, 120000)'],
        run: {
          transcript: join(project, 'run.log'),
          startedAt: Date.now(),
          projectPath: project,
          serverPid: server.pid,
        },
      });
      const pid = get(launched, 'pid');
      assert.ok(
        typeof pid === 'number',
        `the launch answers with the run's pid: ${JSON.stringify(launched)}`,
      );
      await met.meet(pid);
      return { pid, server };
    };
    const orphan = await started('orphan');
    const held = await started('held');
    orphan.server.kill();
    assert.ok(
      (await answeredWithin(() => (alive(orphan.pid) ? undefined : true), 30_000)) === true,
      'the game of a run whose server has gone is ended by its keeper',
    );
    assert.ok(alive(held.pid), 'and the game of a run whose server is there is not');
  } finally {
    for (const server of servers) {
      server.kill();
    }
    if (before === undefined) {
      delete process.env['GDHARNESS_ORPHANED_AFTER_MS'];
    } else {
      process.env['GDHARNESS_ORPHANED_AFTER_MS'] = before;
    }
    await met.end();
    sweep(scratch);
  }
}

/** A server taking a run over writes its pid into the note, so the keeper counts the run as held. */
export function testAServerTakingARunOverClaimsItsNote(): void {
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-claimed-run-'));
  const before = process.env['GDHARNESS_RUNTIME_DIR'];
  process.env['GDHARNESS_RUNTIME_DIR'] = scratch;
  try {
    const record: RunRecord = {
      pid: process.pid,
      transcript: join(scratch, 'run.log'),
      startedAt: Date.now(),
      startedBy: Date.now(),
      projectPath: join(scratch, 'project'),
      serverPid: 2_000_000_000,
      arguments: [],
      command: process.execPath,
    };
    writeRunRecord(record);
    claimRun(record, 4242);
    assert.equal(readRunRecord(record.projectPath)?.serverPid, 4242, 'a run going is claimed');
    const ended = { ...record, endedAt: Date.now() };
    writeRunRecord(ended);
    claimRun(ended, 4243);
    assert.equal(readRunRecord(record.projectPath)?.serverPid, 2_000_000_000, 'a run that ended is not');
  } finally {
    if (before === undefined) {
      delete process.env['GDHARNESS_RUNTIME_DIR'];
    } else {
      process.env['GDHARNESS_RUNTIME_DIR'] = before;
    }
    sweep(scratch);
  }
}

/** A run whose server went is ended only after the limit, and a server back in time keeps it. */
export function testAnOrphanedRunIsEndedOnlyAfterTheLimit(): void {
  const gone = (): boolean => false;
  const first = orphanedSince(7, null, 1_000, gone);
  assert.deepEqual(first, { since: 1_000, orphaned: false }, 'the clock starts at the first look');
  const later = orphanedSince(7, first.since, 1_000 + 10 * 60_000, gone);
  assert.equal(later.orphaned, true, 'and the limit ends the run');
  assert.deepEqual(
    orphanedSince(7, first.since, 5_000, () => true),
    { since: null, orphaned: false },
    'a server that is there stops the clock',
  );
  assert.deepEqual(orphanedSince(undefined, null, 5_000, gone), { since: null, orphaned: false });
}

/**
 * The command line a run on its own desktop is started with reads back as the arguments it was
 * given.
 *
 * CreateProcessW takes one string and the started program splits it again, so a project path with
 * a space, a quote in an argument or a trailing backslash each come out as something else unless
 * they were quoted the way the C runtime reads them. Read back by a real process rather than
 * compared with a string written here, since the rule is the runtime's and not this test's.
 */
export function testAWindowsCommandLineReadsBackAsItsArguments(): void {
  const awkward = [
    'plain',
    'with space',
    '',
    'a"quote',
    'C:\\dir with space\\',
    'back\\\\"slash',
    'tab\there',
    '\\\\server\\share',
  ];
  const line = windowsCommandLine('x', [
    '-e',
    'console.log(JSON.stringify(process.argv.slice(1)))',
    ...awkward,
  ]);
  if (process.platform !== 'win32') {
    assert.equal(line.split(' ')[0], 'x', 'the command comes first');
    console.log('command line round trip skipped (the C runtime rule is Windows only)');
    return;
  }
  const run = spawnSyncHidden(process.execPath, [line.slice(2)], {
    windowsVerbatimArguments: true,
    encoding: 'utf8',
  });
  assert.deepEqual(JSON.parse(run.stdout) as unknown, awkward, `read back: ${run.stdout} ${run.stderr}`);
}

/**
 * A console program compiled into [param scratch] that writes, to the path it is given, the startup
 * information Windows gave it and whether it has a console window: `flags=… show=… console=0|1
 * desktop=…`. Compiled rather than asked of PowerShell, since Windows PowerShell started detached
 * runs nothing, and PowerShell's own startup information would be the one read.
 */
function startupProbe(scratch: string): string {
  const probe = join(scratch, 'probe.exe');
  const source = [
    'using System;',
    'using System.IO;',
    'using System.Runtime.InteropServices;',
    'public static class Probe {',
    // Pointers rather than strings: the structure is the system's, and a marshalled string would be
    // freed on the way back, which corrupts the heap.
    '  [StructLayout(LayoutKind.Sequential)]',
    '  struct StartupInfo {',
    '    public int cb; public IntPtr reserved, desktop, title;',
    '    public int x, y, xSize, ySize, xCount, yCount, fill, flags;',
    '    public short show, reservedSize;',
    '    public IntPtr reservedBytes, input, output, error;',
    '  }',
    '  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern void GetStartupInfoW(ref StartupInfo info);',
    '  [DllImport("kernel32.dll")] static extern IntPtr GetConsoleWindow();',
    '  public static void Main(string[] args) {',
    '    StartupInfo info = new StartupInfo();',
    '    info.cb = Marshal.SizeOf(typeof(StartupInfo));',
    '    GetStartupInfoW(ref info);',
    '    string console = GetConsoleWindow() == IntPtr.Zero ? "0" : "1";',
    // Written beside and moved into place, because the wait below is for the file to exist and
    // WriteAllText creates it before it writes: a Windows runner read it empty in between.
    '    File.WriteAllText(args[0] + ".part", "flags=" + info.flags + " show=" + info.show + " console=" + console + " desktop=" + Marshal.PtrToStringUni(info.desktop));',
    '    File.Move(args[0] + ".part", args[0]);',
    '  }',
    '}',
  ].join('\n');
  const compiled = spawnSyncHidden(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      `Add-Type -TypeDefinition @'\n${source}\n'@ -OutputAssembly '${probe}' -OutputType ConsoleApplication`,
    ],
    { encoding: 'utf8' },
  );
  assert.ok(existsSync(probe), `the probe should compile: ${compiled.stdout} ${compiled.stderr}`);
  return probe;
}

/**
 * A launch asked to start without activation is started with that show state, on the desktop in use.
 *
 * The visible editor is the user's, and opening or reopening it must not take the keyboard from
 * whatever they are typing in. A program's first ShowWindow takes the show state its start named,
 * whatever it asks for, so SW_SHOWNOACTIVATE in the start's own information is what keeps the
 * window from being activated as it appears. That is read back by the process launched, which asks
 * Windows for its own startup information: a probe compiled here, since Windows PowerShell started
 * detached runs nothing. The launch without it is the control, started by Node, which names a show
 * state of its own that is not this one.
 */
export async function testALaunchWithoutActivationSaysSo(): Promise<void> {
  if (process.platform !== 'win32') {
    console.log('no-activate regression skipped (a Windows show state)');
    return;
  }
  const scratch = mkdtempSync(join(tmpdir(), 'gdharness-noactivate-'));
  try {
    const probe = startupProbe(scratch);

    const said = async (name: string, noActivate: boolean): Promise<string> => {
      const written = join(scratch, `${name}.txt`);
      const answer = join(scratch, `${name}.json`);
      const launcher = join(scratch, `${name}.mjs`);
      const spec = { command: probe, args: [written], ...(noActivate ? { noActivate: true } : {}) };
      writeFileSync(
        launcher,
        [
          `import { writeFileSync } from 'node:fs';`,
          `import { launchOutsideTheTree } from ${JSON.stringify(pathToFileURL(resolve('build', 'outside.js')).href)};`,
          `const launched = await launchOutsideTheTree(${JSON.stringify(spec)}, process.execPath, ${JSON.stringify(resolve('build', 'keeper.js'))});`,
          `writeFileSync(${JSON.stringify(answer)}, JSON.stringify(launched));`,
        ].join('\n'),
      );
      const ran = spawnSyncHidden(process.execPath, [launcher], {
        encoding: 'utf8',
        timeout: 90_000,
      });
      const launched: unknown = existsSync(answer) ? JSON.parse(readFileSync(answer, 'utf8')) : null;
      // The pid rather than the absence of an error: a launcher that wrote no answer has no error
      // either, and on the 1.1.49 run of main the control probe wrote nothing in thirty seconds
      // with nothing here to say whether it had been started at all.
      const pid = get(launched, 'pid');
      assert.ok(
        typeof pid === 'number',
        `the launch should start the probe: ${JSON.stringify(launched)}, launcher ${ran.status ?? ran.signal ?? ran.error?.message}: ${ran.stdout} ${ran.stderr}`,
      );
      for (let waited = 0; waited < 30_000 && !existsSync(written); waited += 200) {
        await delay(200);
      }
      // Said for the case that has happened: started, and nothing written, with whether the probe
      // was still going or had ended without writing.
      return existsSync(written)
        ? readFileSync(written, 'utf8')
        : `nothing written in 30s by pid ${pid}, which ${alive(pid) ? 'is still running' : 'has ended'}`;
    };

    const control = await said('control', false);
    assert.match(control, /show=\d+/, `the probe should report its show state: ${control}`);
    assert.doesNotMatch(
      control,
      /show=4 /,
      `a launch not asked should not start without activation: ${control}`,
    );
    const quiet = await said('quiet', true);
    // STARTF_USESHOWWINDOW is 1, so the flags are odd, and SW_SHOWNOACTIVATE is 4.
    const flags = Number(/flags=(\d+)/.exec(quiet)?.[1] ?? Number.NaN);
    assert.equal(flags % 2, 1, `the start should name a show state: ${quiet}`);
    assert.match(quiet, /show=4 /, `and it should be SW_SHOWNOACTIVATE: ${quiet}`);
    assert.doesNotMatch(quiet, new RegExp(HIDDEN_DESKTOP), `on the desktop in use: ${quiet}`);
  } finally {
    sweep(scratch);
  }
}

/**
 * The desktop helper is compiled once, apart from any start, and a compile that died leaves nothing
 * holding the next one.
 *
 * It used to be compiled inside the first windowed start on a machine. On a loaded Windows CI runner
 * that compile ran past the start's sixty seconds, the keeper ended it half done, and the next start
 * compiled it again. Now the first server compiles it as it starts, and a start waits for that compile
 * under a budget of its own. A real Windows PowerShell does the compiling, into a directory of this
 * case's own, so the machine's own copy is neither used nor touched.
 */
export async function testTheDesktopHelperIsCompiledOnce(): Promise<void> {
  if (process.platform !== 'win32') {
    console.log('desktop helper regression skipped (Windows only)');
    return;
  }
  const directory = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-helper-'));
  // A cache folder of its own, empty, so the compile is done here and not taken from the user's.
  const cache = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-helper-cache-'));
  const inheritedCache = process.env['XDG_CACHE_HOME'];
  process.env['XDG_CACHE_HOME'] = cache;
  try {
    const assembly = helperAssembly(directory);
    const lock = `${assembly}.compiling`;

    // Held by a process that is running: a server starting up goes on without it, and a start
    // waits for it until its budget runs out.
    writeFileSync(lock, String(process.pid));
    assert.equal(await ensureHelperCompiled(directory, 5_000, false), null, 'a server starting goes on');
    assert.equal(existsSync(assembly), false, 'without compiling beside the one holding the lock');
    assert.equal(
      await ensureHelperCompiled(directory, 1_000),
      'the desktop helper was not compiled within 1000 ms',
      'a start waits for the compile it found under way, for its budget and no longer',
    );

    // Held by a process that has gone, as a server ended mid-compile leaves it: taken at once.
    const ended = spawnSyncHidden(process.execPath, ['-e', ''], { encoding: 'utf8' }).pid;
    assert.ok(ended > 0 && !alive(ended), 'the case needs a pid that has gone');
    writeFileSync(lock, String(ended));
    // Two at once, as a suite's servers start: one compiles and the other waits for its assembly.
    const startedAt = Date.now();
    const both = await Promise.all([
      ensureHelperCompiled(directory, 90_000),
      ensureHelperCompiled(directory, 90_000),
    ]);
    assert.deepEqual(both, [null, null], `both see the helper compiled: ${JSON.stringify(both)}`);
    assert.ok(existsSync(assembly), 'the helper is compiled');
    assert.ok(Date.now() - startedAt < 120_000, 'and the dead lock held nothing up');
    assert.deepEqual(
      readdirSync(directory).filter((name) => name !== basename(assembly)),
      [],
      `no lock, partial assembly or source is left beside it: ${readdirSync(directory).join(', ')}`,
    );
    const compiledAt = statSync(assembly).mtimeMs;
    assert.equal(await ensureHelperCompiled(directory), null, 'a later call finds it');
    assert.equal(statSync(assembly).mtimeMs, compiledAt, 'and compiles nothing');
  } finally {
    if (inheritedCache === undefined) {
      delete process.env['XDG_CACHE_HOME'];
    } else {
      process.env['XDG_CACHE_HOME'] = inheritedCache;
    }
    sweep(directory, cache);
  }
}

/**
 * A suite takes no more engine slots than the process that started it allows through the suite's
 * own variable, and the machine's slot count does not cap it. The slot count a run's engines take
 * is read by a fresh process from the variables this suite leaves, so it is asked there.
 */
export function testTheSuiteTakesNoMoreEngineSlotsThanItsCallerAllows(): void {
  assert.equal(suiteSlotCount('2', 32), 2, 'a caller allowing 2 caps the suite below its own most');
  assert.equal(suiteSlotCount('1', 32), 1);
  assert.equal(suiteSlotCount('9', 32), 4, 'a count above the suite most does not raise it');
  assert.equal(suiteSlotCount('2', 1), 1, 'and one above the processors does not either');
  for (const none of [undefined, '', '0', '-3', '1.5', 'many']) {
    assert.equal(suiteSlotCount(none, 32), 4, `${String(none)} sets no cap: the suite most`);
    assert.equal(suiteSlotCount(none, 2), 2, `${String(none)} sets no cap: the processors`);
  }
  assert.equal(slotCountForEngines(1, '1'), '1', 'one engine takes the only slot of a machine of one');
  assert.equal(slotCountForEngines(2, '1'), '2', 'a run of two engines is given two under a cap of 1');
  assert.equal(slotCountForEngines(2, '4'), '4', 'and the suite count where that is higher');
  const slotCountIn = (counted: string | undefined, machineCount = '12'): number => {
    const env: NodeJS.ProcessEnv = { ...process.env, [SLOT_COUNT_VARIABLE]: machineCount };
    delete env[TEST_ENGINES_VARIABLE];
    if (counted !== undefined) {
      env[TEST_ENGINES_VARIABLE] = counted;
    }
    const script = [
      `await import(${JSON.stringify(pathToFileURL(join(process.cwd(), 'test', 'support', 'slots.ts')).href)});`,
      `const { machineSlots } = await import(${JSON.stringify(pathToFileURL(join(process.cwd(), 'src', 'engine-slots.ts')).href)});`,
      'process.stdout.write(String(machineSlots().count));',
    ].join('\n');
    const ran = spawnSyncHidden(process.execPath, ['-e', script], { encoding: 'utf8', env, timeout: 60_000 });
    assert.equal(ran.status, 0, `${ran.stdout}${ran.stderr}`);
    return Number(ran.stdout);
  };
  const own = suiteSlotCount(undefined, availableParallelism());
  assert.equal(slotCountIn(undefined), own, 'with no cap the suite takes its own count');
  assert.equal(slotCountIn(undefined, '1'), own, 'and the machine slot count is no cap');
  assert.equal(slotCountIn('junk'), own, 'nor is a cap that is not a count');
  assert.equal(slotCountIn('2'), Math.min(2, own), 'a cap of 2 leaves the engines of a run at most 2 slots');
  assert.equal(slotCountIn('1', '1'), 1);
}

/**
 * Two directories asking for one shipped helper compile it once between them. The cache is a
 * folder of this case's own. Each compile writes an assembly of its own bytes, so a second compile
 * would show as an assembly that differs from the cache's.
 */
export async function testAHelperIsCompiledOnceForEveryDirectoryThatAsksForIt(): Promise<void> {
  if (process.platform !== 'win32') {
    console.log('compiled helper cache regression skipped (Windows only)');
    return;
  }
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-helper-cache-'));
  const inherited = process.env['XDG_CACHE_HOME'];
  try {
    process.env['XDG_CACHE_HOME'] = join(root, 'cache');
    const source = 'public class OnceCompiled { }';
    const helper = new CompiledHelper('once helper', 'gdharness-once', source, { cached: true });
    const directory = (name: string): string => {
      const made = join(root, name);
      mkdirSync(made);
      return made;
    };
    const [first, second] = [directory('first'), directory('second')];
    assert.equal(await helper.ensure(first), null, 'the first directory gets the helper');
    const store = join(root, 'cache', 'gdharness', 'helpers');
    const stored = join(store, basename(helper.assembly(first)));
    assert.ok(existsSync(stored), 'and the cache keeps the compiled one');
    const compiled = readFileSync(helper.assembly(first));
    assert.deepEqual(readFileSync(stored), compiled, 'which is the one the directory holds');
    assert.equal(await helper.ensure(second), null, 'the second directory gets it too');
    assert.deepEqual(readFileSync(helper.assembly(second)), compiled, 'from the cache, compiled once');
    assert.deepEqual(readdirSync(second), [basename(helper.assembly(second))], 'with nothing left beside it');

    // A cached assembly that is not the one compiled there, or has no digest beside it, is never
    // handed on: the directory compiles its own, and that one replaces the cache's.
    const digestFile = `${stored}.sha256`;
    for (const [damage, bad, undigested] of [
      ['junk', Buffer.from('not an assembly'), false],
      ['truncated', compiled.subarray(0, compiled.length >> 1), false],
      ['undigested', Buffer.from('not an assembly either'), true],
    ] as const) {
      writeFileSync(stored, bad);
      if (undigested) {
        rmSync(digestFile);
      }
      const asked = directory(damage);
      assert.equal(await helper.ensure(asked), null, `a ${damage} cached assembly does not fail the caller`);
      const own = readFileSync(helper.assembly(asked));
      assert.equal(own.subarray(0, 2).toString('latin1'), 'MZ', `the ${damage} case compiles an assembly`);
      assert.notDeepEqual(own, compiled, `of its own, for the ${damage} case`);
      assert.deepEqual(readFileSync(stored), own, `which replaces the ${damage} one in the cache`);
      assert.equal(
        readFileSync(digestFile, 'utf8').trim(),
        createHash('sha256').update(own).digest('hex'),
        `with its digest beside it, for the ${damage} case`,
      );
      const after = directory(`${damage}-after`);
      assert.equal(await helper.ensure(after), null);
      assert.deepEqual(readFileSync(helper.assembly(after)), own, `and is handed on after the ${damage} one`);
    }

    // A helper built for one run is compiled where it is asked for, and the cache is left as it was.
    const held = readdirSync(store).toSorted();
    const run = directory('run');
    const perRun = new CompiledHelper('per-run helper', 'gdharness-per-run', `${source} // ${run}`);
    assert.equal(await perRun.ensure(run), null, 'a helper outside the cache compiles');
    assert.ok(existsSync(perRun.assembly(run)), 'into the directory that asks');
    assert.deepEqual(readdirSync(store).toSorted(), held, 'and puts nothing into the cache');

    // A cache that cannot be made leaves the compile in the directory asked for.
    const blocked = join(root, 'blocked');
    writeFileSync(blocked, 'a file where the cache folder would go');
    process.env['XDG_CACHE_HOME'] = blocked;
    const third = join(root, 'third');
    mkdirSync(third);
    assert.equal(await helper.ensure(third), null, 'a cache that cannot be used does not stop the compile');
    assert.ok(
      readFileSync(helper.assembly(third)).subarray(0, 2).toString('latin1') === 'MZ',
      'which is a compiled assembly',
    );
  } finally {
    if (inherited === undefined) {
      delete process.env['XDG_CACHE_HOME'];
    } else {
      process.env['XDG_CACHE_HOME'] = inherited;
    }
    sweep(root);
  }
}

/** Cleanup ends a process whose command line names a fixture directory, and only that one. */
export async function testCleanupEndsTheProcessesNamingAFixtureDirectoryAndNoOthers(): Promise<void> {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-ends-'));
  const named = join(root, 'named');
  const sibling = join(root, 'named-beside');
  const idle = (path: string): ReturnType<typeof spawnHidden> =>
    spawnHidden(process.execPath, ['-e', 'setInterval(() => {}, 1000)', path], { stdio: 'ignore' });
  const [target, other] = [idle(named), idle(sibling)];
  try {
    assert.ok(
      (await answeredWithin(
        () => (alive(target.pid ?? 0) && alive(other.pid ?? 0) ? true : undefined),
        5_000,
      )) === true,
      'both stand-ins run',
    );
    const ended = await endEnginesUnder(named);
    assert.deepEqual(
      ended.map((one) => one.pid),
      [target.pid],
      'only the process naming the directory is ended',
    );
    assert.equal(alive(target.pid ?? 0), false, 'and it is gone');
    assert.equal(alive(other.pid ?? 0), true, 'while one naming a longer directory runs on');
  } finally {
    target.kill();
    other.kill();
    sweep(root);
  }
}

/**
 * What [param lines] print when run by a fresh process whose temporary directory is
 * [param root]/[param temp], made if it is not there, and whose cache is [param root]/cache.
 * [param imports] name the modules each line may use, as `name: path under the repository`.
 */
function printedInAFreshTemp(
  root: string,
  temp: string,
  imports: Record<string, string>,
  lines: string[],
): string {
  const directory = join(root, temp);
  mkdirSync(directory, { recursive: true });
  const script = [
    ...Object.entries(imports).map(
      ([name, path]) =>
        `const { ${name} } = await import(${JSON.stringify(pathToFileURL(join(process.cwd(), path)).href)});`,
    ),
    ...lines,
    'process.exit(0);',
  ].join('\n');
  const ran = spawnSyncHidden(process.execPath, ['-e', script], {
    encoding: 'utf8',
    env: { ...process.env, TEMP: directory, TMP: directory, XDG_CACHE_HOME: join(root, 'cache') },
    timeout: 240_000,
  });
  assert.equal(ran.status, 0, `${ran.stdout}${ran.stderr}`);
  return `${ran.stdout}${ran.stderr}`;
}

/** The process table's assembly in the cache of [param root], once a process there has asked for it. */
function cachedProcessTable(root: string): string {
  const store = join(root, 'cache', 'gdharness', 'helpers');
  const table = readdirSync(store).find((name) => /^gdharness-processes-[\da-f]+\.dll$/.test(name));
  assert.ok(table !== undefined, `the cache holds the process table: ${readdirSync(store).join(', ')}`);
  return join(store, table);
}

const TABLE_IMPORTS = {
  processTree: 'src/process-children.ts',
  whyTheProcessTreeFailed: 'src/process-children.ts',
};

const ASK_THE_TABLE = [
  'const tree = await processTree();',
  "console.log(tree === undefined ? 'table failed: ' + whyTheProcessTreeFailed() : 'table answered: ' + String(tree.has(process.pid)));",
];

/** A process table the cache holds that does not load leaves Windows answering a server with a new temporary directory. */
export function testABadProcessTableInTheCacheStillAnswers(): void {
  if (process.platform !== 'win32') {
    console.log('cached process table regression skipped (Windows only)');
    return;
  }
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-table-cache-'));
  try {
    assert.match(printedInAFreshTemp(root, 'filled', TABLE_IMPORTS, ASK_THE_TABLE), /table answered: true/);
    const stored = cachedProcessTable(root);
    writeFileSync(stored, 'not an assembly');
    for (const temp of ['first', 'second']) {
      const printed = printedInAFreshTemp(root, temp, TABLE_IMPORTS, ASK_THE_TABLE);
      assert.match(
        printed,
        /table answered: true/,
        `a new temporary directory, ${temp} after the cache's copy went bad, gets a table that answers: ${printed}`,
      );
    }
    assert.equal(readFileSync(stored).subarray(0, 2).toString('latin1'), 'MZ', 'and the cache is mended');
  } finally {
    sweep(root);
  }
}

/**
 * Cleanup still ends the processes naming a fixture directory where the process table cannot be
 * read, and says once that it listed them another way.
 */
export async function testCleanupEndsAFixturesProcessesWhenTheTableCannotBeRead(): Promise<void> {
  if (process.platform !== 'win32') {
    console.log('unreadable process table cleanup regression skipped (Windows only)');
    return;
  }
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-blind-ends-'));
  const named = join(root, 'named');
  const idle = ['-e', 'setInterval(() => {}, 1000)', named];
  const target = spawnHidden(process.execPath, idle, { stdio: 'ignore' });
  try {
    printedInAFreshTemp(root, 'filled', TABLE_IMPORTS, ASK_THE_TABLE);
    // The same assembly name in the cleaning process's own temporary directory, which it loads from.
    mkdirSync(join(root, 'blind'));
    writeFileSync(join(root, 'blind', basename(cachedProcessTable(root))), 'not an assembly');
    assert.ok(
      (await answeredWithin(() => (alive(target.pid ?? 0) ? true : undefined), 5_000)) === true,
      'the stand-in runs',
    );
    const said = printedInAFreshTemp(root, 'blind', { endEnginesUnder: 'test/support/engines.ts' }, [
      `const ended = await endEnginesUnder(${JSON.stringify(named)}, ${JSON.stringify(join(root, 'other'))});`,
      `await endEnginesUnder(${JSON.stringify(join(root, 'another'))});`,
      "console.log('ended: ' + JSON.stringify(ended.map((one) => one.pid)));",
    ]);
    assert.match(said, new RegExp(`ended: \\[${String(target.pid)}\\]`), `the stand-in is ended: ${said}`);
    assert.equal(alive(target.pid ?? 0), false, 'and it is gone');
    assert.equal(
      said.split('the process table could not be read').length - 1,
      1,
      `the cleanup says once that it listed processes on its own: ${said}`,
    );
  } finally {
    target.kill();
    sweep(root);
  }
}

/** Whether [param child] has exited within [param ms]. */
async function exitedWithin(child: DesktopStart['child'], ms: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return true;
  }
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      new Promise<boolean>((settle) => {
        child.once('exit', () => {
          settle(true);
        });
      }),
      new Promise<boolean>((settle) => {
        timer = setTimeout(() => {
          settle(false);
        }, ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** What [param start]'s helper prints, as far as it has: the stand-in's one line. */
function standInSaid(start: DesktopStart): () => string {
  let heard = '';
  start.child.stdout?.on('data', (chunk: Buffer) => {
    heard += chunk.toString();
  });
  return () => heard;
}

/**
 * One call starts a process on a desktop: its files in the scratch folder, the stop and exit files
 * where they are named, the desktop in the environment only when one is named, and a stop that goes
 * through the helper. A stand-in prints the desktop it is told of and waits.
 */
export async function testADesktopStartIsOneCall(): Promise<void> {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-one-call-'));
  const kept = join(root, 'kept');
  const scratch = join(root, 'scratch');
  mkdirSync(kept);
  mkdirSync(scratch);
  const running: DesktopStart[] = [];
  const pids: number[] = [];
  const piped: SpawnOptions = { stdio: ['ignore', 'pipe', 'pipe'] };
  const waiting = [
    '-e',
    "console.log(process.env['GDHARNESS_DESKTOP'] ?? 'none'); setInterval(() => undefined, 1000);",
  ];
  const noDesktop = { ...process.env };
  delete noDesktop['GDHARNESS_DESKTOP'];
  try {
    // Every platform: the files are named inside the scratch folder, the stop and exit files as
    // handed, and a helper that is not there is an error of the child.
    const missing = join(root, 'no-helper');
    const beside = spawnOnDesktop(
      {
        desktop: HIDDEN_DESKTOP,
        directory: root,
        scratch,
        stop: join(kept, 'stop-missing'),
        exit: join(kept, 'exit-missing'),
      },
      process.execPath,
      ['-e', ''],
      { stdio: 'ignore' },
      missing,
    );
    const failed = new Promise<Error>((settle) => {
      beside.child.once('error', settle);
    });
    for (const name of ['spec', 'pid', 'error', 'step'] as const) {
      assert.equal(beside.files[name], join(scratch, name), `${name} is named inside the scratch folder`);
    }
    assert.equal(beside.files.stop, join(kept, 'stop-missing'), 'the stop file is as handed');
    assert.equal(beside.files.exit, join(kept, 'exit-missing'), 'the exit file is as handed');
    assert.ok(existsSync(beside.files.spec), 'the spec is written');
    assert.equal(beside.pid(), undefined, 'a helper that never ran wrote no pid');
    assert.ok((await failed) instanceof Error, 'a helper that is not there ends the child in an error');

    if (process.platform !== 'win32') {
      console.log('desktop start regression: the helper is Windows-only');
      return;
    }
    assert.equal(await ensureHelperCompiled(), null, 'the helper is compiled');
    const begin = (
      how: Parameters<typeof spawnOnDesktop>[0],
      command: string,
      args: readonly string[],
      options: SpawnOptions = piped,
    ): DesktopStart => {
      const start = spawnOnDesktop(how, command, args, options);
      running.push(start);
      return start;
    };
    const named = async (start: DesktopStart): Promise<number> => {
      const pid = await answeredWithin(() => start.pid(), 60_000);
      assert.ok(pid !== undefined, `the helper should name the process: ${helperStep(start.files.step)}`);
      pids.push(pid);
      return pid;
    };

    // Stopped through the helper, with the scratch folder gone as a keeper's is once the pid is read.
    const first = begin(
      {
        desktop: HIDDEN_DESKTOP,
        directory: root,
        scratch,
        stop: join(kept, 'stop'),
        exit: join(kept, 'exit'),
      },
      process.execPath,
      waiting,
    );
    const firstSaid = standInSaid(first);
    const firstPid = await named(first);
    assert.notEqual(firstPid, first.child.pid, 'the pid is the process, not its helper');
    assert.ok(alive(firstPid), 'and it is running');
    assert.equal(
      await answeredWithin(() => (firstSaid().includes(HIDDEN_DESKTOP) ? true : undefined), 60_000),
      true,
      `the process is told its desktop: ${firstSaid()}`,
    );
    rmSync(scratch, { recursive: true, force: true });
    first.stop();
    assert.ok(await exitedWithin(first.child, 60_000), 'the stop file ends the helper');
    assert.equal(
      await answeredWithin(() => (alive(firstPid) ? undefined : true), 30_000),
      true,
      'and the process with it',
    );
    // 257 has the low byte of the code a stop leaves, 1, so only a code the helper wrote is whole.
    assert.equal(helperExit(first.files.exit, 257), 1, 'the exit file is in the folder that outlives it');
    mkdirSync(scratch);

    // A crash is told whole where an exit file is named and no stop file is.
    const crashed = begin(
      {
        desktop: HIDDEN_DESKTOP,
        directory: root,
        scratch,
        exit: join(kept, 'exit-crash'),
        endsWithHelper: true,
      },
      join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'cmd.exe'),
      ['/d', '/c', 'exit', '-1073741819'],
    );
    assert.equal(crashed.files.stop, '', 'no stop file is named for a start that handed none');
    assert.ok(await exitedWithin(crashed.child, 60_000), 'the crashing stand-in ends');
    assert.equal(helperExit(crashed.files.exit, 5), 0xc0000005, 'its whole code is read from the exit file');

    // Neither file: the helper's end ends the process.
    const bare = begin(
      { desktop: HIDDEN_DESKTOP, directory: root, scratch, endsWithHelper: true },
      process.execPath,
      waiting,
    );
    assert.equal(bare.files.stop, '', 'no stop file');
    assert.equal(bare.files.exit, '', 'and no exit file are named for a start that handed neither');
    const barePid = await named(bare);
    bare.stop();
    assert.ok(await exitedWithin(bare.child, 60_000), 'a stop with no file ends the helper');
    assert.equal(
      await answeredWithin(() => (alive(barePid) ? undefined : true), 30_000),
      true,
      'and the process goes with it',
    );

    // A start in a folder holding the last start's pid does not read it.
    assert.ok(existsSync(bare.files.pid), "the case needs the last start's pid file in place");
    const absent = begin(
      { desktop: HIDDEN_DESKTOP, directory: root, scratch, endsWithHelper: true },
      'gdharness-no-such-command.exe',
      [],
    );
    assert.ok(await exitedWithin(absent.child, 60_000), 'the helper of a command that is not there ends');
    assert.equal(absent.pid(), undefined, "it names no pid, not the last start's");
    assert.match(
      helperFailure(absent.files.error) ?? '',
      /gdharness-no-such-command/,
      'and says which command it could not start',
    );

    // A start that names the first start's stop path, whose file was written, is not ended by it.
    assert.ok(existsSync(first.files.stop), "the case needs the first start's stop file written");
    const third = begin(
      {
        desktop: HIDDEN_DESKTOP,
        directory: root,
        scratch,
        stop: first.files.stop,
        exit: join(kept, 'exit-third'),
      },
      process.execPath,
      waiting,
    );
    assert.equal(
      existsSync(first.files.stop),
      false,
      "the last start's stop file is gone once the start returns",
    );
    const thirdPid = await named(third);
    assert.ok(alive(thirdPid), 'so the new process is running');

    // Named no desktop, it is told of none.
    const plain = begin(
      { noActivate: true, directory: root, scratch, endsWithHelper: true },
      process.execPath,
      waiting,
      { ...piped, env: noDesktop },
    );
    const plainSaid = standInSaid(plain);
    await named(plain);
    assert.equal(
      await answeredWithin(() => (plainSaid().includes('none') ? true : undefined), 60_000),
      true,
      `a start that names no desktop prints none: ${plainSaid()}`,
    );

    for (const start of running) {
      start.stop();
      assert.ok(await exitedWithin(start.child, 60_000), 'every stand-in is ended with its helper');
    }
    for (const pid of pids) {
      assert.equal(
        await answeredWithin(() => (alive(pid) ? undefined : true), 30_000),
        true,
        `pid ${pid} is gone`,
      );
    }
  } finally {
    for (const start of running) {
      start.stop();
      start.child.kill();
    }
    for (const pid of pids) {
      if (alive(pid)) {
        process.kill(pid);
      }
    }
    sweep(root);
  }
}

/**
 * A helper whose program is not there tells only its error, never an exit. Its end still arrives,
 * so retiring it, and the wait of a start it failed, do not hang.
 */
export async function testAHelperThatNeverRanHasEnded(): Promise<void> {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-never-ran-'));
  const settled = async (what: Promise<void>): Promise<boolean> => {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<boolean>((settle) => {
      timer = setTimeout(() => {
        settle(false);
      }, 5000);
    });
    const done = await Promise.race([what.then(() => true), late]);
    clearTimeout(timer);
    return done;
  };
  try {
    const missing = join(root, 'no-helper');
    const helper = new ServedHelper(missing);
    const failed = new Promise<void>((settle) => {
      helper.process.once('error', () => {
        settle();
      });
    });
    assert.ok(await settled(failed), 'a helper that is not there fails to start');
    assert.ok(await settled(helper.ended), 'a helper that never ran has ended');

    const start = spawnOnDesktop(
      { directory: root, scratch: root },
      process.execPath,
      ['-e', ''],
      { stdio: 'ignore' },
      missing,
    );
    start.child.on('error', () => undefined);
    assert.ok(await settled(retireHelper()), 'retiring a helper that never ran returns');
  } finally {
    sweep(root);
  }
}

/**
 * A stand-in engine that holds the file named by its first argument open, as an engine holds its
 * log, then writes the file named by its second and runs until it is ended.
 */
function heldLogEngineScript(): string {
  return [
    "const fs = require('node:fs');",
    'const [log, ready] = process.argv.slice(1);',
    "fs.openSync(log, 'w');",
    "fs.writeFileSync(ready, '');",
    'setInterval(() => undefined, 1000);',
  ].join('\n');
}

/**
 * A stopped test run started through the desktop helper is waited on until its engine has gone,
 * and no longer. The run's process stands for the helper, which serves every start and outlives
 * this one, so a wait on its pid lasts the whole stop wait.
 */
export async function testAStoppedRunThroughTheHelperWaitsOnlyForItsEngine(): Promise<void> {
  if (process.platform !== 'win32') {
    return;
  }
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-stopped-helped-'));
  const log = join(root, 'godot.log');
  const ready = join(root, 'ready');
  let start: DesktopStart | undefined;
  try {
    assert.equal(await ensureHelperCompiled(), null, 'the helper is compiled');
    // As a headless test run is started on Windows, on the desktop in use.
    start = spawnOnDesktop(
      { directory: root, endsWithHelper: true, separateErrors: true, scratch: root },
      process.execPath,
      ['-e', heldLogEngineScript(), log, ready],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );
    const begun = start;
    const engine = await answeredWithin(() => begun.pid(), 60_000);
    assert.ok(engine !== undefined, `the helper names the engine: ${helperStep(begun.files.step)}`);
    assert.ok(await answeredWithin(() => existsSync(ready) || undefined, 60_000), 'the engine runs');
    // The run's pid is the engine's, read from the helper's file, as a test run's is.
    const run = { process: begun.child, pid: engine };
    begun.stop();
    const began = Date.now();
    await untilStoppedEngineGone(run);
    const waited = Date.now() - began;
    assert.equal(alive(engine), false, 'the engine has gone when the wait returns');
    assert.ok(begun.child.pid !== undefined && alive(begun.child.pid), 'and the helper still runs');
    assert.ok(waited < 5000, `the wait ends with the engine, not at the stop wait: ${String(waited)} ms`);
  } finally {
    start?.stop();
    sweep(root);
  }
}

/**
 * A stopped test run on the hidden desktop knows only the helper's pid. The wait still lasts until
 * the engine the helper reported has gone, since the engine holds its log until then, and the
 * removal of its user data directory after the wait would meet it.
 */
export async function testAStoppedRunOnTheHiddenDesktopWaitsForItsEngine(): Promise<void> {
  if (process.platform !== 'win32') {
    return;
  }
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-stopped-hidden-'));
  const kept = join(root, 'kept');
  const scratch = join(root, 'scratch');
  const user = join(root, 'user');
  mkdirSync(kept);
  mkdirSync(scratch);
  mkdirSync(user);
  const ready = join(root, 'ready');
  let start: DesktopStart | undefined;
  try {
    assert.equal(await ensureHelperCompiled(), null, 'the helper is compiled');
    start = spawnOnDesktop(
      {
        desktop: HIDDEN_DESKTOP,
        directory: root,
        scratch,
        stop: join(kept, 'stop'),
        exit: join(kept, 'exit'),
      },
      process.execPath,
      ['-e', heldLogEngineScript(), join(user, 'godot.log'), ready],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );
    const begun = start;
    const engine = await answeredWithin(() => begun.pid(), 60_000);
    assert.ok(engine !== undefined, `the helper names the engine: ${helperStep(begun.files.step)}`);
    assert.ok(await answeredWithin(() => existsSync(ready) || undefined, 60_000), 'the engine runs');
    // A run on the hidden desktop is given no other pid than its child's, which is the helper's.
    const run = { process: begun.child, pid: begun.child.pid ?? null };
    assert.notEqual(run.pid, engine, 'the pid the run holds is not the engine');
    begun.stop();
    const began = Date.now();
    await untilStoppedEngineGone(run);
    const waited = Date.now() - began;
    assert.equal(alive(engine), false, 'the engine has gone when the wait returns');
    assert.ok(waited < 5000, `the wait ends with the engine, not at the stop wait: ${String(waited)} ms`);
    rmSync(user, { recursive: true });
    assert.equal(existsSync(user), false, 'and its user data directory can be removed');
  } finally {
    start?.stop();
    sweep(root);
  }
}

/** A stand-in engine started through the helper in [param root], once the helper has said it runs. */
async function runningThroughTheHelper(
  root: string,
  name: string,
  hidden: boolean,
  assembly = helperAssembly(),
): Promise<{ start: DesktopStart; engine: number; helper: number }> {
  const scratch = join(root, name);
  mkdirSync(scratch);
  const how = hidden
    ? { desktop: HIDDEN_DESKTOP, stop: join(root, `${name}-stop`), exit: join(root, `${name}-exit`) }
    : { endsWithHelper: true, separateErrors: true, exit: join(root, `${name}-exit`) };
  const start = spawnOnDesktop(
    { ...how, directory: root, scratch },
    process.execPath,
    ['-e', 'setInterval(() => undefined, 1000)'],
    { stdio: ['ignore', 'pipe', 'pipe'] },
    assembly,
  );
  start.child.stdout?.resume();
  start.child.stderr?.resume();
  const engine = await answeredWithin(() => start.pid(), 60_000);
  assert.ok(engine !== undefined, `the helper names the engine: ${helperStep(start.files.step)}`);
  const helper = start.child.pid;
  assert.ok(helper !== undefined, 'the start names its helper');
  return { start, engine, helper };
}

/** Kills [param helper], and waits until it has gone. */
async function killTheHelper(helper: number): Promise<void> {
  process.kill(helper);
  assert.ok(await answeredWithin(() => (alive(helper) ? undefined : true), 30_000), 'the helper is killed');
}

/** How [param child] ended, or null when it has not within [param ms]. */
async function endWithin(child: DesktopStart['child'], ms: number): Promise<string | null> {
  if (!(await exitedWithin(child, ms))) {
    return null;
  }
  return `${String(child.exitCode)}/${String(child.signalCode)}`;
}

/**
 * A run on the hidden desktop whose helper died after it started the engine is still stopped by its
 * stop file, and ends as one its own helper stopped, with the engine's code 1.
 */
export async function testARunOnTheHiddenDesktopIsStoppedAfterItsHelperDied(): Promise<void> {
  if (process.platform !== 'win32') {
    return;
  }
  assert.equal(await ensureHelperCompiled(), null, 'the helper is compiled');
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-dead-helper-stop-'));
  let engine: number | undefined;
  try {
    const run = await runningThroughTheHelper(root, 'one', true);
    engine = run.engine;
    await killTheHelper(run.helper);
    await delay(500);
    assert.ok(alive(engine), 'the engine runs on after its helper died');
    run.start.stop();
    assert.equal(
      await endWithin(run.start.child, 5000),
      '1/null',
      'the stopped run ends within the stop wait',
    );
    assert.equal(alive(engine), false, 'and its engine has gone');
  } finally {
    if (engine !== undefined && alive(engine)) {
      process.kill(engine);
    }
    sweep(root);
  }
}

/**
 * A stop asked of a helper that dies before it acts on it still ends the run, through the stop file
 * on the hidden desktop and through the request on the desktop in use.
 */
export async function testAStopTheDeadHelperNeverActedOnStillEndsTheRun(): Promise<void> {
  if (process.platform !== 'win32') {
    return;
  }
  assert.equal(await ensureHelperCompiled(), null, 'the helper is compiled');
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-dead-helper-asked-'));
  const engines: number[] = [];
  try {
    const hidden = await runningThroughTheHelper(root, 'hidden', true);
    engines.push(hidden.engine);
    hidden.start.stop();
    await killTheHelper(hidden.helper);
    assert.equal(await endWithin(hidden.start.child, 5000), '1/null', 'the hidden run ends');
    assert.equal(alive(hidden.engine), false, 'and its engine has gone');

    const inUse = await runningThroughTheHelper(root, 'inuse', false);
    engines.push(inUse.engine);
    // In one turn, so the request reaches only a helper that is already being ended.
    process.kill(inUse.helper);
    inUse.start.stop();
    assert.equal(
      await endWithin(inUse.start.child, 5000),
      'null/SIGTERM',
      'the run on the desktop in use ends',
    );
    assert.equal(alive(inUse.engine), false, 'and its engine has gone');
  } finally {
    for (const engine of engines.filter((pid) => alive(pid))) {
      process.kill(engine);
    }
    sweep(root);
  }
}

/** The helper that takes over a dead one's run still starts and stops runs of its own. */
export async function testAStartAfterItsHelperDiedIsStillStopped(): Promise<void> {
  if (process.platform !== 'win32') {
    return;
  }
  assert.equal(await ensureHelperCompiled(), null, 'the helper is compiled');
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-dead-helper-next-'));
  const engines: number[] = [];
  try {
    const first = await runningThroughTheHelper(root, 'first', true);
    engines.push(first.engine);
    await killTheHelper(first.helper);
    // Until this process has heard the exit, which hands the first run to a new helper: a start
    // given to a helper that is dying fails.
    assert.ok(
      await answeredWithin(
        () => (helperFor(helperAssembly()).process.pid === first.helper ? undefined : true),
        30_000,
      ),
      'the dead helper is replaced',
    );
    const second = await runningThroughTheHelper(root, 'second', true);
    engines.push(second.engine);
    assert.notEqual(second.helper, first.helper, 'the second start has a new helper');
    second.start.stop();
    assert.equal(await endWithin(second.start.child, 5000), '1/null', 'the second run is stopped');
    assert.equal(alive(second.engine), false, 'and its engine has gone');
    first.start.stop();
    assert.equal(await endWithin(first.start.child, 5000), '1/null', 'the first run is stopped too');
    assert.equal(alive(first.engine), false, 'and its engine has gone');
  } finally {
    for (const engine of engines.filter((pid) => alive(pid))) {
      process.kill(engine);
    }
    sweep(root);
  }
}

/** On the desktop in use a run whose helper died is stopped by the helper that took it over. */
export async function testARunOnTheDesktopInUseIsStoppedAfterItsHelperDied(): Promise<void> {
  if (process.platform !== 'win32') {
    return;
  }
  assert.equal(await ensureHelperCompiled(), null, 'the helper is compiled');
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-dead-helper-inuse-'));
  let engine: number | undefined;
  try {
    const run = await runningThroughTheHelper(root, 'one', false);
    engine = run.engine;
    await killTheHelper(run.helper);
    await delay(500);
    assert.ok(alive(engine), 'the engine runs on after its helper died');
    run.start.stop();
    assert.equal(await endWithin(run.start.child, 5000), 'null/SIGTERM', 'the stopped run ends');
    assert.equal(alive(engine), false, 'and its engine has gone');
  } finally {
    if (engine !== undefined && alive(engine)) {
      process.kill(engine);
    }
    sweep(root);
  }
}

/**
 * A test run cut off by its limit after its helper died is stopped, waited on and settled as a
 * timed-out test run is, within the stop wait, and leaves no engine.
 */
export async function testATimedOutRunWhoseHelperDiedEndsWithinTheStopWait(): Promise<void> {
  if (process.platform !== 'win32') {
    return;
  }
  assert.equal(await ensureHelperCompiled(), null, 'the helper is compiled');
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-dead-helper-timed-'));
  let engine: number | undefined;
  try {
    const { start, engine: pid, helper } = await runningThroughTheHelper(root, 'one', true);
    engine = pid;
    await killTheHelper(helper);
    const child = start.child;
    const closed = [child.stdout, child.stderr].map(
      (stream) =>
        new Promise<void>((settle) => {
          stream?.once('close', settle);
        }),
    );
    const settled = Promise.all([exitedWithin(child, 60_000), ...closed]);
    // The run's limit, then what a timed-out test run does: stop, wait for the engine, settle.
    await delay(1000);
    const began = Date.now();
    start.stop();
    await untilStoppedEngineGone({ process: child, pid: child.pid ?? null });
    assert.ok(await settledWithin(settled, 3000), 'the run settles once its engine has gone');
    const took = Date.now() - began;
    assert.equal(alive(engine), false, 'no engine is left');
    assert.ok(took < 5000, `the stopped run ends well within the 10 s stop wait: ${String(took)} ms`);
  } finally {
    if (engine !== undefined && alive(engine)) {
      process.kill(engine);
    }
    sweep(root);
  }
}

/**
 * A run whose helper died where no helper can take it over is still stopped, by the engine's pid
 * the dead helper reported.
 */
export async function testARunNoHelperCanTakeOverIsStillStopped(): Promise<void> {
  if (process.platform !== 'win32') {
    return;
  }
  assert.equal(await ensureHelperCompiled(), null, 'the helper is compiled');
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-dead-helper-none-'));
  const engines: number[] = [];
  try {
    for (const hidden of [true, false]) {
      const name = hidden ? 'hidden' : 'inuse';
      const assembly = join(root, `${name}-helper.exe`);
      cpSync(helperAssembly(), assembly);
      const run = await runningThroughTheHelper(root, name, hidden, assembly);
      engines.push(run.engine);
      // A running program can be renamed but not removed, so the next helper of this path cannot start.
      renameSync(assembly, `${assembly}.gone`);
      await killTheHelper(run.helper);
      await delay(500);
      assert.ok(alive(run.engine), `the ${name} engine runs on with no helper`);
      run.start.stop();
      const ended = await endWithin(run.start.child, 5000);
      assert.equal(ended, hidden ? '1/null' : 'null/SIGTERM', `the ${name} run is stopped`);
      assert.equal(alive(run.engine), false, `and its ${name} engine has gone`);
    }
  } finally {
    for (const engine of engines.filter((pid) => alive(pid))) {
      process.kill(engine);
    }
    sweep(root);
  }
}

/**
 * Starts a stand-in in [param root], gives it a start time that is not its own, kills its helper,
 * stops the run as [param how] says and checks the stand-in is left running. [param adopted] says
 * whether a new helper can take the run over. The stand-in's pid is added to [param engines].
 */
async function stoppingAProcessThatOnlySharesThePid(
  root: string,
  adopted: boolean,
  how: 'stop' | 'kill',
  engines: number[],
): Promise<void> {
  const name = `${adopted ? 'adopted' : 'none'}-${how}`;
  const assembly = join(root, `${name}-helper.exe`);
  cpSync(helperAssembly(), assembly);
  const run = await runningThroughTheHelper(root, name, true, assembly);
  engines.push(run.engine);
  const child = run.start.child;
  assert.ok(child instanceof HelpedChild, 'the start is a helped child');
  child.made(run.engine, '1');
  if (!adopted) {
    // A running program can be renamed but not removed, so the next helper of this path cannot start.
    renameSync(assembly, `${assembly}.gone`);
  }
  // In one turn, so a kill reaches only a helper that is already being ended.
  process.kill(run.helper);
  if (how === 'stop') {
    run.start.stop();
  } else {
    child.kill();
  }
  assert.ok(await endWithin(child, 10_000), `the ${name} run ends`);
  // Several looks of the watch, and of an adopting helper's.
  await delay(1000);
  assert.ok(alive(run.engine), `the ${name} process is left running`);
}

/**
 * A process under a dead helper's engine pid that began at another time than the helper said is
 * not the engine, so a stop leaves it running: through the stop file and through a kill, whether
 * a new helper takes the run over or none can. The stand-in plays such a process by being given a
 * start time that is not its own.
 */
export async function testAProcessThatOnlySharesTheEnginesPidIsNeverEnded(): Promise<void> {
  if (process.platform !== 'win32') {
    return;
  }
  assert.equal(await ensureHelperCompiled(), null, 'the helper is compiled');
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-dead-helper-pid-'));
  const engines: number[] = [];
  try {
    for (const adopted of [true, false]) {
      for (const how of ['stop', 'kill'] as const) {
        await stoppingAProcessThatOnlySharesThePid(root, adopted, how, engines);
      }
    }
  } finally {
    for (const engine of engines.filter((pid) => alive(pid))) {
      process.kill(engine);
    }
    sweep(root);
  }
}

/**
 * A stop file whose path is longer than MAX_PATH still stops a run on the hidden desktop, by its
 * live helper and by one that took the run over from a dead one.
 */
export async function testAStopFileWithALongPathStillStopsTheRun(): Promise<void> {
  if (process.platform !== 'win32') {
    return;
  }
  assert.equal(await ensureHelperCompiled(), null, 'the helper is compiled');
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-long-stop-'));
  const engines: number[] = [];
  try {
    const deep = aLongFolder(root);
    for (const adopted of [false, true]) {
      const name = adopted ? 'adopted' : 'live';
      const scratch = join(deep, name);
      mkdirSync(scratch);
      const stop = join(deep, `${name}-stop`);
      const output = join(deep, `${name}-output`);
      const start = spawnOnDesktop(
        {
          desktop: HIDDEN_DESKTOP,
          stop,
          exit: join(deep, `${name}-exit`),
          directory: root,
          scratch,
          outputFile: output,
        },
        process.execPath,
        ['-e', 'console.log("up"); setInterval(() => undefined, 1000)'],
        { stdio: ['ignore', 'ignore', 'ignore'] },
      );
      const engine = await answeredWithin(() => start.pid(), 60_000);
      assert.ok(engine !== undefined, `the ${name} helper reads a long spec and names the engine`);
      engines.push(engine);
      if (adopted) {
        const helper = start.child.pid;
        assert.ok(helper !== undefined, 'the start names its helper');
        await killTheHelper(helper);
      }
      const said = (): true | undefined =>
        (existsSync(output) && readFileSync(output, 'utf8').startsWith('up')) || undefined;
      assert.ok(await answeredWithin(said, 30_000), `the ${name} engine's output reaches its file`);
      assert.ok(stop.length > 300, `the stop path is long: ${String(stop.length)} characters`);
      start.stop();
      assert.equal(await endWithin(start.child, 5000), '1/null', `the ${name} run is stopped`);
      assert.equal(alive(engine), false, `and its ${name} engine has gone`);
      if (!adopted) {
        assert.equal(
          readFileSync(join(deep, 'live-exit'), 'utf8'),
          '1',
          'the live helper writes the exit code',
        );
      }
    }
  } finally {
    for (const engine of engines.filter((pid) => alive(pid))) {
      process.kill(engine);
    }
    sweep(root);
  }
}

/** A folder under [param root] whose path is longer than MAX_PATH, made. */
function aLongFolder(root: string): string {
  let deep = root;
  while (deep.length < 300) {
    deep = join(deep, 'a-folder-name-that-makes-the-path-long');
  }
  mkdirSync(deep, { recursive: true });
  return deep;
}

/**
 * The helper writes a start's lane file, and the reason a start failed, at paths longer than
 * MAX_PATH.
 */
export async function testTheHelperWritesItsLaneAndErrorFilesThroughLongPaths(): Promise<void> {
  if (process.platform !== 'win32') {
    return;
  }
  assert.equal(await ensureHelperCompiled(), null, 'the helper is compiled');
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-long-files-'));
  let engine: number | undefined;
  try {
    const deep = aLongFolder(root);
    const lane = join(deep, 'lane.json');
    const laned = join(deep, 'laned');
    mkdirSync(laned);
    const start = spawnOnDesktop(
      { directory: root, endsWithHelper: true, scratch: laned, lane: { file: lane, number: 1 } },
      process.execPath,
      ['-e', 'setInterval(() => undefined, 1000)'],
      { stdio: ['ignore', 'ignore', 'ignore'] },
    );
    engine = await answeredWithin(() => start.pid(), 60_000);
    assert.ok(
      engine !== undefined,
      `the helper names the engine: ${String(helperFailure(start.files.error))}`,
    );
    assert.deepEqual(JSON.parse(readFileSync(lane, 'utf8')), { lane: 1, pid: engine }, 'the lane file');
    start.stop();
    assert.ok(await endWithin(start.child, 5000), 'the run is stopped');

    const failing = join(deep, 'failing');
    mkdirSync(failing);
    const failed = spawnOnDesktop(
      { directory: root, endsWithHelper: true, scratch: failing },
      join(root, 'no-such-program.exe'),
      [],
      { stdio: ['ignore', 'ignore', 'ignore'] },
    );
    failed.child.on('error', () => undefined);
    assert.equal(await endWithin(failed.child, 30_000), '1/null', 'the start fails');
    assert.match(
      helperFailure(failed.files.error) ?? '',
      /CreateProcessW/u,
      'and says why in its error file',
    );
  } finally {
    if (engine !== undefined && alive(engine)) {
      process.kill(engine);
    }
    sweep(root);
  }
}

/**
 * An exit file the helper cannot write leaves the run its engine's own code, as the helper's exit
 * says it.
 */
export async function testAnExitFileThatCannotBeWrittenStillLeavesTheEnginesCode(): Promise<void> {
  if (process.platform !== 'win32') {
    return;
  }
  assert.equal(await ensureHelperCompiled(), null, 'the helper is compiled');
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-unwritable-exit-'));
  try {
    const scratch = join(root, 'scratch');
    mkdirSync(scratch);
    const start = spawnOnDesktop(
      { directory: root, endsWithHelper: true, scratch, exit: join(root, 'missing', 'exit') },
      process.execPath,
      ['-e', 'process.exit(3)'],
      { stdio: ['ignore', 'ignore', 'ignore'] },
    );
    assert.equal(await endWithin(start.child, 30_000), '3/null', 'the run ends with the engine code');
  } finally {
    sweep(root);
  }
}

/**
 * A stand-in engine that starts a child, writes both pids to the file named by its first argument
 * and waits for the file named by its second. The values arrive as arguments, never as code.
 */
function jobEngineScript(): string {
  return [
    "const fs = require('node:fs');",
    HIDDEN_SPAWN_PRELUDE,
    'const [pidsFile, release] = process.argv.slice(1);',
    "const child = spawnHidden(process.execPath, ['-e', 'setInterval(() => undefined, 1000)'], { stdio: 'ignore' });",
    'fs.writeFileSync(pidsFile, JSON.stringify({ engine: process.pid, child: child.pid }));',
    'const timer = setInterval(() => { if (fs.existsSync(release)) { child.kill(); clearInterval(timer); } }, 50);',
  ].join('\n');
}

/** The pids the stand-in engine wrote to [param file], or undefined before it has. */
function pidsOf(file: string): { engine: number; child: number } | undefined {
  try {
    const written: unknown = JSON.parse(readFileSync(file, 'utf8'));
    const engine = get(written, 'engine');
    const child = get(written, 'child');
    return typeof engine === 'number' && typeof child === 'number' ? { engine, child } : undefined;
  } catch {
    return undefined;
  }
}

/** Every engine on Windows, headless ones included, runs in a job named for its pid, which holds what it starts. */
export async function testEveryEngineRunsInAJobNamedForItsPid(): Promise<void> {
  if (process.platform !== 'win32') {
    return;
  }
  const { openJob } = await import('../support/job-objects.js');
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-engine-job-'));
  const pidsFile = join(root, 'pids');
  const release = join(root, 'release');
  try {
    const running = runEngine(process.execPath, ['-e', jobEngineScript(), pidsFile, release]);
    const pids = await answeredWithin(() => {
      try {
        return pidsOf(pidsFile);
      } catch {
        return undefined;
      }
    }, 60_000);
    assert.ok(pids !== undefined, 'the engine says its pid and its child');
    const job = openJob(engineJobName(pids.engine));
    assert.ok(job !== null, `the job gdharness-engine-${String(pids.engine)} exists while the engine runs`);
    try {
      assert.ok(job.holds(pids.engine), 'it holds the engine');
      assert.ok(job.holds(pids.child), 'and the child the engine started');
    } finally {
      job.close();
      writeFileSync(release, '');
    }
    const ran = await running;
    assert.equal(ran.exitCode, 0, `the engine ends as it does outside the job: ${JSON.stringify(ran)}`);
    assert.equal(ran.failure, null, 'with no failure');
  } finally {
    sweep(root);
  }
}

/**
 * Every engine runs in a job that holds it and what it starts to the priority class the runner
 * gave it: a child the engine tries to raise stays at that class.
 */
export async function testTheEnginesJobHoldsItsChildrenToTheRunnersPriorityClass(): Promise<void> {
  if (process.platform !== 'win32') {
    return;
  }
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-engine-class-'));
  const pidsFile = join(root, 'pids');
  const release = join(root, 'release');
  const raising = [
    "const fs = require('node:fs'); const os = require('node:os');",
    HIDDEN_SPAWN_PRELUDE,
    'const [pidsFile, release] = process.argv.slice(1);',
    "const child = spawnHidden(process.execPath, ['-e', 'setInterval(() => undefined, 1000)'], { stdio: 'ignore' });",
    'try { os.setPriority(child.pid, os.constants.priority.PRIORITY_HIGH); } catch {}',
    'fs.writeFileSync(pidsFile, JSON.stringify({ engine: process.pid, child: child.pid, held: os.getPriority(child.pid) }));',
    'const timer = setInterval(() => { if (fs.existsSync(release)) { child.kill(); clearInterval(timer); } }, 50);',
  ].join('\n');
  const before = getPriority(process.pid);
  try {
    setPriority(process.pid, constants.priority.PRIORITY_BELOW_NORMAL);
    const running = runEngine(process.execPath, ['-e', raising, pidsFile, release]);
    const wrote = await answeredWithin(() => {
      try {
        return existsSync(pidsFile) ? (JSON.parse(readFileSync(pidsFile, 'utf8')) as unknown) : undefined;
      } catch {
        return undefined;
      }
    }, 60_000);
    writeFileSync(release, '');
    await running;
    assert.equal(
      get(wrote, 'held'),
      constants.priority.PRIORITY_BELOW_NORMAL,
      "a child the engine raises stays at the runner's class",
    );
  } finally {
    setPriority(process.pid, before);
    sweep(root);
  }
}

/** Both jobs a start makes carry the priority class limit, and the helper reads the class it was given. */
export function testTheHelperPutsThePriorityClassLimitOnItsJobs(): void {
  assert.match(HELPER_SOURCE, /const uint PriorityClassLimit = 0x20;/);
  assert.match(
    HELPER_SOURCE,
    /limits\.flags = KillOnJobClose \| PriorityClassLimit;/,
    'the job the process is made in',
  );
  assert.match(
    HELPER_SOURCE,
    /limits\.flags = \(endsWithThis \? KillOnJobClose : 0u\) \| PriorityClassLimit;/,
    'the job named for its pid',
  );
  assert.equal(
    HELPER_SOURCE.split('limits.priorityClass = GetPriorityClass(GetCurrentProcess());').length,
    3,
  );
}

/** The pid a start through the helper names is the engine's own, not the helper's. */
export async function testAStartThroughTheHelperNamesTheEnginesOwnPid(): Promise<void> {
  if (process.platform !== 'win32') {
    return;
  }
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-engine-pid-'));
  const pidsFile = join(root, 'pids');
  const release = join(root, 'release');
  let start: DesktopStart | undefined;
  try {
    assert.equal(await ensureHelperCompiled(), null, 'the helper is compiled');
    start = spawnOnDesktop(
      { directory: root, endsWithHelper: true, scratch: root },
      process.execPath,
      ['-e', jobEngineScript(), pidsFile, release],
      { stdio: ['ignore', 'ignore', 'ignore'] },
    );
    const named = await answeredWithin(() => start?.pid(), 60_000);
    const said = await answeredWithin(() => {
      try {
        return pidsOf(pidsFile);
      } catch {
        return undefined;
      }
    }, 60_000);
    assert.equal(named, said?.engine, 'the pid read is the one the engine reports for itself');
    assert.notEqual(named, start.child.pid, 'and is not the helper');
  } finally {
    writeFileSync(release, '');
    if (start !== undefined) {
      assert.ok(await exitedWithin(start.child, 60_000), 'the helper ends with its engine');
    }
    sweep(root);
  }
}

/**
 * A copy of the helper that names every job [param name]. The helper names a job after its engine's
 * pid, which no test can know before the start.
 */
function helperNamingEveryJob(name: string): CompiledHelper {
  const fixed = HELPER_SOURCE.replace('JobNamePrefix + started.processId', JSON.stringify(name));
  assert.notEqual(fixed, HELPER_SOURCE, 'the helper names its job in the place this test reaches');
  return new CompiledHelper('collision helper', 'gdharness-collision', fixed, { program: true });
}

/** A job name that is taken fails the start with the cause, and the engine never runs. */
export async function testATakenJobNameFailsTheStartAndTheEngineNeverRuns(): Promise<void> {
  if (process.platform !== 'win32') {
    return;
  }
  const { createJob } = await import('../support/job-objects.js');
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-engine-taken-'));
  const name = `gdharness-engine-taken-${String(process.pid)}`;
  const copy = helperNamingEveryJob(name);
  const held = createJob(name);
  try {
    const compiled = await copy.ensure(root);
    assert.equal(compiled, null, 'the copy compiles');
    const ranMarker = join(root, 'ran');
    const marker = `gdharness-taken-${String(process.pid)}`;
    const start = spawnOnDesktop(
      { directory: root, endsWithHelper: true, scratch: root },
      process.execPath,
      ['-e', `require('node:fs').writeFileSync(process.argv[1], 'ran') // ${marker}`, ranMarker],
      { stdio: ['ignore', 'ignore', 'ignore'] },
      copy.assembly(root),
    );
    assert.ok(await exitedWithin(start.child, 60_000), 'the helper ends');
    assert.notEqual(start.child.exitCode, 0, 'with a failure');
    assert.match(helperFailure(start.files.error) ?? '', /already exists/, 'which names the taken job');
    assert.doesNotMatch(
      helperFailure(start.files.error) ?? '',
      /already exists.*already exists|file/isu,
      'once, and without the system text about a file',
    );
    assert.match(helperFailure(start.files.error) ?? '', new RegExp(name), 'and its name');
    assert.equal(start.pid(), undefined, 'no pid is given out');
    await delay(1000);
    assert.equal(existsSync(ranMarker), false, 'and the engine was ended before it ran');
    // The helper still runs here, so only the closed birth handle can have ended the suspended engine.
    const { pidsWithCommandLine } = await import('../support/windows.js');
    let left = await pidsWithCommandLine('bun', marker);
    for (let waited = 0; left.length > 0 && waited < 10_000; waited += 500) {
      await delay(500);
      left = await pidsWithCommandLine('bun', marker);
    }
    assert.deepEqual(left, [], 'and no process of it is left while the helper runs');
  } finally {
    await retireHelper();
    held.close();
    sweep(root);
  }
}

/**
 * An engine that starts a process of its own outside the test runner's job, so that only the
 * engine's job can end that process, started through a copy of the helper in [param root]. The
 * engine ends once [param release] exists. [param pids] gets the engine's pid and its process's.
 */
async function anEngineWithAProcessOfItsOwn(
  root: string,
  name: string,
  release: string,
  pids: number[],
): Promise<{ start: DesktopStart; assembly: string; engine: number; child: number; helper: number }> {
  const startedFile = join(root, `${name}-started`);
  const engineScript =
    `const fs = require('node:fs'); ${HIDDEN_SPAWN_PRELUDE}` +
    "const c = spawnHidden(process.execPath, ['-e', 'setInterval(() => undefined, 1000)'], { stdio: 'ignore', detached: true });" +
    'c.unref(); fs.writeFileSync(process.argv[2], String(c.pid));' +
    'setInterval(() => fs.existsSync(process.argv[1]) && process.exit(0), 50);';
  const assembly = join(root, `${name}-helper.exe`);
  cpSync(helperAssembly(), assembly);
  mkdirSync(join(root, name));
  const start = spawnOnDesktop(
    { directory: root, endsWithHelper: true, scratch: join(root, name) },
    process.execPath,
    ['-e', engineScript, release, startedFile],
    { stdio: ['ignore', 'ignore', 'ignore'] },
    assembly,
  );
  const engine = await answeredWithin(() => start.pid(), 60_000);
  assert.ok(engine !== undefined, `the ${name} engine starts: ${helperFailure(start.files.error) ?? ''}`);
  pids.push(engine);
  const child = await answeredWithin(
    () => (existsSync(startedFile) ? Number(readFileSync(startedFile, 'utf8')) : undefined),
    30_000,
  );
  assert.ok(child !== undefined, `the ${name} engine starts a process of its own`);
  pids.push(child);
  const helper = start.child.pid;
  assert.ok(helper !== undefined, 'the start names its helper');
  return { start, assembly, engine, child, helper };
}

/**
 * The job of an engine whose helper died gives up its name once the engine has gone, and what the
 * engine started runs on, as after an end its own helper saw. This process holds a copy of the job
 * that only a helper can close. A helper that takes the start over closes it. Where none can run as
 * the engine goes, the next helper this process runs closes it. Left open, the name stayed taken for
 * as long as this process ran, and a later engine given the same pid could not be started.
 */
export async function testAJobNoHelperTookOverIsLetGoOnceItsEngineHasGone(): Promise<void> {
  if (process.platform !== 'win32') {
    return;
  }
  const { openJob } = await import('../support/job-objects.js');
  assert.equal(await ensureHelperCompiled(), null, 'the helper is compiled');
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-engine-let-go-'));
  const named = (pid: number): boolean => {
    const job = openJob(engineJobName(pid));
    job?.close();
    return job !== null;
  };
  const pids: number[] = [];
  try {
    const release = join(root, 'release-none');
    const none = await anEngineWithAProcessOfItsOwn(root, 'none', release, pids);
    // A running program can be renamed but not removed, so no helper of this path can start again.
    renameSync(none.assembly, `${none.assembly}.gone`);
    await killTheHelper(none.helper);
    // A helper this process runs while the engine still runs leaves the job alone, so the engine
    // still ends with this process.
    await delay(1000);
    helperFor(helperAssembly());
    await delay(1000);
    assert.ok(alive(none.engine), 'an engine no helper took over runs on');
    assert.ok(named(none.engine), 'and its job keeps its name while the engine runs, with a helper running');
    writeFileSync(release, '');
    assert.ok(await exitedWithin(none.start.child, 10_000), 'the engine ends with no helper left');
    assert.equal(alive(none.engine), false, 'and has gone');
    await delay(1000);
    assert.ok(named(none.engine), 'its job keeps its name while no helper can be run');
    helperFor(helperAssembly());
    assert.ok(
      await answeredWithin(() => (named(none.engine) ? undefined : true), 10_000),
      'the next helper this process runs frees the name',
    );
    assert.ok(alive(none.child), 'and what the engine started runs on');
    await retireHelper();

    const releaseTaken = join(root, 'release-taken');
    const taken = await anEngineWithAProcessOfItsOwn(root, 'taken', releaseTaken, pids);
    await killTheHelper(taken.helper);
    await delay(1000);
    assert.ok(alive(taken.engine), 'an engine a helper took over runs on');
    writeFileSync(releaseTaken, '');
    assert.ok(await exitedWithin(taken.start.child, 10_000), 'and ends');
    assert.ok(
      await answeredWithin(() => (named(taken.engine) ? undefined : true), 10_000),
      'its job gives up its name',
    );
    assert.ok(alive(taken.child), 'and what the engine started runs on');
  } finally {
    for (const pid of pids.filter((each) => alive(each))) {
      process.kill(pid);
    }
    await retireHelper();
    sweep(root);
  }
}

/**
 * The engine of a start whose helper died after making it, and before answering it, is ended by the
 * next helper this process runs where none could run as the helper died. The engine stays suspended
 * meanwhile. Without that it was left suspended, holding its job name, for as long as this process
 * ran.
 */
export async function testAnEngineMadeButNeverAnsweredIsEndedByTheNextHelper(): Promise<void> {
  if (process.platform !== 'win32') {
    return;
  }
  const { openJob } = await import('../support/job-objects.js');
  const { holdFile } = await import('../support/held-file.js');
  const { pidsWithCommandLine } = await import('../support/windows.js');
  assert.equal(await ensureHelperCompiled(), null, 'the helper is compiled');
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-engine-never-answered-'));
  const assembly = join(root, 'dying-helper.exe');
  cpSync(helperAssembly(), assembly);
  const lane = join(root, 'lane.json');
  // Held, so the helper stops between making the engine and answering it.
  let letGo: (() => void) | undefined = holdFile(`${lane}.tmp`);
  const marker = `gdharness-never-answered-${String(process.pid)}`;
  let made: number | undefined;
  try {
    mkdirSync(join(root, 'scratch'));
    const start = spawnOnDesktop(
      {
        directory: root,
        endsWithHelper: true,
        scratch: join(root, 'scratch'),
        lane: { file: lane, number: 1 },
      },
      process.execPath,
      ['-e', `setTimeout(() => undefined, 600000) // ${marker}`],
      { stdio: ['ignore', 'ignore', 'ignore'] },
      assembly,
    );
    for (let waited = 0; made === undefined && waited < 60_000; waited += 250) {
      made = (await pidsWithCommandLine('bun', marker))[0];
      if (made === undefined) {
        await delay(250);
      }
    }
    assert.ok(made !== undefined, 'the helper makes the engine');
    const engine = made;
    const named = (): boolean => {
      const job = openJob(engineJobName(engine));
      job?.close();
      return job !== null;
    };
    assert.ok(await answeredWithin(() => (named() ? true : undefined), 60_000), 'in a job of its name');
    assert.equal(start.pid(), undefined, 'and has not answered the start');
    renameSync(assembly, `${assembly}.gone`);
    const helper = start.child.pid;
    assert.ok(helper !== undefined, 'the start names its helper');
    await killTheHelper(helper);
    letGo();
    letGo = undefined;
    assert.ok(await exitedWithin(start.child, 30_000), 'the start fails with its helper');
    await delay(2000);
    assert.ok(alive(engine), 'the engine waits while no helper can run');
    helperFor(helperAssembly());
    assert.ok(
      await answeredWithin(() => (alive(engine) ? undefined : true), 30_000),
      'the next helper this process runs ends it',
    );
    assert.ok(await answeredWithin(() => (named() ? undefined : true), 10_000), 'and frees its name');
  } finally {
    letGo?.();
    if (made !== undefined && alive(made)) {
      process.kill(made);
    }
    sweep(root);
  }
}

/**
 * A process that ran one start, whose helper died, waits before it ends until a helper has let go of
 * the ended engine's job, so what the engine started runs on. Its copy of the job can be closed only
 * while it lives. A process that ended at once killed what the engine left running.
 */
export async function testAProcessEndingAfterItsRunWaitsForTheLetGo(): Promise<void> {
  if (process.platform !== 'win32') {
    return;
  }
  assert.equal(await ensureHelperCompiled(), null, 'the helper is compiled');
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-engine-one-shot-'));
  const grandchild = join(root, 'grandchild');
  const pids: number[] = [];
  const engineScript =
    `const fs = require('node:fs'); ${HIDDEN_SPAWN_PRELUDE}` +
    "const c = spawnHidden(process.execPath, ['-e', 'setInterval(() => undefined, 1000)'], { stdio: 'ignore', detached: true });" +
    'c.unref(); fs.writeFileSync(process.argv[2], String(c.pid));' +
    'setInterval(() => fs.existsSync(process.argv[1]) && process.exit(0), 50);';
  const oneShot = join(root, 'one-shot.mjs');
  writeFileSync(
    oneShot,
    [
      "import { cpSync, existsSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';",
      "import { join } from 'node:path';",
      `import { spawnOnDesktop, helperAssembly } from ${JSON.stringify(pathToFileURL(resolve('build', 'desktop.js')).href)};`,
      'const [root, engineScript] = process.argv.slice(2);',
      'const until = async (read) => { for (let i = 0; i < 1200; i++) { const v = read(); if (v !== undefined) return v; await new Promise((r) => setTimeout(r, 50)); } };',
      "const assembly = join(root, 'one-shot-helper.exe');",
      'cpSync(helperAssembly(), assembly);',
      "mkdirSync(join(root, 'scratch'));",
      "const release = join(root, 'release');",
      "const start = spawnOnDesktop({ directory: root, endsWithHelper: true, scratch: join(root, 'scratch') }, process.execPath, ['-e', engineScript, release, join(root, 'grandchild')], { stdio: ['ignore', 'ignore', 'ignore'] }, assembly);",
      'const engine = await until(() => start.pid());',
      "await until(() => (existsSync(join(root, 'grandchild')) ? true : undefined));",
      "writeFileSync(join(root, 'engine'), String(engine));",
      // Renamed so that no helper takes the start over, then back, so the let-go finds one.
      "renameSync(assembly, assembly + '.gone');",
      'const helper = start.child.pid;',
      'process.kill(helper);',
      'await until(() => { try { process.kill(helper, 0); return undefined; } catch { return true; } });',
      'await new Promise((r) => setTimeout(r, 1000));',
      "renameSync(assembly + '.gone', assembly);",
      // A later start that has ended leaves its helper running and idle, which is then the helper
      // told to let go.
      "if (process.argv[4] === 'idle') {",
      "  mkdirSync(join(root, 'scratch-later'));",
      "  const later = spawnOnDesktop({ directory: root, endsWithHelper: true, scratch: join(root, 'scratch-later') }, process.execPath, ['-e', 'undefined'], { stdio: ['ignore', 'ignore', 'ignore'] }, assembly);",
      '  await until(() => (later.child.exitCode === null ? undefined : true));',
      '  await new Promise((r) => setTimeout(r, 1000));',
      '}',
      "writeFileSync(release, '');",
    ].join('\n'),
  );
  try {
    for (const helper of ['started for the let-go', 'idle']) {
      rmSync(grandchild, { force: true });
      rmSync(join(root, 'release'), { force: true });
      rmSync(join(root, 'scratch'), { recursive: true, force: true });
      rmSync(join(root, 'scratch-later'), { recursive: true, force: true });
      const run = spawnSyncHidden(process.execPath, [oneShot, root, engineScript, helper], {
        encoding: 'utf8',
        timeout: 120_000,
      });
      assert.equal(
        run.status,
        0,
        `${helper}: the process runs its start and ends: ${run.stdout} ${run.stderr}`,
      );
      const child = Number(readFileSync(grandchild, 'utf8'));
      pids.push(child, Number(readFileSync(join(root, 'engine'), 'utf8')));
      assert.ok(
        alive(child),
        `${helper}: what the engine started runs on after the process that ran it has ended`,
      );
    }
  } finally {
    for (const pid of pids.filter((each) => each > 0 && alive(each))) {
      process.kill(pid);
    }
    sweep(root);
  }
}

/**
 * An engine's job gives up its name while the helper still holds the engine's process, whether that
 * helper started the engine or took it over from one that died. Windows hands a pid to a later
 * process once the last handle to its owner is closed, and a job name still taken then fails that
 * process's start.
 */
export async function testAnEnginesJobNameIsFreeBeforeItsPidCanBeGivenAgain(): Promise<void> {
  if (process.platform !== 'win32') {
    return;
  }
  const { openJob } = await import('../support/job-objects.js');
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-engine-freed-'));
  const own = join(root, 'holding-own');
  const taken = join(root, 'holding-taken');
  const adopting = join(root, 'adopting');
  // The moment a helper lets go of an ended engine's process is over in microseconds, so this copy
  // says when it is there and stays until the test has looked, for a minute at most.
  const held = (file: string): string =>
    `WriteText(${JSON.stringify(file)}, "holding");\n` +
    `for (int waited = 0; waited < 1200 && !File.Exists(${JSON.stringify(`${file}-seen`)}); waited++) { Thread.Sleep(50); }\n`;
  const adopts = 'static void Adopt(';
  let slowed = withAddedBefore(HELPER_SOURCE, '', 'CloseHandle(started.process);', held(own));
  slowed = withAddedBefore(slowed, adopts, 'CloseHandle(process);', held(taken));
  slowed = withAddedBefore(
    slowed,
    adopts,
    'uint code = 1;',
    `WriteText(${JSON.stringify(adopting)}, "adopting");\n`,
  );
  const copy = new CompiledHelper('slow close helper', 'gdharness-slow-close', slowed, { program: true });
  const engines: number[] = [];
  /** A stand-in engine that ends once [param release] exists, started through the copy. */
  const started = async (name: string, release: string): Promise<{ start: DesktopStart; pid: number }> => {
    mkdirSync(join(root, name));
    const start = spawnOnDesktop(
      { directory: root, endsWithHelper: true, scratch: join(root, name) },
      process.execPath,
      [
        '-e',
        "const fs = require('node:fs'); setInterval(() => fs.existsSync(process.argv[1]) && process.exit(0), 50)",
        release,
      ],
      { stdio: ['ignore', 'ignore', 'ignore'] },
      copy.assembly(root),
    );
    const pid = await answeredWithin(() => start.pid(), 60_000);
    assert.ok(pid !== undefined, `the ${name} engine starts`);
    engines.push(pid);
    return { start, pid };
  };
  /** Whether the job of [param pid] still has its name while a helper holds the ended process, which [param holding] says. */
  const namedWhileHeld = async (pid: number, holding: string): Promise<boolean> => {
    const reached = await answeredWithin(() => (existsSync(holding) ? true : undefined), 60_000);
    assert.ok(reached, `the helper comes to let go of the ended engine ${String(pid)}`);
    const job = openJob(engineJobName(pid));
    job?.close();
    writeFileSync(`${holding}-seen`, '');
    return job !== null;
  };
  const named = (pid: number): boolean => {
    const job = openJob(engineJobName(pid));
    job?.close();
    return job !== null;
  };
  try {
    assert.equal(await copy.ensure(root), null, 'the copy compiles');
    const first = await started('own', join(root, 'release-own'));
    assert.ok(named(first.pid), 'a job has its name while its engine runs');
    writeFileSync(join(root, 'release-own'), '');
    assert.equal(
      await namedWhileHeld(first.pid, own),
      false,
      'the name is free before the helper that started the engine lets go of its process',
    );
    await retireHelper();

    const second = await started('taken', join(root, 'release-taken'));
    const helper = second.start.child.pid;
    assert.ok(helper !== undefined, 'the start names its helper');
    await killTheHelper(helper);
    assert.ok(
      await answeredWithin(() => (existsSync(adopting) ? true : undefined), 60_000),
      'the next helper takes the engine over',
    );
    assert.ok(alive(second.pid), 'which runs on');
    assert.ok(named(second.pid), "with its job named still, through the served process's copy");
    writeFileSync(join(root, 'release-taken'), '');
    assert.equal(
      await namedWhileHeld(second.pid, taken),
      false,
      'the name is free before the helper that took the engine over lets go of its process',
    );
  } finally {
    for (const engine of engines.filter((pid) => alive(pid))) {
      process.kill(engine);
    }
    await retireHelper();
    sweep(root);
  }
}

/** [param source] with [param added] put before the first [param anchor] that follows [param after]. */
function withAddedBefore(source: string, after: string, anchor: string, added: string): string {
  const from = source.indexOf(after);
  const at = from === -1 ? -1 : source.indexOf(anchor, from);
  assert.notEqual(at, -1, `the helper has ${anchor} after ${after === '' ? 'its start' : after}`);
  return `${source.slice(0, at)}${added}${source.slice(at)}`;
}

/**
 * A helper told to take over a start whose engine has gone closes the served process's copy of that
 * engine's job and no other handle. The helper that died may have closed the copy already, and the
 * served process may hold something else under the copy's number since.
 */
export async function testAHelperTakingOverAnEndedStartClosesOnlyThatEnginesJob(): Promise<void> {
  if (process.platform !== 'win32') {
    return;
  }
  const { createJob, openJob } = await import('../support/job-objects.js');
  assert.equal(await ensureHelperCompiled(), null, 'the helper is compiled');
  // No process began at -1, so the helper finds no engine under this pid to wait on.
  const gone = process.pid;
  const otherName = `gdharness-test-other-${String(process.pid)}-${String(Date.now())}`;
  const other = createJob(otherName);
  const its = createJob(engineJobName(gone));
  const named = (name: string): boolean => {
    const job = openJob(name);
    job?.close();
    return job !== null;
  };
  const helper = spawnHidden(helperAssembly(), ['--serve', String(process.pid)], {
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  let said = '';
  helper.stdout.on('data', (chunk: Buffer) => {
    said += chunk.toString('utf8');
  });
  /** Has the helper take over the start [param id], whose job copy is said to be [param copy], and waits for its end. */
  const takenOver = async (id: string, copy: bigint): Promise<boolean> => {
    helper.stdin.write(`adopt ${id} ${String(gone)} -1 ${String(copy)}  0\n`);
    const ended = await answeredWithin(() => (said.includes(`ended ${id} 1\n`) ? true : undefined), 60_000);
    return ended === true;
  };
  try {
    assert.ok(
      named(otherName) && named(engineJobName(gone)),
      'both jobs have their names before the helper acts',
    );
    assert.ok(await takenOver('other', other.value), `the helper answers the start as ended: ${said}`);
    assert.ok(named(otherName), "a handle that is not the engine's job is left open");
    assert.ok(await takenOver('its', its.value), `the helper answers the second start as ended: ${said}`);
    assert.equal(
      named(engineJobName(gone)),
      false,
      "the copy of the engine's job is closed, and its name is free",
    );
  } finally {
    helper.stdin.end();
    const ended = await answeredWithin(
      () => (helper.exitCode !== null || helper.signalCode !== null ? true : undefined),
      30_000,
    );
    if (ended !== true) {
      helper.kill();
    }
    if (named(otherName)) {
      other.close();
    }
    if (named(engineJobName(gone))) {
      its.close();
    }
  }
}

/** A crash status whole, such as the one the engine's start race gives, arrives through a headless start. */
export async function testAWholeExitCodeArrivesThroughAHeadlessStart(): Promise<void> {
  if (process.platform !== 'win32') {
    return;
  }
  const ran = await runEngine(join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'cmd.exe'), [
    '/d',
    '/c',
    'exit',
    String(0xc06d007f - 0x1_0000_0000),
  ]);
  assert.equal(ran.exitCode, 0xc06d007f, `the whole code arrives: ${JSON.stringify(ran)}`);
}

/**
 * A kept stand-in started by a launcher that then ends, by exiting or by being killed. The kept
 * process runs until [code]release[/code] exists, and starts a console child of its own as an
 * engine's tool would. Hands back what a test needs to look at it.
 */
async function startedKept(
  root: string,
  after: 'exit' | 'stay',
  tool: string[],
): Promise<{ launcher: ReturnType<typeof spawnHidden>; pid: number; release: string }> {
  const release = join(root, 'release');
  const waits = [
    `const fs = require('node:fs');`,
    HIDDEN_SPAWN_PRELUDE,
    'const [releaseFile, toolList] = process.argv.slice(1);',
    'const tool = JSON.parse(toolList);',
    // Not hidden, as an engine's own child may not be: the point is that none of it shows.
    `if (tool.length > 0) { require('node:${['child', 'process'].join('_')}').spawn(tool[0], tool.slice(1), { stdio: 'ignore' }); }`,
    'const t = setInterval(() => { if (fs.existsSync(releaseFile)) { clearInterval(t); } }, 50);',
  ].join('\n');
  const launcher = spawnHidden(
    process.execPath,
    [
      join(process.cwd(), 'test', 'support', 'kept-launcher.ts'),
      root,
      process.execPath,
      JSON.stringify(['-e', waits, release, JSON.stringify(tool)]),
      after,
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let said = '';
  launcher.stdout.on('data', (chunk: Buffer) => {
    said += chunk.toString();
  });
  const pid = await answeredWithin(() => {
    const named = /pid (\d+) helper/.exec(said)?.[1];
    return named === undefined ? undefined : Number(named);
  }, 120_000);
  assert.ok(pid !== undefined, `the starter named the process: ${said}`);
  return { launcher, pid, release };
}

/**
 * A parent job with a UI limit is no reason for Windows to refuse the engine's own job: the engine
 * still runs, with no failure.
 */
export async function testAnEngineStartedUnderAUiLimitedParentJobStillRuns(): Promise<void> {
  if (process.platform !== 'win32') {
    return;
  }
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-ui-job-'));
  try {
    const nested = spawnHidden(
      process.execPath,
      [join(process.cwd(), 'test', 'support', 'nested-job.ts'), root, 'ui'],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let said = '';
    nested.stdout.on('data', (chunk: Buffer) => {
      said += chunk.toString();
    });
    assert.ok(await exitedWithin(nested, 180_000), 'the nested process ends');
    const answer: unknown = JSON.parse(said.trim().split('\n').at(-1) ?? '{}');
    assert.deepEqual(
      [get(answer, 'uiSet'), get(answer, 'joined'), get(answer, 'failure'), get(answer, 'ran')],
      [true, true, null, true],
      `the engine ran under the limited parent: ${said}`,
    );
  } finally {
    sweep(root);
  }
}

/** A start meant to outlive its starter keeps running when the starter exits, and keeps its job. */
export async function testAKeptStartOutlivesItsStarterInItsJob(): Promise<void> {
  if (process.platform !== 'win32') {
    return;
  }
  const { openJob } = await import('../support/job-objects.js');
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-kept-job-'));
  let kept: number | undefined;
  try {
    const started = await startedKept(root, 'exit', []);
    kept = started.pid;
    assert.ok(await exitedWithin(started.launcher, 120_000), 'the starter exits');
    await delay(1000);
    assert.ok(alive(started.pid), 'the process runs on after its starter exited');
    const job = openJob(engineJobName(started.pid));
    assert.ok(job !== null, 'and its job is still there');
    assert.ok(job.holds(started.pid), 'holding it');
    job.close();
    writeFileSync(started.release, '');
    assert.equal(
      await answeredWithin(() => (alive(started.pid) ? undefined : true), 30_000),
      true,
      'until it ends',
    );
  } finally {
    if (kept !== undefined && alive(kept)) {
      process.kill(kept);
    }
    sweep(root);
  }
}

/**
 * A server inside a job that ends its members and allows no breakaway, as a CI runner's or a gate
 * queue's may be, still gives an engine its named job, and still starts a kept process.
 */
export async function testAnEngineStartedInsideAParentJobStillGetsItsJob(): Promise<void> {
  if (process.platform !== 'win32') {
    return;
  }
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-nested-job-'));
  mkdirSync(join(root, 'kept'));
  try {
    const nested = spawnHidden(
      process.execPath,
      [join(process.cwd(), 'test', 'support', 'nested-job.ts'), root],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let said = '';
    nested.stdout.on('data', (chunk: Buffer) => {
      said += chunk.toString();
    });
    assert.ok(await exitedWithin(nested, 180_000), 'the nested process ends');
    const answer: unknown = JSON.parse(said.trim().split('\n').at(-1) ?? '{}');
    assert.deepEqual(
      [get(answer, 'limited'), get(answer, 'joined')],
      [true, true],
      `the parent job was made and joined: ${said}`,
    );
    assert.deepEqual(
      [get(answer, 'named'), get(answer, 'holds'), get(answer, 'exitCode'), get(answer, 'failure')],
      [true, true, 0, null],
      `the engine has its named job under the parent: ${said}`,
    );
    assert.equal(get(answer, 'keptNamed'), true, `and so does a kept start: ${said}`);
  } finally {
    sweep(root);
  }
}

/** A kept start whose starter is killed outright runs on, and its job is still there. */
export async function testAKeptStartOutlivesAKilledStarter(): Promise<void> {
  if (process.platform !== 'win32') {
    return;
  }
  const { openJob } = await import('../support/job-objects.js');
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-kept-killed-'));
  let kept: number | undefined;
  try {
    const started = await startedKept(root, 'stay', []);
    kept = started.pid;
    started.launcher.kill();
    assert.ok(await exitedWithin(started.launcher, 60_000), 'the starter is killed');
    await delay(1000);
    assert.ok(alive(started.pid), 'the process runs on after its starter was killed');
    const job = openJob(engineJobName(started.pid));
    assert.ok(job !== null, 'and its job is still there');
    assert.ok(job.holds(started.pid), 'holding it');
    job.close();
  } finally {
    if (kept !== undefined && alive(kept)) {
      process.kill(kept);
    }
    sweep(root);
  }
}

/**
 * A kept engine runs on when its helper is killed. The engine leaves the helper's kill-on-close
 * job once the start is said to be made, so the helper's end takes nothing with it.
 */
export async function testAKeptStartOutlivesItsKilledHelper(): Promise<void> {
  if (process.platform !== 'win32') {
    return;
  }
  assert.equal(await ensureHelperCompiled(), null, 'the helper compiles');
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-kept-helper-killed-'));
  let engine: number | undefined;
  try {
    const start = spawnOnDesktop(
      { directory: root, endsWithHelper: false, scratch: root },
      process.execPath,
      ['-e', 'setTimeout(() => undefined, 600000)'],
      { stdio: ['ignore', 'ignore', 'ignore'] },
    );
    engine = await answeredWithin(() => pidTheHelperWrote(start.files.pid), 60_000);
    assert.ok(engine !== undefined, 'the kept engine started');
    assert.ok(alive(engine), 'and runs');
    const helper = start.child.pid;
    assert.ok(helper !== undefined && alive(helper), 'the helper runs');
    process.kill(helper);
    assert.ok(await answeredWithin(() => (alive(helper) ? undefined : true), 30_000), 'the helper is killed');
    await delay(2000);
    assert.ok(alive(engine), 'the kept engine runs on after its helper was killed');
  } finally {
    if (engine !== undefined && alive(engine)) {
      process.kill(engine);
    }
    sweep(root);
  }
}

/** An engine that prints one line, waits [param ms] and exits with [param code]. */
function lineThenExit(index: number, ms: number, code: number): string[] {
  return [
    '-e',
    `console.log('engine ${String(index)}'); setTimeout(() => process.exit(${String(code)}), ${String(ms)})`,
  ];
}

/** A start of [param command] through the helper in a folder of its own under [param root], its output collected. */
function collectedStart(
  root: string,
  name: string,
  command: string,
  args: readonly string[],
  how: { desktop?: boolean; kept?: boolean } = {},
): { start: DesktopStart; text: () => string; outputEnded: Promise<void> } {
  const scratch = join(root, name);
  mkdirSync(scratch);
  const start = spawnOnDesktop(
    {
      ...(how.desktop === true ? { desktop: HIDDEN_DESKTOP } : {}),
      directory: root,
      ...(how.kept === true ? {} : { endsWithHelper: true }),
      scratch,
      exit: join(scratch, 'exit'),
    },
    command,
    args,
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let collected = '';
  const output = start.child.stdout;
  output?.on('data', (chunk: Buffer) => {
    collected += chunk.toString();
  });
  const outputEnded = new Promise<void>((settle) => {
    if (output === null) {
      settle();
      return;
    }
    output.once('end', () => {
      settle();
    });
  });
  return { start, text: () => collected, outputEnded };
}

/** Whether [param promise] settles within [param ms]. */
async function settledWithin(promise: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise.then(() => true),
      new Promise<boolean>((settle) => {
        timer = setTimeout(() => {
          settle(false);
        }, ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Starts made at once from several callers go to one helper and none waits on another's engine: a
 * run's engines, a boot check and a played game start together while one engine runs for good. Each
 * keeps its own lines and its own exit code.
 */
export async function testStartsMadeAtOnceWaitOnNoOthersEngine(): Promise<void> {
  if (process.platform !== 'win32') {
    return;
  }
  assert.equal(await ensureHelperCompiled(), null, 'the helper compiles');
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-starts-at-once-'));
  const running = collectedStart(root, 'long', process.execPath, lineThenExit(0, 600_000, 1), {
    desktop: true,
  });
  try {
    const others = [1, 2, 3, 4, 5].map((index) =>
      collectedStart(root, `start-${String(index)}`, process.execPath, lineThenExit(index, 0, 10 + index), {
        desktop: index % 2 === 0,
      }),
    );
    for (const [at, other] of others.entries()) {
      const index = at + 1;
      assert.ok(await exitedWithin(other.start.child, 60_000), `start ${String(index)} ends`);
      assert.equal(other.start.child.exitCode, 10 + index, `start ${String(index)} has its own exit code`);
      assert.equal(running.start.child.exitCode, null, 'while the long engine still runs');
      // The output comes down a pipe of its own, which can end after the exit is told.
      assert.ok(await settledWithin(other.outputEnded, 60_000), `start ${String(index)}'s output ends`);
      assert.equal(
        other.text().trim(),
        `engine ${String(index)}`,
        `start ${String(index)} has its own lines`,
      );
    }
    const helpers = new Set([running, ...others].map((one) => one.start.child.pid));
    assert.equal(helpers.size, 1, 'and one helper served them all');
  } finally {
    running.start.stop();
    await exitedWithin(running.start.child, 60_000);
    sweep(root);
  }
}

/**
 * A helper that is killed after it made an engine and handed this process a copy of its job, but
 * before it answered, fails that start with a reason. The engine is ended and the copy closed, as the
 * job would have ended it with the helper, so the start's close follows its exit. The engines it had
 * answered run on with their jobs and their ends reported. The next start gets a new helper.
 */
export async function testAHelperKilledMidRequestFailsThatStartAndTheNextGetsANewOne(): Promise<void> {
  if (process.platform !== 'win32') {
    return;
  }
  const { openJob } = await import('../support/job-objects.js');
  const { holdFile } = await import('../support/held-file.js');
  const { pidsWithCommandLine } = await import('../support/windows.js');
  assert.equal(await ensureHelperCompiled(), null, 'the helper compiles');
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-helper-killed-'));
  let engine: number | undefined;
  let made: number | undefined;
  let letGo: (() => void) | undefined;
  try {
    const running = collectedStart(root, 'running', process.execPath, lineThenExit(0, 600_000, 1));
    engine = await answeredWithin(() => pidTheHelperWrote(running.start.files.pid), 60_000);
    assert.ok(engine !== undefined, 'the first engine runs');
    const helper = running.start.child.pid;
    assert.ok(helper !== undefined && alive(helper), 'its helper runs');
    // The helper writes the lane file after the copy of the job and before its answer. Held, that
    // write waits, which keeps the helper in that gap until it is killed.
    const lane = join(root, 'lane.json');
    letGo = holdFile(`${lane}.tmp`);
    const scratch = join(root, 'in-flight');
    mkdirSync(scratch);
    const marker = `gdharness-in-flight-${String(process.pid)}`;
    const inFlight = spawnOnDesktop(
      {
        directory: root,
        endsWithHelper: true,
        scratch,
        exit: join(scratch, 'exit'),
        lane: { file: lane, number: 1 },
      },
      process.execPath,
      ['-e', `setTimeout(() => {}, 600000) // ${marker}`],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );
    inFlight.child.stdout?.resume();
    const events: string[] = [];
    const closed = new Promise<void>((settle) => {
      inFlight.child.on('close', (code: number | null) => {
        events.push(`close ${String(code)}`);
        settle();
      });
    });
    inFlight.child.on('exit', (code: number | null) => {
      events.push(`exit ${String(code)}`);
    });
    for (let waited = 0; made === undefined && waited < 60_000; waited += 250) {
      made = (await pidsWithCommandLine('bun', marker))[0];
      if (made === undefined) {
        await delay(250);
      }
    }
    assert.ok(made !== undefined, 'the helper made the engine in flight');
    const pid = made;
    const jobNamed = (): boolean => {
      const job = openJob(engineJobName(pid));
      job?.close();
      return job !== null;
    };
    assert.equal(await answeredWithin(() => (jobNamed() ? true : undefined), 60_000), true, 'and its job');
    // The copy follows the job at once, and the held write after it never returns.
    await delay(500);
    assert.equal(inFlight.child.exitCode, null, 'and has not answered');
    process.kill(helper);
    letGo();
    assert.ok(await exitedWithin(inFlight.child, 60_000), 'the start in flight ends');
    assert.equal(inFlight.child.exitCode, 1, 'as a start that failed');
    assert.match(
      helperFailure(inFlight.files.error) ?? '',
      /desktop helper ended/u,
      "with the helper's end as its reason",
    );
    assert.ok(await settledWithin(closed, 60_000), 'and closes');
    assert.deepEqual(events, ['exit 1', 'close 1'], 'once each, the exit first');
    assert.equal(
      await answeredWithin(() => (alive(pid) ? undefined : true), 10_000),
      true,
      'its engine is ended',
    );
    assert.equal(
      await answeredWithin(() => (jobNamed() ? undefined : true), 10_000),
      true,
      'and no copy of its job is left holding its name',
    );
    assert.ok(alive(engine), 'the engine that was running runs on');
    const job = openJob(engineJobName(engine));
    assert.ok(job !== null, 'and its job is there');
    assert.ok(job.holds(engine), 'holding it');
    job.close();
    const next = collectedStart(root, 'next', process.execPath, lineThenExit(2, 0, 7));
    assert.ok(await exitedWithin(next.start.child, 60_000), 'the next start ends');
    assert.equal(next.start.child.exitCode, 7, 'with its own code');
    assert.notEqual(next.start.child.pid, helper, 'through a new helper');
    process.kill(engine);
    assert.ok(
      await exitedWithin(running.start.child, 60_000),
      "and the first engine's end is still reported",
    );
  } finally {
    letGo?.();
    for (const pid of [engine, made]) {
      if (pid !== undefined && alive(pid)) {
        process.kill(pid);
      }
    }
    sweep(root);
  }
}

/**
 * A helper killed after it made an engine and before it said so leaves no engine behind, for a start
 * that ends with its starter and for a kept one. This copy of the helper stops for good at that
 * point. The start fails with the helper's end as its reason and closes.
 */
export async function testAHelperKilledBeforeItSaysItMadeTheEngineLeavesNone(): Promise<void> {
  if (process.platform !== 'win32') {
    return;
  }
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-unsaid-'));
  const stopped = HELPER_SOURCE.replace('Reply("made "', 'Thread.Sleep(Timeout.Infinite); Reply("made "');
  assert.notEqual(
    stopped,
    HELPER_SOURCE,
    'the helper says it made the engine in the place this test reaches',
  );
  const copy = new CompiledHelper('unsaid helper', 'gdharness-unsaid', stopped, { program: true });
  const engines: number[] = [];
  try {
    assert.equal(await copy.ensure(root), null, 'the copy compiles');
    for (const endsWithHelper of [true, false]) {
      await helperKilledBeforeItSaysItMadeTheEngine(root, copy.assembly(root), endsWithHelper, engines);
      await retireHelper();
    }
  } finally {
    for (const engine of engines) {
      if (alive(engine)) {
        process.kill(engine);
      }
    }
    sweep(root);
  }
}

/**
 * One start through [param assembly], a helper that stops after it made the engine, whose pid goes
 * into [param engines]. The helper is killed there, and the start and its engine checked.
 */
async function helperKilledBeforeItSaysItMadeTheEngine(
  root: string,
  assembly: string,
  endsWithHelper: boolean,
  engines: number[],
): Promise<void> {
  const { pidsWithCommandLine } = await import('../support/windows.js');
  const label = endsWithHelper ? 'ending with its starter' : 'kept';
  const scratch = join(root, label);
  mkdirSync(scratch);
  const marker = `gdharness-unsaid-${String(process.pid)}-${String(endsWithHelper)}`;
  const start = spawnOnDesktop(
    { directory: root, endsWithHelper, scratch, exit: join(scratch, 'exit') },
    process.execPath,
    ['-e', `setTimeout(() => {}, 600000) // ${marker}`],
    { stdio: ['ignore', 'pipe', 'pipe'] },
    assembly,
  );
  start.child.stdout?.resume();
  const closed = new Promise<void>((settle) => {
    start.child.on('close', () => {
      settle();
    });
  });
  let engine: number | undefined;
  for (let waited = 0; engine === undefined && waited < 60_000; waited += 250) {
    engine = (await pidsWithCommandLine('bun', marker))[0];
    if (engine === undefined) {
      await delay(250);
    }
  }
  assert.ok(engine !== undefined, `${label}: the helper made the engine`);
  const made = engine;
  engines.push(made);
  const helper = start.child.pid;
  assert.ok(helper !== undefined && alive(helper), `${label}: its helper runs`);
  process.kill(helper);
  assert.ok(await exitedWithin(start.child, 60_000), `${label}: the start ends`);
  assert.equal(start.child.exitCode, 1, `${label}: as a start that failed`);
  assert.match(
    helperFailure(start.files.error) ?? '',
    /desktop helper ended/u,
    `${label}: with the helper's end as its reason`,
  );
  assert.equal(
    await answeredWithin(() => (alive(made) ? undefined : true), 10_000),
    true,
    `${label}: its engine is ended`,
  );
  assert.ok(await settledWithin(closed, 60_000), `${label}: and the start closes`);
}

/**
 * A process that started engines and is killed takes its helper with it, and with the helper every
 * engine that was to end with it. An engine kept past its starter runs on. No scratch folder of
 * the helper's is left.
 */
export async function testAKilledStarterTakesItsHelperAndItsEnginesButNotAKeptOne(): Promise<void> {
  if (process.platform !== 'win32') {
    return;
  }
  assert.equal(await ensureHelperCompiled(), null, 'the helper compiles');
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-owner-killed-'));
  const own = join(root, 'temp');
  mkdirSync(own);
  const owner = spawnHidden(
    process.execPath,
    [join(process.cwd(), 'test', 'support', 'helper-owner.ts'), root],
    {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, TEMP: own, TMP: own },
    },
  );
  let said = '';
  owner.stdout.on('data', (chunk: Buffer) => {
    said += chunk.toString();
  });
  try {
    const line = await answeredWithin(() => said.split('\n').find((one) => one.startsWith('{')), 120_000);
    assert.ok(line !== undefined, `the owner started its engines: ${said}`);
    const pids: unknown = JSON.parse(line);
    const [helper, engine] = [Number(get(pids, 'helper')), Number(get(pids, 'engine'))];
    assert.ok(alive(helper) && alive(engine), 'both run');
    owner.kill();
    assert.ok(await answeredWithin(() => (alive(helper) ? undefined : true), 30_000), 'the helper ends');
    assert.ok(await answeredWithin(() => (alive(engine) ? undefined : true), 30_000), 'and its engine');
    assert.deepEqual(
      readdirSync(own).filter((name) => name.startsWith('gdharness-desktop-') && !name.endsWith('.exe')),
      [],
      'no scratch folder is left',
    );
  } finally {
    owner.kill();
    sweep(root);
  }
}

/**
 * A start's piped output that nobody reads still closes once the engine has ended, as a child
 * process's does, with and without output.
 */
export async function testAnUnreadOutputStreamStillCloses(): Promise<void> {
  if (process.platform !== 'win32') {
    return;
  }
  assert.equal(await ensureHelperCompiled(), null, 'the helper compiles');
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-unread-'));
  try {
    for (const [name, script] of [
      ['silent', 'process.exit(3)'],
      ['chatty', "console.log('x'.repeat(2000)); process.exit(3)"],
    ] as const) {
      const scratch = join(root, name);
      mkdirSync(scratch);
      const start = spawnOnDesktop(
        { directory: root, scratch, endsWithHelper: true, exit: join(scratch, 'exit') },
        process.execPath,
        ['-e', script],
        { stdio: ['ignore', 'pipe', 'pipe'] },
      );
      const closed = await Promise.race([
        new Promise<number | null>((settle) => {
          start.child.once('close', (code: number | null) => {
            settle(code);
          });
        }),
        delay(30_000).then(() => 'no close in 30 s'),
      ]);
      assert.equal(closed, 3, `${name}: an unread start closes with its code`);
    }
  } finally {
    sweep(root);
  }
}

/**
 * An engine that outlives its helper, when no helper can be run any more, still ends its start once
 * the engine ends, and does not use the processor meanwhile. The program is moved away, which Node
 * reports as an event after the start of a new helper, and denied to run, which it reports at once.
 */
export function testAnEngineOutlivingAHelperThatCannotBeRunStillEndsItsStart(): void {
  if (process.platform !== 'win32') {
    return;
  }
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-helper-lost-'));
  try {
    for (const [runtimeName, interpreter, how] of [
      ['Node', 'node', 'move'],
      ['Node', 'node', 'acl'],
      ['Bun', process.execPath, 'acl'],
    ] as const) {
      const own = join(root, `${runtimeName}-${how}`);
      mkdirSync(own);
      const ran = spawnSyncHidden(
        interpreter,
        [join(process.cwd(), 'test', 'support', 'helper-lost-owner.ts'), own, how],
        { encoding: 'utf8', timeout: 240_000, env: { ...process.env, TEMP: own, TMP: own } },
      );
      const said: unknown = JSON.parse(ran.stdout.trim().split('\n').pop() ?? 'null');
      const label = `${runtimeName}, ${how}: ${ran.stdout}${ran.stderr}`;
      const end = get(said, 'end');
      assert.ok(typeof end === 'object', `the start ends: ${label}`);
      assert.ok(get(end, 'code') === 4 || get(end, 'signal') === 'SIGKILL', `by the engine's end: ${label}`);
      assert.ok(Number(get(said, 'cpuMs')) < 6000, `without pinning the processor: ${label}`);
    }
  } finally {
    sweep(root);
  }
}

/**
 * A start in flight when its starter is killed leaves no engine behind. This copy of the helper
 * waits after it has made the engine, before the engine is in its job, which is the moment the
 * starter is killed, so the engine would otherwise stay suspended and in no job.
 */
export async function testAStartInFlightWhenItsStarterIsKilledLeavesNoEngine(): Promise<void> {
  if (process.platform !== 'win32') {
    return;
  }
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-inflight-'));
  const slowed = HELPER_SOURCE.replace(
    'Create(commandLine, ref creation, directory, environment, io, birth, ref extended, out started);',
    'Create(commandLine, ref creation, directory, environment, io, birth, ref extended, out started); Thread.Sleep(3000);',
  );
  assert.notEqual(slowed, HELPER_SOURCE, 'the helper makes its engine in the place this test reaches');
  const copy = new CompiledHelper('in-flight helper', 'gdharness-inflight', slowed, { program: true });
  const marker = `gdharness-inflight-${String(process.pid)}`;
  const strays = (): string => {
    const read = spawnSyncHidden(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `@(Get-CimInstance Win32_Process -Filter "Name='node.exe' or Name='bun.exe'" | Where-Object { $_.CommandLine -like '*setTimeout(() => undefined, 600000)*${marker}*' -and $_.ProcessId -ne $PID }).Count`,
      ],
      { encoding: 'utf8', timeout: 120_000 },
    );
    return read.stdout.trim();
  };
  let owner: ChildProcess | undefined;
  try {
    assert.equal(await copy.ensure(root), null, 'the copy compiles');
    const started = spawnHidden(
      process.execPath,
      [join(process.cwd(), 'test', 'support', 'inflight-owner.ts'), root, copy.assembly(root), marker],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );
    owner = started;
    let said = '';
    started.stdout.on('data', (chunk: Buffer) => {
      said += chunk.toString();
    });
    assert.ok(
      await answeredWithin(() => (said.includes('begun') ? true : undefined), 60_000),
      'a start begins',
    );
    await delay(1200);
    assert.equal(strays(), '1', 'the engine is made and waits for its job');
    started.kill();
    assert.ok(
      await answeredWithin(() => (strays() === '0' ? true : undefined), 30_000),
      `no engine is left once the starter has gone: ${strays()}`,
    );
  } finally {
    owner?.kill();
    sweep(root);
  }
}

/**
 * An engine's whole exit code and its end are reported while the helper serves other starts: an
 * access violation's code, 0xC0000005, ends one start as others run and begin.
 */
export async function testAnEnginesWholeExitIsToldWhileTheHelperServesOthers(): Promise<void> {
  if (process.platform !== 'win32') {
    return;
  }
  assert.equal(await ensureHelperCompiled(), null, 'the helper compiles');
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-exit-while-serving-'));
  const busy = collectedStart(root, 'busy', process.execPath, lineThenExit(0, 600_000, 1));
  try {
    const crashed = collectedStart(root, 'crashed', 'cmd.exe', ['/c', 'exit', '/b', '3221225477']);
    const later = collectedStart(root, 'later', process.execPath, lineThenExit(1, 0, 4));
    assert.ok(await exitedWithin(crashed.start.child, 60_000), 'the crashed start ends');
    assert.equal(crashed.start.child.exitCode, 0xc0000005, 'with its whole code');
    assert.equal(busy.start.child.exitCode, null, 'as the first engine runs on');
    assert.ok(await exitedWithin(later.start.child, 60_000), 'and a later start ends');
    assert.equal(later.start.child.exitCode, 4, 'with its own code');
  } finally {
    busy.start.stop();
    await exitedWithin(busy.start.child, 60_000);
    sweep(root);
  }
}

/**
 * An engine that outlives its helper still ends with its whole exit code: the next helper waits on
 * it through a handle opened while it runs. The stand-in is a Windows PowerShell that exits with an
 * access violation's code after the helper has been killed.
 */
export async function testAnEngineThatOutlivesItsHelperStillEndsWithItsWholeCode(): Promise<void> {
  if (process.platform !== 'win32') {
    return;
  }
  assert.equal(await ensureHelperCompiled(), null, 'the helper compiles');
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-outlives-helper-'));
  try {
    const running = collectedStart(root, 'running', 'powershell.exe', [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      'Start-Sleep -Seconds 8; exit -1073741819',
    ]);
    const engine = await answeredWithin(() => pidTheHelperWrote(running.start.files.pid), 60_000);
    const helper = running.start.child.pid;
    assert.ok(engine !== undefined && helper !== undefined, 'the engine runs');
    process.kill(helper);
    assert.ok(await exitedWithin(running.start.child, 120_000), 'its end is reported');
    assert.equal(running.start.child.exitCode, 0xc0000005, 'with the code the engine itself exited with');
  } finally {
    sweep(root);
  }
}

/**
 * A start asked to end before the helper has answered, by `kill()` and by an aborted signal, ends by
 * SIGTERM with its engine gone, and the abort also tells the caller as an AbortError.
 */
export async function testAStartEndedBeforeTheHelperAnswersEndsBySigterm(): Promise<void> {
  if (process.platform !== 'win32') {
    return;
  }
  assert.equal(await ensureHelperCompiled(), null, 'the helper compiles');
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-early-end-'));
  const waiting = ['-e', 'setInterval(() => undefined, 1000)'];
  try {
    for (const how of ['kill', 'abort'] as const) {
      const scratch = join(root, how);
      mkdirSync(scratch);
      const controller = new AbortController();
      const start = spawnOnDesktop(
        { directory: root, scratch, endsWithHelper: true, exit: join(scratch, 'exit') },
        process.execPath,
        waiting,
        { stdio: ['ignore', 'ignore', 'ignore'], signal: controller.signal },
      );
      let told: Error | undefined;
      start.child.on('error', (error: Error) => {
        told = error;
      });
      if (how === 'kill') {
        start.child.kill();
      } else {
        controller.abort();
      }
      assert.ok(await exitedWithin(start.child, 60_000), `${how}: the start ends`);
      assert.equal(start.child.exitCode, null, `${how}: with no exit code`);
      assert.equal(start.child.signalCode, 'SIGTERM', `${how}: by SIGTERM`);
      assert.equal(
        told?.name,
        how === 'abort' ? 'AbortError' : undefined,
        `${how}: the caller is told as a child is`,
      );
      const engine = pidTheHelperWrote(start.files.pid);
      assert.ok(
        engine === undefined || (await answeredWithin(() => (alive(engine) ? undefined : true), 30_000)),
        `${how}: its engine is gone`,
      );
    }
  } finally {
    sweep(root);
  }
}

/**
 * A start's output closes when its own engine ends, while a later engine still runs. An engine that
 * inherited another start's pipe would hold that output open until the later engine ended.
 */
export async function testAStartsOutputClosesWhileALaterEngineStillRuns(): Promise<void> {
  if (process.platform !== 'win32') {
    return;
  }
  assert.equal(await ensureHelperCompiled(), null, 'the helper compiles');
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-pipe-inherit-'));
  const first = collectedStart(root, 'first', process.execPath, lineThenExit(0, 500, 0));
  let later: ReturnType<typeof collectedStart> | undefined;
  try {
    const closed = new Promise<void>((settle) => {
      first.start.child.once('close', () => {
        settle();
      });
    });
    await delay(300);
    later = collectedStart(root, 'later', process.execPath, lineThenExit(1, 12_000, 0));
    const began = Date.now();
    const settled = await Promise.race([closed.then(() => true), delay(10_000).then(() => false)]);
    assert.ok(settled, 'the first start closes before the later engine has ended');
    assert.equal(later.start.child.exitCode, null, 'while the later engine still runs');
    assert.ok(Date.now() - began < 8000, `and promptly (${String(Date.now() - began)} ms)`);
  } finally {
    later?.start.stop();
    if (later !== undefined) {
      await exitedWithin(later.start.child, 60_000);
    }
    sweep(root);
  }
}

/**
 * An engine gdharness stops past its timeout ends by SIGTERM with no exit code, under either runtime,
 * and the sentence says so. An engine that exits 1 by itself keeps its exit code 1 and no signal.
 */
export async function testAStoppedEngineEndsBySigtermAndNotByExitCodeOne(): Promise<void> {
  if (process.platform !== 'win32') {
    return;
  }
  assert.equal(await ensureHelperCompiled(), null, 'the helper compiles');
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-stopped-engine-'));
  try {
    for (const [runtimeName, interpreter] of [
      ['Bun', process.execPath],
      ['Node', 'node'],
    ] as const) {
      const ran = spawnSyncHidden(
        interpreter,
        [join(process.cwd(), 'test', 'support', 'stopped-engine.ts'), resolve('build')],
        {
          encoding: 'utf8',
          timeout: 120_000,
          env: {
            ...process.env,
            GODOT_ENGINE_SLOTS: join(root, 'slots'),
            XDG_CACHE_HOME: join(root, 'cache'),
          },
        },
      );
      const said: unknown = JSON.parse(ran.stdout.trim().split('\n').pop() ?? 'null');
      const stopped = get(said, 'stopped');
      assert.equal(
        get(stopped, 'exitCode'),
        null,
        `${runtimeName}: no exit code: ${ran.stdout}${ran.stderr}`,
      );
      assert.equal(get(stopped, 'exitSignal'), 'SIGTERM', `${runtimeName}: ended by SIGTERM`);
      assert.match(
        String(get(stopped, 'said')),
        /^ended by SIGTERM, because it ran past its 1\.5 s timeout/u,
        `${runtimeName}: the sentence names the signal`,
      );
      const exits = get(said, 'exits');
      assert.equal(get(exits, 'exitCode'), 1, `${runtimeName}: an engine's own code 1 stays`);
      assert.equal(get(exits, 'exitSignal'), null, `${runtimeName}: with no signal`);
    }
  } finally {
    sweep(root);
  }
}

/**
 * A process that has run an engine through the helper ends on its own once the start is over, under
 * Bun as under Node: the helper it keeps for the next start does not hold it open.
 */
export async function testAProcessThatRanAnEngineEndsOnItsOwn(): Promise<void> {
  if (process.platform !== 'win32') {
    return;
  }
  assert.equal(await ensureHelperCompiled(), null, 'the helper compiles');
  const script = join(process.cwd(), 'test', 'support', 'run-engine-and-leave.ts');
  const ran = spawnSyncHidden(process.execPath, [script], { encoding: 'utf8', timeout: 90_000 });
  assert.equal(ran.error, undefined, `the process ended by itself: ${ran.error?.message ?? ''}`);
  assert.match(ran.stdout, /"exitCode":0/u, `and the start reported its code: ${ran.stdout}${ran.stderr}`);
}

/**
 * A helper that never answers is given up on after its limit: the start fails with that as its
 * reason, the helper is ended, and the next start gets a new one. The limit is shortened for the test.
 */
export async function testAHelperThatNeverAnswersFailsTheStartAndIsEnded(): Promise<void> {
  if (process.platform !== 'win32') {
    return;
  }
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-silent-helper-'));
  const silent = new CompiledHelper(
    'silent helper',
    'gdharness-silent',
    'public static class Silent { public static void Main() { System.Threading.Thread.Sleep(600000); } }',
    { program: true },
  );
  const limit = process.env['GDHARNESS_HELPER_ANSWER_MS'];
  try {
    assert.equal(await silent.ensure(root), null, 'the stand-in compiles');
    process.env['GDHARNESS_HELPER_ANSWER_MS'] = '1500';
    const scratch = join(root, 'start');
    mkdirSync(scratch);
    const start = spawnOnDesktop(
      { directory: root, scratch },
      process.execPath,
      ['-e', ''],
      { stdio: ['ignore', 'ignore', 'ignore'] },
      silent.assembly(root),
    );
    const helper = start.child.pid;
    assert.ok(await exitedWithin(start.child, 60_000), 'the start ends');
    assert.match(helperFailure(start.files.error) ?? '', /gave no answer within 1500 ms/u, 'with the reason');
    assert.ok(helper !== undefined, 'a helper served it');
    assert.ok(
      await answeredWithin(() => (alive(helper) ? undefined : true), 30_000),
      'and the helper is ended',
    );
  } finally {
    if (limit === undefined) {
      delete process.env['GDHARNESS_HELPER_ANSWER_MS'];
    } else {
      process.env['GDHARNESS_HELPER_ANSWER_MS'] = limit;
    }
    sweep(root);
  }
}

/**
 * The helper starts with no window and a console that has none, and opens none for any start it
 * serves, a failed one included. Read from the system: the helper and everything it started that is
 * still running own no visible window.
 */
export async function testTheHelperOpensNoWindowForAnyStart(): Promise<void> {
  if (process.platform !== 'win32') {
    return;
  }
  assert.equal(await ensureHelperCompiled(), null, 'the helper compiles');
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-helper-windows-'));
  const running = collectedStart(root, 'running', process.execPath, lineThenExit(0, 600_000, 1), {
    desktop: true,
  });
  try {
    const refused = collectedStart(root, 'refused', join(root, 'missing.exe'), []);
    assert.ok(await exitedWithin(refused.start.child, 60_000), 'a start that fails ends');
    // The stand-in reports whether it has a console and whether that console has a window.
    const reported = join(root, 'console.json');
    const probed = collectedStart(root, 'probe', await consoleProbe(), [reported], { desktop: true });
    assert.ok(await exitedWithin(probed.start.child, 60_000), 'the stand-in ends');
    assert.deepEqual(
      await answeredWithin(() => {
        try {
          return JSON.parse(readFileSync(reported, 'utf8')) as unknown;
        } catch {
          return undefined;
        }
      }, 60_000),
      { console: true, window: false },
      'an engine the helper serves has a console with no window',
    );
    const engine = await answeredWithin(() => pidTheHelperWrote(running.start.files.pid), 60_000);
    const helper = running.start.child.pid;
    assert.ok(engine !== undefined && helper !== undefined, 'the helper and an engine run');
    const script = [
      `$family = @(${String(helper)}, ${String(engine)})`,
      `$family += (Get-CimInstance Win32_Process -Filter "ParentProcessId=${String(helper)}").ProcessId`,
      '$shown = Get-Process -Id $family -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 }',
      '@($shown).Count',
    ].join('; ');
    const read = spawnSyncHidden('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      encoding: 'utf8',
      timeout: 120_000,
    });
    assert.equal(
      read.stdout.trim(),
      '0',
      `no window of the helper's own or its engine's: ${read.stdout}${read.stderr}`,
    );
  } finally {
    running.start.stop();
    await exitedWithin(running.start.child, 60_000);
    sweep(root);
  }
}

/**
 * Every engine the helper starts has a console that has no window, so a console program the engine
 * starts joins that console and opens no window of its own. A process with no console at all gives
 * each such child a new one, which Windows Terminal shows on the desktop in use. The stand-in
 * starts nothing and reports whether it has a console and whether that console has a window, so no
 * window can open whatever the flags are.
 */
export async function testEveryEngineTheHelperStartsHasAConsoleWithNoWindow(): Promise<void> {
  if (process.platform !== 'win32') {
    return;
  }
  const probe = await consoleProbe();
  assert.equal(await ensureHelperCompiled(), null, 'the helper compiles');
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-console-flags-'));
  try {
    const reported = async (name: string, file: string): Promise<unknown> => {
      const said = await answeredWithin(() => {
        try {
          return JSON.parse(readFileSync(file, 'utf8')) as unknown;
        } catch {
          return undefined;
        }
      }, 60_000);
      assert.ok(said !== undefined, `${name}: the stand-in reported`);
      return said;
    };
    const wanted = { console: true, window: false };
    const starts: Record<string, (file: string, scratch: string) => Promise<void>> = {
      'the hidden desktop': async (file, scratch) => {
        const start = spawnOnDesktop(
          { desktop: HIDDEN_DESKTOP, directory: root, scratch, endsWithHelper: true },
          probe,
          [file],
          { stdio: ['ignore', 'ignore', 'ignore'] },
        );
        assert.ok(await exitedWithin(start.child, 60_000), 'the helper ends');
      },
      'the desktop in use': async (file, scratch) => {
        const start = spawnOnDesktop({ directory: root, scratch, endsWithHelper: true }, probe, [file], {
          stdio: ['ignore', 'ignore', 'ignore'],
        });
        assert.ok(await exitedWithin(start.child, 60_000), 'the helper ends');
      },
      'a kept start': async (file, scratch) => {
        const start = spawnOnDesktop({ directory: root, scratch }, probe, [file], {
          stdio: ['ignore', 'ignore', 'ignore'],
        });
        assert.ok(await exitedWithin(start.child, 60_000), 'the helper ends');
      },
      'a headless start': async (file) => {
        const ran = await runEngine(probe, [file]);
        assert.equal(ran.exitCode, 0, `the stand-in ran: ${String(ran.failure)}`);
      },
    };
    for (const [name, start] of Object.entries(starts)) {
      const file = join(root, `${name.replaceAll(' ', '-')}.json`);
      const scratch = join(root, `${name.replaceAll(' ', '-')}-scratch`);
      mkdirSync(scratch);
      await start(file, scratch);
      assert.deepEqual(
        await reported(name, file),
        wanted,
        `${name}: a console with no window, which is what a console child shares`,
      );
    }
  } finally {
    sweep(root);
  }
}

// A folder the compile cannot use is said at once, not waited out and blamed on the compile.
export async function testAHelperFolderThatCannotBeUsedIsReportedAtOnce(): Promise<void> {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-helper-folder-'));
  try {
    for (const [said, directory, wait] of [
      ['a folder that is not there', join(root, 'missing'), true],
      ['the same without waiting', join(root, 'missing'), false],
      ['a relative folder', join('undefined', 'temp'), true],
    ] as const) {
      const started = Date.now();
      const answer = await ensureHelperCompiled(directory, 30_000, wait);
      assert.match(
        answer ?? '',
        /^the desktop helper cannot be compiled into /,
        `${said}: ${String(answer)}`,
      );
      assert.ok(Date.now() - started < 5_000, `${said}: it did not wait out the budget`);
    }
    assert.equal(existsSync(join(root, 'missing')), false, 'and made no folder');
  } finally {
    sweep(root);
  }
}

/**
 * Every start `src/spawn.ts` offers as hidden is hidden, under Bun, which runs the suites and the
 * scripts, and under Node, which runs the server. So is each start in the prelude a test hands to
 * Node. Read back by the process started, which reports the show state its start named and whether
 * it has a console window: the flag that keeps a console program's window off the screen names
 * SW_HIDE, and a start that names no show state at all leaves the window to the program. The
 * shown start is the control, and it names a show state of its own. Detached, so that it gets no
 * console either way and opens nothing on the desktop of whoever runs the suite.
 */
export async function testEveryHiddenStartIsStartedHidden(): Promise<void> {
  if (process.platform !== 'win32') {
    console.log('hidden start regression skipped (a Windows show state)');
    return;
  }
  const scratch = mkdtempSync(join(tmpdir(), 'gdharness-hidden-start-'));
  try {
    const probe = startupProbe(scratch);
    const at = (name: string): string => join(scratch, `${name}.txt`);
    const hidden: Record<string, (file: string) => Promise<unknown>> = {
      spawnHidden: (file) => Promise.resolve(spawnHidden(probe, [file], { stdio: 'ignore' })),
      runHidden: (file) => runHidden(probe, [file]),
      runSyncHidden: (file) => Promise.resolve(runSyncHidden(probe, [file], { encoding: 'utf8' })),
      spawnSyncHidden: (file) => Promise.resolve(spawnSyncHidden(probe, [file])),
    };
    const offered = Object.entries(await import('../../src/spawn.js'))
      // `unstartedChild` makes an object and starts nothing, and `RelayedChild` is the class of a
      // process another process started.
      .filter(
        ([name, value]) =>
          typeof value === 'function' && name !== 'unstartedChild' && name !== 'RelayedChild',
      )
      .map(([name]) => name)
      .toSorted();
    assert.deepEqual(
      offered,
      [...Object.keys(hidden), 'spawnShown'].toSorted(),
      'every start src/spawn.ts offers is measured here',
    );

    for (const [name, start] of Object.entries(hidden)) {
      await start(at(`bun-${name}`));
    }
    spawnShown(probe, [at('bun-spawnShown')], { stdio: 'ignore', detached: true });

    const underNode = join(scratch, 'under-node.mjs');
    writeFileSync(
      underNode,
      [
        `import { runHidden, runSyncHidden, spawnHidden, spawnShown, spawnSyncHidden } from ${JSON.stringify(pathToFileURL(resolve('build', 'spawn.js')).href)};`,
        `const [probe, scratch] = process.argv.slice(2);`,
        `const at = (name) => scratch + '/node-' + name + '.txt';`,
        // Each start named as it begins, so a run that hangs shows which start it hung in.
        `console.error('spawnHidden', Date.now()); spawnHidden(probe, [at('spawnHidden')], { stdio: 'ignore' });`,
        `console.error('runHidden', Date.now()); await runHidden(probe, [at('runHidden')]);`,
        `console.error('runSyncHidden', Date.now()); runSyncHidden(probe, [at('runSyncHidden')], { encoding: 'utf8' });`,
        `console.error('spawnSyncHidden', Date.now()); spawnSyncHidden(probe, [at('spawnSyncHidden')]);`,
        `console.error('spawnShown', Date.now()); spawnShown(probe, [at('spawnShown')], { stdio: 'ignore', detached: true });`,
        `console.error('done', Date.now());`,
      ].join('\n'),
    );
    const nodeBegan = Date.now();
    const node = spawnSyncHidden('node', [underNode, probe, scratch], { encoding: 'utf8', timeout: 90_000 });
    assert.equal(
      node.status,
      0,
      `the starts under Node should run, begun at ${String(nodeBegan)}, with ${String(node.signal)} after ${String(Date.now() - nodeBegan)} ms and ${readdirSync(scratch).join(', ')} written: ${node.stdout} ${node.stderr}`,
    );
    const prelude = spawnSyncHidden(
      'node',
      [
        '-e',
        `${HIDDEN_SPAWN_PRELUDE} spawnSyncHidden(process.argv[1], [process.argv[2]]); spawnHidden(process.argv[1], [process.argv[3]], { stdio: 'ignore' });`,
        probe,
        at('prelude-spawnSyncHidden'),
        at('prelude-spawnHidden'),
      ],
      { encoding: 'utf8', timeout: 90_000 },
    );
    assert.equal(prelude.status, 0, `the prelude's starts should run: ${prelude.stdout} ${prelude.stderr}`);

    const said = async (name: string): Promise<string> => {
      const written = at(name);
      for (let waited = 0; waited < 30_000 && !existsSync(written); waited += 200) {
        await delay(200);
      }
      return existsSync(written) ? readFileSync(written, 'utf8') : 'nothing written in 30s';
    };
    // Every start read before any is judged, so one that is not hidden is named with every other.
    const starts = [
      ...['bun', 'node'].flatMap((runtime) => Object.keys(hidden).map((name) => `${runtime}-${name}`)),
      'prelude-spawnHidden',
      'prelude-spawnSyncHidden',
    ];
    const reported = new Map<string, string>();
    for (const start of [...starts, 'bun-spawnShown', 'node-spawnShown']) {
      reported.set(start, await said(start));
    }
    // STARTF_USESHOWWINDOW is 1, so the flags are odd, and SW_HIDE is 0.
    const named = (start: string, state: RegExp): boolean => state.test(reported.get(start) ?? '');
    assert.deepEqual(
      ['bun-spawnShown', 'node-spawnShown'].filter(
        (start) => !named(start, /^flags=\d*[13579] show=(?!0 )\d+ /),
      ),
      [],
      `the shown starts are the control, naming a shown state: ${JSON.stringify(Object.fromEntries(reported))}`,
    );
    assert.deepEqual(
      starts.filter((start) => !named(start, /^flags=\d*[13579] show=0 console=0 /)),
      [],
      `every hidden start names SW_HIDE and has no console window: ${JSON.stringify(Object.fromEntries(reported))}`,
    );
  } finally {
    sweep(scratch);
  }
}

/**
 * A run started on a desktop of its own is on that desktop, under its own pid.
 *
 * Every windowed run downstream put the game on the developer's screen and took the keyboard, and a
 * window started hidden was measured still taking it. A desktop is the boundary Windows keeps focus
 * inside. The launch goes through the launcher and the keeper the server uses, and the process
 * launched asks Windows which desktop it is on, which is the one thing that can say where it
 * went without a window being put anywhere to look at. The same launch without a desktop is the
 * control: it reads the desktop in use, so the probe is known to read the desktop rather than to
 * print the name it was expected to. The pid it prints is its own, because the keeper records the
 * process the helper started and not the helper.
 */
export async function testARunOnItsOwnDesktopIsThere(): Promise<void> {
  if (process.platform !== 'win32') {
    console.log('own desktop regression skipped (desktops are a Windows boundary)');
    return;
  }
  const scratch = mkdtempSync(join(tmpdir(), 'gdharness-desktop-run-'));
  const runtime = join(scratch, 'runtime');
  mkdirSync(runtime);
  const probe = [
    "Add-Type -Namespace Probe -Name Desk -MemberDefinition '",
    '[DllImport("user32.dll")] public static extern IntPtr GetThreadDesktop(uint thread);',
    '[DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();',
    '[DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern bool GetUserObjectInformationW(IntPtr handle, int index, System.Text.StringBuilder into, int size, out int needed);',
    '[DllImport("user32.dll")] public static extern IntPtr GetProcessWindowStation();',
    '[StructLayout(LayoutKind.Sequential)] public struct Point { public int x, y; }',
    '[DllImport("user32.dll", SetLastError = true)] public static extern bool GetCursorPos(out Point at);',
    '[DllImport("user32.dll")] public static extern int GetSystemMetrics(int index);',
    '[DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr context);',
    "'",
    // Aware of the display's scale, as Godot is: a process that is not is told a scaled screen on
    // the user's desktop and the screen as it is in a non-interactive station.
    '[void][Probe.Desk]::SetProcessDpiAwarenessContext([IntPtr]-4)',
    '$screens ="monitors=$([Probe.Desk]::GetSystemMetrics(80)) screen=$([Probe.Desk]::GetSystemMetrics(76)),$([Probe.Desk]::GetSystemMetrics(77)),$([Probe.Desk]::GetSystemMetrics(78))x$([Probe.Desk]::GetSystemMetrics(79))"',
    '$needed = 0',
    '$station = New-Object System.Text.StringBuilder 256',
    '[void][Probe.Desk]::GetUserObjectInformationW([Probe.Desk]::GetProcessWindowStation(), 2, $station, 512, [ref]$needed)',
    '$at = New-Object Probe.Desk+Point',
    '$read = [Probe.Desk]::GetCursorPos([ref]$at)',
    '$refused = [System.Runtime.InteropServices.Marshal]::GetLastWin32Error()',
    '$name = New-Object System.Text.StringBuilder 256',
    '[void][Probe.Desk]::GetUserObjectInformationW([Probe.Desk]::GetThreadDesktop([Probe.Desk]::GetCurrentThreadId()), 2, $name, 512, [ref]$needed)',
    '"$screens station=$($station.ToString()) cursor=$(if ($read) { "read" } else { "refused $refused" }) desktop=$($name.ToString())"',
  ].join('\n');
  // Node as the process launched, asking a PowerShell of its own: Windows PowerShell started detached
  // runs nothing, and the launch without a desktop starts its process detached. A child is on its
  // parent's desktop, so the answer is the launched process's. Written to a file as well as printed,
  // for the launch with no run, which is how an editor starts and has no transcript.
  const asker = [
    HIDDEN_SPAWN_PRELUDE,
    "const { writeFileSync } = require('node:fs');",
    // Asked after the launch has answered and its launcher has gone, the way an editor starts a game
    // long after it was opened: whatever held the desktop for the launch may have gone with it.
    'Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3000);',
    `const asked = spawnSyncHidden('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', ${JSON.stringify(Buffer.from(probe, 'utf16le').toString('base64'))}], { encoding: 'utf8' });`,
    "const said = 'pid=' + process.pid + ' ' + asked.stdout.trim();",
    'writeFileSync(process.argv[1], said);',
    'console.log(said);',
  ].join('\n');
  const where = async (
    name: string,
    desktop: string | undefined,
    read: 'transcript' | 'file',
  ): Promise<{ pid: number; said: string }> => {
    const transcript = join(scratch, `${name}.log`);
    const written = join(scratch, `${name}.txt`);
    const answer = join(scratch, `${name}.json`);
    const launcher = join(scratch, `${name}.mjs`);
    const spec = {
      command: process.execPath,
      args: ['-e', asker, written],
      ...(read === 'transcript' ? { run: { transcript, startedAt: Date.now(), projectPath: scratch } } : {}),
      ...(desktop === undefined ? {} : { desktop }),
    };
    writeFileSync(
      launcher,
      [
        `import { writeFileSync } from 'node:fs';`,
        `import { launchOutsideTheTree } from ${JSON.stringify(pathToFileURL(resolve('build', 'outside.js')).href)};`,
        `const launched = await launchOutsideTheTree(`,
        `  ${JSON.stringify(spec)},`,
        `  process.execPath,`,
        `  ${JSON.stringify(resolve('build', 'keeper.js'))},`,
        `);`,
        `writeFileSync(${JSON.stringify(answer)}, JSON.stringify(launched));`,
      ].join('\n'),
    );
    const run = spawnSyncHidden(process.execPath, [launcher], {
      env: { ...process.env, GDHARNESS_RUNTIME_DIR: runtime },
      timeout: 90_000,
    });
    assert.ok(existsSync(answer), `the launch should answer: ${String(run.stderr)}`);
    const launched: unknown = JSON.parse(readFileSync(answer, 'utf8'));
    assert.equal(
      get(launched, 'error'),
      undefined,
      `the launch should start the probe: ${JSON.stringify(launched)}`,
    );
    const source = read === 'transcript' ? transcript : written;
    let said = '';
    for (let waited = 0; waited < 60_000 && !said.includes('desktop='); waited += 200) {
      await delay(200);
      said = existsSync(source) ? readFileSync(source, 'utf8') : '';
    }
    return { pid: asNumber(get(launched, 'pid')), said: said.trim() };
  };
  try {
    // The desktop in use is the one this process is on, asked the same way: a session or a queue
    // can run the tests on a desktop other than Default.
    const own = spawnSyncHidden(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(probe, 'utf16le').toString('base64')],
      { encoding: 'utf8', timeout: 90_000 },
    );
    const inUse = / desktop=(\S+)$/.exec(own.stdout.trim())?.[1];
    assert.ok(inUse, `the probe should name this process's desktop: ${own.stdout} ${own.stderr}`);
    const control = await where('control', undefined, 'transcript');
    assert.match(
      control.said,
      new RegExp(` desktop=${inUse.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`),
      `the probe should read the desktop in use, ${inUse}: ${control.said}`,
    );
    // A desktop of each case's own, so nothing but its own launch can be holding it open.
    for (const read of ['file', 'transcript'] as const) {
      const desktop = `${HIDDEN_DESKTOP}-${randomUUID().slice(0, 8)}`;
      const hidden = await where(`hidden-${read}`, desktop, read);
      assert.match(
        hidden.said,
        new RegExp(`desktop=${desktop}$`),
        `the launch ${read === 'file' ? 'with no run, as an editor is,' : 'of a run'} should be on its own desktop: ${hidden.said}`,
      );
      assert.match(
        hidden.said,
        new RegExp(`^pid=${hidden.pid} `),
        `under the pid the launch answered: ${hidden.said}`,
      );
      // In a window station of the session's own, where Windows refuses the cursor outright, so a
      // game there cannot confine or move the user's: a desktop of the user's station shares its one
      // cursor, and refuses GetCursorPos only with access denied (5) rather than 1459.
      assert.match(
        hidden.said,
        / station=Service-0x[0-9a-f]+-[0-9a-f]+\$ cursor=refused 1459 /,
        `the launch should be in a non-interactive window station: ${hidden.said}`,
      );
      // And sees the display the user's desktop does, which a game sizes its window from: the
      // screens a desktop sees come from its station.
      const screens = (said: string): string | undefined => / (monitors=\d+ screen=\S+) /.exec(said)?.[1];
      assert.ok(screens(control.said)?.match(/^monitors=[1-9]/), control.said);
      assert.equal(screens(hidden.said), screens(control.said), `${hidden.said}\n${control.said}`);
    }
    // The helper runs as a program of its own, so no Windows PowerShell starts for an engine. One
    // handed a spec that is not there says why in its error file and exits 1.
    const files = {
      spec: join(scratch, 'spec'),
      pid: join(scratch, 'pid'),
      error: join(scratch, 'error'),
      stop: join(scratch, 'stop'),
      step: join(scratch, 'step'),
      exit: join(scratch, 'exit'),
    };
    const wrapper = throughHelper({ directory: scratch }, 'godot.exe', [], files);
    assert.deepEqual(wrapper, { command: helperAssembly(), args: [files.spec, files.error, files.step] });
    rmSync(files.spec);
    const ran = spawnSyncHidden(wrapper.command, wrapper.args, { encoding: 'utf8' });
    assert.equal(ran.status, 1, `${ran.stdout}${ran.stderr}`);
    assert.equal(readFileSync(files.step, 'utf8'), 'reading its spec', 'the helper ran');
    assert.match(readFileSync(files.error, 'utf8'), /spec/, 'and said why it stopped');
  } finally {
    sweep(scratch);
  }
}

/**
 * A run on a desktop of its own that quits at once is seen to end, and its keeper ends with it.
 *
 * The helper that starts a game on another desktop writes the game's pid and waits for it, and the
 * keeper reads that pid every 50ms. A game gone before the next read took the helper with it in
 * between, and the keeper listened for an exit that had already been told: the run's note never
 * gained its end, and the keeper stayed up holding nothing until the machine restarted. Thirty-eight
 * of them were found on a development machine, some three days old.
 *
 * Whether a game lands in the gap is timing: `cmd /c exit 3` left the keeper up in about half of its
 * runs, so it is run six times, and a keeper that misses the exit fails at least one of them nineteen
 * times in twenty. testAnExitAlreadyToldIsStillSeen holds the same line without the timing.
 */
export async function testARunThatQuitsAtOnceOnItsOwnDesktopEnds(): Promise<void> {
  if (process.platform !== 'win32') {
    console.log('quick desktop run regression skipped (desktops are a Windows boundary)');
    return;
  }
  const scratch = mkdtempSync(join(tmpdir(), 'gdharness-quick-desktop-'));
  const runtime = join(scratch, 'runtime');
  mkdirSync(runtime);
  try {
    for (let run = 0; run < 6; run += 1) {
      await quitsAtOnceOnItsOwnDesktop(join(scratch, `run-${run}`), runtime);
    }
  } finally {
    sweep(scratch);
  }
}

async function quitsAtOnceOnItsOwnDesktop(project: string, runtime: string): Promise<void> {
  mkdirSync(project);
  const answer = join(project, 'answer.json');
  const launcher = join(project, 'launch.mjs');
  const spec = {
    command: join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'cmd.exe'),
    // `exit` passes over the debugger's arguments, which a run is given unless asked otherwise.
    args: ['/c', 'exit', '3'],
    run: { transcript: join(project, 'run.log'), startedAt: Date.now(), projectPath: project },
    desktop: `${HIDDEN_DESKTOP}-${randomUUID().slice(0, 8)}`,
  };
  writeFileSync(
    launcher,
    [
      `import { writeFileSync } from 'node:fs';`,
      `import { launchOutsideTheTree } from ${JSON.stringify(pathToFileURL(resolve('build', 'outside.js')).href)};`,
      `const launched = await launchOutsideTheTree(${JSON.stringify(spec)}, process.execPath, ${JSON.stringify(resolve('build', 'keeper.js'))});`,
      `writeFileSync(${JSON.stringify(answer)}, JSON.stringify(launched));`,
    ].join('\n'),
  );
  const ran = spawnSyncHidden(process.execPath, [launcher], {
    encoding: 'utf8',
    env: { ...process.env, GDHARNESS_RUNTIME_DIR: runtime },
    timeout: 90_000,
  });
  const launched: unknown = existsSync(answer) ? JSON.parse(readFileSync(answer, 'utf8')) : null;
  assert.equal(
    typeof get(launched, 'pid'),
    'number',
    `the launch should answer the game's pid: ${JSON.stringify(launched)}: ${ran.stdout} ${ran.stderr}`,
  );
  const note = runRecordPath(project, runtime);
  let record: unknown = null;
  for (let waited = 0; waited < 20_000 && get(record, 'exitCode') === undefined; waited += 200) {
    await delay(200);
    record = existsSync(note) ? JSON.parse(readFileSync(note, 'utf8')) : null;
  }
  assert.equal(get(record, 'exitCode'), 3, `the note should gain the run's end: ${JSON.stringify(record)}`);
  const keeper = text(get(record, 'keeper'));
  assert.ok(keeper.length > 0, `and should name the keeper that wrote it: ${JSON.stringify(record)}`);
  const asked = await askTheKeeperToStop(keeper, 2_000);
  assert.ok(
    typeof asked === 'object' && 'unreached' in asked,
    `which has gone, since what it held has: ${JSON.stringify(asked)}`,
  );
}

/**
 * A stand-in game in [param folder] that prints a line, then exits 3 once a file named `go` is there.
 */
function gameThatExitsThreeOnGo(folder: string): string[] {
  return [
    '-e',
    [
      "const go = require('node:path').join(process.argv.at(-1), 'go');",
      "console.log('the hidden game started');",
      "setInterval(() => { if (require('node:fs').existsSync(go)) process.exit(3); }, 100);",
    ].join(' '),
    '--',
    folder,
  ];
}

/** What a launch of [param spec] through the launcher and keeper the server uses answers. */
function launchedThroughTheKeeper(folder: string, runtime: string, spec: object): unknown {
  mkdirSync(folder, { recursive: true });
  const answer = join(folder, 'answer.json');
  const launcher = join(folder, 'launch.mjs');
  writeFileSync(
    launcher,
    [
      `import { writeFileSync } from 'node:fs';`,
      `import { launchOutsideTheTree } from ${JSON.stringify(pathToFileURL(resolve('build', 'outside.js')).href)};`,
      `const launched = await launchOutsideTheTree(${JSON.stringify(spec)}, process.execPath, ${JSON.stringify(resolve('build', 'keeper.js'))});`,
      `writeFileSync(${JSON.stringify(answer)}, JSON.stringify(launched));`,
    ].join('\n'),
  );
  const ran = spawnSyncHidden(process.execPath, [launcher], {
    encoding: 'utf8',
    env: { ...process.env, GDHARNESS_RUNTIME_DIR: runtime },
    timeout: 90_000,
  });
  return existsSync(answer)
    ? JSON.parse(readFileSync(answer, 'utf8'))
    : { noAnswer: `${String(ran.error ?? '')} ${ran.stdout} ${ran.stderr}` };
}

/** Whether [param file] holds [param line] within 30 seconds. */
async function printedWithin(file: string, line: string): Promise<boolean> {
  const printed = await answeredWithin(
    () => (existsSync(file) && readFileSync(file, 'utf8').includes(line) ? true : undefined),
    30_000,
  );
  return printed === true;
}

/**
 * A run on a desktop of its own, held by its keeper from start to close: what the game prints reaches
 * the transcript, the keeper answers a request for the run's debugger, and the run's note gains the
 * game's own exit code once it has gone. The keeper starts the game through a helper of its own,
 * which carries the game's output to the transcript and tells the keeper how the game ended.
 *
 * A launch with no run, as an editor's is, has its output carried to the file it names and its exit
 * code written to its exit note. The game exits 3, whose low byte is that of the code Windows reads
 * off a process still running (259). The helper outlives the game, so a code read off the helper
 * rather than the game is 259. A launch the helper cannot start answers why, rather than waiting.
 */
export async function testAHiddenRunIsHeldByItsKeeperFromStartToClose(): Promise<void> {
  if (process.platform !== 'win32') {
    console.log('hidden keeper run regression skipped (desktops are a Windows boundary)');
    return;
  }
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-hidden-keeper-run-'));
  const runtime = join(scratch, 'runtime');
  mkdirSync(runtime);
  const transcript = join(scratch, 'run.log');
  const desktop = (): string => `${HIDDEN_DESKTOP}-${randomUUID().slice(0, 8)}`;
  try {
    const launched = launchedThroughTheKeeper(join(scratch, 'run'), runtime, {
      command: process.execPath,
      args: gameThatExitsThreeOnGo(scratch),
      run: { transcript, startedAt: Date.now(), projectPath: scratch },
      desktop: desktop(),
    });
    const pid = get(launched, 'pid');
    assert.ok(
      typeof pid === 'number',
      `the launch should answer the game's pid: ${JSON.stringify(launched)}`,
    );
    assert.ok(
      await printedWithin(transcript, 'the hidden game started'),
      'what the game prints reaches the run transcript',
    );
    const note = runRecordPath(scratch, runtime);
    const keeper = text(get(existsSync(note) ? JSON.parse(readFileSync(note, 'utf8')) : null, 'keeper'));
    assert.ok(keeper.length > 0, 'the note names the keeper holding the run');
    const asked = await askTheKeepersDebugger(keeper, { op: 'output' }, 10_000);
    assert.ok(Array.isArray(get(asked, 'output')), `the keeper answers a request: ${JSON.stringify(asked)}`);
    assert.ok(alive(pid), 'the game runs until it is told to go');
    writeFileSync(join(scratch, 'go'), '');
    let record: unknown = null;
    for (let waited = 0; waited < 20_000 && get(record, 'endedAt') === undefined; waited += 200) {
      await delay(200);
      record = existsSync(note) ? JSON.parse(readFileSync(note, 'utf8')) : null;
    }
    assert.equal(get(record, 'exitCode'), 3, `the note gains the game's own code: ${JSON.stringify(record)}`);
    assert.equal(alive(pid), false, 'the game has gone');
    const after = await askTheKeeperToStop(keeper, 2_000);
    assert.ok(
      typeof after === 'object' && 'unreached' in after,
      `and so has its keeper: ${JSON.stringify(after)}`,
    );

    const editor = join(scratch, 'editor');
    const output = join(editor, 'output.log');
    const exitNote = join(editor, 'exit');
    const opened = launchedThroughTheKeeper(editor, runtime, {
      command: process.execPath,
      args: gameThatExitsThreeOnGo(editor),
      output,
      exitNote,
      desktop: desktop(),
    });
    const editorPid = get(opened, 'pid');
    assert.ok(typeof editorPid === 'number', `a launch with no run starts: ${JSON.stringify(opened)}`);
    assert.ok(await printedWithin(output, 'the hidden game started'), 'its output reaches the file it names');
    writeFileSync(join(editor, 'go'), '');
    assert.ok(
      await printedWithin(exitNote, `${String(editorPid)} `),
      'and its exit is noted once it has gone',
    );
    assert.equal(readFileSync(exitNote, 'utf8'), `${String(editorPid)} 3`, "with the game's own code");

    const refused = launchedThroughTheKeeper(join(scratch, 'refused'), runtime, {
      command: join(scratch, 'no such engine.exe'),
      args: [],
      run: {
        transcript: join(scratch, 'refused.log'),
        startedAt: Date.now(),
        projectPath: join(scratch, 'refused'),
      },
      desktop: desktop(),
    });
    assert.match(
      text(get(refused, 'error')),
      /could not be started on the .* desktop/,
      `a start the helper cannot make answers why: ${JSON.stringify(refused)}`,
    );
  } finally {
    await endEnginesUnder(scratch);
    sweep(scratch);
  }
}

/** A project in [param root] that holds [param scripts], each run as a scene tree script by name. */
function aProjectOfScripts(root: string, scripts: Readonly<Record<string, string>>): string {
  const project = join(root, 'project');
  mkdirSync(project, { recursive: true });
  writeFileSync(join(project, 'project.godot'), 'config_version=5\n\n[application]\n\nconfig/name="kept"\n');
  for (const [name, source] of Object.entries(scripts)) {
    writeFileSync(join(project, name), source);
  }
  return project;
}

/** The note of the run at [param project], read again until it says the game has exited, or null. */
async function noteOfAnEndedRun(project: string, runtime: string): Promise<unknown> {
  const note = runRecordPath(project, runtime);
  return await answeredWithin(() => {
    const record: unknown = existsSync(note) ? JSON.parse(readFileSync(note, 'utf8')) : null;
    return get(record, 'endedAt') === undefined && get(record, 'endingAt') === undefined ? undefined : record;
  }, 60_000);
}

/** How many lines a game prints in one frame, and the most that takes. Each line cost 1.5 ms through a file. */
const FRAME_BURST_LINES = 200;

const FRAME_BURST_LIMIT_MS = 50;

/**
 * How many bursts the game prints. The fastest is the measure: a transcript's cost is on every
 * line of every burst, and a busy machine pausing the game falls on one burst or two.
 */
const FRAME_BURSTS = 5;

/**
 * A game a keeper holds prints a burst of lines in one frame without waiting on its transcript, and
 * the transcript holds every line in order, the last ones before the exit is noted.
 *
 * On Windows an engine flushes a file to disk after every write, so a game given the transcript
 * itself spent about 1.5 ms on each line (0.3 s for the burst) and the keeper must give it a pipe.
 * The game reports the time its fastest burst took, so the measure is the game's own.
 */
export async function testAKeptGamesBurstOfPrintsIsNotSlowedByItsTranscript(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('kept burst regression skipped (Godot not found)');
    return;
  }
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-kept-burst-'));
  const runtime = join(scratch, 'runtime');
  mkdirSync(runtime);
  try {
    const project = aProjectOfScripts(scratch, {
      'burst.gd': [
        'extends SceneTree',
        '',
        'func _initialize() -> void:',
        '\tvar least := -1',
        `\tfor burst in range(${String(FRAME_BURSTS)}):`,
        '\t\tvar from := Time.get_ticks_usec()',
        `\t\tfor line in range(${String(FRAME_BURST_LINES)}):`,
        `\t\t\tprint("burst line %d" % (burst * ${String(FRAME_BURST_LINES)} + line))`,
        '\t\tvar took := Time.get_ticks_usec() - from',
        '\t\tif least < 0 or took < least:',
        '\t\t\tleast = took',
        '\tprint("burst took %d us" % least)',
        '\tquit()',
        '',
      ].join('\n'),
    });
    const transcript = join(scratch, 'run.log');
    const launched = launchedThroughTheKeeper(join(scratch, 'run'), runtime, {
      command: godotPath,
      args: ['--headless', '--path', project, '-s', 'res://burst.gd'],
      run: { transcript, startedAt: Date.now(), projectPath: project },
    });
    assert.ok(typeof get(launched, 'pid') === 'number', `the game starts: ${JSON.stringify(launched)}`);
    const noted = await noteOfAnEndedRun(project, runtime);
    assert.ok(noted !== undefined, 'the game exits and its exit is noted');
    const printed = readFileSync(transcript, 'utf8').split(/\r?\n/);
    assert.deepEqual(
      printed.filter((line) => line.startsWith('burst line ')),
      Array.from({ length: FRAME_BURSTS * FRAME_BURST_LINES }, (_, line) => `burst line ${String(line)}`),
      'the transcript holds every line in order by the time the exit is noted',
    );
    const took = printed.find((line) => line.startsWith('burst took '))?.match(/(\d+) us/)?.[1];
    assert.ok(
      took !== undefined,
      `the game's last line reached the transcript: ${printed.slice(-5).join(' | ')}`,
    );
    if (process.platform === 'win32') {
      assert.ok(
        Number(took) < FRAME_BURST_LIMIT_MS * 1000,
        `${String(FRAME_BURST_LINES)} lines took the game ${took} us at its fastest of ${String(FRAME_BURSTS)} bursts, over ${String(FRAME_BURST_LIMIT_MS)} ms`,
      );
    }
  } finally {
    await endEnginesUnder(scratch);
    sweep(scratch);
  }
}

/**
 * A game whose keeper is killed runs on and is not held up by a transcript nobody is reading: its
 * output goes to a pipe the keeper served, and a write to a pipe with no reader fails at once.
 */
export async function testAKeptGameRunsOnWhenItsKeeperIsKilled(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('kept game without its keeper regression skipped (Godot not found)');
    return;
  }
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-kept-orphan-'));
  const runtime = join(scratch, 'runtime');
  mkdirSync(runtime);
  try {
    const project = aProjectOfScripts(scratch, {
      'orphan.gd': [
        'extends SceneTree',
        '',
        'var frames := 0',
        'var progress := ""',
        'var go := ""',
        '',
        'func _initialize() -> void:',
        '\tvar paths := OS.get_cmdline_user_args()',
        '\tprogress = paths[0]',
        '\tgo = paths[1]',
        '',
        'func _process(_delta: float) -> bool:',
        '\tframes += 1',
        '\tprint("frame %d" % frames)',
        '\tprinterr("error line %d" % frames)',
        '\tif frames % 5 == 0:',
        '\t\tvar file := FileAccess.open(progress, FileAccess.WRITE)',
        '\t\tfile.store_string(str(frames))',
        '\t\tfile.close()',
        '\treturn FileAccess.file_exists(go)',
        '',
      ].join('\n'),
    });
    const progress = join(scratch, 'progress');
    const go = join(scratch, 'go');
    const launched = launchedThroughTheKeeper(join(scratch, 'run'), runtime, {
      command: godotPath,
      args: ['--headless', '--path', project, '-s', 'res://orphan.gd', '--', progress, go],
      run: { transcript: join(scratch, 'run.log'), startedAt: Date.now(), projectPath: project },
    });
    const pid = get(launched, 'pid');
    const keeper = get(launched, 'keeperPid');
    assert.ok(
      typeof pid === 'number' && typeof keeper === 'number',
      `the game starts: ${JSON.stringify(launched)}`,
    );
    const frames = (): number => (existsSync(progress) ? Number(readFileSync(progress, 'utf8')) || 0 : 0);
    assert.ok(
      await answeredWithin(() => (frames() >= 10 ? true : undefined), 60_000),
      'the game runs frames',
    );
    process.kill(keeper);
    assert.ok(await answeredWithin(() => (alive(keeper) ? undefined : true), 30_000), 'the keeper is killed');
    const before = frames();
    assert.ok(
      await answeredWithin(() => (frames() >= before + 60 ? true : undefined), 30_000),
      `the game goes on printing after its keeper has gone, past frame ${String(before)}`,
    );
    assert.ok(alive(pid), 'and is still running');
    writeFileSync(go, '');
    assert.ok(
      await answeredWithin(() => (alive(pid) ? undefined : true), 30_000),
      'the game ends when it is told to',
    );
  } finally {
    await endEnginesUnder(scratch);
    sweep(scratch);
  }
}

/** What a run reads when the engine on the hidden desktop could not create a renderer, lines included. */
const NO_RENDERER_VERDICT =
  /the windowed engine could not create a renderer on the hidden desktop.*Can't initialize an EGL display.*Failed to create ANGLE OpenGL window.*headless/s;

/** How long a run on a lost renderer is given to end, against the minutes a hung box took. */
const NO_RENDERER_END_MS = 60_000;

/**
 * An engine that cannot create a renderer on the hidden desktop opens a box nobody can press, and
 * waited on it until the caller's limit. An engine run for an export ends at once now, and names
 * the renderer in its failure with the engine's own lines. The engine is a stand-in printing what
 * Godot prints and opening the box Godot opens.
 */
export async function testARunWhoseEngineMakesNoRendererOnItsOwnDesktopEnds(): Promise<void> {
  if (process.platform !== 'win32') {
    console.log('no-renderer run regression skipped (desktops are a Windows boundary)');
    return;
  }
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-no-renderer-run-'));
  try {
    const began = Date.now();
    const run = await Promise.race([
      runEngine(rendererLessEngine(), ['--path', scratch], { desktop: { directory: scratch, scratch } }),
      delay(NO_RENDERER_END_MS * 2).then(() => null),
    ]);
    assert.ok(run !== null, 'the run ends rather than waiting on the box');
    assert.match(run.failure ?? '', NO_RENDERER_VERDICT, `the failure names the renderer: ${run.failure}`);
    assert.ok(Date.now() - began < NO_RENDERER_END_MS, 'and it ends at once');
  } finally {
    sweep(scratch);
  }
}

/**
 * The same engine under the watch every suite run uses, which names the end it gave the engine.
 */
export async function testATestEngineThatMakesNoRendererEnds(): Promise<void> {
  if (process.platform !== 'win32') {
    console.log('no-renderer watch regression skipped (desktops are a Windows boundary)');
    return;
  }
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-no-renderer-watch-'));
  try {
    const directory = join(scratch, 'engine');
    mkdirSync(directory);
    const began = Date.now();
    const end = await watchedEngine(
      {
        godotPath: rendererLessEngine(),
        projectPath: scratch,
        deadlineSeconds: 300,
        running: new Set<() => void>(),
        cores: null,
      },
      join(scratch, '0.held'),
      ['--path', scratch],
      directory,
      join(directory, 'engine.log'),
      300,
    );
    assert.match(end.ended ?? '', NO_RENDERER_VERDICT, `the end names the renderer: ${end.ended}`);
    assert.ok(Date.now() - began < NO_RENDERER_END_MS, 'and it comes at once');
  } finally {
    sweep(scratch);
  }
}

/**
 * A windowed suite run on a machine whose engine makes no renderer ends with a verdict naming it,
 * through project_test and through the test command. Windows opens the box the engine shows on a
 * desktop nobody can press on, and both runs waited on it until their limit. The engine hands
 * every start that needs no window to the real one, so the import and the listing work.
 */
export async function testAWindowedSuiteWhoseEngineMakesNoRendererEnds(): Promise<void> {
  const engines = commandTestEngines();
  if (engines === null) {
    return;
  }
  if (process.platform !== 'win32') {
    console.log('no-renderer suite regression skipped (desktops are a Windows boundary)');
    return;
  }
  const refused = windowedRunRefused();
  if (refused !== null) {
    console.log(`no-renderer suite regression skipped (${refused})`);
    return;
  }
  const { project, slots, checkouts, env } = commandTestProject(engines.godotPath, engines.gdunit);
  const lacking = rendererLessEngine();
  // A suite that declares it needs a window, since an engine starts headless for one that does not.
  const suite = 'tests/needs_window_test.gd';
  writeFileSync(
    join(project, suite),
    'extends GdUnitTestSuite\n\nconst GDHARNESS_NEEDS_WINDOW: bool = true\n\nfunc test_one() -> void:\n\tassert_int(1).is_equal(1)\n',
  );
  try {
    const began = Date.now();
    const ran = spawnSyncHidden(
      process.execPath,
      ['build/cli.js', 'test', project, '--slots', slots, '--import', suite],
      {
        encoding: 'utf8',
        env: { ...env, GODOT_PATH: lacking, [REAL_ENGINE_VARIABLE]: engines.godotPath },
        timeout: 4 * ENGINE_CALL_TIMEOUT_MS,
      },
    );
    const said = `${ran.stdout}${ran.stderr}`;
    assert.notEqual(ran.status, 0, `the run fails: ${said}`);
    assert.match(said, NO_RENDERER_VERDICT, `the test command names the renderer: ${said}`);
    assert.ok(Date.now() - began < NO_RENDERER_END_MS * 3, 'and ends before its limit');

    await withStdioServer(
      async (call) => {
        const asked = Date.now();
        const answer = await call(
          'project_test',
          { projectPath: project, path: `res://${suite}` },
          4 * ENGINE_CALL_TIMEOUT_MS,
        );
        assert.match(answer, NO_RENDERER_VERDICT, `project_test names the renderer: ${answer}`);
        assert.ok(Date.now() - asked < NO_RENDERER_END_MS * 3, 'and ends before its limit');
      },
      { GODOT_PATH: lacking, [REAL_ENGINE_VARIABLE]: engines.godotPath },
    );
  } finally {
    await endEnginesUnder(project);
    sweep(project, slots, checkouts);
  }
}

/**
 * A game started windowed on a machine whose engine makes no renderer is answered as one that will
 * not announce, with the renderer named, rather than as one that may yet announce. Its box is one
 * nobody can press, and the start waited out its whole budget for a game that could never come up.
 * Then the case's own folders go, the run's note included, which the keeper writes last.
 */
export async function testAStartedGameWhoseEngineMakesNoRendererWillNotAnnounce(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('no-renderer start regression skipped (Godot not found)');
    return;
  }
  if (process.platform !== 'win32') {
    console.log('no-renderer start regression skipped (desktops are a Windows boundary)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-no-renderer-start-'));
  const runtime = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-no-renderer-start-rt-'));
  const server = new ServerProcess({
    env: {
      GODOT_PATH: rendererLessEngine(),
      [REAL_ENGINE_VARIABLE]: godotPath,
      GDHARNESS_PROJECT: project,
      GDHARNESS_RUNTIME_DIR: runtime,
    },
  });
  try {
    writeFileSync(
      join(project, 'project.godot'),
      '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="No renderer"\n' +
        'run/main_scene="res://main.tscn"\n\n[autoload]\n\n' +
        'GdharnessRuntime="*res://addons/gdharness_runtime/runtime_autoload.gd"\n\n' +
        '[rendering]\n\nrenderer/rendering_method="gl_compatibility"\n',
    );
    writeFileSync(join(project, 'main.tscn'), '[gd_scene format=3]\n\n[node name="Main" type="Node"]\n');
    cpSync(
      join('src', 'godot', 'addons', 'gdharness_runtime'),
      join(project, 'addons', 'gdharness_runtime'),
      {
        recursive: true,
      },
    );
    await server.initialize('regression-test');
    const began = Date.now();
    const started = await server.request(
      'tools/call',
      {
        name: 'editor_run',
        arguments: { projectPath: project, op: 'start', headless: false, runtimeWaitMs: WINDOWED_BOOT_MS },
      },
      WINDOWED_BOOT_MS + ENGINE_CALL_TIMEOUT_MS,
    );
    const announced = get(parseTextContent(started), 'runtime');
    assert.equal(get(announced, 'listening'), false, `nothing listens: ${textOf(started)}`);
    assert.equal(get(announced, 'mayYetAnnounce'), false, `and nothing is coming: ${textOf(started)}`);
    assert.match(
      String(get(announced, 'note')),
      NO_RENDERER_VERDICT,
      `the note says why: ${textOf(started)}`,
    );
    assert.ok(Date.now() - began < NO_RENDERER_END_MS, 'and the start answers at once');
  } finally {
    await server.stop().catch(() => undefined);
    await sweepAKeeperCase(project, runtime);
  }
  assert.equal(existsSync(runtime), false, 'the run folder goes with the case');
}

/**
 * A game an editor plays is a child of the process the helper started, and its box is ended alone:
 * the editor stays up. The stand-in game is started by a parent that outlives it, as an editor
 * outlives the game it plays.
 */
export async function testAPlayedGameThatMakesNoRendererIsEndedWithoutItsEditor(): Promise<void> {
  if (process.platform !== 'win32') {
    console.log('played no-renderer regression skipped (desktops are a Windows boundary)');
    return;
  }
  assert.equal(await ensureHelperCompiled(), null, 'the helper is compiled');
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-played-no-renderer-'));
  const game = rendererLessEngine();
  const editor = [
    '-e',
    `${HIDDEN_SPAWN_PRELUDE} const game = spawnHidden(${JSON.stringify(game)}, ['--path', '.'], { stdio: 'inherit' }); game.on('exit', () => { console.log('the game ended, the editor is up'); setInterval(() => undefined, 1000); });`,
  ];
  const start = spawnOnDesktop(
    { desktop: HIDDEN_DESKTOP, directory: scratch, scratch, endsWithHelper: true },
    process.execPath,
    editor,
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let said = '';
  for (const stream of [start.child.stdout, start.child.stderr]) {
    stream?.on('data', (chunk: Buffer) => {
      said += String(chunk);
    });
  }
  try {
    const seen = await answeredWithin(
      () => (said.includes('the game ended, the editor is up') ? true : undefined),
      NO_RENDERER_END_MS,
    );
    assert.equal(seen, true, `the game ends and its parent says so: ${said}`);
    assert.match(said, /desktop-box .*Unable to initialize video driver/, `the box is named: ${said}`);
    const editorPid = start.pid();
    assert.ok(editorPid !== undefined && alive(editorPid), 'and the process the helper started is still up');
  } finally {
    start.stop();
    await exitedWithin(start.child, 60_000);
    sweep(scratch);
  }
}

/**
 * What the desktop helper of a hidden editor says of a game the editor plays reaches the run: the
 * helper's output is a file the keeper opens for it, and the verdict is read from where the play
 * began, so a box an earlier game was ended on is not this game's. It lands in the run's log, which
 * editor_output answers from. The full play needs an editor whose game cannot create a renderer,
 * and an editor plays its game from its own executable, which no stand-in replaces, so this covers
 * both halves the play joins: the output carried from an editor launch, and its reading.
 */
export async function testAnEditorsGameBoxIsReadFromTheHelperOutput(): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-editor-box-'));
  try {
    const output = editorHelperOutputPath(project);
    mkdirSync(dirname(output), { recursive: true });
    const box = (title: string): string =>
      `\n[gdharness] desktop-box ${JSON.stringify({ title, text: 'drivers', engine: false })}\n`;
    writeFileSync(
      output,
      `ERROR: Can't initialize an EGL display.${box('Unable to initialize video driver')}`,
    );
    const play = gameTheEditorPlays({
      log: new GameLog(),
      transcript: join(project, 'transcript'),
      projectPath: project,
      startedAt: Date.now(),
      seenPlaying: true,
    });
    assert.equal(boxThatEndedTheGame(play), null, "an earlier game's box is not this game's");
    appendFileSync(
      output,
      `WARNING: res://addons/plugin.gd:12 - an editor warning.\n${box('Unable to initialize video driver')}`,
    );
    play.log.append('stdout', Buffer.from('ERROR: Failed to create ANGLE OpenGL window.\n'));
    const verdict = boxThatEndedTheGame(play) ?? '';
    assert.match(verdict, /could not create a renderer/, 'the verdict names the renderer');
    assert.match(verdict, /Failed to create ANGLE OpenGL window/, "the played game's line is quoted");
    assert.doesNotMatch(verdict, /an editor warning/, "and the editor's own lines are not");
    assert.equal(boxThatEndedTheGame(play), verdict, 'a second reading says the same');
    assert.ok(
      play.log.all.some((entry) => entry.text === verdict),
      'and the run has it, for editor_output',
    );

    assert.deepEqual(
      editorDesktopOf(true, project),
      { desktop: HIDDEN_DESKTOP, output },
      "a hidden editor hands its helper's output to a file",
    );
    assert.deepEqual(editorDesktopOf(false, project), { noActivate: true }, 'a shown one has no desktop');
    if (process.platform !== 'win32') {
      console.log('editor helper output regression: the launch half is Windows-only');
      return;
    }
    rmSync(output, { force: true });
    const launcher = join(project, 'launch.mjs');
    const answer = join(project, 'answer.json');
    const spec = {
      command: process.execPath,
      args: ['-e', "console.log('from the editor'); setInterval(() => undefined, 1000);", '--', project],
      ...editorDesktopOf(true, project),
      desktop: `${HIDDEN_DESKTOP}-${randomUUID().slice(0, 8)}`,
    };
    writeFileSync(
      launcher,
      [
        `import { writeFileSync } from 'node:fs';`,
        `import { launchOutsideTheTree } from ${JSON.stringify(pathToFileURL(resolve('build', 'outside.js')).href)};`,
        `const launched = await launchOutsideTheTree(${JSON.stringify(spec)}, process.execPath, ${JSON.stringify(resolve('build', 'keeper.js'))});`,
        `writeFileSync(${JSON.stringify(answer)}, JSON.stringify(launched));`,
      ].join('\n'),
    );
    const ran = spawnSyncHidden(process.execPath, [launcher], { encoding: 'utf8', timeout: 90_000 });
    assert.ok(existsSync(answer), `the editor launches: ${ran.stdout}${ran.stderr}`);
    const carried = await answeredWithin(
      () =>
        existsSync(output) && readFileSync(output, 'utf8').includes('from the editor') ? true : undefined,
      30_000,
    );
    assert.equal(carried, true, 'what the editor prints reaches the helper output file');
  } finally {
    await endEnginesUnder(project);
    sweep(project);
  }
}

/**
 * A play the editor was already running when this server picked it up reads its box verdict from the
 * helper output as it stands then, so the box an earlier game was ended on is not this game's.
 */
export function testAPickedUpEditorRunDoesNotTakeAnEarlierGamesBox(): void {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-picked-up-box-'));
  try {
    const output = editorHelperOutputPath(project);
    mkdirSync(dirname(output), { recursive: true });
    const box = `\n[gdharness] desktop-box ${JSON.stringify({ title: 'Unable to initialize video driver', text: 'drivers', engine: false })}\n`;
    writeFileSync(output, box);
    const run = editorPickedUpRun(project, null, null);
    assert.equal(boxThatEndedTheGame(run), null, "an earlier game's box is not the picked-up run's");
    appendFileSync(output, box);
    assert.match(boxThatEndedTheGame(run) ?? '', /could not create a renderer/, 'a box after the pickup is');
  } finally {
    sweep(project);
  }
}

/**
 * Runs the box stand-in at [param where] on the hidden desktop and answers the run. The stand-in
 * prints once it has run its five seconds out, which only a process nothing ended gets to.
 */
async function runBoxGame(where: 'main' | 'text' | 'worker' | 'child' | 'wrapper'): Promise<EngineRun> {
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-box-game-'));
  try {
    const program = where === 'wrapper' ? await boxGameConsole() : await boxGame();
    const run = await Promise.race([
      runEngine(program, [where], { desktop: { directory: scratch, scratch } }),
      delay(NO_RENDERER_END_MS * 2).then(() => null),
    ]);
    assert.ok(run !== null, `the run of the ${where} box ends`);
    return run;
  } finally {
    sweep(scratch);
  }
}

/**
 * A box on the thread a game runs on stops the whole game, which waits on it for good, so it is ended
 * and the verdict names the box.
 */
export async function testABoxOnTheMainThreadEndsTheGame(): Promise<void> {
  if (process.platform !== 'win32') {
    console.log('main thread box regression skipped (desktops are a Windows boundary)');
    return;
  }
  const run = await runBoxGame('main');
  assert.match(run.failure ?? '', /message box on the hidden desktop.*Game alert.*Hello from the game/s);
  assert.equal(JSON.stringify(run.log.all.map((entry) => entry.text)).includes(BOX_GAME_RAN_ON), false);
}

/**
 * A box on a worker thread stops that thread only, as a game's alert from a thread does, so the game
 * runs on and nothing ends it.
 */
export async function testABoxOnAWorkerThreadLeavesTheGameRunning(): Promise<void> {
  if (process.platform !== 'win32') {
    console.log('worker thread box regression skipped (desktops are a Windows boundary)');
    return;
  }
  const run = await runBoxGame('worker');
  assert.equal(run.failure, null, 'the game is not ended');
  assert.equal(run.exitCode, 0, 'it runs to its own end');
  assert.ok(
    run.log.all.some((entry) => entry.text === BOX_GAME_RAN_ON),
    'and says so',
  );
}

/**
 * A box in a process the game started ends that process alone. The game's own outcome stands, with a
 * note on the child that was ended, where the run once failed with the game's exit code 0.
 */
export async function testAChildProcessesBoxIsEndedAndTheGamesOutcomeStands(): Promise<void> {
  if (process.platform !== 'win32') {
    console.log('child process box regression skipped (desktops are a Windows boundary)');
    return;
  }
  const run = await runBoxGame('child');
  assert.equal(run.failure, null, 'the game finished by itself');
  assert.equal(run.exitCode, 0, 'with its own exit code');
  assert.ok(
    run.log.all.some((entry) => entry.text === BOX_GAME_RAN_ON),
    'having run on',
  );
  const note = run.log.all.find((entry) => entry.text.includes('a process the engine started'));
  assert.ok(note !== undefined, 'and the run notes the process that was ended');
  assert.match(note.text, /Game alert.*Hello from the game/s, 'with its box');
}

/**
 * Godot's console build starts the engine as its child and waits for it, so the engine's own box is a
 * child's box to the helper. The wrapper's only child is the engine, so the run ends with the verdict.
 */
export async function testAConsoleWrappersEngineBoxEndsTheRun(): Promise<void> {
  if (process.platform !== 'win32') {
    console.log('console wrapper box regression skipped (desktops are a Windows boundary)');
    return;
  }
  const run = await runBoxGame('wrapper');
  assert.match(run.failure ?? '', /message box on the hidden desktop.*Game alert/s, 'the engine is ended');
}

/** A box titled and worded outside ASCII reaches the verdict as written, whatever the console's code page. */
export async function testABoxWithLettersOutsideAsciiReachesTheVerdictAsWritten(): Promise<void> {
  if (process.platform !== 'win32') {
    console.log('non-ASCII box regression skipped (desktops are a Windows boundary)');
    return;
  }
  const run = await runBoxGame('text');
  assert.ok(
    (run.failure ?? '').includes(`"${BOX_GAME_TITLE}", ${BOX_GAME_TEXT}`),
    `the verdict has the box as written: ${run.failure}`,
  );
}

/** How much processor time the helper may use over ten seconds of watching a process that opens no box. */
const QUIET_HELPER_CPU_MS = 150;

/**
 * A helper watching a process with no box lists no processes, so it costs next to nothing. It once
 * took a snapshot of every process twice a second, which was about 5% of a core for each engine.
 */
export async function testAHelperWatchingNoBoxUsesNoProcessorTime(): Promise<void> {
  if (process.platform !== 'win32') {
    console.log('helper cost regression skipped (desktops are a Windows boundary)');
    return;
  }
  assert.equal(await ensureHelperCompiled(), null, 'the helper is compiled');
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-helper-cost-'));
  const start = spawnOnDesktop(
    { desktop: HIDDEN_DESKTOP, directory: scratch, scratch, endsWithHelper: true },
    process.execPath,
    ['-e', 'setTimeout(() => undefined, 16000)'],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );
  const cpuMs = (pid: number): number => {
    const ran = spawnSyncHidden(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `(Get-Process -Id ${String(pid)}).TotalProcessorTime.TotalMilliseconds`,
      ],
      { encoding: 'utf8' },
    );
    return Number(ran.stdout.trim());
  };
  try {
    const helper = start.child.pid ?? 0;
    await delay(3000);
    const early = cpuMs(helper);
    await delay(10_000);
    const late = cpuMs(helper);
    assert.ok(Number.isFinite(early) && Number.isFinite(late), 'the helper is read');
    assert.ok(late - early < QUIET_HELPER_CPU_MS, `the helper used ${late - early} ms in ten seconds`);
  } finally {
    start.stop();
    await exitedWithin(start.child, 60_000);
    sweep(scratch);
  }
}

/** The script a real engine runs for the box cases below: one way to open a dialog, then four seconds of running. */
const REAL_BOX_SCRIPT = [
  'extends Node',
  '',
  'var _worker: Thread',
  '',
  'func _ready() -> void:',
  '\tmatch OS.get_cmdline_user_args()[0]:',
  '\t\t"file":',
  '\t\t\tDisplayServer.file_dialog_show("Pick a file", "", "", false, DisplayServer.FILE_DIALOG_MODE_OPEN_FILE, PackedStringArray(), func(_ok, _paths, _filter, _index): pass)',
  '\t\t"worker":',
  '\t\t\t_worker = Thread.new()',
  '\t\t\t_worker.start(func(): OS.alert("from a thread", "Threaded alert"))',
  '\t\t"main":',
  '\t\t\tOS.alert("on the main thread", "Game alert")',
  '\t\t"dialog":',
  '\t\t\tDisplayServer.dialog_show("Dialog", "on the main thread", ["OK"], func(_button): pass)',
  '\tawait get_tree().create_timer(4.0).timeout',
  `\tprint("${BOX_GAME_RAN_ON}")`,
  '\tget_tree().quit()',
  '',
].join('\n');

/**
 * Runs the real engine on a game opening a dialog the way [param how] names, on the hidden desktop,
 * and answers the run. Null where this machine does not run windowed engines.
 */
async function runRealBox(how: 'file' | 'worker' | 'main' | 'dialog'): Promise<EngineRun | null> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log(`real engine ${how} box regression skipped (Godot not found)`);
    return null;
  }
  const refused = windowedRunRefused();
  if (process.platform !== 'win32' || refused !== null) {
    console.log(
      `real engine ${how} box regression skipped (${refused ?? 'desktops are a Windows boundary'})`,
    );
    return null;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-real-box-'));
  try {
    writeFileSync(
      join(project, 'project.godot'),
      'config_version=5\n\n[application]\nconfig/name="Box"\nrun/main_scene="res://main.tscn"\n',
    );
    writeFileSync(
      join(project, 'main.tscn'),
      '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n[node name="Main" type="Node"]\nscript = ExtResource("1")\n',
    );
    writeFileSync(join(project, 'main.gd'), REAL_BOX_SCRIPT);
    const run = await Promise.race([
      runEngine(engine, ['--path', project, '--', how], {
        desktop: { directory: project, scratch: project },
        timeout: { ms: 90_000, said: 'it ran past its limit' },
      }),
      delay(NO_RENDERER_END_MS * 3).then(() => null),
    ]);
    assert.ok(run !== null, `the ${how} box run ends`);
    return run;
  } finally {
    sweep(project);
  }
}

/**
 * The real engine keeps running behind a native file dialog, which it shows on a thread of its own
 * and closes itself, and behind an alert a worker thread raises. Neither stops the game, so neither
 * is ended. Windowed, so CI's engine legs run it.
 */
export async function testARealGameKeepsRunningBehindAFileDialogAndAWorkersAlert(): Promise<void> {
  for (const how of ['file', 'worker'] as const) {
    const run = await runRealBox(how);
    if (run === null) {
      return;
    }
    assert.equal(run.failure, null, `the ${how} box does not end the game: ${run.failure}`);
    // Godot 4.7.2 ends with an access violation when it quits while a native file dialog is still
    // open, with or without the helper, so only the worker box's exit code says the game ran out.
    if (how === 'worker') {
      assert.equal(run.exitCode, 0, `the game runs to its own end after the ${how} box`);
    }
    assert.ok(
      run.log.all.some((entry) => entry.text === BOX_GAME_RAN_ON),
      `and says so after the ${how} box`,
    );
  }
}

/**
 * The real engine's own alert on its main thread and its task dialog both stop the game for good, so
 * both are ended with a verdict naming the box. Windowed, so CI's engine legs run it.
 */
export async function testARealGamesMainThreadBoxEndsIt(): Promise<void> {
  for (const how of ['main', 'dialog'] as const) {
    const run = await runRealBox(how);
    if (run === null) {
      return;
    }
    assert.match(run.failure ?? '', /message box on the hidden desktop/, `the ${how} box ends the game`);
  }
}

/**
 * A case through the keeper that fails with its game still running leaves no run folder. The game
 * is ended and its note written before the folders are removed, where a removal first was followed
 * by the keeper writing the note into the folder it had just lost.
 */
export async function testAKeeperCaseThatFailsLeavesNoRunFolder(): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-left-running-'));
  const runtime = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-left-running-rt-'));
  const launcher = join(project, 'launch.mjs');
  const answer = join(project, 'answer.json');
  const spec = {
    command: process.execPath,
    args: ['-e', 'setInterval(() => undefined, 1000)', '--', project],
    run: { transcript: join(project, 'run.log'), startedAt: Date.now(), projectPath: project },
  };
  try {
    writeFileSync(
      launcher,
      [
        `import { writeFileSync } from 'node:fs';`,
        `import { launchOutsideTheTree } from ${JSON.stringify(pathToFileURL(resolve('build', 'outside.js')).href)};`,
        `const launched = await launchOutsideTheTree(${JSON.stringify(spec)}, process.execPath, ${JSON.stringify(resolve('build', 'keeper.js'))});`,
        `writeFileSync(${JSON.stringify(answer)}, JSON.stringify(launched));`,
      ].join('\n'),
    );
    const ran = spawnSyncHidden(process.execPath, [launcher], {
      encoding: 'utf8',
      env: { ...process.env, GDHARNESS_RUNTIME_DIR: runtime },
      timeout: 90_000,
    });
    const launched: unknown = existsSync(answer) ? JSON.parse(readFileSync(answer, 'utf8')) : null;
    assert.equal(typeof get(launched, 'pid'), 'number', `the game starts: ${ran.stdout}${ran.stderr}`);
    assert.ok(alive(Number(get(launched, 'pid'))), 'and is left running, as a failed case leaves it');
  } finally {
    await sweepAKeeperCase(project, runtime);
  }
  assert.equal(
    existsSync(runtime),
    false,
    'the run folder is gone, the keeper having written its note first',
  );
}

/**
 * The end of a child that has already exited is still given. Node tells an exit once, to the
 * listeners there at the time, and a keeper that listened late held an ended run for good.
 */
export async function testAnExitAlreadyToldIsStillSeen(): Promise<void> {
  const child = spawnHidden(process.execPath, ['-e', 'process.exit(4)'], { stdio: 'ignore' });
  const running = exitOf(child);
  await new Promise<void>((told) => {
    child.once('exit', () => {
      told();
    });
  });
  const late = await Promise.race([exitOf(child), delay(5_000).then(() => 'not told')]);
  assert.deepEqual(late, { code: 4, signal: null }, 'asked after the exit, the end is given');
  assert.deepEqual(await running, { code: 4, signal: null }, 'as it is when asked before it');
}

/**
 * The PowerShell that answers questions about processes goes with the process that asked, however
 * that process goes, and keeps nothing alive by itself.
 *
 * It is one long-lived process per server, which is what makes a listing take a fraction of a second
 * on a machine where starting PowerShell took past fifteen. A process that outlives the server is a
 * process on somebody's machine that nothing will end, so both ways out are held: a server killed
 * without warning, which runs no code on the way, and one with nothing left to do, which must be let
 * go rather than held open by its helper. Each under the runtime it would ship on.
 */
export async function testThePowerShellHelperGoesWithItsProcess(): Promise<void> {
  if (process.platform !== 'win32') {
    console.log('PowerShell helper regression skipped (only Windows asks PowerShell)');
    return;
  }
  // The built module, which is what both runtimes would run: its imports are to the `.js` files
  // beside it, which Node stripping the types from the source cannot find.
  const helperModule = pathToFileURL(resolve('build', 'windows-ask.js')).href;
  // Two questions at once, the second waiting on the first: Bun counts a pipe's refs, and a helper
  // held once per question and let go once at the end kept a finished process running.
  const asking = `import(${JSON.stringify(helperModule)}).then(async ({ askWindows }) => { const [pid] = await Promise.all([askWindows("$PID", 60000), askWindows("$PID", 60000)]); console.log("helper " + pid.trim()); if (process.argv.includes("stay")) setInterval(() => {}, 1000); })`;
  for (const [runtime, command] of [
    ['bun', process.execPath],
    ['node', 'node'],
  ] as const) {
    const helperOf = (child: ChildProcess): Promise<number> =>
      new Promise((resolvePid, reject) => {
        let said = '';
        child.stdout?.on('data', (chunk: Buffer) => {
          said += String(chunk);
          const found = /helper (\d+)/.exec(said);
          if (found?.[1] !== undefined) {
            resolvePid(Number(found[1]));
          }
        });
        child.once('exit', () => {
          reject(new Error(`${runtime} exited before naming its helper: ${said}`));
        });
      });
    const goneWithin = async (pid: number, ms: number): Promise<boolean> => {
      for (let waited = 0; waited < ms && alive(pid); waited += 100) {
        await delay(100);
      }
      return !alive(pid);
    };

    // Killed without warning.
    const killed = spawnHidden(command, ['-e', asking, 'stay'], {
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    const killedHelper = await helperOf(killed);
    assert.ok(alive(killedHelper), `${runtime}: the helper is running while its process is`);
    killed.kill();
    assert.ok(
      await goneWithin(killedHelper, 10_000),
      `${runtime}: the helper ${killedHelper} goes when its process is killed`,
    );

    // Nothing left to do.
    const idle = spawnHidden(command, ['-e', asking], { stdio: ['ignore', 'pipe', 'inherit'] });
    const idleHelper = await helperOf(idle);
    const exited = await Promise.race([
      new Promise<boolean>((resolveExit) => {
        idle.once('exit', () => {
          resolveExit(true);
        });
      }),
      delay(15_000).then(() => false),
    ]);
    if (!exited) {
      idle.kill();
    }
    assert.ok(exited, `${runtime}: a process with nothing left to do exits although its helper is up`);
    assert.ok(await goneWithin(idleHelper, 10_000), `${runtime}: and the helper ${idleHelper} goes with it`);
  }
}

/**
 * A helper's ended predecessor cannot spoil its answers, and a start slower than a budget cannot
 * use that budget up. Run on stand-in helpers under Bun, since the real one is PowerShell: the
 * module's `spawn.ts` is replaced before it loads, and the script refuses to ask if it was not.
 */
export function testWindowsAskKeepsEachHelpersAnswersApartAndDoesNotChargeAStart(): void {
  const run = spawnSyncHidden(process.execPath, [WINDOWS_ASK_STAND_IN], {
    encoding: 'utf8',
    timeout: 60_000,
  });
  assert.equal(run.status, 0, `the stand-in run ends cleanly: ${run.stderr}`);
  const parsed: unknown = JSON.parse(run.stdout.trim().split('\n').at(-1) ?? '{}');
  assert.ok(isRecord(parsed), `the stand-in run printed its result: ${run.stdout}`);
  const out = parsed;
  assert.equal(out['warm'], 'answered warm', 'the first helper answers its first question');
  assert.equal(
    out['tailFirstEnded'],
    true,
    'a question that outlasts its budget ends a helper that has answered',
  );
  assert.equal(out['tailSecondStarted'], true, 'and the question behind it gets a new helper');
  assert.equal(out['tailFirst'], 'PowerShell did not answer within 100ms');
  assert.equal(
    out['tailSecond'],
    'answered right',
    "the ended helper's unfinished answer does not swallow the new helper's",
  );
  // The first question's own budget runs out before the helper has started, and that one is
  // refused. The helper is kept, so every question after it is answered.
  assert.deepEqual(
    out['slowStart'],
    ['PowerShell did not answer within 300ms', ...Array.from({ length: 4 }, () => 'answered ready')],
    'a helper still starting answers the questions after the one that outlasted its budget',
  );
  assert.equal(out['slowStartHelpers'], 1, 'and is not ended and replaced for them');
  assert.equal(out['quiet'], 'PowerShell did not answer within 100ms');
  assert.equal(out['quietEnded'], true, 'a helper that has answered and then goes quiet is still ended');
  assert.equal(out['quietNext'], 'answered back', 'and replaced');
  assert.equal(out['quietHelpers'], 2);
}

export function testALauncherAnswersWithTheKeepersPidToo(): void {
  assert.deepEqual(readLaunched('pid 12 keeper 99\n'), { pid: 12, keeperPid: 99 });
  assert.deepEqual(readLaunched('pid 12\n'), { pid: 12 });
}

/**
 * An engine started without the desktop helper is told by its whole exit code as well. The server's
 * headless test runs start the engine directly, as do exports and the headless operations through
 * `runEngine`. Under Bun on Windows each reported an access violation as an exit of 5.
 */
export async function testAnEngineStartedDirectlyIsToldByItsWholeExitCode(): Promise<void> {
  await prepareWholeExits();
  if (process.platform !== 'win32') {
    const child = spawnHidden(process.execPath, ['-e', 'process.exit(4)'], { stdio: 'ignore' });
    const whole = holdExit(child.pid);
    assert.equal(whole((await exitOf(child)).code), 4, 'elsewhere the code told stands');
    return;
  }
  const cmd = join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'cmd.exe');
  const crashing = ['/d', '/c', 'exit', '-1073741819'];
  // As the server's spawnHeld starts an engine with no desktop of its own.
  const child = spawnHidden(cmd, crashing, { stdio: ['ignore', 'pipe', 'pipe'] });
  const whole = holdExit(child.pid);
  const told = (await exitOf(child)).code;
  assert.equal(whole(told), 0xc0000005, `a direct start's whole code, told ${String(told)}`);
  assert.equal(whole(told), told, 'and asked again, the code told, since the handle is gone');
  const ran = await runEngine(cmd, crashing);
  assert.equal(ran.failure, null, howItEnded(ran));
  assert.equal(ran.exitCode, 0xc0000005, howItEnded(ran));
  assert.match(howItEnded(ran), /0xC0000005, a crash on an access violation/);
}

/**
 * An engine started for a run writes to a pipe on Windows, copied into its log, and to the log file
 * itself elsewhere. The stream is the property the cost depends on: an engine on Windows spent 1.5
 * to 4 ms on each line written to a file and 0.04 ms on one written to a pipe. Either way the log
 * holds both streams in the order printed, up to the line printed as the engine quits.
 */
export async function testAnEngineWritesItsLogThroughAPipeOnWindows(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('engine stream regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-engine-stream-'));
  try {
    writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
    writeFileSync(
      join(project, 'speak.gd'),
      [
        'extends SceneTree',
        '',
        '',
        'func _init() -> void:',
        '\tvar names := {OS.STD_HANDLE_PIPE: "a pipe", OS.STD_HANDLE_FILE: "a file"}',
        '\tprint("stdout is %s" % names.get(OS.get_stdout_type(), "neither"))',
        '\tprint("held %s" % OS.get_environment("GODOT_ENGINE_HELD"))',
        '\tfor i in 3:',
        '\t\tprint("out %d" % i)',
        '\t\tprinterr("err %d" % i)',
        '\tprint("the last line")',
        '\tquit()',
        '',
      ].join('\n'),
    );
    const directory = join(project, 'engine');
    mkdirSync(directory);
    const log = join(directory, 'engine.log');
    const launch = {
      godotPath,
      projectPath: project,
      deadlineSeconds: 120,
      running: new Set<() => void>(),
      cores: null,
    };
    // The slot the engine runs on, named to it so the programs it starts run on it too.
    const lock = join(project, '3.held');
    const end = await watchedEngine(
      launch,
      lock,
      ['--headless', '--path', project, '-s', 'res://speak.gd'],
      directory,
      log,
      60,
    );
    const logged = readFileSync(log, 'utf8');
    assert.equal(end.ended, null, logged);
    assert.equal(end.code, 0, logged);
    const said = logged
      .split(/\r?\n/)
      .filter((line) => /^(stdout is|held |out \d|err \d|the last line)/.test(line));
    assert.deepEqual(
      said,
      [
        `stdout is ${process.platform === 'win32' ? 'a pipe' : 'a file'}`,
        `held ${lock}`,
        'out 0',
        'err 0',
        'out 1',
        'err 1',
        'out 2',
        'err 2',
        'the last line',
      ],
      logged,
    );
    if (process.platform !== 'win32') {
      return;
    }
    // Godot's own create_process hands a child none of its handles, so the stand-in is a runtime
    // whose detached child inherits the pipe, prints after its parent has exited, and then holds the
    // pipe open far longer than the drain waits.
    const linger = [
      HIDDEN_SPAWN_PRELUDE,
      "const child = spawnHidden(process.execPath, ['-e', 'setTimeout(() => { console.log(\"the late line\"); setTimeout(() => {}, 30000); }, 1500)'],",
      "  { stdio: ['ignore', 'inherit', 'inherit'], detached: true });",
      "console.log('lingering ' + child.pid);",
      'child.unref();',
    ].join('\n');
    const held = join(project, 'held');
    mkdirSync(held);
    const began = Date.now();
    const heldEnd = await watchedEngine(
      { ...launch, godotPath: process.execPath },
      lock,
      ['-e', linger],
      held,
      join(held, 'engine.log'),
      60,
    );
    const seconds = (Date.now() - began) / 1000;
    const heldText = readFileSync(join(held, 'engine.log'), 'utf8');
    const lingering = Number(/^lingering (\d+)/m.exec(heldText)?.[1]);
    try {
      process.kill(lingering);
    } catch {
      // Gone already.
    }
    assert.equal(heldEnd.code, 0, heldText);
    assert.match(heldText, /^the late line$/m, 'what arrives after the exit is still copied');
    assert.ok(
      seconds < 20,
      `and the run is not held until the child lets go: ${String(seconds)} s\n${heldText}`,
    );
  } finally {
    sweep(project);
  }
}
