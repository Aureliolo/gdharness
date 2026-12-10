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
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { WebSocket } from 'ws';
import { alive } from '../../src/alive.js';
import type { SlotWaits } from '../../src/call-signal.js';
import { callProgress, withCallSignal } from '../../src/call-signal.js';
import {
  EngineSlots,
  inASlot,
  machineSlots,
  PROJECTS_FOLDER,
  projectLockOf,
  SLOT_COUNT_VARIABLE,
  SLOT_HOLDS_VARIABLE,
  SLOT_WAITS_VARIABLE,
  SLOTLESS_FOLDER,
  SLOTS_VARIABLE,
  slotWaitedSaid,
  slotWaitSaid,
} from '../../src/engine-slots.js';
import { EngineUsageError } from '../../src/errors.js';
import type { OsLock } from '../../src/os-lock.js';
import { tryOsLock } from '../../src/os-lock.js';
import { RUNTIME_AUTOLOAD, RUNTIME_SCRIPT } from '../../src/setup.js';
import { spawnHidden, spawnSyncHidden } from '../../src/spawn.js';
import { greeting } from '../support/greeting.js';
import { asArray, asNumber, get, text } from '../support/json.js';
import type { JsonRpcMessage } from '../support/json-rpc.js';
import { contentOf, isRecord, parseTextContent, slotWaitOf, textOf } from '../support/json-rpc.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { writeTree } from '../support/regression/scene-trees.js';
import {
  cameTrue,
  isHeld,
  lockIsHeld,
  memoryEngine,
  memoryProject,
  sayingOf,
  untilTrue,
} from '../support/regression/stand-in-engines.js';
import { OS_LOCK_URL, slotHeldElsewhere } from '../support/regression/test-command-projects.js';
import { delay } from '../support/regression/waiting.js';
import { reservePort, ServerProcess } from '../support/server.js';
import { leftInSlots, SLOT_VARIABLES } from '../support/slots.js';
import { sweep } from '../support/sweep.js';

/** Where the slots live, how many there are, and what a wait says of them. */
async function checksTheMachineSlotsAndTheirWaitMessages(): Promise<void> {
  const machine = (env: NodeJS.ProcessEnv, platform: NodeJS.Platform, processors = 32) => ({
    env,
    platform,
    processors,
    home: join(sep, 'home', 'me'),
    cwd: join(sep, 'work'),
  });
  const none = { directory: null, count: null };
  const cases: [string, ReturnType<typeof machine>, string, number][] = [
    [
      'the cache home on every platform',
      machine({ XDG_CACHE_HOME: join(sep, 'cache'), LOCALAPPDATA: join(sep, 'local') }, 'win32'),
      join(sep, 'cache', 'gdharness', 'slots'),
      16,
    ],
    [
      "Windows' local data without one",
      machine({ XDG_CACHE_HOME: '', LOCALAPPDATA: join(sep, 'local') }, 'win32', 3),
      join(sep, 'local', 'gdharness', 'slots'),
      1,
    ],
    [
      'the home cache elsewhere',
      machine({ LOCALAPPDATA: join(sep, 'local') }, 'linux', 10),
      join(sep, 'home', 'me', '.cache', 'gdharness', 'slots'),
      5,
    ],
    [
      'Windows with neither',
      machine({}, 'win32', 1),
      join(sep, 'home', 'me', '.cache', 'gdharness', 'slots'),
      1,
    ],
    [
      'the variables',
      machine(
        { GODOT_ENGINE_SLOTS: 'slots', GODOT_ENGINE_SLOT_COUNT: '3', XDG_CACHE_HOME: join(sep, 'c') },
        'linux',
      ),
      resolve(sep, 'work', 'slots'),
      3,
    ],
  ];
  for (const [said, on, directory, count] of cases) {
    assert.deepEqual(machineSlots(none, on), { directory, count }, said);
  }
  assert.deepEqual(
    machineSlots(
      { directory: join(sep, 'asked'), count: 2 },
      machine({ GODOT_ENGINE_SLOTS: 'slots', GODOT_ENGINE_SLOT_COUNT: '3' }, 'linux'),
    ),
    { directory: join(sep, 'asked'), count: 2 },
    "a command's own --slots and --slot-count come first",
  );
  for (const counted of ['0', 'four', '2.5']) {
    assert.throws(
      () => machineSlots(none, machine({ GODOT_ENGINE_SLOT_COUNT: counted }, 'linux')),
      (error: unknown) =>
        error instanceof EngineUsageError &&
        error.message === `GODOT_ENGINE_SLOT_COUNT takes a whole number above 0, not ${counted}.`,
      counted,
    );
  }
  // The suites take slots of their own, which every server and command they start inherits.
  assert.deepEqual(machineSlots().directory, join(tmpdir(), 'gdharness-test-slots'));
  assert.equal(
    slotWaitSaid(41_400, 6, 'slots'),
    'Waiting 41 s so far for an engine: all 6 engine slots on this machine (slots) are in use, and the engine starts when one is given back.',
  );
  assert.equal(
    slotWaitSaid(500, 1, 'slots'),
    'Waiting for an engine: the one engine slot on this machine (slots) is in use, and the engine starts when it is given back.',
  );
  assert.deepEqual(
    [slotWaitedSaid(61_600, 6, 'slots'), slotWaitedSaid(1_200, 1, 'slots')],
    [
      'This call waited 62 s for an engine slot in all. When it first waited, all 6 engine slots on this machine (slots) were in use.',
      'This call waited 1 s for an engine slot in all. When it first waited, the one engine slot on this machine (slots) was in use.',
    ],
  );
  // A wait reports from its own start and so does the run after it, and the client is sent numbers
  // that rise all the same.
  const sent: number[] = [];
  await withCallSignal(
    undefined,
    () => {
      for (const number of [5, 3, 3, 7]) {
        callProgress()?.(number, 'said');
      }
      return Promise.resolve();
    },
    (number) => {
      sent.push(number);
    },
  );
  assert.deepEqual(sent, [5, 6, 7, 8]);
}

/** A command hears a wait past two seconds once, a short wait is unsaid, and a run behind its own engine says nothing. */
async function checksALongWaitIsHeardOnce(): Promise<void> {
  // A command hears a wait past two seconds once, however many of its lanes wait, and a take with a
  // listener of its own says nothing to the command.
  const lined = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-slot-lines-'));
  const lineHeld = join(lined, '0.held');
  const oneSlot = `the one engine slot on this machine (${lined}) is in use, and the engine starts when it is given back.`;
  const holdLine = (): OsLock => {
    const held = tryOsLock(lineHeld);
    assert.ok(held, 'the slot file is taken for the wait');
    return held;
  };
  try {
    const heldFirst = holdLine();
    const lines: string[] = [];
    const lanes = new EngineSlots(lined, 1, (line) => {
      lines.push(line);
    });
    const unheard: string[] = [];
    const listened = new EngineSlots(lined, 1, (line) => {
      unheard.push(line);
    });
    const told: number[] = [];
    const takes = [
      { slots: lanes, taking: lanes.take() },
      { slots: lanes, taking: lanes.take() },
      {
        slots: listened,
        taking: listened.take(undefined, (waitedMs) => {
          told.push(waitedMs);
        }),
      },
    ];
    await delay(2600);
    heldFirst.release();
    const taken = await Promise.all(
      takes.map(async ({ slots, taking }) => {
        const lock = await taking;
        await delay(10);
        slots.release(lock);
        return lock;
      }),
    );
    assert.deepEqual(taken, [lineHeld, lineHeld, lineHeld], 'every lane takes the slot in turn');
    assert.equal(lines.length, 1, lines.join('\n'));
    const waiting = lines[0] ?? '';
    assert.match(waiting, /^Waiting [23] s so far for an engine: /, waiting);
    assert.ok(waiting.endsWith(oneSlot), waiting);
    assert.deepEqual([told.length, unheard], [1, []], `told at ${told.join(', ')}: ${unheard.join('\n')}`);

    const heldBriefly = holdLine();
    const brief: string[] = [];
    const briefly = new EngineSlots(lined, 1, (line) => {
      brief.push(line);
    });
    const shortTake = briefly.take();
    await delay(500);
    heldBriefly.release();
    const shortLock = await shortTake;
    briefly.release(shortLock);
    assert.deepEqual([shortLock, brief], [lineHeld, []], 'a wait of half a second takes the slot unsaid');

    const queued: string[] = [];
    const run = new EngineSlots(lined, 1, (line) => {
      queued.push(line);
    });
    const first = await run.take();
    const second = run.take();
    await delay(2600);
    run.release(first);
    const secondLock = await second;
    run.release(secondLock);
    assert.deepEqual(
      [first, secondLock, queued],
      [lineHeld, lineHeld, []],
      'a run waiting behind its own engine is held up by nobody else and says nothing',
    );
  } finally {
    sweep(lined);
  }
}

/**
 * A slot is a lock of the operating system. Two takers never hold one file, a held slot is free once
 * its process is killed, the count is read from the folder's count file at each take, and a take that
 * waits gets the first slot freed.
 */
export async function testASlotIsAnOsLockHeldForAsLongAsItsProcessLives(): Promise<void> {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-os-slots-'));
  try {
    // Two takers of one folder hold different files, and a slot given back is taken again.
    const first = new EngineSlots(directory, 2);
    const second = new EngineSlots(directory, 2);
    const one = first.takeFree();
    const two = second.takeFree();
    assert.deepEqual([one, two], [join(directory, '0.held'), join(directory, '1.held')], 'one slot each');
    assert.equal(first.takeFree(), null, 'no third slot');
    assert.equal(second.takeFree(), null, 'for either taker');
    assert.equal(statSync(join(directory, '0.held')).size, 0, 'nothing is written to a slot');
    first.release(String(one));
    assert.equal(second.takeFree(), one, 'a slot given back is the next taken');
    first.releaseAll();
    second.releaseAll();
    assert.deepEqual(leftInSlots(directory), [], 'every slot is free once given back');

    // Killing the process that holds a slot frees it, whatever its holder was doing.
    const holder = await slotHeldElsewhere(join(directory, '0.held'), 600_000);
    assert.ok(isHeld(join(directory, '0.held')), 'the other process holds it');
    holder.kill();
    assert.ok(
      await cameTrue(() => !isHeld(join(directory, '0.held')), 15_000),
      'the slot is free once its process has been killed',
    );

    // The count is read at every take: the file lowers and raises it, and its removal restores the count the take was made with.
    const counted = new EngineSlots(directory, 4);
    const countFile = join(directory, 'count');
    writeFileSync(countFile, '1\n');
    const only = counted.takeFree();
    assert.equal(only, join(directory, '0.held'));
    assert.equal(counted.takeFree(), null, 'a count of 1 leaves no second slot');
    assert.equal(counted.count, 1);
    writeFileSync(countFile, '2');
    assert.equal(counted.takeFree(), join(directory, '1.held'), 'a count of 2 opens the second');
    assert.equal(counted.takeFree(), null);
    for (const unusable of ['0', 'two', '-1', '2.5', '']) {
      writeFileSync(countFile, unusable);
      assert.equal(
        counted.takeFree(),
        join(directory, '2.held'),
        `"${unusable}" leaves the count of the take`,
      );
      counted.release(join(directory, '2.held'));
    }
    rmSync(countFile);
    assert.equal(
      counted.takeFree(),
      join(directory, '2.held'),
      'with no file the count is the one the take was made with',
    );
    counted.releaseAll();

    // A count lowered under the slots already held caps the engines, whatever numbers are held.
    const high = new EngineSlots(directory, 8);
    const heldHigh = [3, 4, 5, 6, 7].map((n) => {
      const lock = tryOsLock(join(directory, `${String(n)}.held`));
      assert.notEqual(lock, null);
      return lock;
    });
    writeFileSync(countFile, '8');
    assert.equal(
      high.takeFree(),
      join(directory, '0.held'),
      'five held under a count of 8: a free slot is taken',
    );
    writeFileSync(countFile, '4');
    assert.equal(
      high.takeFree(),
      null,
      'six held and a count of 4: slot 1 is free by number, yet none starts',
    );
    for (const lock of heldHigh.slice(0, 4)) {
      lock?.release();
    }
    writeFileSync(countFile, '4');
    assert.equal(
      high.takeFree(),
      join(directory, '1.held'),
      'below the count again, a take gets a free slot',
    );
    heldHigh[4]?.release();
    high.releaseAll();
    rmSync(countFile);

    // A take that finds every slot held waits, and gets the first one freed.
    const holders = new EngineSlots(directory, 2);
    const both = [holders.takeFree(), holders.takeFree()];
    assert.deepEqual(both, [join(directory, '0.held'), join(directory, '1.held')]);
    const waiter = new EngineSlots(directory, 2);
    let blocked = false;
    const waiting = waiter.take(undefined, undefined, () => {
      blocked = true;
    });
    const early = await Promise.race([waiting, delay(1300).then(() => 'still waiting')]);
    assert.equal(early, 'still waiting', 'no slot while both are held');
    assert.ok(blocked, 'and the wait is told it is blocked');
    holders.release(join(directory, '1.held'));
    assert.equal(await waiting, join(directory, '1.held'), 'the first slot freed is the one taken');
    waiter.releaseAll();
    holders.releaseAll();
  } finally {
    sweep(directory);
  }
}

