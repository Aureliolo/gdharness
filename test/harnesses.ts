#!/usr/bin/env bun

import assert from 'node:assert/strict';
import { homedir } from 'node:os';
import process from 'node:process';
import { HARNESSES } from '../src/harnesses.js';
import { spawnSyncHidden } from '../src/spawn.js';
import {
  testAHarnessIsDetectedByItsOwnDirectory,
  testDetectionNeverReachesOutOfTheProject,
  testEveryCandidateCarriesWhyItIsOffered,
  testEveryHarnessHasAReadablePathOnEveryPlatform,
  testEveryIdIsUniqueAndFindable,
  testEveryInstalledMarkerIsUnderHome,
  testEveryManualStepIsSaidOutLoud,
  testHarnessesSharingAFileAreWrittenOnce,
  testTheSharedSkillFolderIsNoAntigravityProject,
} from './harnesses/detection.js';
import {
  testAConfigIsWrittenWhereTheHarnessLooks,
  testAConfigThatDoesNotParseIsLeftAlone,
  testAConfigWeCannotEditIsDescribedRatherThanTouched,
  testAFileThatHeldOnlyUsIsDeleted,
  testAHarnessWeCannotWriteIsNeverWrittenTo,
  testAnInstallSaysWhatItLaunchedInsteadOf,
  testAnUpgradeKeepsWhatWasPinnedByHand,
  testNothingAlreadyInTheFileIsLost,
  testRemovingTakesOnlyOurEntry,
  testThereIsNothingToReportWhenWeWereNeverThere,
  testWritingTwiceReplacesRatherThanDuplicates,
} from './harnesses/json-configs.js';
import {
  testABunEntryRunsUnderBun,
  testEachShapeIsWrittenAsItsHarnessReadsIt,
  testTheLaunchIsTheSameEverywhere,
  testTheRunnerIsNamedByThePathItWasStartedThrough,
  testTheRunnerRunningUsIsNamedByItsPathRatherThanItsName,
} from './harnesses/launch.js';
import {
  testAnAnnouncementIsReadOnlyFromTheProcessThatWroteIt,
  testAnUnconnectedProjectIsToldTheCommandForEachHarnessFound,
  testTheUpgradeNoteNamesTheConfigRatherThanTheAddons,
  testTheUpgradeNoteNamesTheServerThatIsRunning,
  testTheUpgradeNoteSeparatesTheThreeWaysNothingMoved,
} from './harnesses/notes.js';
import { GIVEN_HOME, HOME } from './harnesses/rig.js';
import {
  testATomlConfigIsWrittenAndCarriesTheGodotPath,
  testATomlOrYamlEntrySaysWhichProjectAndEngineItNames,
  testAYamlConfigKeepsItsComments,
  testCodexMovesItsBrokenMachineWideEntryIntoTheProject,
  testEveryTomlStringReadsBackAsItWasGiven,
} from './harnesses/toml-and-yaml.js';
import { withHome } from './support/cli-home.js';
import { sweep } from './support/sweep.js';

const TESTS = [
  testEveryIdIsUniqueAndFindable,
  testTheLaunchIsTheSameEverywhere,
  testEachShapeIsWrittenAsItsHarnessReadsIt,
  testAConfigIsWrittenWhereTheHarnessLooks,
  testTheRunnerRunningUsIsNamedByItsPathRatherThanItsName,
  testTheRunnerIsNamedByThePathItWasStartedThrough,
  testABunEntryRunsUnderBun,
  testHarnessesSharingAFileAreWrittenOnce,
  testTheSharedSkillFolderIsNoAntigravityProject,
  testEveryHarnessHasAReadablePathOnEveryPlatform,
  testNothingAlreadyInTheFileIsLost,
  testWritingTwiceReplacesRatherThanDuplicates,
  testAnUpgradeKeepsWhatWasPinnedByHand,
  testAnInstallSaysWhatItLaunchedInsteadOf,
  testTheUpgradeNoteNamesTheConfigRatherThanTheAddons,
  testTheUpgradeNoteSeparatesTheThreeWaysNothingMoved,
  testTheUpgradeNoteNamesTheServerThatIsRunning,
  testAnAnnouncementIsReadOnlyFromTheProcessThatWroteIt,
  testAConfigThatDoesNotParseIsLeftAlone,
  testDetectionNeverReachesOutOfTheProject,
  testEveryCandidateCarriesWhyItIsOffered,
  testEveryManualStepIsSaidOutLoud,
  testEveryInstalledMarkerIsUnderHome,
  testAHarnessIsDetectedByItsOwnDirectory,
  testAHarnessWeCannotWriteIsNeverWrittenTo,
  testATomlConfigIsWrittenAndCarriesTheGodotPath,
  testAYamlConfigKeepsItsComments,
  testEveryTomlStringReadsBackAsItWasGiven,
  testCodexMovesItsBrokenMachineWideEntryIntoTheProject,
  testAnUnconnectedProjectIsToldTheCommandForEachHarnessFound,
  testRemovingTakesOnlyOurEntry,
  testAFileThatHeldOnlyUsIsDeleted,
  testThereIsNothingToReportWhenWeWereNeverThere,
  testAConfigWeCannotEditIsDescribedRatherThanTouched,
  testATomlOrYamlEntrySaysWhichProjectAndEngineItNames,
];

// Bun reads the home folder from the environment its process started with, so a change made here
// would leave these tests writing to the real one.
if (GIVEN_HOME === undefined) {
  const { status } = spawnSyncHidden(process.execPath, [import.meta.filename, HOME], {
    env: withHome(process.env, HOME),
    stdio: 'inherit',
  });
  sweep(HOME);
  process.exitCode = status ?? 1;
} else {
  assert.equal(homedir(), HOME, 'the home folder is the stand-in');
  for (const test of TESTS) {
    test();
  }
  console.log(`harness table tests passed for ${HARNESSES.length} harnesses`);
  process.exitCode = 0;
}
