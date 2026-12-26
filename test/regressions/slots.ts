import assert from 'node:assert/strict';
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
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SlotWaits } from '../../src/call-signal.js';
import { withCallSignal } from '../../src/call-signal.js';
import {
  EngineSlots,
  inASlot,
  PROJECTS_FOLDER,
  projectLockOf,
  SLOT_HOLDS_VARIABLE,
  SLOT_WAITS_VARIABLE,
  SLOTLESS_FOLDER,
  SLOTS_VARIABLE,
} from '../../src/engine-slots.js';
import { tryOsLock } from '../../src/os-lock.js';
import { spawnHidden, spawnSyncHidden } from '../../src/spawn.js';
import { cameTrue, isHeld, sayingOf, untilTrue } from '../support/regression/stand-in-engines.js';
import { slotHeldElsewhere } from '../support/regression/test-command-projects.js';
import { delay, lateAfter } from '../support/regression/waiting.js';
import { leftInSlots } from '../support/slots.js';
import { sweep } from '../support/sweep.js';

export async function testASlotIsAnOsLockHeldForAsLongAsItsProcessLives(): Promise<void> {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-os-slots-'));
  try {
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

    const holder = await slotHeldElsewhere(join(directory, '0.held'), 600_000);
    assert.ok(isHeld(join(directory, '0.held')), 'the other process holds it');
    holder.kill();
    assert.ok(
      await cameTrue(() => !isHeld(join(directory, '0.held')), 15_000),
      'the slot is free once its process has been killed',
    );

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

function documentedSlotRecipe(): string {
  const docs = readFileSync(join('docs', 'engine-slots.md'), 'utf8');
  const recipe = /```python\n([\s\S]*?)```/.exec(docs)?.[1];
  assert.ok(recipe?.includes('def try_lock'), 'docs/engine-slots.md holds the Python recipe');
  return recipe ?? '';
}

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
