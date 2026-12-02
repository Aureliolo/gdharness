/** What editor_status reports: the bridge, the launch, the scan, the playing state and its servers. */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { ToolResponse } from '../answer-json.js';
import type { StoppedAt } from '../dap_client.js';
import { howTheEditorEnded } from '../editor-end.js';
import { editorAddonMissing, restartUnderway } from '../editor-open.js';
import { errorMessage } from '../errors.js';
import { anEditorIsStillComing, type GodotBridge } from '../godot-bridge.js';
import { GodotLocator } from '../godot-path.js';
import type { GodotProcess } from '../godot-process.js';
import { IDLE_CLOSE_SETTING, idleClosed } from '../idle-close.js';
import { lifecycleLogPath } from '../lifecycle-log.js';
import { isSameDirectory } from '../paths.js';
import { acceptsConnections, notListeningNote } from '../port-probe.js';
import { portFromEnvOrNull } from '../ports.js';
import { settingKeys } from '../resources.js';
import { type RestartNote, restartOwed, restartSettled } from '../restart-note.js';
import type { EditorPlay } from '../run-record.js';
import { RUNTIME_PROTOCOL, runtimeRequest, runtimesAnnounced } from '../runtime-client.js';
import type { GodotServer } from '../server.js';
import { runtimeAddonUnknown, SERVER_VERSION, sameCodeNote } from '../server-version.js';
import {
  asParams,
  type OperationParams,
  readBoolean,
  readNumber,
  readString,
  readStringArray,
} from '../tool-args.js';
import { configDisagreement, projectHasMovedOn, runtimeStaleNote } from './answers.js';
import { noEditorYet } from './bridge-calls.js';
import { editorsNotYetConnected, whatTheLaunchedEditorDropped } from './editor-launch.js';
import { announcedPidOf, pickUpWhatTheEditorIsPlaying } from './game-adopt.js';
import { currentRun } from './game-pick.js';
import { BRIDGE_RETRY_MS, HANDOVER_MS, handoverState } from './handover.js';
import { breakpointsAtRisk, launchedEditorIsUp } from './language-servers.js';
import { playOf, type RestartNamed, restartsOf, stillRunning } from './run-facts.js';
import { runStillGoing } from './run-wait.js';
import { holdOf, knownHoldOn } from './runtime-calls.js';

/**
 * How long a restarted editor is given to start its language server and debug adapter once it has
 * greeted. The two came up within a few seconds of each other downstream, in either order.
 */
const EDITOR_SERVERS_START_MS = 20_000;

/**
 * How long a game gets to answer a ping before it is taken for held. A running game answers in
 * milliseconds and a held one never does, so this is the wait for the second answer and it is paid
 * only by a session that could not learn the state from the adapter.
 */
export const HOLD_PING_MS = 2_000;

/**
 * Why a game is sitting still, as a clause: the adapter's reason, and its own words for an error.
 *
 * Godot reports `breakpoint`, `step` and `exception`; `attached` is this side's word for a hold
 * found by asking rather than told. Anything else is passed through as the adapter said it.
 */
export function describeHalt(halt: StoppedAt): string {
  switch (halt.reason) {
    case 'breakpoint':
      return 'at a breakpoint';
    case 'step':
      return 'after a step';
    case 'exception':
      return halt.text === '' ? 'on an error' : `on an error: ${halt.text}`;
    case 'attached':
      return 'held when this session attached';
    default:
      return `stopped with reason "${halt.reason}"`;
  }
}

/**
 * How long `editor_status` waits for an editor to say what it is playing.
 *
 * Short because it is a status call over a local socket answered from a field the editor already
 * holds, and because the alternative is what the version check used to hide: an editor that does
 * not serve this tool leaves the request outstanding for the whole tool timeout and the status call
 * waits behind it. A second is many times longer than an answer takes and far less than a caller
 * would wait to be told nothing.
 */
const PLAYING_STATUS_MS = 1_000;

/** Whether the editor's language server and debug adapter accept connections, and what to do if not. */
interface EditorServers {
  lspListening?: boolean;
  dapListening?: boolean;
  serversNote?: string | undefined;
}

/** What editor_status read of this server and the bridge in one moment, passed to each part of its answer. */
interface EditorStatusContext {
  readonly status: ReturnType<GodotBridge['getStatus']>;
  readonly arriving: readonly unknown[];
  readonly unfinished: { note: RestartNote; underway: boolean } | null;
  readonly launchedIsUp: boolean;
  readonly cannotConnect: { why: string; remedies: string[] } | null;
  readonly staleNote: ReturnType<GodotBridge['anotherRelease']>;
  readonly greeted: boolean;
  readonly isPortConflict: boolean;
}

