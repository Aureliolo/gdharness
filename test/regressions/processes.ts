import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { alive } from '../../src/alive.js';
import { machineSeconds, processorSecondsOf, Spent, secondsFromClock } from '../../src/engine-spent.js';
import {
  ancestorsIn,
  descendantsIn,
  editorsOfProjectIn,
  parseProcessTable,
  processTree,
  readCommandLine,
  startTimesOf,
  whyTheProcessTreeFailed,
} from '../../src/process-children.js';
import { askProcessTable, loadingTheTable, tableSession } from '../../src/process-table.js';
import { runningAs } from '../../src/run-record.js';
import { beganBy } from '../../src/server/run-facts.js';
import { spawnHidden, spawnSyncHidden } from '../../src/spawn.js';
import { followSuccessor } from '../../src/successor.js';
import { askWindows, LineHelper, WindowsAskFailure, WindowsAskRefused } from '../../src/windows-ask.js';
import { HIDDEN_SPAWN_PRELUDE } from '../support/hidden-spawn.js';
import { MetProcesses } from '../support/met.js';
import { ONE_SAMPLE_STAND_IN } from '../support/one-sample-stand-in.js';
import { cameTrue } from '../support/regression/stand-in-engines.js';
import { delay } from '../support/regression/waiting.js';
import { sweep } from '../support/sweep.js';

