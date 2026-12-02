import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { text as pipedText } from 'node:stream/consumers';
import { pathToFileURL } from 'node:url';
import { alive } from '../../src/alive.js';
import { CompiledHelper } from '../../src/compiled-helper.js';
import {
  ensureHelperCompiled,
  HIDDEN_DESKTOP,
  helperAssembly,
  windowsCommandLine,
} from '../../src/desktop.js';
import { SLOT_COUNT_VARIABLE } from '../../src/engine-slots.js';
import { claimRun, orphanedSince } from '../../src/orphaned-run.js';
import type { SentSpec } from '../../src/outside.js';
import { readLaunched, receivedSpec, sendSpec, withChanges } from '../../src/outside.js';
import type { RunRecord } from '../../src/run-record.js';
import { readRunRecord, runRecordPath, writeRunRecord } from '../../src/run-record.js';
import { spawnHidden, spawnSyncHidden } from '../../src/spawn.js';
import { endEnginesUnder } from '../support/engines.js';
import { get } from '../support/json.js';
import { MetProcesses } from '../support/met.js';
import { launchedThroughTheKeeper, startupProbe } from '../support/regression/desktop-helper-fixtures.js';
import { answeredWithin, delay, isAlive } from '../support/regression/waiting.js';
import { slotCountForEngines, suiteSlotCount, TEST_ENGINES_VARIABLE } from '../support/slots.js';
import { sweep } from '../support/sweep.js';

/** What the launcher is sent and what it answers are read strictly: a malformed spec is refused whole, and the first line it prints is its answer. */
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
 * A keeper that cannot write its run's note goes on holding the run, since the note is written after
 * the game starts. The note's path is made a directory, which no write can replace.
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

/** A run whose server has gone and which no other server took over is ended by its keeper, freeing its engine slot. */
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
 * The command line a run on its own desktop is started with reads back as the arguments given.
 * CreateProcessW takes one string, so spaces, quotes and trailing backslashes need the C runtime's
 * quoting. A real process reads it back, since the rule is the runtime's.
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
 * A launch asked to start without activation is started with SW_SHOWNOACTIVATE, so opening the
 * visible editor does not take the keyboard. A compiled probe reads the startup information back,
 * and a launch without it is the control.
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
      // The pid rather than the absence of an error: a launcher that wrote no answer has no error either.
      const pid = get(launched, 'pid');
      assert.ok(
        typeof pid === 'number',
        `the launch should start the probe: ${JSON.stringify(launched)}, launcher ${ran.status ?? ran.signal ?? ran.error?.message}: ${ran.stdout} ${ran.stderr}`,
      );
      for (let waited = 0; waited < 30_000 && !existsSync(written); waited += 200) {
        await delay(200);
      }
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
 * holding the next one. A real Windows PowerShell compiles into a directory of the case's own.
 */
export async function testTheDesktopHelperIsCompiledOnce(): Promise<void> {
  if (process.platform !== 'win32') {
    console.log('desktop helper regression skipped (Windows only)');
    return;
  }
  const directory = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-helper-'));
  const cache = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-helper-cache-'));
  const inheritedCache = process.env['XDG_CACHE_HOME'];
  process.env['XDG_CACHE_HOME'] = cache;
  try {
    const assembly = helperAssembly(directory);
    const lock = `${assembly}.compiling`;

    // Held by a running process: a starting server goes on without it, and a start waits until its budget runs out.
    writeFileSync(lock, String(process.pid));
    assert.equal(await ensureHelperCompiled(directory, 5_000, false), null, 'a server starting goes on');
    assert.equal(existsSync(assembly), false, 'without compiling beside the one holding the lock');
    assert.equal(
      await ensureHelperCompiled(directory, 1_000),
      'the desktop helper was not compiled within 1000 ms',
      'a start waits for the compile it found under way, for its budget and no longer',
    );

    const ended = spawnSyncHidden(process.execPath, ['-e', ''], { encoding: 'utf8' }).pid;
    assert.ok(ended > 0 && !alive(ended), 'the case needs a pid that has gone');
    writeFileSync(lock, String(ended));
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

/** A suite's engine slots are capped by its own variable and not by the machine's slot count, read by a fresh process. */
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

/** Two directories asking for one shipped helper compile it once between them, shown by the assemblies' bytes. */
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

    // A cached assembly that is not the one compiled there, or has no digest, is never handed on.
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

    const held = readdirSync(store).toSorted();
    const run = directory('run');
    const perRun = new CompiledHelper('per-run helper', 'gdharness-per-run', `${source} // ${run}`);
    assert.equal(await perRun.ensure(run), null, 'a helper outside the cache compiles');
    assert.ok(existsSync(perRun.assembly(run)), 'into the directory that asks');
    assert.deepEqual(readdirSync(store).toSorted(), held, 'and puts nothing into the cache');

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

/** What [param lines] print in a fresh process with temp [param root]/temp and cache [param root]/cache, [param imports] naming the modules each may use. */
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

/** Cleanup still ends the processes naming a fixture directory where the process table cannot be read, and says so once. */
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