/**
 * Which port to talk to: one named on purpose, then the one the connected editor says it serves,
 * then the default.
 *
 * Godot keeps the language server and the debug adapter on one port each for the whole machine,
 * so a second editor is moved off them when this server opens it. Following what the editor
 * reports is what makes that work for an editor this server did not open, and across a harness
 * reconnect, where the assignment was made by a process that is gone.
 */
export function editorServes(
  server: GodotServer,
  field: 'lspPort' | 'dapPort',
  variable: string,
  fallback: number,
): number {
  const fromEnv = portFromEnvOrNull(variable);
  if (fromEnv !== null) {
    return fromEnv;
  }
  const status = server.godotBridge.getStatus();
  return (status.connected ? status[field] : undefined) ?? fallback;
}

/**
 * A restart another server began on this project and was ended before finishing, or null.
 *
 * Only while nothing is connected: an editor being there settles the debt whoever opened it, and
 * the note is taken down here so it is not reported again by the next server after this one.
 */
function restartLeftUnfinished(
  server: GodotServer,
  connected: boolean,
): { note: RestartNote; underway: boolean } | null {
  if (server.ownProject === null) {
    return null;
  }
  const owed = restartOwed(server.ownProject);
  if (owed === null) {
    return null;
  }
  if (connected) {
    restartSettled(server.ownProject);
    return null;
  }
  // Under way rather than left unfinished while the server that began it is still here: this
  // one, asked in the gap of its own restart, read its own note as another's and said nothing was
  // coming, and a caller following that opened a second editor beside the one being launched.
  return { note: owed, underway: restartUnderway(owed) };
}

async function getEditorStatusPayload(server: GodotServer) {
  // The slow questions first, and every reading of this server's own state after them, so the
  // answer is of one moment. The process table takes hundreds of milliseconds on Windows, and a
  // bridge handover that finished while it was asked answered with the port from before and the
  // handover marker from after: no handover, and the bridge on the held port it had just left.
  const wasConnected = server.godotBridge.getStatus().connected;
  const launchedWasUp = !wasConnected && (await launchedEditorIsUp(server));
  // An editor of this project already running and not connected is coming whoever opened it,
  // which is the one reading that does not depend on this server's age or memory: a reconnect
  // in the middle of a restart left one starting, and the server after it said no pid.
  const arrivingFound =
    wasConnected || server.ownProject === null
      ? []
      : ((await editorsNotYetConnected(server, server.ownProject)) ?? []);
  const status = server.godotBridge.getStatus();
  const launchedIsUp = !status.connected && launchedWasUp;
  const arriving = status.connected ? [] : arrivingFound;
  const isPortConflict = server.bridgeStartupError?.includes('EADDRINUSE') ?? false;
  // The addon an editor loaded at startup, against the one this server ships. An install
  // replaces the files under a running editor without changing what it is serving, and the
  // bridge asks such an editor nothing but to quit.
  const greeted = status.connected;
  const staleNote = server.godotBridge.anotherRelease();
  const unfinished = restartLeftUnfinished(server, status.connected);
  // A project without the editor addon has no editor that can dial in, whatever the bridge's age
  // or an editor already running: one opened on it loads no plugin. A young server said
  // mayYetConnect true for such a project while editor_launch refused to open one.
  const cannotConnect =
    status.connected || server.ownProject === null ? null : editorAddonMissing(server.ownProject);
  const context: EditorStatusContext = {
    status,
    arriving,
    unfinished,
    launchedIsUp,
    cannotConnect,
    staleNote,
    greeted,
    isPortConflict,
  };
  const first = {
    ...status,
    serverVersion: SERVER_VERSION,
    addonIsStale: greeted ? staleNote !== undefined : undefined,
    greeting:
      status.identifying === true
        ? "An editor has opened the bridge and has not yet said who it is: its project, pid, addon version and ports arrive with its greeting a moment after the socket opens, later while it imports, and one nobody's server opened is served once its command line has been read. Ask again for them."
        : undefined,
    bridgeAvailable: server.bridgeStartupError === null && status.port !== null,
    // Whether a `connected: false` is final. The editor dials in rather than being dialled, and
    // it backs off between tries, so for the first half-minute of a bridge's life "nothing has
    // connected" and "there is no editor" are the same answer to two different questions. A
    // downstream session read the first as the second straight after an upgrade respawned the
    // server, and went looking through the machine's processes to find the editor still up.
    //
    // Except when a restart was left half done, which is the one state where this server has
    // positive evidence about the editor it would otherwise be waiting for: it was asked to quit,
    // and the launch that would have replaced it never ran. Nothing is coming, and a young server
    // answering from its own age sent a caller into a wait that could not end.
    mayYetConnect: mayYetConnect(server, context),
    editorsNotYetConnected: arriving.length > 0 ? arriving : undefined,
    editorCannotConnect:
      cannotConnect === null
        ? undefined
        : {
            note: `No editor of this project can connect: ${cannotConnect.why}.`,
            remedies: cannotConnect.remedies,
          },
  };
  return {
    ...first,
    ...editorStatusClosed(server, context),
    ...editorStatusLaunch(server, context),
    ...editorStatusBridge(server, context),
  };
}