/**
 * Releases up to 1.4.0 read the content of every `<n>.lock` in the slots folder, and Windows fails a
 * read of a byte-locked file. So the files this version locks carry other names, and a file named as
 * a released version names it sits beside them, whole and readable, while a slot and a project lock are held.
 */
export async function testTheLocksOfTheOsAreFilesNoReleasedVersionReads(): Promise<void> {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-apart-slots-'));
  const before = { slots: process.env[SLOTS_VARIABLE], held: process.env['GODOT_ENGINE_HELD'] };
  process.env[SLOTS_VARIABLE] = directory;
  delete process.env['GODOT_ENGINE_HELD'];
  try {
    const projects = join(directory, PROJECTS_FOLDER);
    mkdirSync(projects, { recursive: true });
    const released = [
      join(directory, '0.lock'),
      join(directory, '1.lock'),
      join(projects, `${'a'.repeat(16)}.lock`),
    ];
    for (const file of released) {
      writeFileSync(file, JSON.stringify({ pid: 2 ** 31 - 1, started: 1 }));
    }
    const slots = new EngineSlots(directory, 2);
    const slot = slots.takeFree();
    assert.equal(slot, join(directory, '0.held'), 'the slot is a file no released version names');
    await inASlot(
      () => {
        const projectLock = projectLockOf('some-project', directory);
        assert.ok(existsSync(projectLock) && isHeld(projectLock), 'the project lock is held');
        assert.ok(projectLock.endsWith('.held'), 'and named apart from a released version');
        const locks = [
          ...readdirSync(directory),
          ...readdirSync(projects).map((name) => join(PROJECTS_FOLDER, name)),
        ]
          .filter((name) => name.endsWith('.lock'))
          .map((name) => join(directory, name));
        assert.equal(locks.length, released.length, 'every released-version file is still there');
        for (const file of locks) {
          assert.deepEqual(
            JSON.parse(readFileSync(file, 'utf8')),
            { pid: 2 ** 31 - 1, started: 1 },
            `${file} is read whole while the locks are held`,
          );
        }
        return Promise.resolve();
      },
      'some-project',
      true,
    );
    assert.ok(isHeld(slot), 'the slot is held throughout');
    slots.release(slot);
  } finally {
    for (const [name, value] of [
      [SLOTS_VARIABLE, before.slots],
      ['GODOT_ENGINE_HELD', before.held],
    ] as const) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
    rmSync(directory, { recursive: true, force: true });
  }
}

/** Slotless engines wait for a place in their own pool, and the wait is counted as a slot wait. */
export async function testSlotlessOperationsWaitWhenTheirPoolIsFull(): Promise<void> {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-slotless-pool-'));
  const before = { slots: process.env[SLOTS_VARIABLE], held: process.env['GODOT_ENGINE_HELD'] };
  process.env[SLOTS_VARIABLE] = directory;
  delete process.env['GODOT_ENGINE_HELD'];
  mkdirSync(join(directory, SLOTLESS_FOLDER), { recursive: true });
  writeFileSync(join(directory, SLOTLESS_FOLDER, 'count'), '2');
  try {
    const release: (() => void)[] = [];
    const running: Promise<void>[] = [];
    let started = 0;
    const start = (project: string, waits?: SlotWaits): Promise<void> =>
      withCallSignal(
        undefined,
        async () => {
          await inASlot(
            async () => {
              started += 1;
              await new Promise<void>((done) => {
                release.push(done);
              });
            },
            project,
            true,
          );
        },
        undefined,
        undefined,
        waits,
      );
    running.push(start('one'), start('two'));
    assert.ok(await untilTrue(() => started === 2, 10_000), 'two start at once');
    const waits: SlotWaits = { ms: 0, said: undefined };
    running.push(start('three', waits));
    await lateAfter(1500);
    assert.equal(started, 2, 'the third waits while the pool of two is full');
    release.shift()?.();
    assert.ok(await untilTrue(() => started === 3, 10_000), 'and starts once one ends');
    assert.ok(waits.ms >= 1000, `its wait is counted: ${String(waits.ms)}`);
    for (const done of release) {
      done();
    }
    await Promise.all(running);
  } finally {
    for (const [name, value] of [
      [SLOTS_VARIABLE, before.slots],
      ['GODOT_ENGINE_HELD', before.held],
    ] as const) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
    rmSync(directory, { recursive: true, force: true });
  }
}

export async function testSlotlessOperationsStartWhileEveryLongSlotIsHeld(): Promise<void> {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-slotless-free-'));
  const before = { slots: process.env[SLOTS_VARIABLE], held: process.env['GODOT_ENGINE_HELD'] };
  process.env[SLOTS_VARIABLE] = directory;
  delete process.env['GODOT_ENGINE_HELD'];
  const holders = new EngineSlots(join(directory), 16);
  try {
    for (let n = 0; n < 16; n += 1) {
      assert.notEqual(holders.takeFree(), null, `long slot ${String(n)} taken`);
    }
    assert.equal(holders.takeFree(), null, 'all 16 long slots are held');
    let ran = false;
    await inASlot(
      () => {
        ran = true;
        return Promise.resolve();
      },
      'free-project',
      true,
    );
    assert.ok(ran, 'the slotless operation ran with no long slot free');
  } finally {
    holders.releaseAll();
    for (const [name, value] of [
      [SLOTS_VARIABLE, before.slots],
      ['GODOT_ENGINE_HELD', before.held],
    ] as const) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
    rmSync(directory, { recursive: true, force: true });
  }
}

/** One project's slotless operations still run one at a time, whatever room the pool has. */
export async function testSlotlessOperationsOfOneProjectRunOneAtATime(): Promise<void> {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-slotless-project-'));
  const before = { slots: process.env[SLOTS_VARIABLE], held: process.env['GODOT_ENGINE_HELD'] };
  process.env[SLOTS_VARIABLE] = directory;
  delete process.env['GODOT_ENGINE_HELD'];
  try {
    let inside = 0;
    let most = 0;
    const one = async (): Promise<void> => {
      await inASlot(
        async () => {
          inside += 1;
          most = Math.max(most, inside);
          await lateAfter(300);
          inside -= 1;
        },
        'same-project',
        true,
      );
    };
    await Promise.all([one(), one(), one()]);
    assert.equal(most, 1, 'never two at once for one project');
  } finally {
    for (const [name, value] of [
      [SLOTS_VARIABLE, before.slots],
      ['GODOT_ENGINE_HELD', before.held],
    ] as const) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
    rmSync(directory, { recursive: true, force: true });
  }
}

/**
 * A lent slot named by something that is no file, such as a bare slot number, lends nothing and
 * leaves no file behind: the take holds a slot of its own.
 */
export function testALentSlotNamingNoFileMakesNone(): void {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-lent-nothing-'));
  const before = process.env['GODOT_ENGINE_HELD'];
  const named = join(directory, '2');
  process.env['GODOT_ENGINE_HELD'] = named;
  try {
    const slots = new EngineSlots(join(directory, 'slots'), 2);
    const slot = slots.takeFree();
    assert.equal(slot, join(directory, 'slots', '0.held'), 'the take holds a slot of its own');
    assert.ok(!existsSync(named), 'and makes no file of the name it was lent');
    slots.releaseAll();
  } finally {
    if (before === undefined) {
      delete process.env['GODOT_ENGINE_HELD'];
    } else {
      process.env['GODOT_ENGINE_HELD'] = before;
    }
    rmSync(directory, { recursive: true, force: true });
  }
}

/** The Python snippet docs/test-runs.md gives for taking a slot as another program, as written there. */
function documentedSlotRecipe(): string {
  const docs = readFileSync(join('docs', 'test-runs.md'), 'utf8');
  const recipe = /```python\n([\s\S]*?)```/.exec(docs)?.[1];
  assert.ok(recipe?.includes('def try_lock'), 'docs/test-runs.md holds the Python recipe');
  return recipe ?? '';
}

/** A Python that runs here, or null where none is installed. */
function pythonHere(): string | null {
  for (const name of ['python3', 'python']) {
    const probe = spawnSyncHidden(name, ['-c', 'import sys; print(sys.version_info[0])'], {
      encoding: 'utf8',
    });
    if (probe.status === 0 && probe.stdout.trim() === '3') {
      return name;
    }
  }
  return null;
}

/**
 * A program that takes a slot by the recipe in docs/test-runs.md and gdharness exclude each other, in
 * both directions, on every system the tests run on.
 */
export async function testAPythonProcessAndGdharnessExcludeEachOnTheSameSlot(): Promise<void> {
  const python = pythonHere();
  if (python === null) {
    assert.ok(process.env['CI'] === undefined, 'a CI system has Python for the recipe test');
    console.log('slot recipe regression skipped (no Python 3 found)');
    return;
  }
  const directory = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-recipe-'));
  try {
    const script = join(directory, 'take.py');
    writeFileSync(
      script,
      [
        documentedSlotRecipe(),
        'import sys',
        'fd = try_lock(sys.argv[1])',
        'if fd is None:',
        "    print('busy', flush=True)",
        '    sys.exit(0)',
        "print('held', flush=True)",
        '# Holds the lock until the test closes its standard input.',
        'sys.stdin.read()',
        '',
      ].join('\n'),
    );
    const lock = join(directory, '0.held');
    const runPython = (): { said: () => string; end: () => Promise<void> } => {
      const child = spawnHidden(python, [script, lock], { stdio: ['pipe', 'pipe', 'pipe'] });
      const printed = sayingOf(child);
      return {
        said: printed.text,
        end: async () => {
          child.stdin.end();
          await printed.exited;
        },
      };
    };

    // Python holds the file: a gdharness take refuses it, and takes it once Python has ended.
    const holding = runPython();
    try {
      assert.ok(
        await cameTrue(() => holding.said().includes('held'), 30_000),
        'the recipe takes a free file',
      );
      assert.equal(tryOsLock(lock), null, 'gdharness cannot take a file the recipe holds');
      const slots = new EngineSlots(directory, 1);
      assert.equal(slots.takeFree(), null, 'and its slots see the one slot full');
    } finally {
      await holding.end();
    }
    assert.ok(await cameTrue(() => !isHeld(lock), 30_000), 'the file is free once Python has ended');

    // gdharness holds the file: the recipe is refused, and takes it once gdharness lets go.
    const ours = tryOsLock(lock);
    assert.ok(ours, 'gdharness takes the free file');
    const refused = runPython();
    try {
      assert.ok(await cameTrue(() => refused.said().includes('busy'), 30_000), refused.said());
    } finally {
      await refused.end();
    }
    ours.release();
    const afterwards = runPython();
    try {
      assert.ok(await cameTrue(() => afterwards.said().includes('held'), 30_000), afterwards.said());
    } finally {
      await afterwards.end();
    }
  } finally {
    sweep(directory);
  }
}

export async function testEveryEngineWaitsForAMachineSlot(): Promise<void> {
  await checksTheMachineSlotsAndTheirWaitMessages();
  await checksALongWaitIsHeardOnce();

  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names nothing usable.');
    }
    console.log('machine slot regression: engine half skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-machine-slot-'));
  const slots = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-machine-slots-'));
  const ours = join(slots, '0.held');
  // The suite takes the one slot as another program would, and gives it back.
  const mine: { lock: OsLock | null } = { lock: null };
  const hold = (): void => {
    mine.lock = tryOsLock(ours);
    assert.ok(mine.lock, 'the suite takes the one slot');
  };
  const giveBack = (): void => {
    mine.lock?.release();
    mine.lock = null;
  };
  // Whether another process holds the one slot, looked at every 20 ms until one does or the time runs out.
  const heldByAnother = async (withinMs: number): Promise<boolean> =>
    await cameTrue(() => isHeld(ours), withinMs);
  const env = { GODOT_PATH: godotPath, GODOT_ENGINE_SLOTS: slots, GODOT_ENGINE_SLOT_COUNT: '1' };
  try {
    writeTree(project, {
      'project.godot':
        '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="MachineSlot"\nrun/main_scene="res://main.tscn"\n',
      'main.tscn': '[gd_scene format=3]\n\n[node name="Main" type="Node"]\n',
    });

    const fixture: MachineSlotFixture = { project, slots, ours, env, hold, giveBack, heldByAnother };
    await checksTheClassesCommandStartsOnAFullMachine(fixture);

    hold();
    const server = new ServerProcess({ env });
    try {
      await server.initialize('regression-test');
      await checksTheServerWaitsBehindTheSlotHeld(fixture, server);
      await checksTheStartWaitCountsAfterTheSlot(fixture, server);
      await checksAStartOnAFullMachineAnswersInsideItsWait(fixture, server);
      await checksTheKeeperHoldsTheSlot(fixture, server);
    } finally {
      await server.stop();
    }
  } finally {
    sweep(project, slots);
  }
}

/** What the machine slot checks share: the project, the one slot and how to hold and watch it. */
interface MachineSlotFixture {
  project: string;
  slots: string;
  ours: string;
  env: Record<string, string>;
  hold: () => void;
  giveBack: () => void;
  heldByAnother: (withinMs: number) => Promise<boolean>;
}

/**
 * The classes command starts at once with the one slot held, since a class rebuild takes no slot,
 * and leaves the slot folder as it found it.
 */
