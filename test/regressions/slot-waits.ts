import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { alive } from '../../src/alive.js';
import {
  EngineSlots,
  projectLockOf,
  SLOT_COUNT_VARIABLE,
  SLOTLESS_FOLDER,
  SLOTS_VARIABLE,
} from '../../src/engine-slots.js';
import { tryOsLock } from '../../src/os-lock.js';
import { spawnHidden, spawnSyncHidden } from '../../src/spawn.js';
import { asNumber, get, text } from '../support/json.js';
import type { JsonRpcMessage } from '../support/json-rpc.js';
import { contentOf, slotWaitOf } from '../support/json-rpc.js';
import type { EngineSpan } from '../support/regression/full-machine.js';
import {
  engineSpans,
  onAFullMachine,
  projectLocksIn,
  withServersOnAFullMachine,
} from '../support/regression/full-machine.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { lockIsHeld, memoryEngine, sayingOf, untilTrue } from '../support/regression/stand-in-engines.js';
import { delay, lateAfter } from '../support/regression/waiting.js';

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

export async function testAWaitForTheProjectsLockIsToldAsASlotWait(): Promise<void> {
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

function waitingCall(limitMs: number | null, slotless: boolean): string {
  const callModule = JSON.stringify(pathToFileURL(resolve('src', 'call-signal.ts')).href);
  return [
    `const call = await import(${callModule});`,
    'const began = Date.now();',
    'const seconds = () => ((Date.now() - began) / 1000).toFixed(1);',
    'try {',
    '  await call.withCallSignal(undefined, async () => {',
    limitMs === null ? '' : `    call.limitSlotWaits(${String(limitMs)}, 'timeoutMs');`,
    `    await slots.inASlot(async () => { console.log('ran ' + seconds()); }, project, ${String(slotless)});`,
    '  }, undefined, undefined, { ms: 0, said: undefined });',
    '} catch (error) {',
    "  console.log('refused ' + seconds() + ' ' + error.message);",
    '}',
    'await new Promise((done) => setTimeout(done, 4000));',
  ].join('\n');
}

const SLOT_WAIT_ADVICE =
  'Call again when the machine is less busy, or give a longer timeoutMs to wait longer. A new call starts at the end of the line.';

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
      `Nothing ran: this call waited 3 s to start an engine, as long as its timeoutMs, and the one engine slot on this machine (${machine.directory}) stayed in use. ${SLOT_WAIT_ADVICE}`,
    );
    machine.holder.releaseAll();
    await delay(1500);
    assert.ok(!/^ran /mu.test(printed.text()), `it started nothing once a slot freed: ${printed.text()}`);
    assert.notEqual(machine.holder.takeFree(), null, 'and holds no slot');
  });
}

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
        `Nothing ran: this call waited 3 s to start an engine, as long as its timeoutMs, and the one short-step engine place on this machine stayed in use. ${SLOT_WAIT_ADVICE}`,
      );
    } finally {
      held.release();
      places.releaseAll();
    }
  });
}

export async function testARefusalForTheProjectsLockNamesNoLine(): Promise<void> {
  await onAFullMachine(async (machine) => {
    const lock = projectLockOf(machine.project, machine.directory);
    mkdirSync(dirname(lock), { recursive: true });
    const held = tryOsLock(lock);
    assert.ok(held !== null, 'the test holds the project lock');
    try {
      const printed = sayingOf(machine.program(waitingCall(3000, true)));
      assert.ok(await untilTrue(() => /^refused /mu.test(printed.text()), 20_000), printed.text());
      assert.equal(
        /^refused \d+\.\d (.*)$/mu.exec(printed.text())?.[1],
        `Nothing ran: this call waited 3 s to start an engine, as long as its timeoutMs, and another engine of the project ${machine.project} kept running. Call again when the machine is less busy, or give a longer timeoutMs to wait longer.`,
      );
    } finally {
      held.release();
    }
  });
}

export async function testARefusalAfterAnEngineRanDoesNotSayNothingRan(): Promise<void> {
  await onAFullMachine(async (machine) => {
    const callModule = JSON.stringify(pathToFileURL(resolve('src', 'call-signal.ts')).href);
    const printed = sayingOf(
      machine.program(
        [
          `const call = await import(${callModule});`,
          'try {',
          '  await call.withCallSignal(undefined, async () => {',
          "    call.limitSlotWaits(2000, 'timeoutMs');",
          '    await slots.inASlot(async () => undefined, project, true);',
          '    await slots.inASlot(async () => undefined, project);',
          '  }, undefined, undefined, { ms: 0, said: undefined });',
          '} catch (error) {',
          "  console.log('refused ' + error.message);",
          '}',
        ].join('\n'),
      ),
    );
    assert.ok(await untilTrue(() => /^refused /mu.test(printed.text()), 20_000), printed.text());
    assert.equal(
      /^refused (.*)$/mu.exec(printed.text())?.[1],
      `An earlier engine of this call ran, and the next was not started: this call waited 2 s to start an engine, as long as its timeoutMs, and the one engine slot on this machine (${machine.directory}) stayed in use. ${SLOT_WAIT_ADVICE}`,
    );
  });
}

