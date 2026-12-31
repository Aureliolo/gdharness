#!/usr/bin/env node

import process from 'node:process';
import { syncSharedGdscript } from '../scripts/sync-shared-gd.js';
import { spawnSyncHidden } from '../src/spawn.js';
import {
  testAnimationEditsLandWhereKept,
  testSceneAnimation,
  testTilesDrawWhatTheyName,
} from './editor/animations-and-tiles.js';
import {
  testARenameFollowsTheEngine,
  testAutoReloadKeepsUnsavedEdits,
  testAutoReloadLeavesAGoneScene,
  testAutoReloadMissesNoWrite,
} from './editor/auto-reload-and-renames.js';
import {
  testAChangedUidIsReadByTheRescan,
  testAClassReloadedOnceItsBaseExistsReachesItsUsers,
  testAClassWrittenUnderTheEditorNeedsARescan,
  testAMemberRenameWaitsForTheClassesItTypesBy,
  testAMethodAddedToAnAnalysedTypeIsPickedUp,
  testAMethodScriptEditAddsIsSeenByTheEditor,
  testAnEnumMemberAddedToAHeldTypeIsPickedUp,
} from './editor/classes-and-reloads.js';
import {
  testABreakpointHoldsForEveryPlay,
  testAnAdapterIsBoundAgainInPlace,
  testAnErrorTheGameBrokeOnIsReported,
  testAnEvaluateNamesAGlobalClassThatDoesNotParse,
  testDebugging,
} from './editor/debugging.js';
import {
  testAChangeOfTypeThroughAFileLinkKeepsTheLink,
  testAConnectionPutBackThroughAFileLinkKeepsTheLink,
  testAKinSceneThatIsAFileLinkKeepsItsLink,
  testASaveThroughAFileLinkToAnotherNameIsMade,
  testAWriteThroughTheEditorBehindALinkOutIsRefused,
} from './editor/file-links.js';
import { testLanguageServer, testTheLspCommandBridgesToTheEditor } from './editor/language-server.js';
import { testA3DLevelIsBuiltInTheEditor } from './editor/level-building.js';
import {
  testAPathWritesOneComponent,
  testASetIsReadBack,
  testAValueTheSceneCannotHoldIsRefused,
  testSceneSignals,
  testSignalsAreTheFilesOwn,
  testValuesSurviveBeingRead,
} from './editor/node-values-and-signals.js';
import { testEditorSettingsMessagesAndThePanel } from './editor/panel.js';
import { testCodeWithNoSceneReachesTheEditorAndItsPauseSwitch } from './editor/pause-and-run.js';
import {
  testAnEditDoesNotReachTheRunningGame,
  testAPlayedGameIsProfiled,
  testAPlayedRunsConsoleArrivesOnItsOwn,
  testEditorRestart,
  testTheDebuggerGetsAPortOfItsOwn,
  testTheGameIsHandedItsOwnArguments,
} from './editor/played-games.js';
import {
  testAHeldGameIsStillHeldForTheReplacement,
  testAPlayedRunOutlivesTheServerUnderIt,
} from './editor/played-run-handover.js';
import {
  testAClassTheEditorCannotSee,
  testACreatedClassIsOneTheEditorSees,
  testAPresetAddedBesideTheEditorIsNoted,
  testAReimportGoesThroughTheEditor,
  testAReimportTakesInFilesTheEditorHasNotSeen,
  testARescanDropsAClassWhoseScriptIsGone,
  testARescanKeepsWhatTheRebuildWrote,
  testARunImportsThroughTheEditorFirst,
  testAScanWritesTheCacheFromTheEditor,
  testASettingReadFromTheEditor,
  testEditorRescan,
  testTheClassCheckKnowsWhichProjectItIsAbout,
} from './editor/rescans-imports-and-settings.js';
import {
  testABuiltInResourceIsReadWithWhatItHolds,
  testAShaderParameterIsUnsetInTheEditor,
  testAShaderReadSeesAGainedIncludeFunctionInTheEditor,
  testAShaderReadSeesALostIncludeFunctionInTheEditor,
  testAThemeBaseTheEngineRefusesIsRefusedWithItsReasonInTheEditor,
  testResources,
  testResourcesOnNodes,
} from './editor/resources-and-shaders.js';
import {
  testAPlayIsItsOwn,
  testNoDebuggerSessionIsActiveWithNoGame,
  testRuntime,
} from './editor/running-game.js';
import {
  testACaptureOfASceneThatDoesNotLoadIsRefusedFirst,
  testASaveFromTheEditorIsAskedByName,
  testAShownSceneIsSavedAsTheEditorHoldsIt,
} from './editor/saves-and-captures.js';
import {
  testAMovedNodeKeepsItsPathsInTheEditor,
  testASceneIsEditedAsSavedInTheEditor,
  testASceneKeepsItsOwnValuesInTheEditor,
  testAScenesInstancedAndPlaced,
} from './editor/scene-instances-and-moves.js';
import {
  testABatchIsWrittenToAnOpenSceneWholeOrNotAtAll,
  testABranchIsSavedAsItsOwnScene,
  testACreateMakesWhatWasAsked,
  testALargeValueCrossesTheEditorsSocket,
  testAWriteBesideAViewportTextureSaysNothingOfItsPath,
  testSceneNodes,
} from './editor/scene-nodes.js';
import { testTheOpenSceneIsReadWithItsUnsavedChanges } from './editor/scene-reading.js';
import { testCtrlZTakesBackAWriteAndPutsItAgain } from './editor/undo.js';
import { testTheOpenEditorIsReadAndDriven } from './editor/workspace.js';
import {
  testABakeReadsOnlyItsOwnScene,
  testAHeldSceneIsWrittenFromItsFile,
  testAMoveBringsTheEditorAlong,
  testAnEditInTheEditorIsKept,
  testAReloadedScriptIsNotWrittenBackByTheNextSave,
  testAScanWaitsOutAProgressTask,
  testAWriteKeepsWhatTheSceneComesFrom,
  testAWriteWaitsForTheEditorsScan,
} from './editor/writes-beside-the-editor.js';
import { type Editor, timedCase, withEditor } from './support/editor/session.js';