async function checksTheClassesCommandStartsOnAFullMachine(fixture: MachineSlotFixture): Promise<void> {
  const { project, slots, ours, env, hold, giveBack } = fixture;
  hold();
  const classes = spawnHidden(process.execPath, ['build/cli.js', 'classes', project], {
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let said = '';
  classes.stdout.on('data', (chunk: Buffer) => {
    said += String(chunk);
  });
  classes.stderr.on('data', (chunk: Buffer) => {
    said += String(chunk);
  });
  const ended = new Promise<number | null>((resolveEnd) => {
    classes.once('exit', (code) => {
      resolveEnd(code);
    });
  });
  const code = await Promise.race([ended, delay(ENGINE_CALL_TIMEOUT_MS).then(() => 'still running')]);
  if (code === 'still running') {
    classes.kill();
    await ended;
  }
  assert.deepEqual(
    [code, isHeld(ours), leftInSlots(slots)],
    [0, true, ['0.held']],
    `the command ends while the slot is held, takes no slot and marks no wait: ${said}`,
  );
  assert.ok(!said.includes('for an engine'), `and says no wait: ${said}`);
  assert.match(said, /"path": "res:\/\/\.godot\/global_script_class_cache\.cfg"/, said);
  giveBack();
}

/** The boot check waits for the slot held, tells a client asking for progress, and runs once it is given back. */
async function checksTheServerWaitsBehindTheSlotHeld(
  fixture: MachineSlotFixture,
  server: ServerProcess,
): Promise<void> {
  const { project, slots, giveBack, heldByAnother } = fixture;
  const checking = server.request(
    'tools/call',
    {
      name: 'editor_run',
      arguments: { op: 'check', projectPath: project },
      _meta: { progressToken: 'slot' },
    },
    ENGINE_CALL_TIMEOUT_MS,
  );
  const progressed = (): boolean =>
    server.notifications.some((message) => message.method === 'notifications/progress');
  for (let looked = 0; looked < 600 && !progressed(); looked += 1) {
    await delay(100);
  }
  // A second past its first word, which is as long as a wait lasts before its answer reports it.
  await delay(1000);
  // A client that asked for progress is told why nothing has started, rather than left silent.
  // Told at the first look that finds the slot held, which on a loaded machine reads the holder's
  // start for a second or more first, and then says so.
  const told = server.notifications
    .filter((message) => message.method === 'notifications/progress')
    .map((message) => text(get(message, 'params', 'message')).replace(/^Waiting \d s so far /, 'Waiting '));
  assert.deepEqual(
    told,
    [
      `Waiting for an engine: the one engine slot on this machine (${slots}) is in use, and the engine starts when it is given back.`,
    ],
    JSON.stringify(server.notifications),
  );
  giveBack();
  assert.ok(await heldByAnother(30_000), 'then its engine runs in the slot given back');
  const answered = await checking;
  const checked = JSON.parse(textOf(answered) ?? '{}') as unknown;
  assert.equal(get(checked, 'booted'), true, JSON.stringify(checked));
  assert.deepEqual(leftInSlots(slots), [], 'and the server gives it back once the run is read');
  // The answer says it too, since a caller reading only the answer saw a slow step and no reason.
  const waits = (contentOf(answered) ?? []).map(slotWaitOf).filter((block) => block !== null);
  assert.equal(waits.length, 1, JSON.stringify(answered));
  assert.ok(asNumber(get(waits[0], 'waitedMs')) >= 1000, JSON.stringify(waits));
  assert.equal(
    get(waits[0], 'note'),
    `This call waited ${String(Math.round(asNumber(get(waits[0], 'waitedMs')) / 1000))} s for an engine slot in all. When it first waited, the one engine slot on this machine (${slots}) was in use.`,
  );
  const free = await server.request(
    'tools/call',
    { name: 'editor_run', arguments: { op: 'check', projectPath: project } },
    ENGINE_CALL_TIMEOUT_MS,
  );
  assert.equal(get(JSON.parse(textOf(free) ?? '{}'), 'booted'), true, JSON.stringify(free));
  assert.deepEqual(
    (contentOf(free) ?? []).map(slotWaitOf).filter((block) => block !== null),
    [],
    `a call that found a slot free says nothing of slots: ${JSON.stringify(free)}`,
  );
}

async function checksTheStartWaitCountsAfterTheSlot(
  fixture: MachineSlotFixture,
  server: ServerProcess,
): Promise<void> {
  const { slots, hold, giveBack } = fixture;
  // The announce wait counts from the engine's start, after the slot. Counted from the call, a
  // start that waited for a slot had too little wait left: the slot is held until less of it is left
  // than the game takes to announce, which an autoload ahead of the runtime holds to three seconds.
  const announcing = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-slot-announce-'));
  try {
    writeTree(announcing, {
      'project.godot':
        '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="SlotAnnounce"\n' +
        `run/main_scene="res://main.tscn"\n\n[autoload]\n\nSlow="*res://slow.gd"\n` +
        `${RUNTIME_AUTOLOAD.name}="*res://${RUNTIME_SCRIPT}"\n`,
      'slow.gd': 'extends Node\n\n\nfunc _init() -> void:\n\tOS.delay_msec(3000)\n',
      'main.tscn': '[gd_scene format=3]\n\n[node name="Main" type="Node"]\n',
    });
    cpSync(
      join('src', 'godot', 'addons', 'gdharness_runtime'),
      join(announcing, 'addons', 'gdharness_runtime'),
      { recursive: true },
    );
    hold();
    const budgetMs = 8000;
    const starting = server.request(
      'tools/call',
      {
        name: 'editor_run',
        arguments: { op: 'start', projectPath: announcing, headless: true, runtimeWaitMs: budgetMs },
      },
      ENGINE_CALL_TIMEOUT_MS,
    );
    // A slot is looked for once a second, so it is taken inside the wait, with less than three seconds of it left.
    const heldMs = budgetMs - 2000;
    await delay(heldMs);
    giveBack();
    const answer = await starting;
    const startedThere = JSON.parse(textOf(answer) ?? '{}') as unknown;
    const waited = (contentOf(answer) ?? []).map(slotWaitOf).filter((block) => block !== null);
    assert.ok(asNumber(get(waited[0], 'waitedMs')) >= heldMs - 1000, JSON.stringify(waited));
    assert.equal(
      get(startedThere, 'runtime', 'listening'),
      true,
      `a game that announced inside the wait after its slot is found: ${JSON.stringify(startedThere)}`,
    );
    await server.request(
      'tools/call',
      { name: 'editor_run', arguments: { op: 'stop' } },
      ENGINE_CALL_TIMEOUT_MS,
    );
    await cameTrue(() => leftInSlots(slots).length === 0, 30_000);
  } finally {
    sweep(announcing);
  }
}

/**
 * A start answers after a minute when every slot stays in use, since a client may show no progress and a start held
 * behind a test run sat silent for ten minutes.
 */
async function checksAStartOnAFullMachineAnswersInsideItsWait(
  fixture: MachineSlotFixture,
  server: ServerProcess,
): Promise<void> {
  const { project, slots, hold, giveBack } = fixture;
  hold();
  try {
    // runtimeWaitMs 0 asks for no wait to announce, and the start still waits its minute for a slot.
    const from = Date.now();
    const answer = await server.request(
      'tools/call',
      {
        name: 'editor_run',
        arguments: { op: 'start', projectPath: project, headless: true, runtimeWaitMs: 0 },
      },
      ENGINE_CALL_TIMEOUT_MS,
    );
    const took = Date.now() - from;
    assert.equal(get(answer, 'result', 'isError'), true, JSON.stringify(answer));
    assert.ok(
      (textOf(answer) ?? '').includes(
        `The game could not be started: the one engine slot on this machine (${slots}) stayed in use for 60 s, as long as a start waits for one.`,
      ),
      JSON.stringify(answer),
    );
    assert.ok(took >= 60_000 && took < 75_000, `it answered after ${String(took)} ms`);
  } finally {
    giveBack();
  }
}

/** A started game outlives the server, so its keeper holds the slot for as long as the run lasts. */
async function checksTheKeeperHoldsTheSlot(
  fixture: MachineSlotFixture,
  server: ServerProcess,
): Promise<void> {
  const { project, slots, heldByAnother } = fixture;
  // A started game outlives the server, so its keeper holds the slot for as long as the run lasts.
  const started = await server.request(
    'tools/call',
    { name: 'editor_run', arguments: { op: 'start', projectPath: project, headless: true } },
    ENGINE_CALL_TIMEOUT_MS,
  );
  assert.ok(
    Number.isInteger(asNumber(get(JSON.parse(textOf(started) ?? '{}'), 'pid'))),
    JSON.stringify(started),
  );
  assert.ok(await heldByAnother(10_000), 'the slot is held for the game');
  // The server hands the slot to the keeper, and the keeper takes it over: it is never free for long.
  await delay(1500);
  assert.ok(isHeld(fixture.ours), 'and stays held once the keeper has taken it over');
  assert.deepEqual(leftInSlots(slots), ['0.held'], "one slot, the game's");
  const stopped = await server.request(
    'tools/call',
    { name: 'editor_run', arguments: { op: 'stop' } },
    ENGINE_CALL_TIMEOUT_MS,
  );
  for (let looked = 0; looked < 300 && leftInSlots(slots).length > 0; looked += 1) {
    await delay(100);
  }
  assert.deepEqual(
    leftInSlots(slots),
    [],
    `and the keeper gives it back once the run has ended: ${JSON.stringify(stopped)}`,
  );
}

/** The engines of one stand-in machine whose only slot is held, and a program run on it. */
interface FullMachine {
  readonly directory: string;
  readonly root: string;
  readonly project: string;
  readonly holder: EngineSlots;
  readonly program: (body: string, env?: Record<string, string>) => ReturnType<typeof spawnHidden>;
}

/**
 * A slot folder whose every slot is held, and a stand-in engine, for [param body]. [param program]
 * runs the text it is given in a process of its own on that folder, after its import of the engine
 * modules as `run`, `slots` and `headless`, with `engine`, `project` and `directory` set.
 */
async function onAFullMachine(body: (machine: FullMachine) => Promise<void>): Promise<void> {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-full-machine-'));
  const directory = join(root, 'slots');
  mkdirSync(directory);
  const project = join(root, 'project');
  mkdirSync(project);
  writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
  const holder = new EngineSlots(directory, 1);
  const children: ReturnType<typeof spawnHidden>[] = [];
  try {
    assert.equal(holder.takeFree(), join(directory, '0.held'), 'the one slot is held');
    const program = (source: string, extra: Record<string, string> = {}): ReturnType<typeof spawnHidden> => {
      const script = join(root, `program-${String(children.length)}.ts`);
      const module = (name: string): string => JSON.stringify(pathToFileURL(resolve('src', name)).href);
      writeFileSync(
        script,
        [
          `import * as run from ${module('engine-run.ts')};`,
          `import * as slots from ${module('engine-slots.ts')};`,
          `import * as headless from ${module('headless.ts')};`,
          "slots.sayWaitsTo((line) => { console.log('said ' + line); });",
          `const engine = ${JSON.stringify(memoryEngine())};`,
          `const project = ${JSON.stringify(project)};`,
          `const directory = ${JSON.stringify(directory)};`,
          source,
        ].join('\n'),
      );
      const env: Record<string, string | undefined> = { ...process.env };
      for (const name of SLOT_VARIABLES) {
        delete env[name];
      }
      const child = spawnHidden(process.execPath, [script], {
        env: { ...env, [SLOTS_VARIABLE]: directory, [SLOT_COUNT_VARIABLE]: '1', GDH_STAY_MS: '0', ...extra },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      children.push(child);
      return child;
    };
    await body({ directory, root, project, holder, program });
  } finally {
    for (const child of children) {
      child.kill();
    }
    holder.releaseAll();
    rmSync(root, { recursive: true, force: true });
  }
}

/** Whether [param printed] holds the line a program's wait for a slot says, which it prints after two seconds. */
function waitSaid(printed: string): boolean {
  return /^said Waiting/m.test(printed);
}

async function lateAfter(ms: number): Promise<'late'> {
  await delay(ms);
  return 'late';
}

/** What the program of [param machine] with [param body] printed once it ended, or null if it never did. */
async function ranToTheEnd(machine: FullMachine, body: string): Promise<string | null> {
  const printed = sayingOf(machine.program(body));
  const ended = await Promise.race([printed.exited, lateAfter(40_000)]);
  return ended === 'late' ? null : printed.text();
}

/** An import on a machine whose every slot is held answers at once, writes no lock and waits for none. */
export async function testAnImportTakesNoSlotOnAFullMachine(): Promise<void> {
  await onAFullMachine(async (machine) => {
    const before = slotEntries(machine.directory);
    const out = await ranToTheEnd(
      machine,
      "const imported = await headless.runImport(engine, project);\nconsole.log('imported ' + String(imported.ok));",
    );
    assert.ok(out !== null, 'the import never ended: it waited for a slot');
    assert.match(out, /^imported true$/m, out);
    assert.deepEqual(slotEntries(machine.directory), before, 'no slot lock and no waiting mark was written');
    assert.deepEqual(projectLocksIn(machine.directory), [], "the project's lock was given back");
  });
}

/**
 * A call that imports first starts its import at once on a full machine. Its own engine afterwards
 * waits for a slot as on main. The server's import callers hand in no engine of their own.
 */
export async function testACallThatImportsFirstStartsItsImportAtOnce(): Promise<void> {
  await onAFullMachine(async (machine) => {
    const printed = sayingOf(
      machine.program(
        [
          'const imported = await headless.runImport(engine, project);',
          "console.log('imported ' + String(imported.ok));",
          "const ran = await run.runEngine(engine, ['--headless', '--path', project], { project });",
          "console.log('engine ' + String(ran.exitCode));",
        ].join('\n'),
      ),
    );
    assert.ok(await untilTrue(() => /^imported true$/m.test(printed.text()), 40_000), printed.text());
    assert.ok(
      await untilTrue(() => waitSaid(printed.text()), 20_000),
      `its engine says it waits: ${printed.text()}`,
    );
    assert.doesNotMatch(printed.text(), /^engine /m, 'its own engine waits for a slot');
    machine.holder.releaseAll();
    assert.ok(await untilTrue(() => /^engine 0$/m.test(printed.text()), 40_000), printed.text());
  });
}

/** The class cache rebuild an import or an operation runs first takes no slot. */
export async function testAClassCacheRebuildTakesNoSlot(): Promise<void> {
  await onAFullMachine(async (machine) => {
    const before = slotEntries(machine.directory);
    const out = await ranToTheEnd(
      machine,
      [
        "const outcome = await headless.runOperation({ godotPath: engine, script: 'operations.gd', debug: false }, 'refresh_class_cache', {}, project);",
        "console.log('rebuilt ' + String(outcome.ok));",
      ].join('\n'),
    );
    assert.ok(out !== null, 'the rebuild never ended: it waited for a slot');
    assert.match(out, /^rebuilt true$/m, out);
    assert.deepEqual(slotEntries(machine.directory), before);
    assert.deepEqual(projectLocksIn(machine.directory), []);
  });
}

/** gdharness setup, runtime, upgrade and uninstall run their engines on a full machine with no slot. */
export async function testSetupTakesNoSlotOnAFullMachine(): Promise<void> {
  await onAFullMachine(async (machine) => {
    const before = slotEntries(machine.directory);
    const out = await ranToTheEnd(
      machine,
      [
        'await slots.withoutASlot(async () => {',
        "  const first = await headless.runOperation({ godotPath: engine, script: 'operations.gd', debug: false }, 'enable_plugin', { pluginName: 'x' }, project);",
        "  const second = await run.runEngine(engine, ['--headless', '--path', project], { project });",
        "  console.log('steps ' + String(first.ok) + ' ' + String(second.exitCode));",
        '});',
      ].join('\n'),
    );
    assert.ok(out !== null, 'the steps never ended: they waited for a slot');
    assert.match(out, /^steps true 0$/m, out);
    assert.deepEqual(slotEntries(machine.directory), before);
    assert.deepEqual(projectLocksIn(machine.directory), []);
  });
}

export async function testATestRunsEnginesAndScriptDiagnosticsStillTakeSlots(): Promise<void> {
  const bodies = [
    "await run.runEngine(engine, ['--headless', '--path', project], { project });",
    "await headless.runOperation({ godotPath: engine, script: 'operations.gd', debug: false }, 'script_diagnostics', {}, project);",
  ];
  for (const body of bodies) {
    await onAFullMachine(async (machine) => {
      const printed = sayingOf(machine.program(`${body}\nconsole.log('done');`));
      assert.ok(
        await untilTrue(() => waitSaid(printed.text()), 30_000),
        `no wait said for ${body}: ${printed.text()}`,
      );
      assert.doesNotMatch(printed.text(), /done/, 'it waits for the held slot');
    });
  }
}

/** An import inside another engine's slot runs on the slot lent to that one engine, as on any engine. */
export async function testAnImportInsideAHeldSlotRunsOnIt(): Promise<void> {
  await onAFullMachine(async (machine) => {
    const lent = join(machine.root, 'lent.lock');
    const lentLock = tryOsLock(lent);
    assert.ok(lentLock, 'the slot to lend is taken');
    try {
      const printed = sayingOf(
        machine.program(
          [
            "const idle = ['-e', 'setTimeout(() => undefined, 4000)'];",
            'const both = await Promise.all([',
            '  run.runEngine(process.execPath, idle, { project, slotless: true }),',
            '  run.runEngine(process.execPath, idle, { project, slotless: true }),',
            ']);',
            "console.log('ended ' + both.map((ran) => String(ran.exitCode)).join(' '));",
          ].join('\n'),
          { GODOT_ENGINE_HELD: lent },
        ),
      );
      assert.ok(
        await untilTrue(() => waitSaid(printed.text()), 20_000),
        `the slot lent to one engine is lent to a second at once: ${printed.text()}`,
      );
      assert.doesNotMatch(printed.text(), /ended/, 'the second waits while the first runs on the lent slot');
    } finally {
      lentLock.release();
    }
  });
}

/** One engine the memory engine logged, from its start to its end, or Infinity while it runs. */
interface EngineSpan {
  readonly kind: string;
  readonly held: string;
  readonly start: number;
  readonly end: number;
}

/** The engines the memory engine logged to [param log] (GDH_ENGINE_LOG), in the order they started. */
function engineSpans(log: string): EngineSpan[] {
  if (!existsSync(log)) {
    return [];
  }
  const begun = new Map<string, { kind: string; held: string; start: number }>();
  const spans: EngineSpan[] = [];
  for (const line of readFileSync(log, 'utf8').split('\n')) {
    const [what, pid, at, kind, ...held] = line.trim().split(' ');
    if (what === 'start' && pid !== undefined && kind !== undefined) {
      begun.set(pid, { kind, held: held.join(' '), start: Number(at) });
    } else if (what === 'end' && pid !== undefined) {
      const began = begun.get(pid);
      if (began !== undefined) {
        spans.push({ ...began, end: Number(at) });
        begun.delete(pid);
      }
    }
  }
  spans.push(...[...begun.values()].map((began) => ({ ...began, end: Number.POSITIVE_INFINITY })));
  return spans.toSorted((one, other) => one.start - other.start);
}

/** The most of [param spans] running at one time. An end at the time of a start comes first. */
function mostAtOnce(spans: readonly EngineSpan[]): number {
  const marks = spans
    .flatMap((span) => [
      { at: span.start, step: 1 },
      { at: span.end, step: -1 },
    ])
    .toSorted((one, other) => one.at - other.at || one.step - other.step);
  let now = 0;
  let most = 0;
  for (const mark of marks) {
    now += mark.step;
    most = Math.max(most, now);
  }
  return most;
}

/**
 * What [param directory] holds outside its projects folder and the slotless pool: the slot locks and
 * the waiting marks.
 */
function slotEntries(directory: string): string[] {
  return (folderListing(directory) ?? []).filter(
    (entry) => !entry.startsWith(PROJECTS_FOLDER) && !entry.startsWith(SLOTLESS_FOLDER),
  );
}

/** The project locks of [param directory] still held by some process. A lock file stays once it is free. */
function projectLocksIn(directory: string): string[] {
  const folder = join(directory, PROJECTS_FOLDER);
  return existsSync(folder)
    ? readdirSync(folder).filter((name) => name.endsWith('.held') && lockIsHeld(join(folder, name)))
    : [];
}

/** Servers on the memory engine whose machine has one slot, held by this process. */
interface FullServers {
  readonly directory: string;
  readonly log: string;
  readonly projects: readonly string[];
  readonly holder: EngineSlots;
  readonly servers: readonly ServerProcess[];
  readonly call: (server: ServerProcess, name: string, args: Record<string, unknown>) => Promise<unknown>;
}

/**
 * [param count] servers on the memory engine, which stays up [param stayMs] and logs each engine,
 * and two memory projects, on a slot folder whose one slot this process holds. [param extra] goes
 * into each server's environment.
 */
async function withServersOnAFullMachine(
  count: number,
  stayMs: number,
  body: (machine: FullServers) => Promise<void>,
  extra: Record<string, string> = {},
): Promise<void> {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-full-servers-'));
  const directory = join(root, 'slots');
  // Two projects' imports run at once whatever the runner's processors make the pool.
  mkdirSync(join(directory, SLOTLESS_FOLDER), { recursive: true });
  writeFileSync(join(directory, SLOTLESS_FOLDER, 'count'), '2');
  const log = join(root, 'engines.log');
  const projects = [memoryProject(), memoryProject()];
  const holder = new EngineSlots(directory, 1);
  const cleared = Object.fromEntries(SLOT_VARIABLES.map((name) => [name, '']));
  const servers: ServerProcess[] = [];
  try {
    assert.equal(holder.takeFree(), join(directory, '0.held'), 'the one slot is held');
    for (let made = 0; made < count; made += 1) {
      const server = new ServerProcess({
        env: {
          ...cleared,
          GODOT_PATH: memoryEngine(),
          [SLOTS_VARIABLE]: directory,
          [SLOT_COUNT_VARIABLE]: '1',
          GDH_STAY_MS: String(stayMs),
          GDH_ENGINE_LOG: log,
          ...extra,
        },
      });
      servers.push(server);
      await server.initialize('regression-test');
    }
    await body({
      directory,
      log,
      projects,
      holder,
      servers,
      call: async (server, name, args) => {
        const response = await server.request('tools/call', { name, arguments: args }, 120_000);
        const blocks = asArray(get(response, 'result', 'content')).map((block) => String(get(block, 'text')));
        const json = blocks.find((block) => block.trimStart().startsWith('{'));
        return json === undefined ? blocks.join('\n') : (JSON.parse(json) as unknown);
      },
    });
  } finally {
    for (const server of servers) {
      await server.stop();
    }
    holder.releaseAll();
    sweep(...projects, root);
  }
}

/** What the memory engine's get_import_status answers with GDH_IMPORT_STATUS: behind.png behind its import. */
const BEHIND_STATUS = JSON.stringify({ resources: [{ path: 'res://behind.png', status: 'changed' }] });

/** A one-pixel PNG, an importable file with no .import beside it. */
const TINY_PNG_HEX =
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c63000100000500010d0a2db40000000049454e44ae426082';

/** project_import reimport answers on a machine whose every slot is held, and writes no slot lock. */
export async function testProjectImportReimportAnswersWithoutASlotWait(): Promise<void> {
  await withServersOnAFullMachine(
    1,
    0,
    async (machine) => {
      const [server] = machine.servers;
      const [project] = machine.projects;
      assert.ok(server !== undefined && project !== undefined);
      writeFileSync(join(project, 'behind.png'), Buffer.from(TINY_PNG_HEX, 'hex'));
      const before = slotEntries(machine.directory);
      const answered = await Promise.race([
        machine.call(server, 'project_import', { projectPath: project, op: 'reimport' }),
        lateAfter(60_000),
      ]);
      assert.notEqual(
        answered,
        'late',
        `reimport waited for a slot: ${JSON.stringify(engineSpans(machine.log))}`,
      );
      const spans = engineSpans(machine.log);
      assert.ok(
        spans.some((span) => span.kind === 'import') &&
          spans.some((span) => span.kind === 'op:get_import_status'),
        `the status reads and the import ran: ${JSON.stringify(spans)} ${JSON.stringify(answered)}`,
      );
      assert.deepEqual(
        spans.filter((span) => span.held !== '-'),
        [],
        'no engine of the reimport ran on a slot',
      );
      assert.deepEqual(
        slotEntries(machine.directory),
        before,
        'no slot lock and no waiting mark was written',
      );
      assert.deepEqual(projectLocksIn(machine.directory), [], "the project's lock was given back");
    },
    { GDH_IMPORT_STATUS: BEHIND_STATUS },
  );
}

export async function testProjectTestsImportFirstStartsAtOnceAndItsEngineTakesASlot(): Promise<void> {
  await withServersOnAFullMachine(
    1,
    500,
    async (machine) => {
      const [server] = machine.servers;
      const [project] = machine.projects;
      assert.ok(server !== undefined && project !== undefined);
      writeFileSync(join(project, 'behind.png'), Buffer.from(TINY_PNG_HEX, 'hex'));
      let answer: unknown = 'unanswered';
      const asked = machine
        .call(server, 'project_test', { projectPath: project, path: 'res://tests', timeoutMs: 60_000 })
        .then((said) => {
          answer = said;
        });
      assert.ok(
        await untilTrue(() => engineSpans(machine.log).some((span) => span.kind === 'import'), 60_000),
        `the import starts at once: ${JSON.stringify(engineSpans(machine.log))}`,
      );
      // Past the import the test engine asks for a slot, which is held.
      await delay(1500);
      const beforeTheSlot = engineSpans(machine.log);
      assert.ok(
        beforeTheSlot.some((span) => span.kind === 'import' && span.held === '-'),
        `the import ran before the slot came free, on none: ${JSON.stringify(beforeTheSlot)}`,
      );
      assert.deepEqual(
        beforeTheSlot.filter((span) => span.held !== '-'),
        [],
        'nothing ran on a slot while the slot was held',
      );
      assert.equal(answer, 'unanswered', 'the run waits for its slot');
      machine.holder.releaseAll();
      await asked;
      const run = engineSpans(machine.log).filter((span) => span.kind === 'run');
      assert.ok(run.length > 0, JSON.stringify(answer));
      assert.ok(
        run.every((span) => span.held !== '-'),
        `the test engine ran on a slot: ${JSON.stringify(run)}`,
      );
    },
    { GDH_IMPORT_STATUS: BEHIND_STATUS },
  );
}

/**
 * Slotless engines of one project run one at a time across servers. Those of two projects run at
 * once.
 */
export async function testSlotlessEnginesOfOneProjectRunOneAtATime(): Promise<void> {
  await withServersOnAFullMachine(2, 2500, async (machine) => {
    const [first, second] = machine.servers;
    const [project, other] = machine.projects;
    assert.ok(first !== undefined && second !== undefined && project !== undefined && other !== undefined);
    const uids = { op: 'refresh_uids' };
    await Promise.all(
      [first, first, first, first, second, second, second, second].map(
        async (server) => await machine.call(server, 'project_import', { projectPath: project, ...uids }),
      ),
    );
    const one = engineSpans(machine.log);
    assert.equal(one.filter((span) => span.kind === 'import').length, 8, JSON.stringify(one));
    assert.equal(
      mostAtOnce(one),
      1,
      `never more than one engine of the project at once: ${JSON.stringify(one)}`,
    );
    rmSync(machine.log, { force: true });
    await Promise.all([
      machine.call(first, 'project_import', { projectPath: project, ...uids }),
      machine.call(second, 'project_import', { projectPath: other, ...uids }),
    ]);
    const two = engineSpans(machine.log);
    assert.equal(two.length, 2, JSON.stringify(two));
    assert.equal(mostAtOnce(two), 2, `two projects' imports ran together: ${JSON.stringify(two)}`);
    assert.deepEqual(projectLocksIn(machine.directory), [], 'every project lock was given back');
  });
}

/**
 * A project_import call behind another engine of its project is told who holds the project and how
 * long it waited, as a slot wait is. A call that did not wait is told neither.
 */
export async function testAWaitForTheProjectsLockIsToldAsASlotWait(): Promise<void> {
  // The engine stays long enough that the second call, asked once the first has started on a busy
  // machine, still has more than the second a wait must last to be counted.
  await withServersOnAFullMachine(2, 9000, async (machine) => {
    const [first, second] = machine.servers;
    const [project] = machine.projects;
    assert.ok(first !== undefined && second !== undefined && project !== undefined);
    const uids = { projectPath: project, op: 'refresh_uids' };
    const asked = async (token: string): Promise<{ answered: JsonRpcMessage; told: string[] }> => {
      const answered = await second.request(
        'tools/call',
        { name: 'project_import', arguments: uids, _meta: { progressToken: token } },
        120_000,
      );
      const told = second.notifications
        .filter(
          (message) =>
            message.method === 'notifications/progress' && get(message, 'params', 'progressToken') === token,
        )
        .map((message) => text(get(message, 'params', 'message')))
        .filter((message) => message.startsWith('Waiting'));
      return { answered, told };
    };
    const firstImport = machine.call(first, 'project_import', uids);
    assert.ok(
      await untilTrue(() => engineSpans(machine.log).some((span) => span.kind === 'import'), 30_000),
      'the first import started',
    );
    const behind = await asked('behind');
    await firstImport;
    assert.ok(
      behind.told.length > 0 &&
        behind.told.every((message) => message.includes(`another engine of the project ${project}`)),
      `the call behind is told which project it waits for: ${JSON.stringify(behind.told)}`,
    );
    const waits = (contentOf(behind.answered) ?? []).map(slotWaitOf).filter((block) => block !== null);
    assert.equal(waits.length, 1, JSON.stringify(behind.answered));
    assert.ok(asNumber(get(waits[0], 'waitedMs')) >= 1000, JSON.stringify(waits));
    assert.match(
      text(get(waits[0], 'note')),
      /^This call waited \d+ s for another engine of the project .+ in all\.$/u,
      JSON.stringify(waits),
    );
    const alone = await asked('alone');
    assert.deepEqual(alone.told, [], 'a call that did not wait is told no wait');
    assert.deepEqual(
      (contentOf(alone.answered) ?? []).map(slotWaitOf).filter((block) => block !== null),
      [],
      `and its answer has no wait block: ${JSON.stringify(alone.answered)}`,
    );
    assert.deepEqual(projectLocksIn(machine.directory), [], 'every project lock was given back');
  });
}

/** A project lock file a dead process left behind, whatever it holds, is taken at once and given back. */
export async function testALeftProjectLockFileIsTakenAtOnce(): Promise<void> {
  await onAFullMachine(async (machine) => {
    const gone = spawnSyncHidden(process.execPath, ['-e', ''], { timeout: 30_000 });
    assert.ok(!alive(gone.pid), 'a pid whose process has gone');
    const lock = projectLockOf(machine.project, machine.directory);
    mkdirSync(dirname(lock), { recursive: true });
    writeFileSync(lock, JSON.stringify({ pid: gone.pid, started: Date.now() }));
    const printed = sayingOf(
      machine.program(
        [
          "console.log('pid ' + String(process.pid));",
          'const imported = await headless.runImport(engine, project);',
          "console.log('imported ' + String(imported.ok));",
        ].join('\n'),
        { GDH_STAY_MS: '3000' },
      ),
    );
    assert.ok(await untilTrue(() => /^imported true$/m.test(printed.text()), 40_000), printed.text());
    assert.ok(await untilTrue(() => !lockIsHeld(lock), 10_000), 'the lock is given back');
  });
}

export async function testTheClassesCommandSaysItWaitsForItsProjectsLock(): Promise<void> {
  await onAFullMachine(async (machine) => {
    machine.holder.releaseAll();
    const classesIn = async (): Promise<{ code: number | null; said: string }> => {
      const command = spawnHidden(process.execPath, ['build/cli.js', 'classes', machine.project], {
        env: {
          ...process.env,
          GODOT_PATH: memoryEngine(),
          [SLOTS_VARIABLE]: machine.directory,
          [SLOT_COUNT_VARIABLE]: '1',
          GDH_STAY_MS: '0',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const printed = sayingOf(command);
      const code = await Promise.race([printed.exited, lateAfter(ENGINE_CALL_TIMEOUT_MS)]);
      if (code === 'late') {
        command.kill();
        await printed.exited;
      }
      return { code: code === 'late' ? null : code, said: printed.text() };
    };
    const alone = await classesIn();
    assert.equal(alone.code, 0, alone.said);
    assert.doesNotMatch(alone.said, /Waiting/, 'a command that did not wait says no wait');
    const lock = projectLockOf(machine.project, machine.directory);
    const holding = machine.program('await headless.runImport(engine, project);', { GDH_STAY_MS: '12000' });
    const holder = sayingOf(holding);
    assert.ok(
      await untilTrue(() => lockIsHeld(lock), 30_000),
      `the stand-in engine holds the project's lock: ${holder.text()}`,
    );
    const waiting = await classesIn();
    assert.equal(waiting.code, 0, waiting.said);
    const told = waiting.said
      .split('\n')
      .filter((line) => line.startsWith('gdharness: Waiting'))
      .map((line) => line.replace(/Waiting \d+ s so far/, 'Waiting N s so far'));
    assert.deepEqual(
      told,
      [
        `gdharness: Waiting N s so far for an engine: another engine of the project ${machine.project} is running, and this one starts when it ends.`,
      ],
      waiting.said,
    );
    await holder.exited;
  });
}

/**
 * A wait for a project's lock says a line, and another while the lock is still held, on a command's
 * own output and in a call's progress alike.
 */
export async function testAProjectWaitSaysALineAndAnotherOnACommandsOutputAndInACallsProgress(): Promise<void> {
  await onAFullMachine(async (machine) => {
    machine.holder.releaseAll();
    const lock = projectLockOf(machine.project, machine.directory);
    mkdirSync(dirname(lock), { recursive: true });
    const held = tryOsLock(lock);
    assert.ok(held !== null, 'the test holds the project lock');
    const callModule = JSON.stringify(pathToFileURL(resolve('src', 'call-signal.ts')).href);
    const printed = sayingOf(
      machine.program(
        [
          `const call = await import(${callModule});`,
          "slots.sayWaitsTo((line) => { console.log('said ' + line); });",
          "const told = (_, message) => { console.log('told ' + message); };",
          'await Promise.all([',
          "  slots.inASlot(async () => { console.log('ran said'); }, project, true),",
          "  call.withCallSignal(undefined, async () => await slots.inASlot(async () => { console.log('ran told'); }, project, true), told),",
          ']);',
        ].join('\n'),
      ),
    );
    const lines = (kind: string): string[] =>
      printed
        .text()
        .split('\n')
        .filter((line) => line.startsWith(`${kind} Waiting`));
    assert.ok(
      await untilTrue(() => lines('said').length > 0 && lines('told').length > 0, 30_000),
      `both waits said a first line: ${printed.text()}`,
    );
    try {
      assert.ok(
        await untilTrue(() => lines('said').length > 1 && lines('told').length > 1, 40_000),
        `both waits said a second line: ${printed.text()}`,
      );
      held.release();
      assert.ok(
        await untilTrue(
          () => /^ran said$/m.test(printed.text()) && /^ran told$/m.test(printed.text()),
          30_000,
        ),
        `both ran once the lock was free: ${printed.text()}`,
      );
    } finally {
      held.release();
    }
  });
}

/**
 * Inside inOneSlot every engine step runs on the one slot, which stays held between the steps and
 * is given back at the end, and withTheSlotFree gives it back for the length of its wait.
 */
export async function testInOneSlotHoldsOneSlotAndAWaitGivesItBack(): Promise<void> {
  await onAFullMachine(async (machine) => {
    machine.holder.releaseAll();
    const out = await ranToTheEnd(
      machine,
      [
        `const { tryOsLock } = await import(${JSON.stringify(OS_LOCK_URL)});`,
        'const slot = directory + "/0.held";',
        'const held = () => { const taken = tryOsLock(slot); taken?.release(); return taken === null; };',
        'const locks = [];',
        'await slots.inOneSlot(async () => {',
        '  await slots.inASlot(async (lock) => { locks.push(lock); });',
        "  console.log('between ' + held());",
        '  await slots.inASlot(async (lock) => { locks.push(lock); });',
        '  await slots.withTheSlotFree(async () => {',
        "    console.log('waiting ' + held());",
        '  });',
        "  console.log('after ' + held());",
        '  await slots.inASlot(async (lock) => { locks.push(lock); });',
        '});',
        "console.log('end ' + held() + ' ' + new Set(locks.map((lock) => String(lock).replaceAll('\\\\', '/'))).size);",
      ].join('\n'),
    );
    assert.ok(out !== null, 'the program never ended');
    assert.deepEqual(
      out.split('\n').filter((line) => /^(between|waiting|after|end) /.test(line)),
      ['between true', 'waiting false', 'after false', 'end false 1'],
      out,
    );
  });
}

/** What a folder holds, names only and all the way down, or null where it is not there. */
function folderListing(directory: string | undefined): string[] | null {
  if (directory === undefined || !existsSync(directory)) {
    return null;
  }
  return readdirSync(directory, { recursive: true, encoding: 'utf8' }).toSorted();
}

let operationStandInBuilt: string | null = null;

/**
 * A stand-in engine for check_scripts, check_warnings and create_script, logging each start and end
 * to GDH_STAND_IN_LOG. A script path holding "broken" fails to compile. GDH_STAND_IN_PAUSE_MS and
 * GDH_STAND_IN_CRASH hold or end an engine.
 */
function operationStandIn(): string {
  if (operationStandInBuilt !== null) {
    return operationStandInBuilt;
  }
  const directory = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-operation-stand-in-'));
  const source = join(directory, 'stand-in.ts');
  const program = join(directory, process.platform === 'win32' ? 'godot-stand-in.exe' : 'godot-stand-in');
  writeFileSync(
    source,
    [
      "import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';",
      'const args = process.argv.slice(2);',
      "if (args.includes('--version')) {",
      "  process.stdout.write('4.7.2.stable.custom_build\\n');",
      '  process.exit(0);',
      '}',
      "const at = args.findIndex((arg) => arg.startsWith('@file:'));",
      'const operation = args[at - 1] ?? "";',
      "const params = JSON.parse(readFileSync(args[at]!.slice('@file:'.length), 'utf8'));",
      'const paths: string[] = params.paths ?? [];',
      'const log = (event: string): void => {',
      "  appendFileSync(process.env.GDH_STAND_IN_LOG!, JSON.stringify({ event, operation, paths, at: Date.now(), held: process.env.GODOT_ENGINE_HELD }) + '\\n');",
      '};',
      "log('start');",
      'const pause = process.env["GDH_STAND_IN_PAUSE_MS_" + operation] ?? process.env.GDH_STAND_IN_PAUSE_MS ?? 0;',
      'await new Promise((done) => setTimeout(done, Number(pause)));',
      'if (process.env.GDH_STAND_IN_CRASH === operation) {',
      "  log('end');",
      '  process.exit(1);',
      '}',
      "const broken = paths.findIndex((path) => path.includes('broken'));",
      "if (operation === 'create_script') {",
      "  const made = String(params.scriptPath ?? params.script_path).replace('res://', '');",
      "  writeFileSync(process.env.GDH_STAND_IN_PROJECT + '/' + made, 'class_name ' + (params.className ?? params.class_name) + '\\nextends Node\\n');",
      '}',
      'const answer =',
      "  operation === 'create_script'",
      '    ? { full_path: params.scriptPath ?? params.script_path, class_name: params.className ?? params.class_name, parses: true }',
      "    : operation === 'check_scripts'",
      '    ? {',
      '        checked: broken < 0 ? paths : paths.slice(0, broken + 1),',
      '        failed: broken < 0 ? [] : [paths[broken]],',
      '        scripts: broken < 0 ? [] : [{ path: paths[broken], errors: [{ message: "Parse Error: stand-in", line: 1 }] }],',
      '      }',
      '    : { scripts: [] };',
      'writeFileSync(args[at + 1]!, JSON.stringify(answer));',
      "log('end');",
      '',
    ].join('\n'),
  );
  const built = spawnSyncHidden(process.execPath, ['build', '--compile', source, '--outfile', program], {
    encoding: 'utf8',
  });
  assert.equal(built.status, 0, `the operation stand-in is compiled: ${built.stdout}${built.stderr}`);
  process.once('exit', () => {
    try {
      rmSync(directory, { recursive: true, force: true });
    } catch {
      // A stand-in still running holds its file, so the folder is left for the temp sweep.
    }
  });
  operationStandInBuilt = program;
  return program;
}

interface StandInEntry {
  readonly event: string;
  readonly operation: string;
  readonly at: number;
  readonly held?: string;
}

/** The starts and ends the stand-in engine logged to [param logFile], in order. */
function standInEntries(logFile: string): StandInEntry[] {
  return readFileSync(logFile, 'utf8')
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => {
      const entry: unknown = JSON.parse(line);
      assert.ok(isRecord(entry), `a log line of the stand-in engine: ${line}`);
      const held = entry['held'];
      return {
        event: String(entry['event']),
        operation: String(entry['operation']),
        at: Number(entry['at']),
        ...(typeof held === 'string' ? { held } : {}),
      };
    });
}

/** What a script_diagnostics call over three scripts, the second of which does not compile, did to the slots. */
interface DiagnosticsBesideACompetitor {
  readonly answer: string | null;
  readonly entries: StandInEntry[];
  /** When a competitor queued behind the call, taking a slot of its own, got it. */
  readonly competitorTookAt: number | null;
  readonly slotsAfter: string[];
}

/**
 * Runs that call on one engine slot with a stand-in engine, a competitor for the slot started while
 * the call runs, and optionally the slot held by another taker first. The competitor takes the slot
 * at the first moment the call lets it go.
 */
async function diagnosticsBesideACompetitor(options: {
  readonly foreignHolder: boolean;
  readonly pauseMs: number;
  readonly crash?: string;
  readonly cancelAfterTheFirstEngine?: boolean;
}): Promise<DiagnosticsBesideACompetitor> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-diagnose-slot-'));
  const slots = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-diagnose-slots-'));
  const logFile = join(project, 'stand-in.log');
  try {
    writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
    for (const name of ['a', 'broken', 'c']) {
      writeFileSync(join(project, `${name}.gd`), 'extends Node\n');
    }
    writeFileSync(logFile, '');
    const entries = (): StandInEntry[] => standInEntries(logFile);
    const taker = new EngineSlots(slots, 1);
    const foreign = options.foreignHolder ? await taker.take() : null;
    const server = new ServerProcess({
      env: {
        [SLOTS_VARIABLE]: slots,
        [SLOT_COUNT_VARIABLE]: '1',
        GODOT_PATH: operationStandIn(),
        GDH_STAND_IN_LOG: logFile,
        GDH_STAND_IN_PAUSE_MS: String(options.pauseMs),
        GDH_STAND_IN_CRASH: options.crash ?? '',
        GDHARNESS_BRIDGE_PORT: String(await reservePort()),
        GDHARNESS_LSP_PORT: String(await reservePort()),
      },
    });
    let competitorTookAt: number | null = null;
    try {
      await server.initialize('regression-test');
      const id = server.nextRequestId;
      const call = server
        .request(
          'tools/call',
          {
            name: 'script_diagnostics',
            arguments: { projectPath: project, scriptPath: ['a.gd', 'broken.gd', 'c.gd'] },
          },
          options.cancelAfterTheFirstEngine === true ? 60_000 : 120_000,
        )
        .catch(() => null);
      if (foreign === null) {
        assert.ok(await cameTrue(() => entries().length > 0, 30_000), 'the call starts an engine');
      } else {
        await delay(2500);
      }
      const competitor = (async (): Promise<void> => {
        competitorTookAt = Date.now();
        const lock = await taker.take();
        competitorTookAt = Date.now();
        taker.release(lock);
      })();
      await delay(700);
      if (foreign !== null) {
        taker.release(foreign);
      }
      if (options.cancelAfterTheFirstEngine === true) {
        assert.ok(await cameTrue(() => entries().some((entry) => entry.event === 'start'), 30_000));
        server.notify('notifications/cancelled', { requestId: id, reason: 'the caller stopped waiting' });
      }
      // A cancelled call is never answered, so only the slot it frees is waited for.
      const said = options.cancelAfterTheFirstEngine === true ? null : await call;
      await Promise.race([competitor, delay(60_000)]);
      const answer = said === null ? null : (textOf(said)?.replaceAll(/port \d+/g, 'port N') ?? null);
      const free = taker.takeFree();
      if (free !== null) {
        taker.release(free);
      }
      return { answer, entries: entries(), competitorTookAt, slotsAfter: free === null ? ['0.held'] : [] };
    } finally {
      taker.releaseAll();
      await server.stop();
    }
  } finally {
    sweep(project);
    sweep(slots);
  }
}

/** The engines a call started, as "operation" in order. */
function enginesStarted(ran: DiagnosticsBesideACompetitor): string[] {
  return ran.entries.filter((entry) => entry.event === 'start').map((entry) => entry.operation);
}

/**
 * script_diagnostics with no language server starts check_scripts, check_warnings and one more
 * engine for a script that fails to compile, and takes one slot for all three: another taker queued
 * behind it gets the slot only after the last engine ended, and the slot is free at the end.
 */
export async function testScriptDiagnosticsTakesOneSlotForAllItsEngines(): Promise<void> {
  const ran = await diagnosticsBesideACompetitor({ foreignHolder: false, pauseMs: 500 });
  assert.deepEqual(
    enginesStarted(ran),
    ['check_scripts', 'check_scripts', 'check_warnings'],
    ran.answer ?? '',
  );
  const lastEnd = Math.max(...ran.entries.filter((entry) => entry.event === 'end').map((entry) => entry.at));
  assert.notEqual(ran.competitorTookAt, null, 'the slot is given back once the call is done');
  assert.ok(
    (ran.competitorTookAt ?? 0) >= lastEnd,
    'a taker queued behind the call waits for all three engines: ' +
      String(lastEnd - (ran.competitorTookAt ?? 0)),
  );
  assert.deepEqual(ran.slotsAfter, [], 'and nothing is held at the end');
}

/**
 * With every slot taken the call waits in line once, for all its engines, and answers as it does
 * on a free machine.
 */
export async function testScriptDiagnosticsWaitsOnceOnABusyMachine(): Promise<void> {
  const free = await diagnosticsBesideACompetitor({ foreignHolder: false, pauseMs: 0 });
  const busy = await diagnosticsBesideACompetitor({ foreignHolder: true, pauseMs: 300 });
  assert.deepEqual(enginesStarted(busy), ['check_scripts', 'check_scripts', 'check_warnings']);
  assert.notEqual(busy.answer, null);
  assert.equal(busy.answer, free.answer, 'the answer is the one a free machine gives');
  assert.match(busy.answer ?? '', /Parse Error: stand-in/);
}

/**
 * A call that ends midway gives its slot back, whether an engine fails to answer or the caller
 * cancels it.
 */
export async function testScriptDiagnosticsGivesItsSlotBackWhenItEndsMidway(): Promise<void> {
  const crashed = await diagnosticsBesideACompetitor({
    foreignHolder: false,
    pauseMs: 300,
    crash: 'check_warnings',
  });
  assert.deepEqual(enginesStarted(crashed), ['check_scripts', 'check_scripts', 'check_warnings']);
  assert.notEqual(crashed.competitorTookAt, null, 'the slot is free after an engine that gave no answer');
  assert.deepEqual(crashed.slotsAfter, []);
  const cancelled = await diagnosticsBesideACompetitor({
    foreignHolder: false,
    pauseMs: 4000,
    cancelAfterTheFirstEngine: true,
  });
  assert.notEqual(cancelled.competitorTookAt, null, 'the slot is free after a cancelled call');
  assert.ok(enginesStarted(cancelled).length < 3, 'and the cancelled call started no more engines');
  assert.deepEqual(cancelled.slotsAfter, []);
}

/**
 * A call made inside a slot an engine above the server holds takes none of its own: its engines
 * run on that slot, which is left with its holder.
 */
export async function testScriptDiagnosticsInsideAHeldSlotTakesNone(): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-diagnose-held-'));
  const slots = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-diagnose-held-slots-'));
  const logFile = join(project, 'stand-in.log');
  try {
    writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
    for (const name of ['a', 'broken', 'c']) {
      writeFileSync(join(project, `${name}.gd`), 'extends Node\n');
    }
    writeFileSync(logFile, '');
    const lent = join(slots, '0.held');
    const lentLock = tryOsLock(lent);
    assert.ok(lentLock, 'the slot to lend is taken');
    const server = new ServerProcess({
      env: {
        [SLOTS_VARIABLE]: slots,
        [SLOT_COUNT_VARIABLE]: '1',
        GODOT_ENGINE_HELD: lent,
        GODOT_PATH: operationStandIn(),
        GDH_STAND_IN_LOG: logFile,
        GDHARNESS_BRIDGE_PORT: String(await reservePort()),
        GDHARNESS_LSP_PORT: String(await reservePort()),
      },
    });
    try {
      await server.initialize('regression-test');
      const said = textOf(
        await server.request(
          'tools/call',
          {
            name: 'script_diagnostics',
            arguments: { projectPath: project, scriptPath: ['a.gd', 'broken.gd', 'c.gd'] },
          },
          120_000,
        ),
      );
      assert.match(said ?? '', /Parse Error: stand-in/);
      const started = standInEntries(logFile).filter((entry) => entry.event === 'start');
      assert.deepEqual(
        started.map((entry) => entry.held),
        [lent, lent, lent],
        'every engine runs on the slot it was lent',
      );
      assert.deepEqual(leftInSlots(slots), ['0.held'], 'and no slot of its own is taken');
      assert.ok(isHeld(lent), 'the lent slot stays with its holder');
    } finally {
      await server.stop();
      lentLock.release();
    }
  } finally {
    sweep(project);
    sweep(slots);
  }
}

/** The answers of two script_diagnostics calls that meet at one class rebuild, and what the engines did. */
interface TwoCallsAtOneRebuild {
  readonly first: string | null;
  readonly second: string | null;
  readonly entries: StandInEntry[];
  /** When the slot another process held from the first engine on was given back, if one was. */
  readonly foreignGivenBackAt: number | null;
}

/**
 * Three scripts, then a second call once the first's engine started, after a class_name script was
 * written. The second starts the class rebuild, which takes no slot, and the first joins it.
 */
async function twoDiagnosticsAtOneRebuild(slotCount: 1 | 2): Promise<TwoCallsAtOneRebuild> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-diagnose-rebuild-'));
  const slots = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-diagnose-rebuild-slots-'));
  const logFile = join(project, 'stand-in.log');
  try {
    writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
    for (const name of ['a', 'broken', 'c']) {
      writeFileSync(join(project, `${name}.gd`), 'extends Node\n');
    }
    writeFileSync(logFile, '');
    const taker = new EngineSlots(slots, slotCount);
    const server = new ServerProcess({
      env: {
        [SLOTS_VARIABLE]: slots,
        [SLOT_COUNT_VARIABLE]: String(slotCount),
        GODOT_PATH: operationStandIn(),
        GDH_STAND_IN_LOG: logFile,
        GDH_STAND_IN_PAUSE_MS: '1500',
        GDHARNESS_BRIDGE_PORT: String(await reservePort()),
        GDHARNESS_LSP_PORT: String(await reservePort()),
      },
    });
    let foreignGivenBackAt: number | null = null;
    try {
      await server.initialize('regression-test');
      const diagnose = async (scriptPath: string | string[]): Promise<string | null> => {
        const said = await server
          .request(
            'tools/call',
            { name: 'script_diagnostics', arguments: { projectPath: project, scriptPath } },
            40_000,
          )
          .catch(() => null);
        return said === null ? null : (textOf(said) ?? null);
      };
      const first = diagnose(['a.gd', 'broken.gd', 'c.gd']);
      assert.ok(
        await cameTrue(() => standInEntries(logFile).some((entry) => entry.event === 'start'), 30_000),
        'the first call starts its engine',
      );
      const foreign = slotCount === 2 ? await taker.take() : null;
      const givenBack =
        foreign === null
          ? Promise.resolve()
          : delay(12_000).then(() => {
              foreignGivenBackAt = Date.now();
              taker.release(foreign);
            });
      writeFileSync(join(project, 'fresh.gd'), 'class_name Fresh\nextends Node\n');
      const second = diagnose('c.gd');
      const [firstSaid, secondSaid] = await Promise.all([first, second]);
      await givenBack;
      return { first: firstSaid, second: secondSaid, entries: standInEntries(logFile), foreignGivenBackAt };
    } finally {
      await server.stop();
    }
  } finally {
    sweep(project);
    sweep(slots);
  }
}

/**
 * Two calls on one slot, one joining the class rebuild the other started, both answer: the rebuild
 * takes no slot, so the joiner's hold on the only one does not stop it.
 */
export async function testDiagnosticsJoiningAClassRebuildOnOneSlotBothAnswer(): Promise<void> {
  const ran = await twoDiagnosticsAtOneRebuild(1);
  const engines = ran.entries.filter((entry) => entry.event === 'start').map((entry) => entry.operation);
  assert.ok(engines.includes('refresh_class_cache'), `the class cache is rebuilt: ${engines.join(', ')}`);
  assert.match(ran.first ?? '', /Parse Error: stand-in/, `the first call answers: ${engines.join(', ')}`);
  assert.match(ran.second ?? '', /"clean": true/, `the second call answers: ${engines.join(', ')}`);
}

/**
 * With two slots, one held by the joiner and one by another process, the rebuild the joiner waits
 * for starts at once, since it takes no slot.
 */
export async function testDiagnosticsJoiningAClassRebuildHoldNoIdleSlot(): Promise<void> {
  const ran = await twoDiagnosticsAtOneRebuild(2);
  const rebuild = ran.entries.find(
    (entry) => entry.event === 'start' && entry.operation === 'refresh_class_cache',
  );
  assert.ok(rebuild !== undefined, 'the class cache is rebuilt');
  assert.notEqual(ran.foreignGivenBackAt, null);
  assert.ok(
    rebuild.at < (ran.foreignGivenBackAt ?? 0),
    `the rebuild starts before the other process gives its slot back: ${(ran.foreignGivenBackAt ?? 0) - rebuild.at}`,
  );
  assert.match(ran.first ?? '', /Parse Error: stand-in/);
  assert.match(ran.second ?? '', /"clean": true/);
}

/**
 * script_diagnostics over several scripts through the server keeps one slot from its first engine
 * to its answer: a taker queued behind its first engine gets the slot only once it has answered.
 */
export async function testScriptDiagnosticsKeepsOneSlotForAllItsEngines(): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-diagnose-one-slot-'));
  const slots = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-diagnose-one-slot-slots-'));
  const logFile = join(project, 'stand-in.log');
  try {
    writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
    for (const name of ['a', 'broken', 'c']) {
      writeFileSync(join(project, `${name}.gd`), 'extends Node\n');
    }
    writeFileSync(logFile, '');
    const taker = new EngineSlots(slots, 1);
    const server = new ServerProcess({
      env: {
        [SLOTS_VARIABLE]: slots,
        [SLOT_COUNT_VARIABLE]: '1',
        GODOT_PATH: operationStandIn(),
        GDH_STAND_IN_LOG: logFile,
        GDH_STAND_IN_PAUSE_MS: '1000',
        GDHARNESS_BRIDGE_PORT: String(await reservePort()),
        GDHARNESS_LSP_PORT: String(await reservePort()),
      },
    });
    try {
      await server.initialize('regression-test');
      const answered = server.request(
        'tools/call',
        {
          name: 'script_diagnostics',
          arguments: { projectPath: project, scriptPath: ['a.gd', 'broken.gd', 'c.gd'] },
        },
        60_000,
      );
      assert.ok(
        await cameTrue(() => standInEntries(logFile).some((entry) => entry.event === 'start'), 30_000),
        'the call starts its first engine',
      );
      const got: { at?: number } = {};
      const taken = taker.take().then((lock) => {
        got.at = Date.now();
        taker.release(lock);
      });
      const said = textOf(await answered) ?? '';
      const answeredAt = Date.now();
      await Promise.race([taken, delay(30_000)]);
      const takenAt = got.at ?? Number.NaN;
      const starts = standInEntries(logFile)
        .filter((entry) => entry.event === 'start')
        .map((entry) => entry.at);
      assert.match(said, /Parse Error: stand-in/, said);
      assert.ok(starts.length > 1, `the call runs several engines: ${String(starts.length)}`);
      assert.ok(
        takenAt >= answeredAt - 1000 && takenAt > Math.max(...starts),
        `the slot stays with the call until it answers: taken ${String(takenAt - answeredAt)} ms from the answer`,
      );
    } finally {
      await server.stop();
    }
  } finally {
    sweep(project);
    sweep(slots);
  }
}

/**
 * script_edit create with the project's editor open holds no slot through its exchange with the
 * editor: another taker queued behind its engine gets the slot before the call answers.
 */
export async function testScriptCreateHoldsNoSlotWhileItAsksTheEditor(): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-create-slot-'));
  const slots = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-create-slot-slots-'));
  const logFile = join(project, 'stand-in.log');
  try {
    writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
    writeFileSync(logFile, '');
    const port = await reservePort();
    const server = new ServerProcess({
      env: {
        [SLOTS_VARIABLE]: slots,
        [SLOT_COUNT_VARIABLE]: '1',
        GODOT_PATH: operationStandIn(),
        GDH_STAND_IN_LOG: logFile,
        GDH_STAND_IN_PAUSE_MS: '1000',
        GDH_STAND_IN_PROJECT: project,
        GDHARNESS_BRIDGE_PORT: String(port),
        GDHARNESS_LSP_PORT: String(await reservePort()),
      },
    });
    let editor: WebSocket | null = null;
    try {
      await server.initialize('regression-test');
      const socket = new WebSocket(`ws://127.0.0.1:${port}/godot`);
      editor = socket;
      await new Promise<void>((settle, reject) => {
        socket.once('open', () => {
          settle();
        });
        socket.once('error', reject);
      });
      const asked: number[] = [];
      let scanUntil = 0;
      socket.on('message', (data: Buffer) => {
        const message: unknown = JSON.parse(data.toString('utf8'));
        if (get(message, 'type') !== 'tool_invoke') {
          return;
        }
        const now = Date.now();
        asked.push(now);
        const tool = get(message, 'tool');
        if (tool === 'rescan_filesystem' && scanUntil === 0) {
          scanUntil = now + 2000;
        }
        const scanning = now < scanUntil;
        const result =
          tool === 'scan_status'
            ? {
                ok: true,
                scanning,
                importing: false,
                sinceScanFinishedMs: scanning ? 0 : 600_000,
                openScenes: [],
                unsavedScenes: [],
              }
            : { ok: true, started: true };
        socket.send(JSON.stringify({ type: 'tool_result', id: get(message, 'id'), success: true, result }));
      });
      socket.send(JSON.stringify(greeting(project)));
      for (let waited = 0; waited < 10_000; waited += 100) {
        const now = get(
          parseTextContent(await server.request('tools/call', { name: 'editor_status', arguments: {} })),
          'editor',
        );
        if (get(now, 'connected') === true) {
          break;
        }
        await delay(100);
      }
      const taker = new EngineSlots(slots, 1);
      const call = server.request(
        'tools/call',
        {
          name: 'script_edit',
          arguments: {
            projectPath: project,
            op: 'create',
            scriptPath: 'res://made.gd',
            className: 'Made',
            extends: 'Node',
          },
        },
        60_000,
      );
      assert.ok(
        await cameTrue(() => standInEntries(logFile).some((entry) => entry.event === 'start'), 30_000),
        'the call starts its engine',
      );
      const competitorTook: { at: number | null } = { at: null };
      const competitor = taker.take().then((lock) => {
        competitorTook.at = Date.now();
        taker.release(lock);
      });
      const said = textOf(await call) ?? '';
      const answeredAt = Date.now();
      await Promise.race([competitor, delay(30_000)]);
      const lastEnd = Math.max(
        ...standInEntries(logFile)
          .filter((entry) => entry.event === 'end')
          .map((entry) => entry.at),
      );
      assert.ok(
        asked.some((at) => at > lastEnd),
        `the editor is asked after the last engine: ${said}`,
      );
      assert.notEqual(competitorTook.at, null, 'the slot is given back');
      assert.ok(
        (competitorTook.at ?? Number.POSITIVE_INFINITY) < answeredAt,
        `the slot is free while the call asks the editor: ${(competitorTook.at ?? 0) - answeredAt}`,
      );
    } finally {
      editor?.close();
      await server.stop();
    }
  } finally {
    sweep(project);
    sweep(slots);
  }
}

/**
 * script_diagnostics holds no slot while it waits for an editor that connected mid-call to finish
 * scanning: another taker queued behind its engine gets the slot before the call's next engine.
 */
export async function testScriptDiagnosticsHoldsNoSlotWhileTheEditorScans(): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-diagnose-scan-'));
  const slots = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-diagnose-scan-slots-'));
  const logFile = join(project, 'stand-in.log');
  try {
    writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
    for (const name of ['a', 'broken', 'c']) {
      writeFileSync(join(project, `${name}.gd`), 'extends Node\n');
    }
    writeFileSync(logFile, '');
    const port = await reservePort();
    const server = new ServerProcess({
      env: {
        [SLOTS_VARIABLE]: slots,
        [SLOT_COUNT_VARIABLE]: '1',
        GODOT_PATH: operationStandIn(),
        GDH_STAND_IN_LOG: logFile,
        GDH_STAND_IN_PAUSE_MS: '1500',
        GDH_STAND_IN_PROJECT: project,
        GDHARNESS_BRIDGE_PORT: String(port),
        GDHARNESS_LSP_PORT: String(await reservePort()),
      },
    });
    let editor: WebSocket | null = null;
    try {
      await server.initialize('regression-test');
      const call = server.request(
        'tools/call',
        {
          name: 'script_diagnostics',
          arguments: { projectPath: project, scriptPath: ['a.gd', 'broken.gd', 'c.gd'] },
        },
        90_000,
      );
      assert.ok(
        await cameTrue(() => standInEntries(logFile).some((entry) => entry.event === 'start'), 30_000),
        'the call starts its engine',
      );
      const socket = new WebSocket(`ws://127.0.0.1:${port}/godot`);
      editor = socket;
      await new Promise<void>((settle, reject) => {
        socket.once('open', () => {
          settle();
        });
        socket.once('error', reject);
      });
      let firstScanAsk: number | null = null;
      let scanUntil = 0;
      socket.on('message', (data: Buffer) => {
        const message: unknown = JSON.parse(data.toString('utf8'));
        if (get(message, 'type') !== 'tool_invoke') {
          return;
        }
        const now = Date.now();
        const tool = get(message, 'tool');
        if (tool === 'scan_status' && scanUntil === 0) {
          firstScanAsk = now;
          scanUntil = now + 4000;
        }
        const scanning = now < scanUntil;
        const result =
          tool === 'scan_status'
            ? {
                ok: true,
                scanning,
                importing: false,
                sinceScanFinishedMs: scanning ? 0 : now - Math.min(scanUntil, now),
                scansCompleted: scanning ? 0 : 1,
                openScenes: [],
                unsavedScenes: [],
              }
            : { ok: true };
        socket.send(JSON.stringify({ type: 'tool_result', id: get(message, 'id'), success: true, result }));
      });
      socket.send(JSON.stringify(greeting(project)));
      const taker = new EngineSlots(slots, 1);
      const competitorTook: { at: number | null } = { at: null };
      const competitor = taker.take().then(async (lock) => {
        competitorTook.at = Date.now();
        await delay(1000);
        taker.release(lock);
      });
      const said = textOf(await call) ?? '';
      await Promise.race([competitor, delay(30_000)]);
      assert.notEqual(firstScanAsk, null, `the call waits for the editor's scan: ${said}`);
      assert.notEqual(competitorTook.at, null, 'the slot is given back');
      const nextEngine = Math.min(
        ...standInEntries(logFile)
          .filter((entry) => entry.event === 'start' && entry.at > (firstScanAsk ?? 0))
          .map((entry) => entry.at),
      );
      assert.ok(
        (competitorTook.at ?? Number.POSITIVE_INFINITY) < nextEngine,
        `the slot is free during the scan wait, before the next engine: ${(competitorTook.at ?? 0) - nextEngine}`,
      );
    } finally {
      editor?.close();
      await server.stop();
    }
  } finally {
    sweep(project);
    sweep(slots);
  }
}