export function testACommandLineIsReadTheWayTheEngineReadsIt(): void {
  const windows = readCommandLine(
    '"C:\\Program Files\\Godot\\Godot_v4.7.2-stable_win64.exe" --headless --path "C:\\Users\\Me\\My Project" res://tests/bench.tscn',
  );
  assert.deepEqual(windows, {
    executable: 'Godot_v4.7.2-stable_win64.exe',
    projectPath: 'C:\\Users\\Me\\My Project',
    editor: false,
    oneShot: null,
  });
  const posix = readCommandLine('/opt/godot/Godot --headless --path /home/me/My Project res://bench.tscn');
  assert.deepEqual(posix, {
    executable: 'Godot',
    projectPath: '/home/me/My Project',
    editor: false,
    oneShot: null,
  });
  assert.deepEqual(readCommandLine('godot --path /p'), {
    executable: 'godot',
    projectPath: '/p',
    editor: false,
    oneShot: null,
  });
  assert.deepEqual(readCommandLine('godot --path /p --headless'), {
    executable: 'godot',
    projectPath: '/p',
    editor: false,
    oneShot: null,
  });
  assert.equal(readCommandLine('godot -e --path /p').editor, true);
  assert.equal(readCommandLine('godot --editor --path /p').editor, true);
  assert.equal(readCommandLine('godot --path /p -- --editor').editor, false);
  assert.equal(readCommandLine('godot --path /p ++ -e').editor, false);
  assert.deepEqual(readCommandLine('node script.js'), {
    executable: 'node',
    projectPath: null,
    editor: false,
    oneShot: null,
  });
  assert.deepEqual(readCommandLine(''), { executable: '', projectPath: null, editor: false, oneShot: null });
  assert.equal(
    readCommandLine('godot --path').projectPath,
    null,
    'a --path with nothing after it names nothing',
  );
  assert.equal(
    readCommandLine('godot.exe --path "C:\\my game" scenes/main.tscn').projectPath,
    'C:\\my game',
    'a quoted directory is the one word the quotes ended',
  );
  assert.equal(readCommandLine('godot.exe --path C:\\game main.tscn --verbose').projectPath, 'C:\\game');
  assert.equal(
    readCommandLine('godot.exe --path "C:\\my game" level_one').projectPath,
    'C:\\my game',
    'a word that names no file still ends a quoted directory',
  );
  assert.equal(
    readCommandLine('/opt/godot/Godot --path /home/me/My Project main.tscn --verbose').projectPath,
    '/home/me/My Project',
    'an unquoted list still runs on across a space to the scene',
  );
  for (const given of ['.', '..', 'game', 'my game', './game', '..\\game']) {
    assert.equal(
      readCommandLine(`godot -e --path ${given}`).projectPath,
      null,
      `${given} is relative to a folder the command line does not hold`,
    );
  }
  assert.deepEqual(
    editorsOfProjectIn(
      parseProcessTable(
        '100 1 godot -e --path .\n101 1 godot -e --path /srv/game\n102 1 godot -e --path "C:\\my game"',
      ),
      '/srv/game',
    ),
    [101],
    'an editor started with a relative path is not taken for one of whatever folder this server is in',
  );

  const table = parseProcessTable(
    [
      '  PID  PPID COMMAND',
      '    1     0 /sbin/init',
      '  200     1 "C:\\x\\a b.exe" --path C:\\p',
      '  201   200',
      '',
      'junk line',
    ].join('\n'),
  );
  assert.deepEqual(
    [...table.entries()],
    [
      [1, { parent: 0, command: '/sbin/init' }],
      [200, { parent: 1, command: '"C:\\x\\a b.exe" --path C:\\p' }],
      [201, { parent: 200, command: '' }],
    ],
  );
  const tree = parseProcessTable(
    ['10 1 wrapper', '11 10 engine', '12 11 worker', '13 12 helper', '20 1 stranger'].join('\n'),
  );
  assert.deepEqual(descendantsIn(tree, 10), [11, 12, 13]);
  assert.deepEqual(descendantsIn(tree, 12), [13]);
  assert.deepEqual(descendantsIn(tree, 20), []);
  const systemRoot = process.env['SystemRoot'] ?? 'C:\\Windows';
  const hosted = parseProcessTable(
    [
      '10 1 engine',
      `11 10 \\??\\${systemRoot}\\system32\\conhost.exe 0x4`,
      '12 10 worker',
      `13 12 "${systemRoot.toUpperCase()}\\SYSTEM32\\CONHOST.EXE" 0x4`,
      '14 12 C:\\Games\\conhost.exe',
    ].join('\n'),
  );
  assert.deepEqual(
    descendantsIn(hosted, 10),
    [12, 14],
    'a console host is the console of the process listed above it, not something that process started',
  );
  assert.deepEqual(
    ancestorsIn(tree, 13, 10),
    [12, 11, 10],
    'up to the root, nearest first, the root included',
  );
  assert.deepEqual(ancestorsIn(tree, 13, 12), [12]);
  assert.deepEqual(
    ancestorsIn(tree, 20, 10),
    [1],
    'a chain that never reaches the root ends where the tree does',
  );

  const dated = parseProcessTable(
    [
      '10 1 1000 wrapper',
      '11 10 1500 engine',
      '12 11 2000 worker',
      '30 10 500 orphan of an earlier 10',
      "31 30 600 the orphan's own child",
      '40 10 0 undated',
    ].join('\n'),
    true,
  );
  assert.deepEqual(
    [...dated.entries()].slice(0, 2),
    [
      [10, { parent: 1, command: 'wrapper', startedAt: 1000 }],
      [11, { parent: 10, command: 'engine', startedAt: 1500 }],
    ],
    'the third column is when each began',
  );
  assert.deepEqual(dated.get(40), { parent: 10, command: 'undated' }, 'zero is no time at all');
  assert.deepEqual(
    descendantsIn(dated, 10),
    [11, 40, 12],
    'a child that began before its parent is not its child, and takes its own children with it',
  );
  assert.deepEqual(ancestorsIn(dated, 12, 10), [11, 10], 'the chain up through real links is whole');
  assert.deepEqual(
    ancestorsIn(dated, 31, 10),
    [30],
    'and a chain up through a stale link stops at the process that was really there',
  );

  const gone = new Map([...dated].filter(([pid]) => pid !== 10));
  assert.deepEqual(
    descendantsIn(gone, 10, 1000),
    [11, 40, 12],
    'a gone parent is held to the start its caller knows',
  );
  assert.deepEqual(descendantsIn(gone, 10), [11, 30, 40, 12, 31], 'and with none, to nothing');
  assert.deepEqual(
    descendantsIn(dated, 10, 0),
    [11, 40, 12],
    "a parent still listed is held to its own start, not the caller's",
  );
  assert.deepEqual(
    [beganBy({ startedAt: 1000 }), beganBy({ startedAt: 1000, startedAtFound: true })],
    [1000, undefined],
    'a run found holds no start its processes began after',
  );
}

