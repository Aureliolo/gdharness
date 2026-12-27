import assert from 'node:assert/strict';
import { readFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { syncSharedGdscript } from '../scripts/sync-shared-gd.js';
import { spawnSyncHidden } from '../src/spawn.js';
import {
  testOurNamesStandAsideForAProjectsClasses,
  testTheClassListIsTheEnginesOwn,
  testTheProjectsClassesStandBesideTheEngines,
} from './engine/class-names.js';
import {
  testAConnectionNamesWhatItReaches,
  testAConnectionPassesWhatItsMethodTakes,
  testASceneTreeSaysWhatTheEngineDidNotRead,
} from './engine/connections.js';
import {
  testAGdignoreStopsTheWalk,
  testANestedProjectStopsTheWalk,
  testTheRunnerListsNoFileOfANestedProject,
  testTheRunnerWalksPastAFolderThatDoesNotOpen,
} from './engine/folder-walks.js';
import {
  testAnOperationLeavesARunningLogAlone,
  testAScriptNamingAnAutoloadCompiles,
  testBinaryScenesAreScenes,
  testInstalledLayout,
  testRefusals,
  testTheAnswerIsTheOperations,
  testTheOperationsSurviveEveryWarning,
} from './engine/headless-operations.js';
import {
  testAFontsFeaturesAreWrittenAsTheEngineReadsThem,
  testAnImportIsJudgedByWhatItWasBuiltFrom,
  testTheImporterIsAskedFirst,
} from './engine/imports.js';
import { testOperations } from './engine/operations-battery.js';
import {
  testAFileClaimingTheSameUidIsNoUse,
  testAReferenceIsMissingOnlyWhereTheEngineMissesIt,
  testAUidIsFollowedBeforeAnyImport,
  testDependencyWalk,
} from './engine/references.js';
import {
  testAnAutoloadIsUsedByItsName,
  testEveryUseIsFound,
  testScriptsAreCompiled,
  testValidationReadsEveryScript,
} from './engine/script-uses.js';
import {
  testAFamilyOfSettingsAnswersWithItsTypes,
  testAFamilySaysWhatTheProjectSets,
  testASettingARunLaysOverIsNotTheProjects,
  testASettingSaysWhatReplacesIt,
} from './engine/settings-answers.js';
import { testTypedGate } from './engine/typed-gate.js';
import { runFixture, SHUT_PORT } from './support/engine/fixtures.js';
import { createProject } from './support/engine/project.js';
import { runScript } from './support/engine/scripts.js';
import { asNumber, asString, get } from './support/json.js';
import { PORT_BAND } from './support/server.js';
import { sweep } from './support/sweep.js';

const tried: string[] = [];

function godotRuns(candidate: string): boolean {
  const probe = spawnSyncHidden(candidate, ['--version'], { encoding: 'utf8', timeout: 60000 });
  const failure: NodeJS.ErrnoException | undefined = probe.error;
  tried.push(`${candidate} -> ${probe.status ?? failure?.code ?? 'no status'}`);
  return probe.status === 0;
}

function resolveGodotPath(): string | null {
  const spellings = (name: string): string[] =>
    process.platform === 'win32' ? [name, `${name}.exe`] : [name];

  return (
    [process.env['GODOT_PATH'], process.env['GODOT'], 'godot']
      .filter((name): name is string => Boolean(name))
      .flatMap(spellings)
      .find(godotRuns) ?? null
  );
}

function testTheReconnectFixtureListensWhereItIsTold(godotPath: string, projectDir: string): void {
  const markerPath = join(projectDir, 'addons', 'gdharness_editor', '.gdharness-version');
  const markerBefore = readFileSync(markerPath, 'utf8');
  const reconnect = runFixture(godotPath, projectDir, 'bridge_reconnect');
  assert.ok(
    asNumber(get(reconnect, 'waited_msec')) >= asNumber(get(reconnect, 'silence_msec')),
    'the client should have been refused before anything answered it',
  );
  assert.equal(asNumber(get(reconnect, 'arrivals')), 2, 'the client should have arrived twice');
  const port = asNumber(get(reconnect, 'port'));
  assert.equal(port, Number(process.env[SHUT_PORT]), 'the fixture should listen on the reserved port');
  assert.ok(
    port >= PORT_BAND.first && port <= PORT_BAND.last,
    `the reserved port ${port} should lie in the band`,
  );
  assert.equal(
    readFileSync(markerPath, 'utf8'),
    markerBefore,
    'the fixture should leave the marker as found',
  );

  assert.equal(Object.keys(CASES).at(-1), 'reconnect', 'reconnect should be the last case');

  const saved = process.env[SHUT_PORT];
  process.env[SHUT_PORT] = 'none';
  try {
    const refused = runScript(godotPath, projectDir, join(projectDir, 'bridge_reconnect.gd'));
    assert.equal(refused.status, 1, 'the fixture should refuse to run without a port');
    assert.match(refused.stderr, /GDHARNESS_TEST_SHUT_PORT/);
    assert.equal(
      readFileSync(markerPath, 'utf8'),
      markerBefore,
      'a refused run should leave the marker as found',
    );
  } finally {
    if (saved === undefined) {
      delete process.env[SHUT_PORT];
    } else {
      process.env[SHUT_PORT] = saved;
    }
  }
}

const CASES: Readonly<Record<string, (godotPath: string, projectDir: string) => void | Promise<void>>> = {
  projectClasses: (godotPath) => {
    testTheProjectsClassesStandBesideTheEngines(godotPath);
  },
  dependencyWalk: testDependencyWalk,
  operations: testOperations,
  gdignore: testAGdignoreStopsTheWalk,
  nestedProject: testANestedProjectStopsTheWalk,
  nestedProjectListed: (godotPath) => {
    testTheRunnerListsNoFileOfANestedProject(godotPath);
  },
  runnerWalks: (godotPath) => {
    testTheRunnerWalksPastAFolderThatDoesNotOpen(godotPath);
  },
  importJudged: testAnImportIsJudgedByWhatItWasBuiltFrom,
  referencesMissing: testAReferenceIsMissingOnlyWhereTheEngineMissesIt,
  uidBeforeImport: testAUidIsFollowedBeforeAnyImport,
  sharedUid: testAFileClaimingTheSameUidIsNoUse,
  laidOver: testASettingARunLaysOverIsNotTheProjects,
  autoloadUses: (godotPath) => {
    testAnAutoloadIsUsedByItsName(godotPath);
  },
  fontFeatures: testAFontsFeaturesAreWrittenAsTheEngineReadsThem,
  importerFirst: (godotPath) => {
    testTheImporterIsAskedFirst(godotPath);
  },
  validationCounts: (godotPath) => {
    testValidationReadsEveryScript(godotPath);
  },
  connectionsReached: (godotPath) => {
    testAConnectionNamesWhatItReaches(godotPath);
  },
  connectionArguments: (godotPath) => {
    testAConnectionPassesWhatItsMethodTakes(godotPath);
  },
  sceneNotRead: (godotPath) => {
    testASceneTreeSaysWhatTheEngineDidNotRead(godotPath);
  },
  everyUse: (godotPath) => {
    testEveryUseIsFound(godotPath);
  },
  scriptCheck: (godotPath) => {
    testScriptsAreCompiled(godotPath);
  },
  overrides: (godotPath) => {
    testASettingSaysWhatReplacesIt(godotPath);
  },
  runningLog: (godotPath) => testAnOperationLeavesARunningLogAlone(godotPath),
  refusals: testRefusals,
  installedLayout: testInstalledLayout,
  settingsFamily: testAFamilyOfSettingsAnswersWithItsTypes,
  familyDefaults: (godotPath) => {
    testAFamilySaysWhatTheProjectSets(godotPath);
  },
  everyWarning: (godotPath) => {
    testTheOperationsSurviveEveryWarning(godotPath);
  },
  answer: (godotPath) => testTheAnswerIsTheOperations(godotPath),
  autoloads: (godotPath) => testAScriptNamingAnAutoloadCompiles(godotPath),
  binaryScenes: testBinaryScenesAreScenes,
  classBases: (godotPath) => {
    testTheClassListIsTheEnginesOwn(godotPath);
  },
  ourNames: (godotPath) => {
    testOurNamesStandAsideForAProjectsClasses(godotPath);
  },
  reconnect: testTheReconnectFixtureListensWhereItIsTold,
};

async function main(): Promise<void> {
  syncSharedGdscript();
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    skipWithoutGodot();
    return;
  }

  const projectDir = createProject(godotPath);
  if (process.argv.includes('typed')) {
    try {
      testTypedGate(godotPath, projectDir);
    } finally {
      sweep(projectDir);
    }
    console.log('typed gate passed');
    return;
  }
  const one = process.argv.indexOf('case');
  if (one !== -1) {
    await runNamedCases(godotPath, projectDir, process.argv.slice(one + 1));
    return;
  }
  const named = process.argv.indexOf('fixture');
  if (named !== -1) {
    runNamedFixture(godotPath, projectDir, process.argv[named + 1]);
    return;
  }
  try {
    await runEveryCase(godotPath, projectDir);
  } finally {
    sweep(projectDir);
  }

  console.log('engine gdscript tests passed');
}

