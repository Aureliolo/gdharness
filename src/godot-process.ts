import type { CallSlot } from './engine-slots.js';
import type { GameLog } from './game-log.js';
import type { EditorPlay, RestartedFrom } from './run-record.js';
import type { ChildProcess } from './spawn.js';

export type EndedThrough = 'close' | 'keeper' | 'signal' | 'editor';

export interface GodotProcess {
  /**
   * A spawned run is its keeper's child so a harness killing the server's tree does not take it, and a number is what is
   * left to ask after it or end it with. Null only for a game the editor plays.
   */
  pid: number | null;
  log: GameLog;
  /**
   * Both streams of a spawned run are written here rather than down a pipe, so the output survives the server and the
   * game never blocks on a gone reader. Null for a game the editor plays.
   */
  transcript: string | null;
  readOffset: number;
  /** Every server on a machine shares a runtime directory, so naming the run's project shows a reported run is not silently this project's. */
  projectPath: string | null;
  /** With the project it is the run's place: a start ends the run of its own place and goes beside the others. */
  savesIn?: string;
  startedAt: number;
  /** True when `startedAt` is when this server found the run, not when its start was asked for, so it says nothing of which processes are too old. */
  startedAtFound?: boolean;
  /**
   * When the pid was handed back. A windowed run on Windows goes through a helper compiled on first use, so on a loaded
   * runner the engine began more than the window after `startedAt` and a stop refused it as started too late.
   */
  startedBy?: number;
  keeper?: string;
  /** Held on the run as well as in its note, because a stop takes the note away and the profile is still wanted after it. */
  profile?: string;
  /** The scene a start of this server ran, which its boot is noted and read under. See `MAIN_SCENE`. */
  bootScene?: string;
  /** How long the helper's output was when the play began, so what it says of this game is told from an earlier one. */
  helperOutputFrom?: number;
  /** Said in the stop's answer, because a caller checking a stop looks there and not in the run's log. */
  endedThrough?: EndedThrough;
  notClosedBecause?: string | undefined;
  notEndedBecause?: string;
  /** With its project and start it says a pid still means this run before anything is signalled (`judgeRun`). Absent for a played run. */
  command?: string;
  exitCode: number | null;
  /** Its own field rather than a stand-in code, because every stand-in is one some program can exit with: -1 is also what a crash leaves on Windows. */
  exitSignal: string | null;
  /** Absent wherever nobody saw the moment, since when a server first noticed a run was over is not when it ended. */
  endedAt?: number;
  /**
   * True for a run found over with no exit code collected here, because nothing here held it. Said rather than guessed,
   * because a guessed zero reads as a run that finished its work. `endedWithoutACode` says which of the two it was.
   */
  endedUnwatched?: boolean;
  /** True for a run that ended in a process its game restarted itself into, on a platform that tells an exit code only to a parent. */
  exitNotTold?: boolean;
  /** Its own exit code is then in `exitCode`, which is not the engine's, so an answer gives none. */
  neverStarted?: boolean;
  /** Processes that carried a spawned run before `pid`, oldest first, each restarted into the next (`OS.set_restart_on_exit`). */
  restartedFrom?: readonly RestartedFrom[];
  /** Read back from a note another server left, which `endedWithoutACode` needs to say whose the missing exit code was. */
  pickedUp?: boolean;
  /** True for an exported build, which runs with no `--path` and no debugger. */
  exported?: true;
  throughEditor: boolean;
  /** A reconnect takes the adapter buffer with the old server, so the log begins where this server picked the run up. Said in the answer, because a short log reads as a quiet run. */
  pickedUpPlaying?: boolean;
  /** That adapter is the only source of such a run's console and its loss is silent, so it is written down rather than left to the reader. */
  consoleLost?: boolean;
  /**
   * Played run: its only process, since the editor is not always right that it is up. Spawned run: not always `pid`,
   * since the Windows console build wraps the engine as a child. A recycled number reads as alive, as the record gives
   * anyway, so this corrects a wrong yes and never invents one. `announcedBefore` lets a later tie tell this run's game apart.
   */
  announcedPid?: number;
  announcedBefore?: ReadonlySet<number>;
  /** The editor's game is its child, so its lock names the game, which frees it by ending. Given back unhanded when the start's wait ends with no tie. */
  slot?: CallSlot;
  slotHanded?: Promise<void>;
  /** Until the editor has reported playing, its saying "not playing" is a play still on its way rather than a game gone. */
  seenPlaying?: boolean;
  /** What tells a played run that has ended from a new play the editor has begun since, which its saying "playing" does not. */
  play?: EditorPlay;
  /** The engine under the Windows console wrapper, for a project whose game announces nothing. Found by command line and kept, since reading the tree lists every process. */
  gamePid?: number;
  /**
   * The runtime addon writes the engine's error reports and prints here for a played run, since the editor's stderr is
   * unread and the debug adapter relays prints and not reports. Null for a run with no report to be found.
   */
  errorReport?: string | null;
  errorReportOffset?: number;
  /** The announced games the process tree was last read to tie this run among. See [tieThePlayedGame]. */
  treeReadFor?: string;
  /**
   * The two sources reach the server at separate moments, so a warning raised in `_ready` came out after a later print.
   * From the announcing line the report carries the prints too and is the one source, and the adapter's copies are dropped.
   */
  consoleFromReport?: boolean;
  boundaryInReportSince?: number;
  /** True for a run headless or on the hidden desktop, the only kind the server stops as forgotten. */
  outOfSight?: true;
  /** The minutes of no call after which the server stopped this run as forgotten. */
  idleStopped?: number;
  /** A run that vanished and a run this tool killed look the same from outside, so the one party that knows says which. */
  endedHere?: string | null;
  /** Held so it is written down once: the adapter goes on reporting the same stop while the game sits at it. */
  brokeOn: string | null;
}

export interface SpawnedGame extends GodotProcess {
  process: ChildProcess;
  throughEditor: false;
}