/** Whether an editor that is not connected may still connect, from what this server knows of it. */
function mayYetConnect(server: GodotServer, context: EditorStatusContext): boolean | undefined {
  const { status, cannotConnect, arriving, unfinished, launchedIsUp } = context;
  if (status.connected) {
    return undefined;
  }
  if (cannotConnect !== null) {
    return false;
  }
  if (arriving.length > 0) {
    return true;
  }
  if (unfinished !== null) {
    return unfinished.underway;
  }
  return server.closedHere !== null ? false : anEditorIsStillComing(status.listeningSince, launchedIsUp);
}

/** The editor_status fields on an editor this server closed, quit unused, or left mid-restart. */
function editorStatusClosed(server: GodotServer, context: EditorStatusContext) {
  const { status, arriving, unfinished } = context;
  return {
    closedHere:
      status.connected || arriving.length > 0 || server.closedHere === null
        ? undefined
        : {
            ...server.closedHere,
            note: 'This server closed the editor on request, so nothing is coming until editor_launch open starts one.',
          },
    quitUnused: ((): Record<string, unknown> | undefined => {
      const record = status.connected || server.ownProject === null ? null : idleClosed(server.ownProject);
      return record === null
        ? undefined
        : {
            editorPid: record.pid,
            at: record.closedAt,
            idleMinutes: record.idleMinutes,
            scenes: record.scenes,
            note: `The hidden editor quit after ${String(record.idleMinutes)} minutes with no call, as ${IDLE_CLOSE_SETTING} says. The next call that needs an editor opens it again, with these scenes.`,
          };
    })(),
    restartInterrupted:
      unfinished === null || unfinished.underway || arriving.length > 0
        ? undefined
        : {
            quitEditorPid: unfinished.note.editorPid,
            quitAt: unfinished.note.quitAt,
            byServerPid: unfinished.note.byPid,
            note: "A restart begun by a previous gdharness server asked this project's editor to quit, and that server was ended before it could start the editor again, so nothing is coming. editor_launch open starts one, and clears this.",
          },
    restartUnderway:
      unfinished === null || !unfinished.underway
        ? undefined
        : {
            quitEditorPid: unfinished.note.editorPid,
            quitAt: unfinished.note.quitAt,
            byServerPid: unfinished.note.byPid,
            note: `A restart of this project's editor is under way: gdharness server pid ${unfinished.note.byPid} asked it to quit at ${unfinished.note.quitAt} and is starting it again. Wait for it rather than opening another.`,
          },
  };
}