function skipWithoutGodot(): void {
  if (process.env['GDHARNESS_REQUIRE_GODOT']) {
    throw new Error(
      [
        'GDHARNESS_REQUIRE_GODOT is set and no Godot could be run.',
        `GODOT_PATH=${process.env['GODOT_PATH'] ?? '<unset>'} GODOT=${process.env['GODOT'] ?? '<unset>'}`,
        ...tried.map((line) => `  tried ${line}`),
      ].join('\n'),
    );
  }
  console.log('engine gdscript tests skipped (no Godot found)');
}

async function runNamedCases(godotPath: string, projectDir: string, names: string[]): Promise<void> {
  const unknown = names.filter((name) => CASES[name] === undefined);
  if (names.length === 0 || unknown.length > 0) {
    throw new Error(`case needs names from: ${Object.keys(CASES).join(', ')}`);
  }
  try {
    for (const name of names) {
      await CASES[name]?.(godotPath, projectDir);
    }
  } finally {
    sweep(projectDir);
  }
  console.log(`cases ${names.join(', ')} passed`);
}

function runNamedFixture(godotPath: string, projectDir: string, fixture: string | undefined): void {
  if (fixture === undefined) {
    throw new Error('fixture needs the name of a script in test/support/gd, without .gd');
  }
  try {
    console.log(JSON.stringify(runFixture(godotPath, projectDir, fixture)));
  } finally {
    sweep(projectDir);
  }
  console.log(`fixture ${fixture} passed`);
}

