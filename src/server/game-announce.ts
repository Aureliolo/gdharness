/** Waiting for a started game to announce itself, and what it says about how it ended. */

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { halfAsLongAgain } from '../boot-note.js';
import type { StoppedAt } from '../dap_client.js';
import { desktopBoxEnding, isBoxVerdict } from '../desktop.js';
import { editorHelperEntries } from '../editor-log.js';
import type { EndedThrough, GodotProcess } from '../godot-process.js';
import { announcedSince, CONSOLE_BOUNDARY, type RuntimeEndpoint } from '../runtime-client.js';
import type { GodotServer } from '../server.js';
import { RUNTIME_SCRIPT } from '../setup.js';
import { theRunsAmong } from './game-adopt.js';
import { drainTranscript } from './game-spawn.js';
import { type Ending, stopWaitMs } from './game-stop.js';
import { runtimeStaleNote } from './notes.js';
import { stillRunning } from './run-facts.js';
import { isTheGameOf, tie } from './run-identity.js';
import { RUN_POLL_MS, runStillGoing } from './run-polling.js';
import { keptHold, theEditorsSessionStoppedOn } from './runtime-calls.js';

/** The pid is null for an editor-played game that never announced one, the one run with no number. */
export interface EndedRun {
  readonly pid: number | null;
  readonly ending: Ending;
  readonly through?: EndedThrough;
  readonly notClosedBecause?: string;
  readonly notEndedBecause?: string;
}

/** The answer is the only place this survives, since the run's log is replaced by the new run's. */
export function previousRunHow(ended: EndedRun | null): {
  endedPreviousRunThrough?: EndedThrough;
  previousRunLeftBecause?: string;
  previousRunNotClosedBecause?: string;
} {
  if (ended === null) {
    return {};
  }
  return {
    ...(ended.through === undefined || ended.ending === 'refused'
      ? {}
      : { endedPreviousRunThrough: ended.through }),
    ...(ended.ending === 'refused' && ended.notEndedBecause !== undefined
      ? { previousRunLeftBecause: ended.notEndedBecause }
      : {}),
    ...(ended.notClosedBecause === undefined ? {} : { previousRunNotClosedBecause: ended.notClosedBecause }),
  };
}

/** Absent for a run nothing was signalled for and for one still running, which `previousRunLeft` names. */
export function endedPreviousRun(ended: EndedRun | null): number | true | undefined {
  if (ended?.ending !== 'gone') {
    return undefined;
  }
  return ended.pid ?? true;
}

export function previousRunLeft(ended: EndedRun | null): number | undefined {
  return (ended?.ending === 'refused' || ended?.ending === 'lingering') && ended.pid !== null
    ? ended.pid
    : undefined;
}

export function endedToStartThis(ended: EndedRun | null): string {
  if (ended === null) {
    return '';
  }
  const which =
    ended.pid === null ? 'The game the editor was playing' : `The run that was going, pid ${ended.pid},`;
  if (ended.ending === 'refused') {
    return ` ${which} was not ended: that pid no longer answers as the process the run was started as, so nothing was signalled. If it is still the game, it is running beside this one and you have to end it yourself. If it is not, it belongs to something else.`;
  }
  if (ended.ending === 'unreached') {
    return ` ${which} was not ended here: the editor could not be asked to stop it. The editor stops a play before starting the next, so it is not running beside this one if this start reached the editor.`;
  }
  if (ended.ending === 'lingering') {
    return ` ${which} was told to end to start this one and was still running ${stopWaitMs() / 1000} seconds later, so it is running beside this one: editor_status says when it has gone.`;
  }
  return ` ${which} was ended to start this one. Its output is no longer what editor_output answers about.`;
}

export interface AnnounceBudget {
  readonly ms: number;
  readonly sizedToMs?: number;
  readonly scene: string;
}

/**
 * A game an editor plays has the editor's helper, so the verdict is also put in the run's log, which editor_output answers from.
 */