/** The editor_status fields on the editor this server launched. */
function editorStatusLaunch(server: GodotServer, context: EditorStatusContext) {
  const { status, launchedIsUp } = context;
  return {
    // Which of the two reasons the line above is true, when it is the launch. A caller told only
    // "yes" cannot tell a window that will close in seconds from an import that will take
    // minutes, and the pid is the thing they can watch.
    awaitingLaunchedEditor:
      status.connected || !launchedIsUp ? undefined : (server.launchedEditor?.pid ?? undefined),
    // How the editor this server opened ended, once it has gone: the exit status and what it
    // printed, which the console alone does not say.
    launchedEditorEnded:
      status.connected || launchedIsUp || server.launchedEditor === null
        ? undefined
        : `pid ${String(server.launchedEditor.pid)}: ${howTheEditorEnded(server.launchedEditor.projectPath, server.launchedEditor.pid)}`,
    // What the editor this server opened saved away on its way in, said once. The restart says
    // this in its own answer. An open cannot, because it returns before the save happens.
    ...(status.connected ? whatTheLaunchedEditorDropped(server) : {}),
    startupError: server.bridgeStartupError,
    // Why `port` is not the one configured, when it is not. Beside a pinned port it read as the pin
    // being ignored, when the pinned port had been held as this server started: after a reconnect,
    // by the server this one replaced, still letting go of it.
    portNote:
      status.portWanted === undefined
        ? undefined
        : `Port ${status.portWanted}, the one this server was configured with, was held ${
            handoverState(server).notHandedOverBy === null
              ? 'by another process'
              : `by pid ${handoverState(server).notHandedOverBy}, the gdharness server this one replaced, which had not let go of it ${HANDOVER_MS / 1000} seconds after being told it was replaced`
          } when the bridge started, so it took ${status.port} and announced that where the editor looks for it${server.announcedAt === null ? '' : `, ${server.announcedAt}`}. The editor finds it there. The next server started takes ${status.portWanted} again if it is free.`,
    // Waiting for the server this one replaces to let go of the configured port, which it does
    // within seconds of seeing this one announced. Said so a bridge not yet listening reads as a
    // handover in progress rather than a bridge that failed.
    bridgeHandover:
      server.handingOverFrom === null
        ? undefined
        : {
            fromPid: server.handingOverFrom,
            port: server.godotBridge.configuredPort,
            note: `The gdharness server this one replaced, pid ${server.handingOverFrom}, still holds port ${server.godotBridge.configuredPort} and is standing down. This server takes the port when it lets go, and takes another after ${HANDOVER_MS / 1000} seconds if it does not.`,
          },
  };
}

/** The editor_status fields on the bridge: its port, its handover, the addon's release and the retries. */
function editorStatusBridge(server: GodotServer, context: EditorStatusContext) {
  const { status, greeted, staleNote, isPortConflict } = context;
  return {
    staleNote,
    addonNote:
      greeted && staleNote === undefined
        ? sameCodeNote(status.addonVersion ?? '', SERVER_VERSION)
        : undefined,
    startedByAnEditorNote:
      status.startedByAnEditor === true
        ? "Another editor started this one: Godot's own restart, or the project manager opening a project. None of the arguments a server gave the editor before it reached this one, so it serves the ports its editor settings name (and none at all while another editor holds those, when the script and debug tools reach that editor instead), its console is not captured, and it restarts itself. Close it and use editor_launch open to have an editor this server started."
        : undefined,
    ...breakpointsAtRisk(server),
    retryingBridge: handoverState(server).bridgeRetry === null ? undefined : true,
    // Where the editor was told to look, when this server knows which project to tell. Worth
    // reporting because it is the difference between an editor that cannot find this server
    // and one that has not been restarted: both look like an editor that is not there.
    announcedAt: server.announcedAt ?? undefined,
    // The third version in play. `addonIsStale` catches an editor that has not been restarted.
    // This catches the other way round, a project upgraded while this server kept running, and
    // nothing reported that at all: the answer was that everything was fine.
    projectIs: projectHasMovedOn(server) ?? undefined,
    // And the fourth, which is the one nobody was looking at: the version the config names is
    // what the client fetches next time, and it is not moved by moving a pin kept elsewhere.
    configIs: configDisagreement(server) ?? undefined,
    note: isPortConflict
      ? 'Bridge port is already in use. Another gdharness instance owns the editor bridge, so this server cannot reach the editor. Usually the server this one replaced, still on its way out.'
      : undefined,
    suggestion: isPortConflict
      ? `This server is asking for the port again every ${BRIDGE_RETRY_MS / 1000}s and takes it the moment the other one lets go, so editor tools come back on their own. Ask again, or end the older gdharness process to have it now.`
      : undefined,
  };
}

/**
 * What the editor is playing, which is the half this server cannot see for itself.
 *
 * A game started from the editor's own play button belongs to no process here, so without
 * asking, editor_status reports nothing running while a game is on screen. Answered only by
 * an editor holding this version's addon: the bridge asks another release's nothing, and the
 * staleNote in the same payload is what says why the answer is missing.
 */
