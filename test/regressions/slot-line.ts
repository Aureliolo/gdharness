import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import { EngineSlots } from '../../src/engine-slots.js';
import { type OsLock, tryOsLock } from '../../src/os-lock.js';
import { spawnHidden } from '../../src/spawn.js';
import { cameTrue, sayingOf, untilTrue } from '../support/regression/stand-in-engines.js';
import { delay } from '../support/regression/waiting.js';
import { SLOT_VARIABLES } from '../support/slots.js';
import { sweep } from '../support/sweep.js';

interface Waiter {
  readonly took: () => boolean;
  readonly kill: () => Promise<void>;
}

interface LineMachine {
  readonly directory: string;
  readonly holder: EngineSlots;
  readonly slot: (n: number) => string;
  readonly tickets: () => string[];
  readonly waiter: () => Promise<Waiter>;
}

async function onAHeldMachine(body: (machine: LineMachine, count: number) => Promise<void>): Promise<void> {
  const before = process.env['GODOT_ENGINE_HELD'];
  delete process.env['GODOT_ENGINE_HELD'];
  try {
    for (const count of [1, 2, 3]) {
      const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-slot-line-'));
      const directory = join(root, 'slots');
      const line = join(directory, 'line');
      const holder = new EngineSlots(directory, count);
      const children: ReturnType<typeof spawnHidden>[] = [];
      const tickets = (): string[] => (existsSync(line) ? readdirSync(line).toSorted() : []);
      const waiter = async (): Promise<Waiter> => {
        const script = join(root, `waiter-${String(children.length)}.ts`);
        writeFileSync(
          script,
          [
            `import { EngineSlots } from ${JSON.stringify(pathToFileURL(resolve('src', 'engine-slots.ts')).href)};`,
            `const slots = new EngineSlots(${JSON.stringify(directory)}, ${String(count)});`,
            "console.log('took ' + (await slots.take()));",
            'setInterval(() => {}, 1000);',
          ].join('\n'),
        );
        const env: Record<string, string | undefined> = { ...process.env };
        for (const name of SLOT_VARIABLES) {
          delete env[name];
        }
        const waiting = tickets().length;
        const child = spawnHidden(process.execPath, [script], { env, stdio: ['ignore', 'pipe', 'pipe'] });
        children.push(child);
        const printed = sayingOf(child);
        assert.ok(
          await untilTrue(() => tickets().length > waiting, 30_000),
          `the waiter joined the line: ${printed.text()}`,
        );
        await delay(20);
        return {
          took: () => /^took /mu.test(printed.text()),
          kill: async () => {
            child.kill();
            await printed.exited;
          },
        };
      };
      try {
        const slot = (n: number): string => join(directory, `${String(n)}.held`);
        for (let n = 0; n < count; n += 1) {
          assert.equal(holder.takeFree(), slot(n));
        }
        await body({ directory, holder, slot, tickets, waiter }, count);
      } finally {
        for (const child of children) {
          child.kill();
        }
        holder.releaseAll();
        sweep(root);
      }
    }
  } finally {
    if (before !== undefined) {
      process.env['GODOT_ENGINE_HELD'] = before;
    }
  }
}

export async function testAFreedSlotGoesToTheOldestWaitingProcess(): Promise<void> {
  await onAHeldMachine(async ({ directory, holder, slot, tickets, waiter }, count) => {
    const older = await waiter();
    const younger = new EngineSlots(directory, count);
    const ended = new AbortController();
    let youngerTook = false;
    const waiting = younger.take(ended.signal).then(
      () => {
        youngerTook = true;
      },
      () => undefined,
    );
    try {
      assert.ok(await cameTrue(() => tickets().length === 2, 10_000), 'both wait in line');
      holder.release(slot(0));
      assert.equal(
        new EngineSlots(directory, count).takeFree(),
        null,
        `${String(count)} slots: a take arriving as the slot frees gets none`,
      );
      assert.ok(await untilTrue(older.took, 10_000), `${String(count)} slots: the older waiter took it`);
      assert.equal(youngerTook, false, 'and the younger still waits');
      assert.ok(await cameTrue(() => tickets().length === 1, 10_000), 'the older one left the line');
    } finally {
      ended.abort();
      await waiting;
    }
  });
}