// Windows PowerShell writes a pipe in the console's code page, so a non-ASCII path must be asked for as UTF-8.
export async function testACommandLineOutsideAsciiIsListedWhole(): Promise<void> {
  const named = 'Müller-ß-€';
  const probe = spawnHidden(process.execPath, ['-e', 'setInterval(() => {}, 1000)', '--', named], {
    stdio: 'ignore',
  });
  try {
    assert.ok(typeof probe.pid === 'number', 'the fixture needs a live process to list');
    const tree = await processTree();
    const listed = tree?.get(probe.pid)?.command ?? '';
    assert.ok(
      listed.includes(named),
      `the process tree lists the argument as it is: ${JSON.stringify(listed)}`,
    );
    const recorded = await runningAs(probe.pid);
    assert.ok(recorded !== null, 'the run record reads the process at all');
    assert.equal(
      recorded.kind,
      'commandLine',
      `the run record reads a command line: ${JSON.stringify(recorded)}`,
    );
    assert.ok(recorded.text.includes(named), `and reads the argument as it is: ${JSON.stringify(recorded)}`);
  } finally {
    probe.kill();
  }
}

export async function testTheProcessHelperAnswersAsPowerShellDoes(): Promise<void> {
  if (process.platform !== 'win32') {
    console.log('process helper regression skipped (only Windows reads the table)');
    return;
  }
  const ended = spawnSyncHidden(process.execPath, ['-e', '']).pid;
  const pids = [process.pid, ended, 4];
  const ofThose = (said: string): string[] =>
    said.split('\n').filter((line) => pids.includes(Number(line.split(' ')[0])));
  const calls = [
    `Starts('${pids.join(',')}')`,
    ...pids.map((pid) => `One(${String(pid)})`),
    `ExitTimeOf(${String(ended)}, 0)`,
  ];
  const loading = await loadingTheTable();
  for (const call of calls) {
    const powerShell = await askWindows(`${loading}; [GdhProcessTable]::${call}`, 60_000);
    assert.equal((await askProcessTable(call, 60_000)).trim(), powerShell.trim(), call);
  }
  assert.deepEqual(
    ofThose(await askProcessTable('Table()', 60_000)),
    ofThose(await askWindows(`${loading}; [GdhProcessTable]::Table()`, 60_000)),
    'the listing holds the same lines',
  );
  const session = await tableSession();
  assert.ok(session !== null, 'the program runs here, so these answers were its own');
  assert.match((await session.ask(`One(${String(process.pid)})`)) ?? '', /^\d+\n/);
  session.end();
}

export async function testAHelperThatDiesFailsOneQuestionAndTheNextIsAnswered(): Promise<void> {
  const standIn = (ready: boolean): LineHelper =>
    new LineHelper(
      'the stand-in',
      () =>
        spawnHidden(process.execPath, [
          '-e',
          `${ready ? "process.stdout.write('0 READY\\n');" : 'process.exit(1);'}
          process.stdin.on('data', (chunk) => {
            const [id, asked] = String(chunk).trim().split(' ');
            if (Buffer.from(asked, 'base64').toString() === 'die') process.exit(1);
            process.stdout.write(id + ' OK ' + asked + '\\n');
          });`,
        ]),
      { ms: 1000 },
    );
  const helper = standIn(true);
  const died = await helper.ask('die', 30_000).catch((error: unknown) => error);
  assert.ok(died instanceof WindowsAskFailure && !(died instanceof WindowsAskRefused), String(died));
  assert.equal(died.message, 'the stand-in exited before it answered');
  assert.equal(await helper.ask('after', 30_000), 'after');
  const never = await standIn(false)
    .ask('one', 30_000)
    .catch((error: unknown) => error);
  assert.ok(never instanceof WindowsAskRefused, `one that never ran is told apart: ${String(never)}`);
}

export function testARefusedProcessHelperLeavesPowerShellToAnswer(): void {
  if (process.platform !== 'win32') {
    console.log('refused process helper regression skipped (only Windows compiles one)');
    return;
  }
  const temporary = mkdtempSync(join(tmpdir(), 'gdharness-refused-helper-'));
  try {
    const table = pathToFileURL(resolve('build', 'process-table.js')).href;
    const script = `const t = await import(${JSON.stringify(table)});
      const { mkdirSync, readdirSync, rmSync } = await import('node:fs');
      const { tmpdir } = await import('node:os');
      await t.ensureProcessTable();
      for (const name of readdirSync(tmpdir()).filter((one) => one.endsWith('.exe'))) {
        rmSync(tmpdir() + '/' + name);
        mkdirSync(tmpdir() + '/' + name);
      }
      console.log((await t.askProcessTable('Starts(\\'' + process.pid + '\\')', 60000)).trim().split(' ')[0] === String(process.pid));
      console.log(await t.tableSession());
      process.exit(0);`;
    const said = spawnSyncHidden(process.execPath, ['-e', script], {
      encoding: 'utf8',
      env: { ...process.env, TEMP: temporary, TMP: temporary },
    });
    assert.deepEqual(said.stdout.trim().split(/\r?\n/), ['true', 'null'], said.stderr);
  } finally {
    sweep(temporary);
  }
}

