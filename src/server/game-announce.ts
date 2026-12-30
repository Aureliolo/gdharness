import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { halfAsLongAgain } from '../boot-note.js';
import type { StoppedAt } from '../dap-client.js';
import { desktopBoxEnding, isBoxVerdict } from '../desktop-box.js';
import { editorHelperEntries } from '../editor-log.js';
import type { EndedThrough, GodotProcess } from '../godot-process.js';
import { announcedSince, type RuntimeEndpoint } from '../runtime-announcements.js';
import { CONSOLE_BOUNDARY } from '../runtime-console.js';
import type { GodotServer } from '../server.js';
import { RUNTIME_SCRIPT } from '../setup.js';
import { theRunsAmong } from './game-adopt.js';
import { keptHold, theEditorsSessionStoppedOn } from './game-hold.js';
import { drainTranscript } from './game-spawn.js';
import { type Ending, stopWaitMs } from './game-stop.js';
import { runtimeStaleNote } from './notes.js';
import { stillRunning } from './run-facts.js';
import { isTheGameOf, tie } from './run-identity.js';
import { RUN_POLL_MS, runStillGoing } from './run-polling.js';

export interface EndedRun {
  readonly pid: number | null;
  readonly ending: Ending;
  readonly through?: EndedThrough;
  readonly notClosedBecause?: string;
  readonly notEndedBecause?: string;
}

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
  readonly withArgs: boolean;
  readonly servesAProject: boolean;
  readonly playingSeen?: boolean;
  readonly runtimeCameUp?: boolean;
  readonly endedOnABox?: string;
  readonly exported?: boolean;
}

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
  return silentVerdict(after, sized, state);
}

function silentVerdict(after: AfterWaiting, sized: string, state: string): Record<string, unknown> {
  if (after.exported === true && after.running) {
    return {
      listening: false,
      mayYetAnnounce: true,
      note: `nothing announced itself within ${after.budgetMs}ms${sized} and the game is still running. A debug export may announce a moment from now: editor_status says whether it has, and editor_run start takes runtimeWaitMs to wait longer. A release export holds no runtime addon and never announces: runtimeWaitMs 0 skips this wait.`,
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

function untilItAnnounces(servesAProject: boolean): string {
  return servesAProject
    ? "Until it does, a runtime_* call for it waits briefly and is then refused, and another project's game answers only a call whose projectPath names that project."
    : "Until it does, a runtime_* call naming no projectPath reaches whichever game is the only one announced, another project's included, so pass projectPath to be sure the answer is this game's.";
}

const WITHOUT_ADDON =
  "The project has no gdharness addon, so this server added its runtime to the running game and changed no file of the project. It needs a scene file instanced once in the tree, and arrives after the main scene's first frames: a game that quits at once, or a _ready that calls add_command, does not meet it. Exported builds, games the editor plays, a game that restarts itself, gdharness playtest and test suites need the addon, which gdharness setup installs.";

export async function runtimeUp(
  server: GodotServer,
  started: GodotProcess,
  projectPath: string,
  before: ReadonlySet<number>,
  budget: AnnounceBudget,
  withArgs: boolean,
): Promise<Record<string, unknown>> {
  const budgetMs = budget.ms;
  if (started.shippedRuntime === undefined && !existsSync(join(projectPath, RUNTIME_SCRIPT))) {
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
  const runBegan = Math.min(started.startedAt, waitBegan);
  const fresh = await announcedSince(projectPath, before, {
    budgetMs: Math.max(runBegan + budgetMs - waitBegan, 0),
    accept: (one) => isTheGameOf(server, started, one),
    giveUp: () => giveUpOnTheAnnouncement(server, started, probe),
  });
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
  const verdict = await verdictOnTheAnnouncement(server, started, fresh, { budget, withArgs });
  return started.shippedRuntime === undefined ? verdict : { ...verdict, withoutAddon: WITHOUT_ADDON };
}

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
  const endpoint = await theRunsAmong(server, going, fresh);
  tieTheAnnouncedGame(server, going, endpoint);
  if (endpoint === null && fresh.length > 1) {
    return {
      listening: true,
      pids: fresh.map((one) => one.pid),
      note: `${fresh.length} games of this project announced at once and none could be told from the process tree as this run's own game rather than one it started, so none is taken as its runtime. editor_status lists them under runtimes.`,
    };
  }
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
    ...(going.exported === true ? { exported: true } : {}),
    runtimeCameUp: !running && going.log.all.some((entry) => entry.text.startsWith(CONSOLE_BOUNDARY)),
  });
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