/** A call's wait for engine slots, run by a program of its own: it prints what it ran and how long it waited. */
function waitingCall(limitMs: number | null, slotless: boolean): string {
  const callModule = JSON.stringify(pathToFileURL(resolve('src', 'call-signal.ts')).href);
  return [
    `const call = await import(${callModule});`,
    'const began = Date.now();',
    'const seconds = () => ((Date.now() - began) / 1000).toFixed(1);',
    'try {',
    '  await call.withCallSignal(undefined, async () => {',
    limitMs === null ? '' : `    call.limitSlotWaits(${String(limitMs)});`,
    `    await slots.inASlot(async () => { console.log('ran ' + seconds()); }, project, ${String(slotless)});`,
    '  }, undefined, undefined, { ms: 0, said: undefined });',
    '} catch (error) {',
    "  console.log('refused ' + seconds() + ' ' + error.message);",
    '}',
    'await new Promise((done) => setTimeout(done, 4000));',
  ].join('\n');
}

const SLOT_WAIT_ADVICE =
  'Call again when the machine is less busy, or give a longer timeoutMs to wait longer.';

/** A call with a limit stops waiting for a held slot at the limit, answers what happened and takes no slot afterwards. */
export async function testACallWaitsForSlotsNoLongerThanItsTimeoutMs(): Promise<void> {
  await onAFullMachine(async (machine) => {
    const printed = sayingOf(machine.program(waitingCall(3000, false)));
    assert.ok(await untilTrue(() => /^refused /mu.test(printed.text()), 20_000), printed.text());
    const refused = /^refused (\d+\.\d) (.*)$/mu.exec(printed.text());
    assert.ok(refused !== null, printed.text());
    assert.ok(
      Number(refused[1]) >= 2.9 && Number(refused[1]) < 6,
      `ended near the limit: ${refused[1] ?? ''} s`,
    );
    assert.equal(
      refused[2],
      `Nothing ran: this call waited 3 s for engine slots, as long as its timeoutMs, and the one engine slot on this machine (${machine.directory}) stayed in use. ${SLOT_WAIT_ADVICE}`,
    );
    machine.holder.releaseAll();
    await delay(1500);
    assert.ok(!/^ran /mu.test(printed.text()), `it started nothing once a slot freed: ${printed.text()}`);
    assert.notEqual(machine.holder.takeFree(), null, 'and holds no slot');
  });
}