function godotRuns(candidate: string): boolean {
  const probe = spawnSyncHidden(candidate, ['--version'], { encoding: 'utf8', timeout: 60000 });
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

async function main(): Promise<void> {
  syncSharedGdscript();
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT'] === '1') {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and no Godot answered --version.');
    }
    console.log('editor tests skipped (no Godot found)');
    return;
  }

  const CASES: [string, (editor: Editor) => Promise<void>][] = [
    ['testSceneNodes', testSceneNodes],
    ['testTheOpenSceneIsReadWithItsUnsavedChanges', testTheOpenSceneIsReadWithItsUnsavedChanges],
    [
      'testAWriteBesideAViewportTextureSaysNothingOfItsPath',
      testAWriteBesideAViewportTextureSaysNothingOfItsPath,
    ],
    ['testALargeValueCrossesTheEditorsSocket', testALargeValueCrossesTheEditorsSocket],
    ['testABranchIsSavedAsItsOwnScene', testABranchIsSavedAsItsOwnScene],
    ['testABatchIsWrittenToAnOpenSceneWholeOrNotAtAll', testABatchIsWrittenToAnOpenSceneWholeOrNotAtAll],
    ['testValuesSurviveBeingRead', testValuesSurviveBeingRead],
    ['testAValueTheSceneCannotHoldIsRefused', testAValueTheSceneCannotHoldIsRefused],
    ['testAPathWritesOneComponent', testAPathWritesOneComponent],
    ['testSceneSignals', testSceneSignals],
    ['testSceneAnimation', testSceneAnimation],
    ['testResources', testResources],
    ['testABuiltInResourceIsReadWithWhatItHolds', testABuiltInResourceIsReadWithWhatItHolds],
    [
      'testAThemeBaseTheEngineRefusesIsRefusedWithItsReasonInTheEditor',
      testAThemeBaseTheEngineRefusesIsRefusedWithItsReasonInTheEditor,
    ],
    ['testResourcesOnNodes', testResourcesOnNodes],
    ['testAWriteKeepsWhatTheSceneComesFrom', testAWriteKeepsWhatTheSceneComesFrom],
    ['testAHeldSceneIsWrittenFromItsFile', testAHeldSceneIsWrittenFromItsFile],
    ['testAMoveBringsTheEditorAlong', testAMoveBringsTheEditorAlong],
    ['testAnEditInTheEditorIsKept', testAnEditInTheEditorIsKept],
    ['testASetIsReadBack', testASetIsReadBack],
    ['testAWriteWaitsForTheEditorsScan', testAWriteWaitsForTheEditorsScan],
    ['testAScanWaitsOutAProgressTask', testAScanWaitsOutAProgressTask],
    ['testSignalsAreTheFilesOwn', testSignalsAreTheFilesOwn],
    ['testAnimationEditsLandWhereKept', testAnimationEditsLandWhereKept],
    ['testTilesDrawWhatTheyName', testTilesDrawWhatTheyName],
    ['testABakeReadsOnlyItsOwnScene', testABakeReadsOnlyItsOwnScene],
    ['testA3DLevelIsBuiltInTheEditor', testA3DLevelIsBuiltInTheEditor],
    ['testAWriteThroughTheEditorBehindALinkOutIsRefused', testAWriteThroughTheEditorBehindALinkOutIsRefused],
    ['testAKinSceneThatIsAFileLinkKeepsItsLink', testAKinSceneThatIsAFileLinkKeepsItsLink],
    ['testAChangeOfTypeThroughAFileLinkKeepsTheLink', testAChangeOfTypeThroughAFileLinkKeepsTheLink],
    [
      'testAConnectionPutBackThroughAFileLinkKeepsTheLink',
      testAConnectionPutBackThroughAFileLinkKeepsTheLink,
    ],
    ['testASaveThroughAFileLinkToAnotherNameIsMade', testASaveThroughAFileLinkToAnotherNameIsMade],
    ['testACreateMakesWhatWasAsked', testACreateMakesWhatWasAsked],
    ['testEditorRescan', testEditorRescan],
    ['testCtrlZTakesBackAWriteAndPutsItAgain', testCtrlZTakesBackAWriteAndPutsItAgain],
    ['testAReimportGoesThroughTheEditor', testAReimportGoesThroughTheEditor],
    ['testAReimportTakesInFilesTheEditorHasNotSeen', testAReimportTakesInFilesTheEditorHasNotSeen],
    ['testARunImportsThroughTheEditorFirst', testARunImportsThroughTheEditorFirst],
    ['testAClassTheEditorCannotSee', testAClassTheEditorCannotSee],
    ['testACreatedClassIsOneTheEditorSees', testACreatedClassIsOneTheEditorSees],
    ['testAScanWritesTheCacheFromTheEditor', testAScanWritesTheCacheFromTheEditor],
    ['testARescanKeepsWhatTheRebuildWrote', testARescanKeepsWhatTheRebuildWrote],
    ['testARescanDropsAClassWhoseScriptIsGone', testARescanDropsAClassWhoseScriptIsGone],
    ['testTheClassCheckKnowsWhichProjectItIsAbout', testTheClassCheckKnowsWhichProjectItIsAbout],
    ['testASettingReadFromTheEditor', testASettingReadFromTheEditor],
    ['testAPresetAddedBesideTheEditorIsNoted', testAPresetAddedBesideTheEditorIsNoted],
    ['testLanguageServer', testLanguageServer],
    ['testTheLspCommandBridgesToTheEditor', testTheLspCommandBridgesToTheEditor],
    ['testAClassWrittenUnderTheEditorNeedsARescan', testAClassWrittenUnderTheEditorNeedsARescan],
    ['testAMethodAddedToAnAnalysedTypeIsPickedUp', testAMethodAddedToAnAnalysedTypeIsPickedUp],
    ['testAMethodScriptEditAddsIsSeenByTheEditor', testAMethodScriptEditAddsIsSeenByTheEditor],
    ['testAScenesInstancedAndPlaced', testAScenesInstancedAndPlaced],
    ['testASceneKeepsItsOwnValuesInTheEditor', testASceneKeepsItsOwnValuesInTheEditor],
    ['testAReloadedScriptIsNotWrittenBackByTheNextSave', testAReloadedScriptIsNotWrittenBackByTheNextSave],
    ['testAShaderParameterIsUnsetInTheEditor', testAShaderParameterIsUnsetInTheEditor],
    [
      'testAShaderReadSeesAGainedIncludeFunctionInTheEditor',
      testAShaderReadSeesAGainedIncludeFunctionInTheEditor,
    ],
    [
      'testAShaderReadSeesALostIncludeFunctionInTheEditor',
      testAShaderReadSeesALostIncludeFunctionInTheEditor,
    ],
    ['testAMovedNodeKeepsItsPathsInTheEditor', testAMovedNodeKeepsItsPathsInTheEditor],
    ['testASceneIsEditedAsSavedInTheEditor', testASceneIsEditedAsSavedInTheEditor],
    ['testAnEnumMemberAddedToAHeldTypeIsPickedUp', testAnEnumMemberAddedToAHeldTypeIsPickedUp],
    [
      'testAClassReloadedOnceItsBaseExistsReachesItsUsers',
      testAClassReloadedOnceItsBaseExistsReachesItsUsers,
    ],
    ['testAChangedUidIsReadByTheRescan', testAChangedUidIsReadByTheRescan],
    ['testAMemberRenameWaitsForTheClassesItTypesBy', testAMemberRenameWaitsForTheClassesItTypesBy],
    ['testARenameFollowsTheEngine', testARenameFollowsTheEngine],
    ['testAutoReloadMissesNoWrite', testAutoReloadMissesNoWrite],
    ['testAutoReloadKeepsUnsavedEdits', testAutoReloadKeepsUnsavedEdits],
    ['testAutoReloadLeavesAGoneScene', testAutoReloadLeavesAGoneScene],
    ['testTheOpenEditorIsReadAndDriven', testTheOpenEditorIsReadAndDriven],
    ['testEditorSettingsMessagesAndThePanel', testEditorSettingsMessagesAndThePanel],
    [
      'testCodeWithNoSceneReachesTheEditorAndItsPauseSwitch',
      testCodeWithNoSceneReachesTheEditorAndItsPauseSwitch,
    ],
    ['testAShownSceneIsSavedAsTheEditorHoldsIt', testAShownSceneIsSavedAsTheEditorHoldsIt],
    ['testACaptureOfASceneThatDoesNotLoadIsRefusedFirst', testACaptureOfASceneThatDoesNotLoadIsRefusedFirst],
    ['testASaveFromTheEditorIsAskedByName', testASaveFromTheEditorIsAskedByName],
    ['testAPlayedRunsConsoleArrivesOnItsOwn', testAPlayedRunsConsoleArrivesOnItsOwn],
    ['testDebugging', testDebugging],
    ['testRuntime', testRuntime],
    ['testAPlayIsItsOwn', testAPlayIsItsOwn],
    ['testAnEditDoesNotReachTheRunningGame', testAnEditDoesNotReachTheRunningGame],
    ['testNoDebuggerSessionIsActiveWithNoGame', testNoDebuggerSessionIsActiveWithNoGame],
    ['testAPlayedGameIsProfiled', testAPlayedGameIsProfiled],
    ['testTheDebuggerGetsAPortOfItsOwn', testTheDebuggerGetsAPortOfItsOwn],
    ['testTheGameIsHandedItsOwnArguments', testTheGameIsHandedItsOwnArguments],
    ['testAnErrorTheGameBrokeOnIsReported', testAnErrorTheGameBrokeOnIsReported],
    ['testABreakpointHoldsForEveryPlay', testABreakpointHoldsForEveryPlay],
    ['testAnAdapterIsBoundAgainInPlace', testAnAdapterIsBoundAgainInPlace],
    ['testEditorRestart', testEditorRestart],
    ['testAnEvaluateNamesAGlobalClassThatDoesNotParse', testAnEvaluateNamesAGlobalClassThatDoesNotParse],
  ];

  const OWN_PAIR: [string, (godotPath: string) => Promise<void>][] = [
    ['testAPlayedRunOutlivesTheServerUnderIt', testAPlayedRunOutlivesTheServerUnderIt],
    ['testAHeldGameIsStillHeldForTheReplacement', testAHeldGameIsStillHeldForTheReplacement],
  ];
  const wanted = process.argv.slice(2).map((argument) => argument.toLowerCase());
  const picked = <T>(from: [string, T][]): [string, T][] =>
    wanted.length === 0
      ? from
      : from.filter(([name]) => wanted.some((word) => name.toLowerCase().includes(word)));
  const chosen = picked(CASES);
  const alone = picked(OWN_PAIR);
  if (chosen.length === 0 && alone.length === 0) {
    throw new Error(`No editor case is named ${process.argv.slice(2).join(' ')}.`);
  }
  const total = CASES.length + OWN_PAIR.length;
  if (chosen.length + alone.length !== total) {
    console.log(
      `running ${chosen.length + alone.length} of ${total} editor cases, out of their usual company`,
    );
  }

  if (chosen.length > 0) {
    await withEditor(godotPath, async (editor) => {
      for (const [name, run] of chosen) {
        await timedCase(name, async () => {
          await run(editor);
        });
      }
    });
  }
  for (const [name, run] of alone) {
    await timedCase(name, async () => {
      await run(godotPath);
    });
  }

  console.log(`editor tests passed (${chosen.length + alone.length})`);
}

await main();