async function runEveryCase(godotPath: string, projectDir: string): Promise<void> {
  testTypedGate(godotPath, projectDir);
  runFixture(godotPath, projectDir, 'scene_parse');
  runFixture(godotPath, projectDir, 'operations_serialize');
  const cached = runFixture(godotPath, projectDir, 'patterns_cache');
  for (const claim of [
    'same_pattern_is_one_object',
    'different_patterns_are_not',
    'it_still_matches',
    'it_still_refuses',
  ]) {
    assert.equal(get(cached, claim), true, `${claim}: ${JSON.stringify(cached)}`);
  }
  const included = runFixture(godotPath, projectDir, 'shader_include_cache');
  for (const claim of [
    'missing_before',
    'gained_compiles',
    'held_copy_kept_after_gain',
    'lost_fails',
    'lost_names_the_function',
    'unsaved_edit_kept',
    'relative_gained_compiles',
    'relative_lost_fails',
    'relative_held_copy_kept',
    'missing_include_answered_by_the_engine',
    'odd_spelling_gained_compiles',
    'odd_spelling_held_copy_kept',
    'uid_include_gained_compiles',
    'self_include_loads_nothing_as_an_include',
    'user_include_gained_compiles',
    'deleted_include_fails',
    'deleted_held_copy_kept',
  ]) {
    assert.equal(get(included, claim), true, `${claim}: ${JSON.stringify(included)}`);
  }
  runFixture(godotPath, projectDir, 'runtime_serialize');
  runFixture(godotPath, projectDir, 'runtime_input');
  runFixture(godotPath, projectDir, 'runtime_input_said');
  runFixture(godotPath, projectDir, 'runtime_input_scaled');
  runFixture(godotPath, projectDir, 'runtime_drag');
  runFixture(godotPath, projectDir, 'runtime_offers');
  runFixture(godotPath, projectDir, 'runtime_pad');
  runFixture(godotPath, projectDir, 'runtime_accessibility');
  runFixture(godotPath, projectDir, 'runtime_query');
  runFixture(godotPath, projectDir, 'runtime_view');
  runFixture(godotPath, projectDir, 'runtime_change');
  runFixture(godotPath, projectDir, 'reload_script');
  runFixture(godotPath, projectDir, 'scripts_behind');
  runFixture(godotPath, projectDir, 'hidden_window_flags');
  runFixture(godotPath, projectDir, 'runtime_click');
  runFixture(godotPath, projectDir, 'runtime_click_part');
  runFixture(godotPath, projectDir, 'runtime_click_says');
  runFixture(godotPath, projectDir, 'runtime_typing');
  runFixture(godotPath, projectDir, 'runtime_items');
  runFixture(godotPath, projectDir, 'runtime_hidden');
  runFixture(godotPath, projectDir, 'runtime_toggle');
  runFixture(godotPath, projectDir, 'runtime_words');
  runFixture(godotPath, projectDir, 'runtime_click_control');
  runFixture(godotPath, projectDir, 'runtime_room');
  runFixture(godotPath, projectDir, 'runtime_choose');
  runFixture(godotPath, projectDir, 'runtime_choose_behind');
  runFixture(godotPath, projectDir, 'runtime_wait');
  runFixture(godotPath, projectDir, 'runtime_wait_order');
  runFixture(godotPath, projectDir, 'runtime_signal');
  runFixture(godotPath, projectDir, 'runtime_calls');
  runFixture(godotPath, projectDir, 'runtime_lazy');
  runFixture(godotPath, projectDir, 'runtime_lazy_quit');
  runFixture(godotPath, projectDir, 'runtime_capture');
  runFixture(godotPath, projectDir, 'runtime_clips');
  const follows = runFixture(godotPath, projectDir, 'bridge_follows');
  assert.equal(asNumber(get(follows, 'arrivals')), 2, 'the client should have greeted both servers');
  runFixture(godotPath, projectDir, 'bridge_leftover');
  runFixture(godotPath, projectDir, 'bridge_refusals');
  runFixture(godotPath, projectDir, 'bridge_turned_away');
  // The game announces under the engine's temporary directory and the server looks under Bun's. Both go
  // through the filesystem's own spelling, since Windows gives one side the 8.3 short name.
  const clients = runFixture(godotPath, projectDir, 'runtime_clients');
  assert.equal(
    realpathSync.native(asString(get(clients, 'temp_dir'))),
    realpathSync.native(tmpdir()),
    'the engine and the server should agree on the temporary directory',
  );
  runFixture(godotPath, projectDir, 'input_action');
  for (const [name, run] of Object.entries(CASES)) {
    const began = performance.now();
    await run(godotPath, projectDir);
    console.log(`case ${name} took ${((performance.now() - began) / 1000).toFixed(1)}s`);
  }
}

await main();