export async function editorPlayingState(server: GodotServer): Promise<{
  playing: boolean;
  scene: string;
  debugPort: number | undefined;
  play: EditorPlay | null;
} | null> {
  const status = server.godotBridge.getStatus();
  // Waited for briefly, because an editor that does not answer this call at all leaves the request
  // outstanding for the whole tool timeout, and `editor_status` waits on it: two fixtures with a
  // greeting editor that serves no tools timed out at twenty seconds. This is a status call on a
  // local socket, and an editor that has not replied in a moment is one with nothing to say here.
  if (!status.connected) {
    return null;
  }
  try {
    const askedAt = Date.now();
    const asked = server.godotBridge.invokeTool('playing_status', {}, { counted: false });
    const answer = await Promise.race([asked, delay(PLAYING_STATUS_MS).then(() => null)]);
    if (answer === null) {
      // Logged with how late the answer was, when it comes, because a status the editor
      // answers late reads exactly like one it never answered, and the two send a reader to
      // different places: a start on the Windows leg sat nine seconds on a played game the
      // editor had already said was over, and nothing in the log said which.
      server.logDebug(`playing_status did not answer within ${PLAYING_STATUS_MS}ms`);
      asked
        .then(() => {
          server.logDebug(`playing_status answered after ${Date.now() - askedAt}ms`);
        })
        .catch(() => {});
      return null;
    }
    return {
      playing: readBoolean(asParams(answer), 'playing') ?? false,
      scene: readString(asParams(answer), 'scenePath') ?? '',
      debugPort: readNumber(asParams(answer), 'debugPort'),
      play: playOf(asParams(answer)),
    };
  } catch {
    // The editor is there but did not answer this one, which the connection fields already
    // describe. A status call is not the place to fail over its own extra question.
    return null;
  }
}

/**
 * Whether the editor is scanning, and how long ago it last finished one, asked with the same short
 * wait as what it is playing. A start waits out a scan and the class cache write after it, and
 * this is where a caller can see that state for itself. Null from an editor that did not answer,
 * or that runs another release's addon.
 */
async function editorScanState(server: GodotServer): Promise<{
  scanning: boolean;
  importing: boolean;
  finishedMsAgo: number | null;
  scenes?: { openScenes: string[]; editedScene: string | null; unsavedScenes: string[] };
} | null> {
  if (!server.godotBridge.getStatus().connected) {
    return null;
  }
  try {
    const answer = await Promise.race([
      server.godotBridge.invokeTool('scan_status', {}, { counted: false }),
      delay(PLAYING_STATUS_MS).then(() => null),
    ]);
    if (answer === null) {
      return null;
    }
    const since = readNumber(asParams(answer), 'sinceScanFinishedMs');
    const open = readStringArray(asParams(answer), 'openScenes');
    const edited = readString(asParams(answer), 'editedScene');
    return {
      scanning: readBoolean(asParams(answer), 'scanning') ?? false,
      importing: readBoolean(asParams(answer), 'importing') ?? false,
      finishedMsAgo: since === undefined || since < 0 ? null : since,
      ...(open === undefined
        ? {}
        : {
            scenes: {
              openScenes: open,
              editedScene: edited === undefined || edited === '' ? null : edited,
              unsavedScenes: readStringArray(asParams(answer), 'unsavedScenes') ?? [],
            },
          }),
    };
  } catch {
    return null;
  }
}

/**
 * The run a status answer is about, named the way editor_output names it.
 *
 * With when it started and ended, because the run stays named after it is over and a run picked
 * up from another server's note can have ended hours before: a pid and adopted true read the same
 * for a run that finished a moment ago and one from the morning.
 */
function runNamed(
  server: GodotServer,
  run: GodotProcess,
): {
  pid: number | null;
  project?: string;
  adopted?: true;
  restartedFrom?: RestartNamed[];
  startedAt: string;
  endedAt?: string;
} {
  const restarts = restartsOf(run);
  return {
    pid: run.pid ?? announcedPidOf(server, run) ?? run.announcedPid ?? null,
    ...(run.throughEditor || run.projectPath === null ? {} : { project: run.projectPath }),
    ...(run.pickedUp === true ? { adopted: true as const } : {}),
    ...(restarts === undefined ? {} : { restartedFrom: restarts }),
    startedAt: new Date(run.startedAt).toISOString(),
    ...(run.endedAt === undefined ? {} : { endedAt: new Date(run.endedAt).toISOString() }),
  };
}

