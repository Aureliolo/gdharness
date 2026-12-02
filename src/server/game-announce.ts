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

/**
 * The run a start ended to happen, or tried to. The pid is the run's own or the one its game
 * announced, and null for a game the editor was playing that never announced one, which is the one
 * kind of run with no number of any sort.
 */
export interface EndedRun {
  readonly pid: number | null;
  readonly ending: Ending;
  /** How the start ended it, when it did: see `GodotProcess.endedThrough`. */
  readonly through?: EndedThrough;
  /** Why a start that asked the run to close first had to end it another way. */
  readonly notClosedBecause?: string;
  /** Why nothing was signalled, for a run whose pid no longer answered as it. */
  readonly notEndedBecause?: string;
}

/**
 * How a start ended the run before it, and why it left one it did not end, as a stop says both. The
 * answer is the only place this survives: the run's log, which also records it, is replaced by the
 * new run's.
 */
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

/**
 * The field on a start's answer: the number when there is one, true when a run was ended and has
 * none. Absent for a run nothing was signalled for, and for one still running after the wait,
 * which `previousRunLeft` names instead: a caller reading this field is reading whether the run it
 * had is over.
 */
export function endedPreviousRun(ended: EndedRun | null): number | true | undefined {
  if (ended?.ending !== 'gone') {
    return undefined;
  }
  return ended.pid ?? true;
}

/** The field on a start's answer for a run it could not end, which is still going beside the new one. */
export function previousRunLeft(ended: EndedRun | null): number | undefined {
  return (ended?.ending === 'refused' || ended?.ending === 'lingering') && ended.pid !== null
    ? ended.pid
    : undefined;
}

/** The sentence a start adds to its message when it ended a run to happen. */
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

/** The wait a start gives its game to announce, and the boot it was sized to when it was. */
export interface AnnounceBudget {
  readonly ms: number;
  readonly sizedToMs?: number;
  /** The scene the start runs, as its boot is noted under: see `MAIN_SCENE`. */
  readonly scene: string;
}

/**
 * Why the desktop helper ended [param run]'s game on a message box nobody can press, or null. A game
 * this server started prints the helper's line into its own transcript. A game an editor plays has
 * the helper of the editor, whose output is read from where this play began, and the verdict is put
 * in the run's log too, which is what editor_output answers from.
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
  // The editor's helper output holds the editor's own console. What the game printed is the run's
  // own log, which starts where the play did.
  const ending = desktopBoxEnding(
    printed,
    viaEditor ? run.log.all.filter((entry) => !isBoxVerdict(entry.text)) : undefined,
  );
  if (ending !== null && run.throughEditor && !run.log.all.some((entry) => entry.text === ending)) {
    run.log.record('error', ending);
  }
  return ending;
}

/** What was true when the wait for an announcement ran out. */
interface AfterWaiting {
  /** Whether the addon is on disk at all, since a project without it can never announce. */
  readonly addon: boolean;
  readonly budgetMs: number;
  /** The slowest recent boot the budget was sized to, when it was longer than usual for that reason. */
  readonly sizedToMs?: number;
  readonly heldAt: StoppedAt | null;
  readonly running: boolean;
  /**
   * Whether this run was given arguments of its own, which the note names as a reason it might be
   * late. A caller who asks for six years of simulation before the first frame is drawn has bought
   * the delay and has no way to see that from here: the same project announces promptly without it.
   */
  readonly withArgs: boolean;
  /**
   * Whether this server is set up for one project, which decides what a runtime call naming no
   * project meets while the game has not announced: a refusal, or another project's game.
   */
  readonly servesAProject: boolean;
  /**
   * For a run the editor plays, whether the editor has yet said it is playing it. `running` is
   * true either way while the play is within its grace, and the note says which it is: a game
   * that is up and slow to announce, or one the editor has not started yet.
   */
  readonly playingSeen?: boolean;
  /**
   * Whether the run printed the line its runtime prints as it starts listening. A game that quits
   * in the frame after its runtime came up takes the announcement away with it before the wait
   * looks again, and was answered as one that never announced.
   */
  readonly runtimeCameUp?: boolean;
  /**
   * Why the desktop's helper ended the game on a message box nobody can press, which a game that
   * could not create a renderer opens. Nothing is coming from a game ended there.
   */
  readonly endedOnABox?: string;
}