export async function testSlotsFreeAtOnceGoToTheOldestWaiters(): Promise<void> {
  await onAHeldMachine(async ({ directory, holder, slot, waiter }, count) => {
    if (count < 2) {
      return;
    }
    const first = await waiter();
    const second = await waiter();
    const third = await waiter();
    holder.release(slot(0));
    holder.release(slot(1));
    assert.equal(
      new EngineSlots(directory, count).takeFree(),
      null,
      `${String(count)} slots: a take arriving as both free gets neither`,
    );
    assert.ok(
      await untilTrue(() => first.took() && second.took(), 10_000),
      `${String(count)} slots: the two oldest each took one`,
    );
    await delay(1500);
    assert.equal(third.took(), false, 'and the third waits');
  });
}

function heldTicket(directory: string, ageMs: number): { path: string; lock: OsLock } {
  const line = join(directory, 'line');
  mkdirSync(line, { recursive: true });
  const path = join(line, `${'1'.padStart(20, '0')}-1-1.held`);
  const lock = tryOsLock(path);
  assert.ok(lock, 'the test holds a ticket');
  const at = new Date(Date.now() - ageMs);
  utimesSync(path, at, at);
  return { path, lock };
}

export async function testAWaiterTakesASecondFreeSlotPastAnOlderOneThatHasNotLooked(): Promise<void> {
  await onAHeldMachine(async ({ directory, holder, slot, waiter }, count) => {
    if (count < 2) {
      return;
    }
    const older = heldTicket(directory, 0);
    try {
      const younger = await waiter();
      holder.release(slot(0));
      await delay(1500);
      assert.equal(younger.took(), false, 'one free slot is left to the older ticket');
      holder.release(slot(1));
      assert.ok(await untilTrue(younger.took, 10_000), `${String(count)} slots: the second is taken`);
    } finally {
      older.lock.release();
    }
  });
}

export async function testADeadOrStoppedTicketHoldsUpNoTake(): Promise<void> {
  await onAHeldMachine(async ({ directory, holder, slot, tickets, waiter }, count) => {
    const killed = await waiter();
    await killed.kill();
    assert.equal(tickets().length, 1, 'the killed waiter left its ticket');
    holder.release(slot(0));
    const taker = new EngineSlots(directory, count);
    assert.equal(taker.takeFree(), slot(0), `${String(count)} slots: a killed waiter holds up nothing`);
    assert.equal(tickets().length, 1, 'its fresh ticket is left');
    taker.release(slot(0));

    const stopped = heldTicket(directory, 0);
    assert.equal(taker.takeFree(), null, 'a fresh locked ticket is waited for');
    const old = new Date(Date.now() - 31_000);
    utimesSync(stopped.path, old, old);
    assert.equal(taker.takeFree(), slot(0), 'one whose time has stopped is not');
    assert.ok(existsSync(stopped.path), 'and stays while it is locked');
    taker.release(slot(0));
    stopped.lock.release();
    assert.equal(taker.takeFree(), slot(0));
    assert.equal(existsSync(stopped.path), false, 'unlocked and old, it is removed');
    taker.releaseAll();
  });
}

export async function testAnEndedWaitLeavesNoTicket(): Promise<void> {
  await onAHeldMachine(async ({ directory, tickets }, count) => {
    for (const end of ['aborted', 'timed out']) {
      const controller = new AbortController();
      const signal = end === 'aborted' ? controller.signal : AbortSignal.timeout(1500);
      const waiting = new EngineSlots(directory, count).take(signal);
      const refused = assert.rejects(waiting, `the ${end} wait takes nothing`);
      assert.equal(tickets().length, 1, `${String(count)} slots: it waits in line`);
      if (end === 'aborted') {
        controller.abort();
      }
      await refused;
      assert.deepEqual(tickets(), [], `${String(count)} slots: the ${end} wait left no ticket`);
    }
  });
}