/** editor_status: the three things an agent asks before doing anything else, in one answer. */
export async function handleEditorStatus(server: GodotServer): Promise<ToolResponse> {
  const located = await server.locator.find();

  // Every announced game is pinged, so a game that announced and then hung is reported as
  // such rather than counted as reachable on the strength of its announcement. With the short
  // wait, not the runtime timeout: a game held at a breakpoint accepts the connection and never
  // answers, and a status call that waited the full ten seconds on it was the first call an
  // agent makes taking longest exactly when the answer was already decided.
  const announced = runtimesAnnounced();
  const pinged = Promise.all(
    announced.running.map(async (endpoint) => {
      // Not asked when the session was told: a game it knows is held is listed as held, with
      // what lets it go, rather than pinged for the wait and listed as possibly paused.
      const held = knownHoldOn(server, endpoint, announced.running);
      const reply =
        held === null
          ? await runtimeRequest(endpoint, 'ping', {}, HOLD_PING_MS)
          : {
              ok: false as const,
              message: `The game is held by the editor's debugger, ${describeHalt(held)}, and answers no runtime call while it is. debug_control continue lets it go.`,
            };
      const staleNote = runtimeStaleNote(endpoint);
      const unknown = runtimeAddonUnknown(endpoint.addon);
      return {
        pid: endpoint.pid,
        port: endpoint.port,
        project: endpoint.project,
        // Said when this server serves a project: its runtime_* calls reach that project's games
        // unless a caller names another, so another project's game is listed and not counted.
        ...(server.ownProject === null
          ? {}
          : { ofThisProject: isSameDirectory(endpoint.project.path, server.ownProject) }),
        // Which editor played it, as the game announced: a game the editor played, and
        // whatever that game started for itself, carries the editor's process id. A game
        // another server started carries none. Absent when the game announced none.
        editorPid: endpoint.editorPid,
        userDir: endpoint.userDir,
        // The runtime addon the game loaded, null for a copy with no markers, which cannot say.
        addonVersion: endpoint.addon.version === '' ? null : endpoint.addon.version,
        ...(unknown ? {} : { addonIsStale: staleNote !== undefined }),
        ...(staleNote === undefined ? {} : { staleNote }),
        reachable: reply.ok,
        problem: reply.ok ? null : reply.message,
      };
    }),
  );
  // Whether the run is held, said here as well as by editor_output: the list above names a held
  // game as unreachable with a problem that says it may be paused, and the session can often say
  // rather than guess. Alongside the pings, since the one wait a held game costs is paid once.
  const askEditor = async () => {
    const playing = await editorPlayingState(server);
    await pickUpWhatTheEditorIsPlaying(server);
    const picked = await currentRun(server);
    const current = 'run' in picked ? picked.run : null;
    // Judged the same way `editor_output` judges `running`, and with the editor's answer that
    // this call has already gone and got. A run the editor plays has no handle and no pid here,
    // so `stillRunning` alone can only say yes for as long as the record lasts: a game that
    // quit went on being reported as active, in the same answer that carried the editor saying
    // it was playing nothing. Two fields about one question, one of them asking and one of them
    // remembering. The hold is judged from the same answer, so a run that is over is held
    // nowhere in the same call that says it is over.
    const active =
      current === null ? 'refusal' in picked : await runStillGoing(server, current, playing?.playing ?? null);
    // With several runs going no one of them is the run, so each is listed instead.
    const several = 'refusal' in picked ? server.runs.filter((one) => stillRunning(one)) : [];
    return {
      playing,
      active,
      run: current === null ? null : runNamed(server, current),
      runs: several.length === 0 ? undefined : several.map((one) => runNamed(server, one)),
      hold: current === null ? {} : await holdOf(server, current, active),
    };
  };
  const connectedBefore = server.godotBridge.getStatus().connected;
  const [games, askedFirst, scanFirst, editorStatus, serversFirst] = await Promise.all([
    pinged,
    askEditor(),
    editorScanState(server),
    getEditorStatusPayload(server),
    editorServersListening(server),
  ]);
  // An editor that finished arriving while the payload's slow questions ran is connected in it,
  // and was not when the editor was asked about its play and its scan or its ports were tried,
  // all skipped as unanswerable: asked again, so one answer does not say connected beside nothing
  // asked.
  const askAgain = !connectedBefore && editorStatus.connected;
  if (askAgain) {
    server.logDebug('editor_status: the editor connected during the call, so it is asked again');
  }
  const [{ playing, active, run, runs, hold }, scan, servers] = askAgain
    ? await Promise.all([askEditor(), editorScanState(server), editorServersListening(server)])
    : [askedFirst, scanFirst, serversFirst];
  const answeredAt = Date.now();
  const inFlight = server.godotBridge
    .requestsInFlight()
    .map((request) => ({ tool: request.tool, forMs: answeredAt - request.startedAt }));
  return server.jsonTextResponse({
    editor: {
      ...editorStatus,
      ...servers,
      // Counted again beside the list, so the two are of one moment. With how long each call has
      // waited, so a slow answer can be told from one that is not coming.
      pendingRequests: inFlight.length,
      pendingRequestTools: inFlight.length === 0 ? undefined : inFlight,
      // Asked of the editor rather than remembered from when it greeted this server: the
      // debugger takes a port again before every play, so the one in the greeting is a number
      // it has already moved off.
      debugPort: playing?.debugPort ?? server.godotBridge.getStatus().debugPort,
      scan:
        scan === null
          ? null
          : { scanning: scan.scanning, importing: scan.importing, finishedMsAgo: scan.finishedMsAgo },
      ...scan?.scenes,
    },
    godot: {
      path: located.ok ? located.path : null,
      version: located.ok ? located.version : null,
      // Why there is none, when GODOT_PATH names something: a null path beside a null version
      // reads as a machine with no engine, and a variable pointing at the wrong file is not that.
      problem: located.ok ? undefined : GodotLocator.refusal(located).message,
    },
    game: {
      // The record too, or "is something running" answers no about a run this server did not
      // start, which after a reconnect is every run.
      processActive: active,
      // Which run processActive is about. Without it the flag could not be tied to any entry in
      // runtimes below, which on a machine running a bench fan-out lists dozens of games, and a run
      // adopted after a reconnect read the same as one this server started (game-b reported it
      // while it checked a kept run across a reconnect).
      run,
      // Every run going, when more than one is: `run` is null then, since no one of them is the run.
      runs,
      playingInEditor: playing,
      // The same three answers editor_output gives, for the same run: absent when there is no
      // run to ask about.
      ...hold,
      // About the games a runtime_* call reaches without being told which, which for a server set
      // up for a project is that project's. Counting every game on the machine said true on a
      // server whose own project had none running, beside another project's game, and the next
      // runtime call was refused (reported from game-b, with game-a's game up).
      // Nor a game on another release's addon, which this server asks nothing.
      runtimeConnected: games.some(
        (game) => game.reachable && game.ofThisProject !== false && game.addonIsStale !== true,
      ),
      runtimes: games,
      // Games announcing a protocol this server was not built to read. Apart from the list above
      // rather than folded into it, because nothing here can reach them and calling them runtimes
      // would offer tools that cannot work. Reported at all because the alternative is `runtimes:
      // []` during an upgrade window, which says nothing is running about a game that is, and the
      // runtime_* tools already name these: the call an agent makes before anything else should
      // not be the one that cannot see them.
      unreadable: announced.unspoken.map((game) => ({
        pid: game.pid,
        project: game.project,
        protocol: game.protocol,
        serverSpeaks: RUNTIME_PROTOCOL,
        behind: game.protocol > RUNTIME_PROTOCOL ? 'server' : 'addon',
      })),
    },
    server: { pid: process.pid, version: SERVER_VERSION, lifecycleLog: lifecycleLogPath() },
  });
}