/**
 * What a start says about the runtime it waited for.
 *
 * `listening: false` is four situations, and three of them are not "there is no runtime". A
 * project that boots slower than the budget was told the same thing as a project with no addon
 * installed, so the honest answer, one more call, looked like the hopeless one. `mayYetAnnounce`
 * is the field that separates them: false is final, true means ask again rather than give up.
 */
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
  // Said when the wait was already longer than usual for this project, so a caller reading the
  // note does not pass a runtimeWaitMs shorter than the one they just had. A wait the ceiling cut
  // short of half as long again is named as the ceiling, since "half as long again as 100000ms"
  // is not what 60000ms is, and the boot itself is the number the caller sizes their own wait to.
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

/**
 * What a runtime call meets while the game it means has not announced.
 *
 * A start under load answered that the game may yet announce, and the next call naming no project
 * was refused for another project's game being the only one announced. Which of two things happens
 * depends on the server: one set up for a project refuses every other project's game, and one set
 * up for none talks to whichever game is the only one announced.
 */
function untilItAnnounces(servesAProject: boolean): string {
  return servesAProject
    ? "Until it does, a runtime_* call for it waits briefly and is then refused, and another project's game answers only a call whose projectPath names that project."
    : "Until it does, a runtime_* call naming no projectPath reaches whichever game is the only one announced, another project's included, so pass projectPath to be sure the answer is this game's.";
}

/**
 * Waits for the game just started to be something the runtime tools can talk to, and says so.
 *
 * A start answered the moment the engine was asked to play, and the runtime binds its port and
 * announces itself some way into the boot after that, so the first `runtime_*` call after a
 * start was routinely answered "No game with the runtime addon is running" about a game that
 * was starting. Twice in one session the way through was to make the same call again.
 *
 * A project with no runtime addon on disk can never announce, so it is not waited for: the
 * autoload is deliberately not asked about, because a project is free to bring the addon up
 * through a script of its own rather than by registering the addon's path.
 *
 * `listening: false` alone is two situations spelled the same way: a runtime that is never
 * coming, and one that announced a moment after the budget ran out. A project whose boot takes
 * longer than the budget was being told its runtime was not there, when one more call would
 * have found it. `mayYetAnnounce` separates them, and is the field to read before giving up:
 * false is final, true is not yet. `runtimeWaitMs` waits longer for a project that needs it.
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
  // Counted from the run's start rather than from here, since the boot the budget is sized to is
  // measured from there and the answer says "within" the budget: counted from here, whatever the
  // start did after the play lengthened the wait unsaid, and a loaded machine that took two
  // seconds over it found a game announcing two seconds past a five-second budget.
  const runBegan = Math.min(started.startedAt, waitBegan);
  const fresh = await announcedSince(projectPath, before, {
    budgetMs: Math.max(runBegan + budgetMs - waitBegan, 0),
    // Not a game of this project that somebody else started: for a run the editor plays, one
    // naming another editor as the one that played it, or none where the project's games name
    // theirs. For a run started here, it is one naming the editor at all, since a game this server
    // spawned inherited no editor to name. A start that took a stranger's game for its own
    // answered listening about a process it did not start while its own was still booting,
    // and a spawned start judged by the played rule waited its whole budget on its own game.
    // The run held rather than one picked up from disk: the start that waits here has just taken it.
    accept: (one) => isTheGameOf(server, started, one),
    giveUp: () => giveUpOnTheAnnouncement(server, started, probe),
  });
  // How the wait ended, for the log a slow start is read back from: what it found, how long it
  // took, how often the editor was asked on the way and how far into the wait it was first asked.
  // A run started here never asks the editor, and "last said playing" about an editor nobody
  // asked is the closure's starting value rather than an answer. The end is also given as wall
  // time in epoch milliseconds, so it can be set against a file's modification time from the
  // server's own clock rather than from when a reader got the line.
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
 * Whether the wait for an announcement is over without one. A game held at a breakpoint set
 * before the run is not booting any more, and waiting out the budget on one says nothing. It
 * cannot announce until it is let go. Nor is there anything to wait for once the process is
 * over: a boot that fails on a parse error is gone in half a second, and sitting out the rest of
 * the budget delays the answer that says so. The announcement is looked for before this is
 * asked, so a game that announced and then quit is still found. A run the editor plays has no
 * process to ask, so the editor is asked instead: without that a played scene that died on boot
 * was waited for the whole budget and then reported, correctly, as no longer running.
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

/**
 * A run started here is held by the debugger its keeper holds, which the editor's session
 * never sees, so the keeper is asked beside the looks, no more often than the wait loop asks.
 */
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
 * The editor is asked about a run it is playing no more often than the wait loop asks it, so
 * a look every fifty milliseconds does not become a request every fifty milliseconds, and
 * beside the looks rather than between them: an editor that does not answer holds the
 * question for a second, and an announcement that lands in that second should not wait it out.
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