/** The limit is over all the waits of the call: time spent behind the project's lock is gone from what its place may wait. */
export async function testTheLimitCountsTheWaitForTheProjectsLockToo(): Promise<void> {
  await onAFullMachine(async (machine) => {
    const lock = projectLockOf(machine.project, machine.directory);
    mkdirSync(dirname(lock), { recursive: true });
    const held = tryOsLock(lock);
    assert.ok(held !== null, 'the test holds the project lock');
    mkdirSync(join(machine.directory, SLOTLESS_FOLDER), { recursive: true });
    writeFileSync(join(machine.directory, SLOTLESS_FOLDER, 'count'), '1');
    const places = new EngineSlots(join(machine.directory, SLOTLESS_FOLDER), 1);
    try {
      assert.notEqual(places.takeFree(), null, 'the only short-step place is held');
      const printed = sayingOf(machine.program(waitingCall(3000, true)));
      await delay(1500);
      held.release();
      assert.ok(await untilTrue(() => /^refused /mu.test(printed.text()), 20_000), printed.text());
      const refused = /^refused (\d+\.\d) (.*)$/mu.exec(printed.text());
      assert.ok(refused !== null, printed.text());
      assert.ok(
        Number(refused[1]) >= 2.9 && Number(refused[1]) < 4.3,
        `the place got only the rest of the limit: ${refused[1] ?? ''} s`,
      );
      assert.equal(
        refused[2],
        `Nothing ran: this call waited 3 s for engine slots, as long as its timeoutMs, and the one short-step engine place on this machine stayed in use. ${SLOT_WAIT_ADVICE}`,
      );
    } finally {
      held.release();
      places.releaseAll();
    }
  });
}

