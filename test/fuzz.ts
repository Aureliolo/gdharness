import { syncSharedGdscript } from '../scripts/sync-shared-gd.js';
import {
  aFailedInstallLeavesTheProjectAsItWas,
  aWholeInstallOutlivesItsCutShortCleanup,
} from './fuzz/addon-installs.js';
import { everyBridgeRequestSettlesOnceWithItsOwnAnswer } from './fuzz/bridge.js';
import { theClassesFollowEveryChangeOfTheScripts } from './fuzz/class-cache.js';
import { theDebuggerStreamIsCutProof } from './fuzz/debugger-stream.js';
import { everyOpenIsServedOrRefusedWithItsCause } from './fuzz/editor-open.js';
import {
  anInheritedSlotServesOneTakeAtATime,
  noOrderOfSlotWaitsHangsARun,
  twoTakersNeverHoldOneSlot,
} from './fuzz/engine-slots.js';
import { aMoveLeavesEveryFileAtOnePath } from './fuzz/file-moves.js';
import { everyFramedRequestSettlesOnceWithItsOwnAnswer } from './fuzz/framed-clients.js';
import {
  everyHeaderSpellingIsRead,
  framesRoundTripUnderAnyChunking,
  junkNeverEscapesTheContract,
  messagesAfterAFaultyBlockStillArrive,
  theCeilingHoldsOnBothSides,
} from './fuzz/framing.js';
import {
  aFoldedErrorCostsTheSameAtEveryFrame,
  aGameLogReadsTheSameWhenInterleavedAndRead,
  aWideFoldSpreadsNoList,
  logsReadTheSameInAnyPieces,
} from './fuzz/game-log.js';
import { junkIsNeverAReport, reportsRoundTrip } from './fuzz/junit-reports.js';
import { theKeeperAnswersEachConnectionOnce } from './fuzz/keeper.js';
import {
  exactlyOneTakerHoldsAStaleLock,
  theLargerKeptCacheSurvivesConcurrentKeeps,
  writersTakeTurnsInTheOrderTheyAsked,
} from './fuzz/locks-and-turns.js';
import { theWalkGivesOnlyWhatItHolds } from './fuzz/port-walk.js';
import { projectFileNeverThrowsOrPollutes, projectFilesRoundTrip } from './fuzz/project-file.js';
import {
  absoluteFormsAreRefusedEverywhere,
  anyPathIsJudgedWithoutThrowing,
  segmentsAreJudgedByWhereTheyLand,
} from './fuzz/project-paths.js';
import { aSequenceOfRenamesKeepsEveryReference } from './fuzz/renames.js';
import { aRunNoteHoldsOnlyItsOwnRun } from './fuzz/run-notes.js';
import {
  aLateWaitEndsAfterHalfAnHour,
  aStalledProcessGetsTheSameReplies,
  everyEndOfARequestIsSaid,
  everyModeIsSaidOnEveryRun,
  noMoreThanFourConnectionsWaitForOneGame,
  onlyTheFiftyLastLateAnswersAreKept,
} from './fuzz/runtime-requests.js';
import { theRetryScheduleHoldsWhateverFails } from './fuzz/scratch-retries.js';
import { aStrangerIsJudgedOnceAndForTheFileAsWritten } from './fuzz/strangers.js';
import { aPlanDependsOnItsUnitsAlone, aSuiteOrderKeepsEveryUnitAndRepeats } from './fuzz/suite-plan.js';
import {
  archivesRoundTrip,
  bytesThatAreNotAnArchiveWriteNothing,
  damagedArchivesFailCleanly,
  hostileEntriesWriteNothing,
} from './fuzz/zip-archives.js';

syncSharedGdscript();
await framesRoundTripUnderAnyChunking();
await everyHeaderSpellingIsRead();
await junkNeverEscapesTheContract();
await messagesAfterAFaultyBlockStillArrive();
theCeilingHoldsOnBothSides();
await projectFileNeverThrowsOrPollutes();
await projectFilesRoundTrip();
await anyPathIsJudgedWithoutThrowing();
await segmentsAreJudgedByWhereTheyLand();
await absoluteFormsAreRefusedEverywhere();
await aRunNoteHoldsOnlyItsOwnRun();
await archivesRoundTrip();
await hostileEntriesWriteNothing();
await bytesThatAreNotAnArchiveWriteNothing();
await damagedArchivesFailCleanly();
await logsReadTheSameInAnyPieces();
await reportsRoundTrip();
await junkIsNeverAReport();
await noOrderOfSlotWaitsHangsARun();
await theWalkGivesOnlyWhatItHolds();
await writersTakeTurnsInTheOrderTheyAsked();
await aPlanDependsOnItsUnitsAlone();
await theLargerKeptCacheSurvivesConcurrentKeeps();
await exactlyOneTakerHoldsAStaleLock();
await aFailedInstallLeavesTheProjectAsItWas();
await aWholeInstallOutlivesItsCutShortCleanup();
await theRetryScheduleHoldsWhateverFails();
await aGameLogReadsTheSameWhenInterleavedAndRead();
aFoldedErrorCostsTheSameAtEveryFrame();
aWideFoldSpreadsNoList();
await theDebuggerStreamIsCutProof();
await aSuiteOrderKeepsEveryUnitAndRepeats();
await anInheritedSlotServesOneTakeAtATime();
await twoTakersNeverHoldOneSlot();
await everyEndOfARequestIsSaid();
await everyModeIsSaidOnEveryRun();
await aStalledProcessGetsTheSameReplies();
await onlyTheFiftyLastLateAnswersAreKept();
await aStrangerIsJudgedOnceAndForTheFileAsWritten();
await theKeeperAnswersEachConnectionOnce();
await noMoreThanFourConnectionsWaitForOneGame();
await aLateWaitEndsAfterHalfAnHour();
await everyBridgeRequestSettlesOnceWithItsOwnAnswer();
await everyFramedRequestSettlesOnceWithItsOwnAnswer('lsp');
await everyFramedRequestSettlesOnceWithItsOwnAnswer('dap');
await aMoveLeavesEveryFileAtOnePath();
await aSequenceOfRenamesKeepsEveryReference();
await theClassesFollowEveryChangeOfTheScripts();
await everyOpenIsServedOrRefusedWithItsCause();

console.log('fuzz properties held');