export async function testTheProcessTableAgreesWithWmi(): Promise<void> {
  if (process.platform !== 'win32') {
    console.log('process table regression skipped (only Windows reads it)');
    return;
  }
  const probe = spawnHidden(
    process.execPath,
    ['-e', "process.stdin.once('data', () => process.exit(7))", '--', 'table-probe'],
    { stdio: ['pipe', 'ignore', 'ignore'] },
  );
  try {
    assert.ok(typeof probe.pid === 'number', 'the fixture needs a live process to list');
    const pids = [process.pid, probe.pid];
    const wmi = await askWindows(
      `Get-CimInstance Win32_Process -Filter "ProcessId=${process.pid} OR ProcessId=${probe.pid}" | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId) $(([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds()) $($_.CommandLine)" }`,
      60_000,
    );
    const tree = await processTree();
    assert.ok(tree !== undefined, `the table is read: ${whyTheProcessTreeFailed() ?? 'no reason recorded'}`);
    const starts = await startTimesOf(pids);
    const compared: number[] = [];
    for (const line of wmi.split(/\r?\n/)) {
      const fields = /^(\d+) (\d+) (\d+) (.*)$/.exec(line.trim());
      if (fields?.[1] === undefined || fields[2] === undefined || fields[3] === undefined) {
        continue;
      }
      const pid = Number(fields[1]);
      const said = {
        parent: Number(fields[2]),
        command: (fields[4] ?? '').trim(),
        startedAt: Number(fields[3]),
      };
      assert.deepEqual(tree.get(pid), said, `pid ${pid} is listed as WMI lists it`);
      assert.equal(starts.get(pid), said.startedAt, `and its start is read alone as WMI reads it`);
      const one = await runningAs(pid);
      assert.deepEqual(
        one,
        { kind: 'commandLine', text: said.command, startedAt: said.startedAt },
        'and read on its own',
      );
      compared.push(pid);
    }
    const order = (a: number, b: number): number => a - b;
    assert.deepEqual(
      compared.toSorted(order),
      [...pids].toSorted(order),
      `both processes were compared: ${wmi}`,
    );
    assert.equal(tree.get(probe.pid)?.parent, process.pid, 'the child names this process as its parent');

    const before = process.cpuUsage();
    const seconds = (await processorSecondsOf([process.pid], 6_000)).get(process.pid);
    const after = process.cpuUsage();
    const of = (usage: NodeJS.CpuUsage): number => (usage.user + usage.system) / 1e6;
    assert.ok(
      seconds !== undefined && seconds >= of(before) - 0.05 && seconds <= of(after) + 0.05,
      `the processor time is the one Node reads: ${String(seconds)} between ${of(before)} and ${of(after)}`,
    );
    assert.equal(
      (await processorSecondsOf([probe.pid + 999_999], 6_000)).get(probe.pid + 999_999),
      undefined,
      'and none is given for a process not running',
    );

    const followed = await followSuccessor(
      process.pid,
      process.execPath,
      0,
      starts.get(probe.pid) ?? 0,
      undefined,
    );
    assert.equal(
      followed?.successor.pid,
      probe.pid,
      `the child is held and followed: ${JSON.stringify(followed)}`,
    );
    await delay(2000);
    probe.stdin.write('end\n');
    assert.deepEqual(await followed.ended, { code: 7 }, 'and its exit code is read through the held handle');
  } finally {
    probe.kill();
  }
}