function withAnExportBehindAHeldSlot(
  body: (
    machine: { readonly directory: string; readonly log: string; readonly free: () => void },
    asked: (given: Record<string, unknown>) => Promise<unknown>,
  ) => Promise<void>,
): Promise<void> {
  return withServersOnAFullMachine(
    1,
    0,
    async (machine) => {
      const [server] = machine.servers;
      const [project] = machine.projects;
      assert.ok(server !== undefined && project !== undefined);
      writeFileSync(
        join(project, 'export_presets.cfg'),
        '[preset.0]\nname="Kept"\nplatform="Windows Desktop"\n\n[preset.0.options]\n',
      );
      await body(
        {
          directory: machine.directory,
          log: machine.log,
          free: () => {
            machine.holder.releaseAll();
          },
        },
        async (given) =>
          await machine.call(server, 'project_export', {
            projectPath: project,
            op: 'run',
            preset: 'Kept',
            outputPath: 'out/kept.exe',
            ...given,
          }),
      );
    },
    { GDHARNESS_CALL_SLOT_WAIT_MS: '3000' },
  );
}

function exportRefusedSaid(seconds: number, directory: string): string {
  return `Export could not be run: Nothing ran: this call waited ${String(seconds)} s to start an engine, as long as its slotWaitMs, and the one engine slot on this machine (${directory}) stayed in use. Call again when the machine is less busy, or give a longer slotWaitMs to wait longer. A new call starts at the end of the line.`;
}

export async function testACallWithoutALimitOfItsOwnIsRefusedAtTheDefault(): Promise<void> {
  await withAnExportBehindAHeldSlot(async (machine, asked) => {
    const answered = await Promise.race([asked({}), lateAfter(30_000)]);
    assert.notEqual(answered, 'late', 'the export is refused at the limit');
    assert.equal(answered, exportRefusedSaid(3, machine.directory), JSON.stringify(answered));
    assert.deepEqual(engineSpans(machine.log), [], 'no engine ran');
  });
}

export async function testAnExportRefusedPastItsSlotWaitMsSaysToGiveALongerOne(): Promise<void> {
  await withAnExportBehindAHeldSlot(async (machine, asked) => {
    const answered = await Promise.race([asked({ slotWaitMs: 4000 }), lateAfter(30_000)]);
    assert.notEqual(answered, 'late', 'the export is refused at its own limit');
    assert.equal(answered, exportRefusedSaid(4, machine.directory), JSON.stringify(answered));
    assert.deepEqual(engineSpans(machine.log), [], 'no engine ran');
  });
}

export async function testAnExportWaitsForItsSlotAsLongAsItsSlotWaitMs(): Promise<void> {
  await withAnExportBehindAHeldSlot(async (machine, asked) => {
    let answered: unknown = 'waiting';
    const call = asked({ slotWaitMs: 60_000 }).then((said) => {
      answered = said;
    });
    await delay(5000);
    assert.equal(answered, 'waiting', 'still waiting past the default limit');
    assert.deepEqual(engineSpans(machine.log), [], 'no engine ran while the slot was held');
    machine.free();
    await call;
    assert.ok(
      engineSpans(machine.log).some((span) => span.kind === 'run'),
      `the export's engine started once the slot was given back: ${JSON.stringify(answered)}`,
    );
  });
}

export async function testTheDefaultLimitDoesNotCutAStartShort(): Promise<void> {
  await withServersOnAFullMachine(
    1,
    500,
    async (machine) => {
      const [server] = machine.servers;
      const [project] = machine.projects;
      assert.ok(server !== undefined && project !== undefined);
      const asked = machine.call(server, 'editor_run', {
        projectPath: project,
        op: 'start',
        headless: true,
        runtimeWaitMs: 8000,
      });
      await delay(5000);
      assert.deepEqual(
        engineSpans(machine.log).filter((span) => span.kind === 'run'),
        [],
        'the game waits for its slot',
      );
      machine.holder.releaseAll();
      const said = await asked;
      assert.equal(
        get(said, 'started'),
        true,
        `the game started past the default limit: ${JSON.stringify(said)}`,
      );
      assert.ok(
        await untilTrue(() => engineSpans(machine.log).some((span) => span.kind === 'run'), 20_000),
        JSON.stringify(engineSpans(machine.log)),
      );
      await machine.call(server, 'editor_run', { projectPath: project, op: 'stop' });
    },
    { GDHARNESS_CALL_SLOT_WAIT_MS: '2000' },
  );
}
