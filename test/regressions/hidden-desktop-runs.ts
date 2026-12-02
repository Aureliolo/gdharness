import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { alive } from '../../src/alive.js';
import {
  ensureHelperCompiled,
  HIDDEN_DESKTOP,
  helperAssembly,
  helperPid as pidTheHelperWrote,
  spawnOnDesktop,
  throughHelper,
} from '../../src/desktop.js';
import { runEngine } from '../../src/engine-run.js';
import { askTheKeepersDebugger, askTheKeeperToStop } from '../../src/keeper-channel.js';
import { runRecordPath } from '../../src/run-record.js';
import { runHidden, runSyncHidden, spawnHidden, spawnShown, spawnSyncHidden } from '../../src/spawn.js';
import { consoleProbe } from '../support/console-probe.js';
import { endEnginesUnder } from '../support/engines.js';
import { HIDDEN_SPAWN_PRELUDE } from '../support/hidden-spawn.js';
import { asNumber, get, text } from '../support/json.js';
import {
  collectedStart,
  exitedWithin,
  launchedThroughTheKeeper,
  lineThenExit,
  startupProbe,
} from '../support/regression/desktop-helper-fixtures.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { answeredWithin, delay } from '../support/regression/waiting.js';
import { sweep } from '../support/sweep.js';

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
