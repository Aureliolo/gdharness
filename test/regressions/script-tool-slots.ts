import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EngineSlots, SLOT_COUNT_VARIABLE, SLOTS_VARIABLE } from '../../src/engine-slots.js';
import { tryOsLock } from '../../src/os-lock.js';
import { assertHolds } from '../support/json.js';
import { textOf } from '../support/json-rpc.js';
import { operationStandIn, standInEntries } from '../support/regression/operation-stand-in.js';
import { cameTrue, isHeld } from '../support/regression/stand-in-engines.js';
import { reservePort, ServerProcess } from '../support/server.js';
import { leftInSlots } from '../support/slots.js';
import { sweep } from '../support/sweep.js';

export async function testScriptDiagnosticsAnswersWithEverySlotHeld(): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-diagnose-full-'));
  const slots = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-diagnose-full-slots-'));
  const logFile = join(project, 'stand-in.log');
  try {
    writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
    for (const name of ['a', 'broken', 'c']) {
      writeFileSync(join(project, `${name}.gd`), 'extends Node\n');
    }
    writeFileSync(logFile, '');
    const holder = new EngineSlots(slots, 1);
    assert.notEqual(holder.takeFree(), null, 'the one slot is held');
    const server = new ServerProcess({
      env: {
        [SLOTS_VARIABLE]: slots,
        [SLOT_COUNT_VARIABLE]: '1',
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
          60_000,
        ),
      );
      assert.match(said ?? '', /Parse Error: stand-in/);
      const started = standInEntries(logFile).filter((entry) => entry.event === 'start');
      assert.deepEqual(
        started.map((entry) => [entry.operation, entry.held]),
        [
          ['check_scripts', undefined],
          ['check_warnings', undefined],
        ],
        'both engines run on no slot',
      );
    } finally {
      await server.stop();
      holder.releaseAll();
    }
  } finally {
    sweep(project);
    sweep(slots);
  }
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

export async function testDiagnosticsJoiningAClassRebuildBothAnswerWithEverySlotHeld(): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-diagnose-rebuild-'));
  const slots = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-diagnose-rebuild-slots-'));
  const logFile = join(project, 'stand-in.log');
  try {
    writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
    for (const name of ['a', 'broken', 'c']) {
      writeFileSync(join(project, `${name}.gd`), 'extends Node\n');
    }
    writeFileSync(logFile, '');
    const holder = new EngineSlots(slots, 1);
    assert.notEqual(holder.takeFree(), null, 'the one slot is held');
    const server = new ServerProcess({
      env: {
        [SLOTS_VARIABLE]: slots,
        [SLOT_COUNT_VARIABLE]: '1',
        GODOT_PATH: operationStandIn(),
        GDH_STAND_IN_LOG: logFile,
        GDH_STAND_IN_PAUSE_MS: '1500',
        GDHARNESS_BRIDGE_PORT: String(await reservePort()),
        GDHARNESS_LSP_PORT: String(await reservePort()),
      },
    });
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
      writeFileSync(join(project, 'fresh.gd'), 'class_name Fresh\nextends Node\n');
      const second = diagnose('c.gd');
      const [firstSaid, secondSaid] = await Promise.all([first, second]);
      const engines = standInEntries(logFile)
        .filter((entry) => entry.event === 'start')
        .map((entry) => entry.operation);
      assert.ok(engines.includes('refresh_class_cache'), `the class cache is rebuilt: ${engines.join(', ')}`);
      assert.match(firstSaid ?? '', /Parse Error: stand-in/, `the first call answers: ${engines.join(', ')}`);
      assertHolds(secondSaid ?? '', { clean: true }, `the second call answers: ${engines.join(', ')}`);
    } finally {
      await server.stop();
      holder.releaseAll();
    }
  } finally {
    sweep(project);
    sweep(slots);
  }
}