/**
 * Whether the connected editor's language server and debug adapter accept connections on the
 * ports it names, with what to do when one does not. Empty before the editor has named them.
 */
async function editorServersListening(server: GodotServer): Promise<EditorServers> {
  const status = server.godotBridge.getStatus();
  const { lspPort, dapPort } = status;
  if (!status.connected || lspPort === undefined || dapPort === undefined) {
    return {};
  }
  const [lsp, dap] = await Promise.all([acceptsConnections(lspPort), acceptsConnections(dapPort)]);
  const greetedAgoMs = status.connectedAt === undefined ? null : Date.now() - status.connectedAt.getTime();
  return {
    ...(lsp === null ? {} : { lspListening: lsp }),
    ...(dap === null ? {} : { dapListening: dap }),
    serversNote: notListeningNote(
      { lsp: { port: lspPort, listening: lsp }, dap: { port: dapPort, listening: dap } },
      greetedAgoMs,
    ),
  };
}

/**
 * The same, for an editor that has just come back from a restart: asked again until both listen
 * or the editor is past starting them, since its language server comes up seconds after it greets.
 */
export async function editorServersOnceStarted(server: GodotServer): Promise<EditorServers> {
  const deadline = Date.now() + EDITOR_SERVERS_START_MS;
  for (;;) {
    const answer = await editorServersListening(server);
    // The debug adapter binds before the language server, so one listening without the other
    // has already failed and waiting longer brings nothing.
    const adapterFailed = answer.lspListening === true && answer.dapListening === false;
    if (answer.serversNote === undefined || adapterFailed || Date.now() >= deadline) {
      return answer;
    }
    await delay(500);
  }
}

