import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { callProgress, withCallSignal } from '../../src/call-signal.js';
import { EngineSlots, machineSlots, slotWaitedSaid, slotWaitSaid } from '../../src/engine-slots.js';
import { EngineUsageError } from '../../src/errors.js';
import type { OsLock } from '../../src/os-lock.js';
import { tryOsLock } from '../../src/os-lock.js';
import { RUNTIME_AUTOLOAD, RUNTIME_SCRIPT } from '../../src/setup.js';
import { spawnHidden } from '../../src/spawn.js';
import { asNumber, get, text } from '../support/json.js';
import { contentOf, slotWaitOf, textOf } from '../support/json-rpc.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { writeTree } from '../support/regression/scene-trees.js';
import { cameTrue, isHeld } from '../support/regression/stand-in-engines.js';
import { delay } from '../support/regression/waiting.js';
import { ServerProcess } from '../support/server.js';
import { leftInSlots } from '../support/slots.js';
import { sweep } from '../support/sweep.js';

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

async function checksALongWaitIsHeardOnce(): Promise<void> {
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
  const mine: { lock: OsLock | null } = { lock: null };
  const hold = (): void => {
    mine.lock = tryOsLock(ours);
    assert.ok(mine.lock, 'the suite takes the one slot');
  };
  const giveBack = (): void => {
    mine.lock?.release();
    mine.lock = null;
  };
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

interface MachineSlotFixture {
  project: string;
  slots: string;
  ours: string;
  env: Record<string, string>;
  hold: () => void;
  giveBack: () => void;
  heldByAnother: (withinMs: number) => Promise<boolean>;
}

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
  assert.match(said, /"path":\s*"res:\/\/\.godot\/global_script_class_cache\.cfg"/, said);
  giveBack();
}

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
  await delay(1000);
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

const SLOTS_BUSY_NEXT = [
  'Next:',
  '- Ask again once a slot is free: a gdharness test run gives each slot back as its engine ends',
  '- A new call starts at the end of the line, so one call with a long runtimeWaitMs, such as 7200000 (there is no upper limit), gets a slot sooner than several short ones',
].join('\n');

async function checksAStartOnAFullMachineAnswersInsideItsWait(
  fixture: MachineSlotFixture,
  server: ServerProcess,
): Promise<void> {
  const { project, slots, hold, giveBack } = fixture;
  hold();
  try {
    const from = performance.now();
    const answer = await server.request(
      'tools/call',
      {
        name: 'editor_run',
        arguments: { op: 'start', projectPath: project, headless: true, runtimeWaitMs: 0 },
      },
      ENGINE_CALL_TIMEOUT_MS,
    );
    const took = performance.now() - from;
    assert.equal(get(answer, 'result', 'isError'), true, JSON.stringify(answer));
    assert.equal(
      textOf(answer),
      `The game could not be started: the one engine slot on this machine (${slots}) stayed in use for 60 s, as long as a start waits for one.${SLOTS_BUSY_NEXT}`,
      JSON.stringify(answer),
    );
    assert.ok(took >= 59_000 && took < 75_000, `it answered after ${String(took)} ms`);
  } finally {
    giveBack();
  }
}

async function checksTheKeeperHoldsTheSlot(
  fixture: MachineSlotFixture,
  server: ServerProcess,
): Promise<void> {
  const { project, slots, heldByAnother } = fixture;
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