/** A call with no limit, as a command's is, waits until a slot is given back. */
export async function testACallWithoutALimitWaitsUntilASlotFrees(): Promise<void> {
  await onAFullMachine(async (machine) => {
    const printed = sayingOf(machine.program(waitingCall(null, false)));
    await delay(4000);
    assert.ok(
      !/^(ran|refused) /mu.test(printed.text()),
      `still waiting past a limit's length: ${printed.text()}`,
    );
    machine.holder.releaseAll();
    assert.ok(await untilTrue(() => /^ran /mu.test(printed.text()), 20_000), printed.text());
    assert.ok(!/^refused /mu.test(printed.text()), printed.text());
  });
}

/** A project made by [param setup] and a server on [param engine], on a slot folder whose one slot is held. */
async function withATestRunOnAFullMachine(
  engine: string,
  setup: (project: string) => void,
  body: (
    ask: (timeoutMs?: number) => Promise<{ note: string; json: unknown }>,
    slots: string,
    project: string,
    logFile: string,
  ) => Promise<void>,
): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-preflight-'));
  const slots = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-preflight-slots-'));
  const logFile = join(slots, 'stand-in.log');
  writeFileSync(logFile, '');
  const holder = new EngineSlots(slots, 1);
  try {
    assert.equal(holder.takeFree(), join(slots, '0.held'), 'the one slot is held');
    setup(project);
    const server = new ServerProcess({
      env: {
        [SLOTS_VARIABLE]: slots,
        [SLOT_COUNT_VARIABLE]: '1',
        GODOT_PATH: engine,
        GDH_STAND_IN_LOG: logFile,
        GDHARNESS_BRIDGE_PORT: String(await reservePort()),
        GDHARNESS_LSP_PORT: String(await reservePort()),
      },
    });
    try {
      await server.initialize('regression-test');
      const ask = async (timeoutMs = 30_000): Promise<{ note: string; json: unknown }> => {
        const parts = contentOf(
          await server.request(
            'tools/call',
            { name: 'project_test', arguments: { projectPath: project, path: 'tests', timeoutMs } },
            120_000,
          ),
        );
        const json = parts?.findLast((part) => part.text?.startsWith('{') === true)?.text;
        return { note: parts?.[0]?.text ?? '', json: json === undefined ? null : JSON.parse(json) };
      };
      await body(ask, slots, project, logFile);
      assert.deepEqual(leftInSlots(slots), ['0.held'], 'only the slot the holder took is held at the end');
    } finally {
      await server.stop();
    }
  } finally {
    holder.releaseAll();
    sweep(project);
    sweep(slots);
  }
}