/** Ties [param going] to the game it announced, unless it is already tied to one. */
function tieTheAnnouncedGame(
  server: GodotServer,
  going: GodotProcess | null,
  endpoint: RuntimeEndpoint | null,
): void {
  if (endpoint !== null && going !== null && going.announcedPid === undefined) {
    tie(server, going, endpoint);
  }
}

/**
 * Where the debugger holds the game of [param going], or null. The editor's session is read for
 * a run the editor plays, and the keeper only when [param unannouncedAndGoing].
 */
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

/** The verdict on the run just started once the announcement wait is over: its runtime, or why none. */
async function verdictOnTheAnnouncement(
  server: GodotServer,
  going: GodotProcess,
  fresh: readonly RuntimeEndpoint[],
  start: { budget: AnnounceBudget; withArgs: boolean },
): Promise<Record<string, unknown>> {
  const { budget, withArgs } = start;
  const budgetMs = budget.ms;
  // Kept on the run: a number the game gave for itself, which is what the announcement was
  // waited for. For a run the editor plays it is the only process the run has, so its liveness
  // is the editor's word without it. For a run started here it is usually the run's own number
  // and not always: the Windows console build is a wrapper that starts the engine as its child,
  // so the game announces a number the run's process does not have, and a runtime call asking for
  // this server's own game found nothing under the run's. Only when it is this run's:
  // `announcedSince` excludes everything that was already announced before the start.
  const endpoint = await theRunsAmong(server, going, fresh);
  tieTheAnnouncedGame(server, going, endpoint);
  if (endpoint === null && fresh.length > 1) {
    return {
      listening: true,
      pids: fresh.map((one) => one.pid),
      note: `${fresh.length} games of this project announced at once and none could be told from the process tree as this run's own game rather than one it started, so none is taken as its runtime. editor_status lists them under runtimes.`,
    };
  }
  // Only asked when there is no announcement to answer with: a game that announced is up, and
  // asking the editor about a played one costs a round trip the answer would not use.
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
  // Listening is not answering: a game on another build's runtime addon is asked nothing, and a
  // start that says only that it listened leaves the caller to learn it from the first refusal.
  const staleNote = endpoint === null ? undefined : runtimeStaleNote(endpoint);
  return staleNote === undefined ? verdict : { ...verdict, addonIsStale: true, staleNote };
}

/** What the wait for a game's announcement has learnt from the editor and the keeper beside its looks. */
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