export async function testChildrenAreListedWhileTheParentLives(): Promise<void> {
  const descendantsNow = async (pid: number, since?: number): Promise<number[] | undefined> => {
    const tree = await processTree();
    return tree === undefined ? undefined : descendantsIn(tree, pid, since);
  };
  const probe = spawnHidden(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  try {
    assert.ok(typeof probe.pid === 'number');
    const listed = await descendantsNow(process.pid);
    assert.ok(
      listed !== undefined,
      `this platform has to list a process's children, and did not: ${whyTheProcessTreeFailed() ?? 'no reason recorded'}`,
    );
    assert.ok(listed.includes(probe.pid), `the child just spawned is listed: ${JSON.stringify(listed)}`);
    if (process.platform === 'win32') {
      const tree = await processTree();
      const dated = tree?.get(probe.pid)?.startedAt;
      assert.ok(
        dated !== undefined && dated > 0,
        `the Windows listing dates each process: ${JSON.stringify(tree?.get(probe.pid))}`,
      );
      const own = tree?.get(process.pid)?.startedAt;
      assert.ok(
        own !== undefined && own <= dated,
        'and this process began no later than the child it spawned',
      );
    }
  } finally {
    probe.kill();
  }

  // A Node child in a Windows job object dies with its parent, so the child starts detached.
  const parent = spawnHidden(
    process.execPath,
    [
      '-e',
      HIDDEN_SPAWN_PRELUDE +
        "const child = spawnHidden(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', detached: true });" +
        'child.unref();' +
        "process.stdout.write(String(child.pid) + '\\n');" +
        'setInterval(() => {}, 1000);',
    ],
    { stdio: ['ignore', 'pipe', 'ignore'] },
  );
  let child: number;
  const met = new MetProcesses();
  try {
    assert.ok(typeof parent.pid === 'number');
    const printed = await new Promise<string>((settle) => {
      let said = '';
      parent.stdout.setEncoding('utf8');
      parent.stdout.on('data', (chunk: string) => {
        said += chunk;
        if (said.includes('\n')) settle(said);
      });
    });
    child = Number(printed.trim());
    await met.meet(child);
    assert.ok(child > 0 && alive(child), 'the grandchild is there to be listed');
    const alive_ = await descendantsNow(parent.pid);
    assert.deepEqual(alive_, [child], `listed under the living parent: ${JSON.stringify(alive_)}`);
    const began = (await processTree())?.get(parent.pid)?.startedAt;

    parent.kill();
    assert.ok(
      await cameTrue(() => parent.exitCode !== null || parent.signalCode !== null, 5_000),
      'the parent should have ended',
    );
    assert.ok(alive(child), 'the orphan is still there');
    const afterwards = await descendantsNow(parent.pid, began);
    assert.ok(afterwards !== undefined, 'the platform still answers about a number that is gone');
    if (process.platform === 'win32') {
      assert.deepEqual(
        afterwards,
        [child],
        `Windows keeps the dead parent on the child: ${JSON.stringify(afterwards)}`,
      );
    } else {
      assert.deepEqual(afterwards, [], `POSIX has handed the orphan to init: ${JSON.stringify(afterwards)}`);
    }
  } finally {
    await met.end();
    if (parent.exitCode === null && parent.signalCode === null) {
      parent.kill();
    }
  }
}

export function testProcessorTimeIsReadOffEveryClockFormat(): void {
  assert.equal(secondsFromClock('00:12'), 12);
  assert.equal(secondsFromClock('01:02:03'), 3723);
  assert.equal(secondsFromClock('2-03:04:05'), 2 * 86_400 + 3 * 3600 + 4 * 60 + 5);
  assert.equal(secondsFromClock(''), undefined);
  assert.equal(secondsFromClock('not a clock'), undefined);
  for (const printed of ['-', ':', '-:', '1-', ':12', '1:2:3:4', ' ', '1:-2', '0:1e1']) {
    assert.equal(secondsFromClock(printed), undefined, `${JSON.stringify(printed)} is no clock`);
  }
  assert.equal(secondsFromClock('0:00.05'), 0.05);
  assert.equal(secondsFromClock('0:01,23'), 1.23);
  assert.equal(secondsFromClock('1-00:00:00'), 86_400);
  assert.equal(secondsFromClock(' 00:12'), 12, 'a clock padded by the column is read');
  assert.equal(secondsFromClock('01:02'), 62);
  assert.equal(secondsFromClock('1-02:03:04'), 93_784);
  assert.equal(secondsFromClock('0:00,50'), 0.5, 'a comma is the point of another locale');
  assert.equal(secondsFromClock('-'), undefined, 'a dash is no clock and not zero');
}

export async function testOneSampleAsksWindowsOnceForEveryProcess(): Promise<void> {
  const run = spawnSyncHidden(process.execPath, [ONE_SAMPLE_STAND_IN], { encoding: 'utf8', timeout: 30_000 });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(JSON.parse(run.stdout), {
    asked: ["HeldBy('11,12')"],
    processors: [
      [11, 1.5],
      [12, 2.5],
    ],
    memory: [
      [11, 2048],
      [12, 4096],
    ],
  });

  if (process.platform !== 'win32') {
    console.log('one sample regression skipped for the Windows half (only it asks a table)');
    return;
  }
  const child = spawnHidden(process.execPath, ['--eval', 'setInterval(() => undefined, 1000)'], {
    stdio: 'ignore',
  });
  try {
    const said = await askProcessTable(`HeldBy('${String(process.pid)},${String(child.pid)}')`, 60_000);
    for (const pid of [process.pid, child.pid]) {
      const line = said.split(/\r?\n/).find((each) => each.startsWith(`${String(pid)} `)) ?? '';
      assert.match(
        line,
        /^\d+ [1-9]\d* \d[\d.E-]* [\d,]*$/,
        `memory and processor time for ${String(pid)}: ${said}`,
      );
    }
  } finally {
    child.kill();
  }
}

export async function testProcessorSecondsAreReadOneWay(): Promise<void> {
  const child = spawnHidden(
    process.execPath,
    [
      '--eval',
      "const until = process.cpuUsage(); while ((process.cpuUsage().user - until.user) < 400_000) {} console.log('spun'); setInterval(() => undefined, 1000);",
    ],
    { stdio: ['ignore', 'pipe', 'ignore'] },
  );
  const gone = spawnHidden(process.execPath, ['--eval', '0'], { stdio: 'ignore' });
  try {
    assert.ok(typeof child.pid === 'number' && typeof gone.pid === 'number', 'the fixtures started');
    await new Promise<void>((spun, reject) => {
      let said = '';
      child.stdout.on('data', (chunk: Buffer) => {
        said += chunk.toString('utf8');
        if (said.includes('spun')) {
          spun();
        }
      });
      child.once('error', reject);
      child.once('close', () => {
        reject(new Error('the spinning child ended before it said so'));
      });
    });
    await new Promise<void>((exited) => {
      if (gone.exitCode !== null) {
        exited();
      }
      gone.once('close', () => {
        exited();
      });
    });
    const spent = (await processorSecondsOf([child.pid])).get(child.pid);
    assert.ok(
      spent !== undefined && spent >= 0.2 && spent <= 5,
      `a child that spun for 400 ms has used between 0.2 and 5 s: ${String(spent)}`,
    );
    const some = await processorSecondsOf([process.pid, gone.pid]);
    assert.deepEqual([...some.keys()], [process.pid], 'a pid that has gone is left out, not read as zero');
    assert.equal((await processorSecondsOf([])).size, 0, 'no pid is no answer');
    assert.equal((await processorSecondsOf([gone.pid])).size, 0, 'a gone pid alone is no answer');
    if (process.platform === 'win32') {
      const first = (await processorSecondsOf([child.pid], 6_000)).get(child.pid);
      await delay(500);
      const second = (await processorSecondsOf([child.pid], 6_000)).get(child.pid);
      assert.ok(
        first !== undefined && second !== undefined && second >= first,
        `the second read is no smaller: ${String(first)}, then ${String(second)}`,
      );
    } else {
      console.log('processor seconds wait regression skipped for the Windows half (only it asks a table)');
    }
  } finally {
    child.kill();
    gone.kill();
  }
}

// os.cpus() throws "Failed to get CPU information" on a loaded Windows machine.
export function testAFailedMachineReadingCountsByTheClock(): void {
  const read = machineSeconds();
  assert.ok(Number.isFinite(read) && read > 0, String(read));
  const failed = machineSeconds(() => {
    throw new Error('Failed to get CPU information');
  });
  assert.ok(Number.isNaN(failed), String(failed));

  const spent = new Spent(0, { at: 0, machine: 100, processors: new Map([[7, 1]]) }, 7, 4);
  spent.counted({ at: 10, machine: failed, processors: new Map([[7, 2]]) }, 7);
  spent.counted({ at: 20, machine: 200, processors: new Map([[7, 3]]) }, 7);
  assert.deepEqual({ byClock: spent.byClock, byWork: spent.byWork }, { byClock: 20, byWork: 0 });
}