export function boxThatEndedTheGame(
  run: Pick<GodotProcess, 'throughEditor' | 'projectPath' | 'helperOutputFrom' | 'log'> | null,
): string | null {
  if (run === null) {
    return null;
  }
  const viaEditor = run.throughEditor && run.projectPath !== null;
  const printed = viaEditor
    ? editorHelperEntries(run.projectPath ?? '', run.helperOutputFrom ?? 0)
    : run.log.all;
  // The editor's helper output holds the editor's own console. The game's output is the run's log from where the play began.
  const ending = desktopBoxEnding(
    printed,
    viaEditor ? run.log.all.filter((entry) => !isBoxVerdict(entry.text)) : undefined,
  );
  if (ending !== null && run.throughEditor && !run.log.all.some((entry) => entry.text === ending)) {
    run.log.record('error', ending);
  }
  return ending;
}

interface AfterWaiting {
  readonly addon: boolean;
  readonly budgetMs: number;
  readonly sizedToMs?: number;
  readonly heldAt: StoppedAt | null;
  readonly running: boolean;
  /** A caller asking for long work before the first frame has bought the delay, so the note names it as a reason. */
  readonly withArgs: boolean;
  /** Decides what a runtime call naming no project meets before the game announces: a refusal or another project's game. */
  readonly servesAProject: boolean;
  /** `running` is true either way within the play's grace, so this says whether the editor has started it yet. */
  readonly playingSeen?: boolean;
  /** A game that quits the frame after its runtime came up takes its announcement away before the wait looks again. */
  readonly runtimeCameUp?: boolean;
  /** Nothing is coming from a game ended there, such as one that could not create a renderer. */
  readonly endedOnABox?: string;
}

/** `listening: false` has several causes. `mayYetAnnounce` separates them: false is final, true means ask again. */
export function runtimeVerdict(
  endpoint: RuntimeEndpoint | null,
  after: AfterWaiting,
): Record<string, unknown> {
  if (endpoint !== null) {
    return {
      listening: true,
      pid: endpoint.pid,
      port: endpoint.port,
      ...(endpoint.userDir === undefined ? {} : { userDir: endpoint.userDir }),
    };
  }
  if (after.endedOnABox !== undefined) {
    return { listening: false, mayYetAnnounce: false, note: after.endedOnABox, heldAt: null };
  }
  if (!after.addon) {
    return {
      listening: false,
      mayYetAnnounce: false,
      note: 'this project has no gdharness_runtime addon, so the runtime_* tools have nothing to talk to',
    };
  }
  if (after.heldAt !== null) {
    return {
      listening: false,
      mayYetAnnounce: true,
      note: 'the game stopped before its runtime came up, so the runtime_* tools have nothing to talk to yet: debug_control continue lets it carry on',
      heldAt: after.heldAt,
    };
  }
  const state =
    after.playingSeen === false
      ? 'the editor has not yet reported the game as playing, which a restarted editor does not until its scan is over'
      : 'the game is still running';
  // Said when the wait was longer than usual, so the note does not suggest a runtimeWaitMs shorter than the one
  // just had. A wait the ceiling cut short of half as long again is named as the ceiling.
  const sized =
    after.sizedToMs === undefined
      ? ''
      : halfAsLongAgain(after.sizedToMs) > after.budgetMs
        ? `, the longest a start waits unasked though the slowest of its last boots took ${after.sizedToMs}ms to announce,`
        : `, half as long again as the ${after.sizedToMs}ms the slowest of its last boots took,`;
  if (!after.running && after.runtimeCameUp === true) {
    return {
      listening: false,
      mayYetAnnounce: false,
      note: "the game's runtime came up and the game quit before this start could reach it, so there is nothing to talk to: editor_output has what it printed, and a scene that is to be inspected has to stay running past its first frame",
      heldAt: null,
    };
  }
  return {
    listening: false,
    mayYetAnnounce: after.running,
    note: after.running
      ? `nothing announced itself within ${after.budgetMs}ms${sized} and ${state}, so it may announce a moment from now: editor_status says whether it has, and editor_run start takes runtimeWaitMs to wait longer than this${after.withArgs ? ', which a run carrying its own arguments may well need, since whatever they ask the game to do before its first frame is inside this wait' : ''}. ${untilItAnnounces(after.servesAProject)}`
      : `nothing announced itself within ${after.budgetMs}ms${sized} and the game is no longer running, so nothing is going to: editor_output has what it printed on the way down`,
    heldAt: null,
  };
}