/**
 * A restarted editor's debug adapter bound again in that editor when its port came up empty,
 * with what the editor said about it, rather than left for a second restart.
 *
 * Godot tries the port once, as the editor starts and seconds before the language server, and
 * says why it failed only in its log panel. A restart in four of a hundred and thirty downstream
 * came back without it and was cured every time by restarting again, so the port was free soon
 * after. The language server binds later, once the editor is ready, and only once, so it is
 * reported and left. What Godot said trying each port goes with the answer, since its reason for
 * a failed bind is written nowhere else.
 */
export async function rebindTheDebugAdapter(
  server: GodotServer,
  servers: EditorServers,
): Promise<{ servers: EditorServers; report: OperationParams }> {
  if (servers.dapListening !== false && servers.lspListening !== false) {
    return { servers, report: {} };
  }
  const { rebound, before, since } = await editorServersSaid(server, servers.dapListening === false);
  const after = rebound ? await editorServersListening(server) : servers;
  const said = [...before, ...since];
  return {
    servers: after,
    report: {
      ...(said.length === 0 ? {} : { serversSaid: said }),
      ...(rebound ? { debugAdapterRebound: after.dapListening === true } : {}),
    },
  };
}

/**
 * What the connected editor's log panel says about its servers, with the debug adapter started
 * again first when [param rebind] asks: the lines from before and after, and whether it was.
 */
async function editorServersSaid(
  server: GodotServer,
  rebind: boolean,
): Promise<{ rebound: boolean; before: string[]; since: string[] }> {
  let answer: OperationParams = {};
  try {
    answer = asParams(await server.godotBridge.invokeTool('editor_servers', { rebind }, { counted: false }));
  } catch (error) {
    server.logDebug(`editor_servers did not answer: ${errorMessage(error)}`);
  }
  return {
    rebound: readBoolean(answer, 'rebound') === true,
    before: readStringArray(answer, 'said') ?? [],
    since: readStringArray(answer, 'saidSince') ?? [],
  };
}

/**
 * editor_launch rebind: the connected editor's debug adapter stopped and started again in place.
 *
 * The cure for an adapter that did not bind as the editor started, without the restart that was
 * the only one before: a restart takes seconds and saves, and an editor opened by hand cannot be
 * brought back hidden or with the ports it was moved to.
 */
export async function handleRebindEditorServers(server: GodotServer): Promise<ToolResponse> {
  if (!server.godotBridge.getStatus().connected) {
    const refused = await noEditorYet(server, {}, []);
    if (refused !== null) {
      return refused;
    }
  }
  // Only what this rebind made Godot say: the panel keeps every start and stop since the editor
  // started or last played a game, and every rebind after the first handed back the ones before.
  const { rebound, since: said } = await editorServersSaid(server, true);
  if (!rebound) {
    return server.createErrorResponse(
      'The editor has no debug adapter to bind again: no DebugAdapterServer is in its tree.',
      ['editor_status says what the editor serves'],
    );
  }
  const servers = await editorServersListening(server);
  return server.jsonTextResponse({
    rebound: true,
    ...servers,
    ...(said.length === 0 ? {} : { serversSaid: said }),
  });
}

/**
 * What project.godot names right now, or null when it could not be read.
 *
 * Null rather than an empty map, because the two are opposite answers to the question this feeds.
 * An empty map says the file was read and names nothing, and a comparison against it reports that
 * nothing was dropped. A file that could not be read supports no such conclusion, and returning
 * the same value for both is how "nothing was lost" gets said about a reading that never happened.
 * What that costs is the one thing this report exists for: a key pinned at its own default is
 * dropped on save, and nothing else will ever say it has gone.
 */
export function settingKeysOf(projectPath: string | undefined): Map<string, unknown> | null {
  if (projectPath === undefined) {
    return null;
  }
  try {
    return settingKeys(readFileSync(join(projectPath, 'project.godot'), 'utf8'));
  } catch {
    return null;
  }
}