const QUICK_SLOT_WAIT_MS = 2000;
const TEST_ONE = 'func test_one() -> void:\n\tpass\n';

/** What the run looks for before it starts gdUnit4, so a test call reaches its script check. */
function withGdUnitFound(project: string): void {
  const runners = join(project, 'addons', 'gdUnit4', 'src', 'core', 'runners');
  mkdirSync(runners, { recursive: true });
  writeFileSync(
    join(project, 'addons', 'gdUnit4', 'plugin.cfg'),
    '[plugin]\nname="GdUnit4"\nversion="6.0.0"\nscript="plugin.gd"\n',
  );
  writeFileSync(join(runners, 'GdUnitTestCIRunner.gd'), 'extends Node\n');
  writeFileSync(
    join(project, 'addons', 'gdUnit4', 'test_suite.gd'),
    'class_name GdUnitTestSuite\nextends Node\n',
  );
}

/**
 * A script gdUnit4 would fail to load answers a project_test call at once with the file and line,
 * with the machine's only slot held by another: the check takes the short-step place the class
 * rebuild takes, and no run is started.
 */
export async function testAScriptThatDoesNotLoadAnswersWithNoRunSlotTaken(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names nothing usable.');
    }
    console.log('test preflight regression skipped (Godot not found)');
    return;
  }
  await withATestRunOnAFullMachine(
    godotPath,
    (project) => {
      writeFileSync(
        join(project, 'project.godot'),
        'config_version=5\n\n[debug]\n\ngdscript/warnings/integer_division=2\n',
      );
      withGdUnitFound(project);
      mkdirSync(join(project, 'tests'));
      writeFileSync(
        join(project, 'tests', 'halves_test.gd'),
        [
          'extends GdUnitTestSuite',
          '',
          '',
          'func middle_of(slack: Array) -> int:',
          '\tvar middle: int = slack.size() / 2',
          '\treturn middle',
          '',
          '',
          'func test_middle() -> void:',
          '\tpass',
          '',
        ].join('\n'),
      );
    },
    async (ask) => {
      const { note, json } = await ask();
      assert.match(note, /^No tests ran: gdUnit4 could not load one script while looking for suites/, note);
      assert.match(note, /res:\/\/tests\/halves_test\.gd:5 .*[Ii]nteger division/, note);
      assert.match(note, /The run was never started/, note);
      assert.equal(get(json, 'runStarted'), false);
      assert.equal(get(json, 'verdict'), 'script errors in one script, so no suite ran');
      assert.deepEqual(
        asArray(get(json, 'scriptErrors')).map(
          (error) => `${text(get(error, 'path'))}:${asNumber(get(error, 'line'))}`,
        ),
        ['res://tests/halves_test.gd:5'],
      );
    },
  );
}

