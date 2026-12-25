import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { EngineSlots, SLOT_COUNT_VARIABLE, SLOTS_VARIABLE } from '../../src/engine-slots.js';
import { tryOsLock } from '../../src/os-lock.js';
import { greeting } from '../support/greeting.js';
import { get } from '../support/json.js';
import { parseTextContent, textOf } from '../support/json-rpc.js';
import type { StandInEntry } from '../support/regression/operation-stand-in.js';
import { operationStandIn, standInEntries } from '../support/regression/operation-stand-in.js';
import { cameTrue, isHeld } from '../support/regression/stand-in-engines.js';
import { delay } from '../support/regression/waiting.js';
import { reservePort, ServerProcess } from '../support/server.js';
import { leftInSlots } from '../support/slots.js';
import { sweep } from '../support/sweep.js';

interface DiagnosticsBesideACompetitor {
  readonly answer: string | null;
  readonly entries: StandInEntry[];
  readonly competitorTookAt: number | null;
  readonly slotsAfter: string[];
}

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

function enginesStarted(ran: DiagnosticsBesideACompetitor): string[] {
  return ran.entries.filter((entry) => entry.event === 'start').map((entry) => entry.operation);
}

export async function testScriptDiagnosticsTakesOneSlotForAllItsEngines(): Promise<void> {
  const ran = await diagnosticsBesideACompetitor({ foreignHolder: false, pauseMs: 500 });
  assert.deepEqual(enginesStarted(ran), ['check_scripts', 'check_warnings'], ran.answer ?? '');
  const lastEnd = Math.max(...ran.entries.filter((entry) => entry.event === 'end').map((entry) => entry.at));
  assert.notEqual(ran.competitorTookAt, null, 'the slot is given back once the call is done');
  assert.ok(
    (ran.competitorTookAt ?? 0) >= lastEnd,
    `a taker queued behind the call waits for both engines: ${String(lastEnd - (ran.competitorTookAt ?? 0))}`,
  );
  assert.deepEqual(ran.slotsAfter, [], 'and nothing is held at the end');
}

export async function testScriptDiagnosticsWaitsOnceOnABusyMachine(): Promise<void> {
  const free = await diagnosticsBesideACompetitor({ foreignHolder: false, pauseMs: 0 });
  const busy = await diagnosticsBesideACompetitor({ foreignHolder: true, pauseMs: 300 });
  assert.deepEqual(enginesStarted(busy), ['check_scripts', 'check_warnings']);
  assert.notEqual(busy.answer, null);
  assert.equal(busy.answer, free.answer, 'the answer is the one a free machine gives');
  assert.match(busy.answer ?? '', /Parse Error: stand-in/);
}

export async function testScriptDiagnosticsGivesItsSlotBackWhenItEndsMidway(): Promise<void> {
  const crashed = await diagnosticsBesideACompetitor({
    foreignHolder: false,
    pauseMs: 300,
    crash: 'check_warnings',
  });
  assert.deepEqual(enginesStarted(crashed), ['check_scripts', 'check_warnings']);
  assert.notEqual(crashed.competitorTookAt, null, 'the slot is free after an engine that gave no answer');
  assert.deepEqual(crashed.slotsAfter, []);
  const cancelled = await diagnosticsBesideACompetitor({
    foreignHolder: false,
    pauseMs: 4000,
    cancelAfterTheFirstEngine: true,
  });
  assert.notEqual(cancelled.competitorTookAt, null, 'the slot is free after a cancelled call');
  assert.ok(enginesStarted(cancelled).length < 2, 'and the cancelled call started no more engines');
  assert.deepEqual(cancelled.slotsAfter, []);
}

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
        [lent, lent],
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

interface TwoCallsAtOneRebuild {
  readonly first: string | null;
  readonly second: string | null;
  readonly entries: StandInEntry[];
  readonly foreignGivenBackAt: number | null;
}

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

export async function testDiagnosticsJoiningAClassRebuildOnOneSlotBothAnswer(): Promise<void> {
  const ran = await twoDiagnosticsAtOneRebuild(1);
  const engines = ran.entries.filter((entry) => entry.event === 'start').map((entry) => entry.operation);
  assert.ok(engines.includes('refresh_class_cache'), `the class cache is rebuilt: ${engines.join(', ')}`);
  assert.match(ran.first ?? '', /Parse Error: stand-in/, `the first call answers: ${engines.join(', ')}`);
  assert.match(ran.second ?? '', /"clean": true/, `the second call answers: ${engines.join(', ')}`);
}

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
