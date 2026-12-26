import assert from 'node:assert/strict';
import { existsSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PROJECTS_FOLDER, SLOTLESS_FOLDER } from '../../src/engine-slots.js';
import { tryOsLock } from '../../src/os-lock.js';
import type { FullMachine } from '../support/regression/full-machine.js';
import {
  engineSpans,
  onAFullMachine,
  projectLocksIn,
  withServersOnAFullMachine,
} from '../support/regression/full-machine.js';
import { sayingOf, untilTrue } from '../support/regression/stand-in-engines.js';
import { OS_LOCK_URL } from '../support/regression/test-command-projects.js';
import { delay, lateAfter } from '../support/regression/waiting.js';

function waitSaid(printed: string): boolean {
  return /^said Waiting/m.test(printed);
}

async function ranToTheEnd(machine: FullMachine, body: string): Promise<string | null> {
  const printed = sayingOf(machine.program(body));
  const ended = await Promise.race([printed.exited, lateAfter(40_000)]);
  return ended === 'late' ? null : printed.text();
}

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

function slotEntries(directory: string): string[] {
  return (folderListing(directory) ?? []).filter(
    (entry) => !entry.startsWith(PROJECTS_FOLDER) && !entry.startsWith(SLOTLESS_FOLDER),
  );
}

const BEHIND_STATUS = JSON.stringify({ resources: [{ path: 'res://behind.png', status: 'changed' }] });

const TINY_PNG_HEX =
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c63000100000500010d0a2db40000000049454e44ae426082';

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

function folderListing(directory: string | undefined): string[] | null {
  if (directory === undefined || !existsSync(directory)) {
    return null;
  }
  return readdirSync(directory, { recursive: true, encoding: 'utf8' }).toSorted();
}