/** One set up for a project refuses every other project's game, and one set up for none talks to the only game announced. */
function untilItAnnounces(servesAProject: boolean): string {
  return servesAProject
    ? "Until it does, a runtime_* call for it waits briefly and is then refused, and another project's game answers only a call whose projectPath names that project."
    : "Until it does, a runtime_* call naming no projectPath reaches whichever game is the only one announced, another project's included, so pass projectPath to be sure the answer is this game's.";
}

/**
 * The runtime announces some way into the boot, after the start has answered. A project with no runtime
 * addon on disk is not waited for, but the autoload is not asked about, since a project may bring the
 * addon up through its own script. `mayYetAnnounce` is the field to read before giving up.
 */
export async function runtimeUp(
  server: GodotServer,
  started: GodotProcess,
  projectPath: string,
  before: ReadonlySet<number>,
  budget: AnnounceBudget,
  withArgs: boolean,
): Promise<Record<string, unknown>> {
  const budgetMs = budget.ms;
  if (!existsSync(join(projectPath, RUNTIME_SCRIPT))) {
    return runtimeVerdict(null, {
      addon: false,
      budgetMs,
      heldAt: null,
      running: false,
      withArgs,
      servesAProject: server.ownProject !== null,
    });
  }
  const probe: AnnounceProbe = {
    asking: null,
    editorAskedAt: 0,
    editorFirstAskedAt: 0,
    editorSaysGoing: true,
    editorAsks: 0,
    holding: null,
    keeperAskedAt: 0,
    heldHere: null,
  };
  const waitBegan = Date.now();
  // Counted from the run's start, since the boot the budget is sized to is measured from there and the answer says "within" it.
  const runBegan = Math.min(started.startedAt, waitBegan);
  const fresh = await announcedSince(projectPath, before, {
    budgetMs: Math.max(runBegan + budgetMs - waitBegan, 0),
    // Not a game of this project that somebody else started. For a run the editor plays, one naming another
    // editor or none. For a run started here, one naming an editor at all, since a spawned game names none.
    accept: (one) => isTheGameOf(server, started, one),
    giveUp: () => giveUpOnTheAnnouncement(server, started, probe),
  });
  // How the wait ended, for the log a slow start is read back from. A run started here never asks the editor,
  // so "last said playing" is then only the closure's starting value. The end is also wall time in epoch ms.
  const asked =
    probe.editorAsks === 0
      ? 'editor not asked'
      : `editor asked ${probe.editorAsks === 1 ? 'once' : `${probe.editorAsks} times`}, last said ${probe.editorSaysGoing ? 'playing' : 'not playing'}, first asked ${probe.editorFirstAskedAt - waitBegan}ms in`;
  const waitEnded = Date.now();
  server.logDebug(
    `announce wait ended after ${waitEnded - waitBegan}ms: ${
      fresh.length === 0 ? 'nothing announced' : `pid ${fresh.map((one) => one.pid).join(', ')} announced`
    }, ${asked}, ended at ${waitEnded}`,
  );
  return await verdictOnTheAnnouncement(server, started, fresh, { budget, withArgs });
}

/**
 * A game held at a breakpoint cannot announce, and a process that is over never will, so waiting out the
 * budget only delays the answer. The announcement is looked for first, so a game that announced and quit is
 * found. A run the editor plays has no process, so the editor is asked.
 */
function giveUpOnTheAnnouncement(server: GodotServer, run: GodotProcess, probe: AnnounceProbe): boolean {
  if (theEditorsSessionStoppedOn(server, run)) {
    return true;
  }
  if (!run.throughEditor) {
    if (!stillRunning(run)) {
      return true;
    }
    askTheKeeperBesidesTheLooks(probe, run.keeper);
    return probe.heldHere !== null;
  }
  askTheEditorBesidesTheLooks(server, probe, run);
  return !probe.editorSaysGoing;
}

/** The editor's session never sees the keeper's debugger, so the keeper is asked beside the looks. */
function askTheKeeperBesidesTheLooks(probe: AnnounceProbe, keeper: string | undefined): void {
  if (keeper === undefined || probe.holding !== null || Date.now() - probe.keeperAskedAt < RUN_POLL_MS) {
    return;
  }
  probe.keeperAskedAt = Date.now();
  probe.holding = keptHold(keeper)
    .then((held) => {
      probe.heldHere = held;
    })
    .finally(() => {
      probe.holding = null;
    });
}

