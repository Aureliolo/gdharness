import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EngineSlots, SLOT_COUNT_VARIABLE, SLOTS_VARIABLE } from '../../src/engine-slots.js';
import { asArray, asNumber, get, text } from '../support/json.js';
import { contentOf } from '../support/json-rpc.js';
import { operationStandIn, standInEntries } from '../support/regression/operation-stand-in.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { reservePort, ServerProcess } from '../support/server.js';
import { leftInSlots } from '../support/slots.js';
import { sweep } from '../support/sweep.js';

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

export async function testABrokenBaseIsNamedOnceForEverySuiteUsingIt(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names nothing usable.');
    }
    console.log('broken base regression skipped (Godot not found)');
    return;
  }
  await withATestRunOnAFullMachine(
    godotPath,
    (project) => {
      writeFileSync(
        join(project, 'project.godot'),
        'config_version=5\n\n[debug]\n\ngdscript/warnings/shadowed_variable=2\n',
      );
      withGdUnitFound(project);
      writeFileSync(
        join(project, 'tally.gd'),
        'extends RefCounted\n\nvar count: int = 0\n\n\nfunc add(count: int) -> int:\n\treturn count\n',
      );
      mkdirSync(join(project, 'tests'));
      for (const name of ['first', 'second', 'third']) {
        writeFileSync(
          join(project, 'tests', `${name}_test.gd`),
          `extends GdUnitTestSuite\n\nconst Tally = preload("res://tally.gd")\n\n\n${TEST_ONE}`,
        );
      }
    },
    async (ask) => {
      const { note, json } = await ask();
      assert.match(note, /res:\/\/tally\.gd:6 .*shadowing/, note);
      assert.equal(get(json, 'runStarted'), false, note);
      assert.deepEqual(
        asArray(get(json, 'scriptErrors')).map(
          (error) => `${text(get(error, 'path'))}:${asNumber(get(error, 'line'))}`,
        ),
        ['res://tally.gd:6'],
        'the script at fault is compiled and named once, however many suites load it',
      );
      assert.deepEqual(
        asArray(get(json, 'failedThroughDependency')).map(String).toSorted(),
        ['res://tests/first_test.gd', 'res://tests/second_test.gd', 'res://tests/third_test.gd'],
        note,
      );
    },
  );
}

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