/** A set of scripts found loading is not compiled again until a script or project.godot changes. */
export async function testScriptsFoundLoadingAreNotCheckedAgainUntilTheyChange(): Promise<void> {
  await withATestRunOnAFullMachine(
    operationStandIn(),
    (project) => {
      writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
      withGdUnitFound(project);
      mkdirSync(join(project, 'tests'));
      writeFileSync(join(project, 'tests', 'a_test.gd'), `extends GdUnitTestSuite\n\n\n${TEST_ONE}`);
    },
    async (ask, _slots, project, logFile) => {
      // A call whose scripts load goes on to wait for the held slot, so it is given up on soon.
      const checks = (): number =>
        standInEntries(logFile).filter(
          (entry) => entry.event === 'start' && entry.operation === 'check_scripts',
        ).length;
      const first = await ask(QUICK_SLOT_WAIT_MS);
      assert.equal(checks(), 1, `the first call checks the scripts: ${first.note}`);
      await ask(QUICK_SLOT_WAIT_MS);
      assert.equal(checks(), 1, 'an unchanged set that loaded is not checked again');
      writeFileSync(
        join(project, 'tests', 'a_test.gd'),
        `extends GdUnitTestSuite\n\n\nvar changed := 1\n\n\n${TEST_ONE}`,
      );
      await ask(QUICK_SLOT_WAIT_MS);
      assert.equal(checks(), 2, 'a changed script is checked again');
      writeFileSync(join(project, 'tests', 'broken_test.gd'), `extends GdUnitTestSuite\n\n\n${TEST_ONE}`);
      const broken = await ask(QUICK_SLOT_WAIT_MS);
      assert.equal(checks(), 3, 'and so is a new one');
      assert.match(broken.note, /res:\/\/tests\/broken_test\.gd:1 Parse Error: stand-in/, broken.note);
      assert.equal(get(broken.json, 'runStarted'), false);
      await ask(QUICK_SLOT_WAIT_MS);
      assert.equal(checks(), 4, 'a set that did not load is checked on every call');
    },
  );
}

function timesIn(path: string): [number, number][] {
  if (!existsSync(path)) {
    return [];
  }
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => {
      assert.match(line, /^\d+\.\d{3} \d+\.\d{3}$/, 'one whole line of two epoch seconds');
      const [from = 0, to = 0] = line.split(' ').map(Number);
      return [from, to];
    });
}

async function withTimeFiles(
  body: (files: { waits: string; holds: string; directory: string }) => Promise<void>,
): Promise<void> {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-slot-times-'));
  const saved = [process.env[SLOT_WAITS_VARIABLE], process.env[SLOT_HOLDS_VARIABLE]];
  const waits = join(directory, 'waits.txt');
  const holds = join(directory, 'holds.txt');
  try {
    process.env[SLOT_WAITS_VARIABLE] = waits;
    process.env[SLOT_HOLDS_VARIABLE] = holds;
    await body({ waits, holds, directory: join(directory, 'slots') });
  } finally {
    for (const [name, value] of [
      [SLOT_WAITS_VARIABLE, saved[0]],
      [SLOT_HOLDS_VARIABLE, saved[1]],
    ] as const) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
    sweep(directory);
  }
}

export async function testASlotWaitAndHoldLeaveTimesInTheFilesNamed(): Promise<void> {
  await withTimeFiles(async ({ waits, holds, directory }) => {
    mkdirSync(directory, { recursive: true });
    const lock = join(directory, '0.held');
    const holder = await slotHeldElsewhere(lock, 3500);
    try {
      const slots = new EngineSlots(directory, 1);
      const began = Date.now() / 1000;
      const taken = await slots.take();
      const tookAt = Date.now() / 1000;
      slots.release(taken);
      const waited = timesIn(waits);
      assert.ok(waited.length >= 2, `a wait of seconds leaves several lines: ${JSON.stringify(waited)}`);
      for (const [from, now] of waited) {
        assert.ok(from >= began - 0.5 && from <= began + 1, 'every line begins where the wait began');
        assert.ok(now >= from, 'and ends after it');
      }
      const last = Math.max(...waited.map(([, now]) => now));
      assert.ok(last >= tookAt - 0.5 && last >= began + 2.5, 'the last line is as the slot is taken');
      const held = timesIn(holds);
      assert.equal(held.length, 1, 'one hold');
      const [took = 0, released = 0] = held[0] ?? [];
      assert.ok(took >= began + 2.5 && released >= took, 'the hold begins at the take, not the wait');
    } finally {
      holder.kill();
    }
  });
}

export async function testASlotFreeAtOnceLeavesAHoldAndNoWait(): Promise<void> {
  await withTimeFiles(async ({ waits, holds, directory }) => {
    const slots = new EngineSlots(directory, 2);
    const taken = await slots.take();
    slots.release(taken);
    assert.deepEqual(timesIn(waits), [], 'no wait line');
    assert.equal(timesIn(holds).length, 1, 'one hold line');
  });
}

export async function testNoTimeFilesAreWrittenWithTheVariablesUnset(): Promise<void> {
  await withTimeFiles(async ({ waits, holds, directory }) => {
    process.env[SLOT_WAITS_VARIABLE] = '';
    delete process.env[SLOT_HOLDS_VARIABLE];
    const slots = new EngineSlots(directory, 1);
    slots.release(await slots.take());
    assert.deepEqual([existsSync(waits), existsSync(holds)], [false, false], 'nothing written');
  });
}