/**
 * Asked no more often than the wait loop asks, and beside the looks rather than between them, since an
 * unanswering editor holds the question for a second.
 */
function askTheEditorBesidesTheLooks(server: GodotServer, probe: AnnounceProbe, run: GodotProcess): void {
  if (probe.asking !== null || Date.now() - probe.editorAskedAt < RUN_POLL_MS) {
    return;
  }
  probe.editorAskedAt = Date.now();
  if (probe.editorAsks === 0) {
    probe.editorFirstAskedAt = probe.editorAskedAt;
  }
  probe.editorAsks += 1;
  probe.asking = runStillGoing(server, run)
    .then((going) => {
      probe.editorSaysGoing = going;
    })
    .finally(() => {
      probe.asking = null;
    });
}

function tieTheAnnouncedGame(
  server: GodotServer,
  going: GodotProcess | null,
  endpoint: RuntimeEndpoint | null,
): void {
  if (endpoint !== null && going !== null && going.announcedPid === undefined) {
    tie(server, going, endpoint);
  }
}

async function whereTheStartedGameIsHeld(
  server: GodotServer,
  going: GodotProcess | null,
  unannouncedAndGoing: boolean,
): Promise<StoppedAt | null> {
  if (going === null || going.throughEditor) {
    return server.dapClient?.whereItStopped() ?? null;
  }
  return unannouncedAndGoing && going.keeper !== undefined ? await keptHold(going.keeper) : null;
}

async function verdictOnTheAnnouncement(
  server: GodotServer,
  going: GodotProcess,
  fresh: readonly RuntimeEndpoint[],
  start: { budget: AnnounceBudget; withArgs: boolean },
): Promise<Record<string, unknown>> {
  const { budget, withArgs } = start;
  const budgetMs = budget.ms;
  // The game's own announced number. A run the editor plays has no other process. For a run started here it
  // can differ from the run's: the Windows console build is a wrapper whose child is the engine.
  // `announcedSince` excludes what was announced before the start.
  const endpoint = await theRunsAmong(server, going, fresh);
  tieTheAnnouncedGame(server, going, endpoint);
  if (endpoint === null && fresh.length > 1) {
    return {
      listening: true,
      pids: fresh.map((one) => one.pid),
      note: `${fresh.length} games of this project announced at once and none could be told from the process tree as this run's own game rather than one it started, so none is taken as its runtime. editor_status lists them under runtimes.`,
    };
  }
  // Only asked with no announcement to answer with, since asking the editor costs a round trip.
  const running = endpoint !== null || (await runStillGoing(server, going));
  if (!running) {
    drainTranscript(going);
  }
  const endedOnABox = running ? null : boxThatEndedTheGame(going);
  const verdict = runtimeVerdict(endpoint, {
    addon: true,
    ...(endedOnABox === null ? {} : { endedOnABox }),
    budgetMs,
    ...(budget.sizedToMs === undefined ? {} : { sizedToMs: budget.sizedToMs }),
    heldAt: await whereTheStartedGameIsHeld(server, going, endpoint === null && running),
    running,
    withArgs,
    servesAProject: server.ownProject !== null,
    ...(going.throughEditor ? { playingSeen: going.seenPlaying === true } : {}),
    runtimeCameUp: !running && going.log.all.some((entry) => entry.text.startsWith(CONSOLE_BOUNDARY)),
  });
  // Listening is not answering: a game on another build's runtime addon is asked nothing.
  const staleNote = endpoint === null ? undefined : runtimeStaleNote(endpoint);
  return staleNote === undefined ? verdict : { ...verdict, addonIsStale: true, staleNote };
}

interface AnnounceProbe {
  asking: Promise<void> | null;
  editorAskedAt: number;
  editorFirstAskedAt: number;
  editorSaysGoing: boolean;
  editorAsks: number;
  holding: Promise<void> | null;
  keeperAskedAt: number;
  heldHere: StoppedAt | null;
}
