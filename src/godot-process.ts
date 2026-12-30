import type { CallSlot } from './engine-slots.js';
import type { GameLog } from './game-log.js';
import type { RunNetwork } from './netplay/run-network.js';
import type { EditorPlay, RestartedFrom } from './run-record.js';
import type { ChildProcess } from './spawn.js';

export type EndedThrough = 'close' | 'keeper' | 'signal' | 'editor';

export interface GodotProcess {
  pid: number | null;
  log: GameLog;
  transcript: string | null;
  readOffset: number;
  projectPath: string | null;
  savesIn?: string;
  startedAt: number;
  startedAtFound?: boolean;
  startedBy?: number;
  keeper?: string;
  profile?: string;
  bootScene?: string;
  helperOutputFrom?: number;
  endedThrough?: EndedThrough;
  notClosedBecause?: string | undefined;
  notEndedBecause?: string;
  command?: string;
  exitCode: number | null;
  exitSignal: string | null;
  endedAt?: number;
  endedUnwatched?: boolean;
  exitNotTold?: boolean;
  neverStarted?: boolean;
  restartedFrom?: readonly RestartedFrom[];
  pickedUp?: boolean;
  exported?: true;
  shippedRuntime?: true;
  throughEditor: boolean;
  pickedUpPlaying?: boolean;
  consoleLost?: boolean;
  announcedPid?: number;
  announcedBefore?: ReadonlySet<number>;
  slot?: CallSlot;
  slotHanded?: Promise<void>;
  seenPlaying?: boolean;
  play?: EditorPlay;
  gamePid?: number;
  errorReport?: string | null;
  errorReportOffset?: number;
  treeReadFor?: string;
  consoleFromReport?: boolean;
  boundaryInReportSince?: number;
  outOfSight?: true;
  idleStopped?: number;
  endedHere?: string | null;
  brokeOn: string | null;
  network?: RunNetwork;
}

export interface SpawnedGame extends GodotProcess {
  process: ChildProcess;
  throughEditor: false;
}
