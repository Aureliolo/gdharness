import { setTimeout as delay } from 'node:timers/promises';
import type { ToolResponse } from '../answer-json.js';
import { howTheEditorEnded } from '../editor-end.js';
import { editorAddonMissing, restartUnderway } from '../editor-open.js';
import { errorMessage } from '../errors.js';
import { anEditorIsStillComing, type GodotBridge } from '../godot-bridge.js';
import { GodotLocator } from '../godot-path.js';
import type { GodotProcess } from '../godot-process.js';
import { IDLE_CLOSE_SETTING, idleClosed, idleStopNotice } from '../idle-close.js';
import { lifecycleLogPath } from '../lifecycle-log.js';
import { isSameDirectory } from '../paths.js';
import { acceptsConnections, notListeningNote } from '../port-probe.js';
import { type RestartNote, restartOwed, restartSettled } from '../restart-note.js';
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
import { noEditorYet } from './bridge-calls.js';
import {
  describeHalt,
  editorHasOpen,
  editorPlayingState,
  editorsNotYetConnected,
  HOLD_PING_MS,
  launchedEditorIsUp,
  PLAYING_STATUS_MS,
  whatTheLaunchedEditorDropped,
} from './editor-connection.js';
import { pickUpWhatTheEditorIsPlaying } from './game-adopt.js';
import { currentRun } from './game-pick.js';
import { BRIDGE_RETRY_MS, HANDOVER_MS } from './handover.js';
import { breakpointsAtRisk } from './language-servers.js';
import { configDisagreement, projectHasMovedOn, runtimeStaleNote } from './notes.js';
import { type RestartNamed, restartsOf, stillRunning } from './run-facts.js';
import { announcedPidOf } from './run-identity.js';
import { runStillGoing } from './run-polling.js';
import { holdOf, knownHoldOn } from './runtime-calls.js';

/**
 * How long a restarted editor is given to start its language server and debug adapter after
 * greeting: they come up seconds apart, in either order.
 */
const EDITOR_SERVERS_START_MS = 20_000;

interface EditorServers {
  lspListening?: boolean;
  dapListening?: boolean;
  serversNote?: string | undefined;
}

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
 * A restart another server began on this project and left unfinished, or null. Only while nothing
 * is connected: an editor there settles the debt, and the note is taken down so the next server
 * does not report it.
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
  if (connected && editorHasOpen(server, server.ownProject)) {
    restartSettled(server.ownProject);
    return null;
  }
  // Under way, not unfinished, while the server that began it is still here: asked in the gap of
  // its own restart, this server read its own note as another's and said nothing was coming.
  return { note: owed, underway: restartUnderway(owed) };
}

async function getEditorStatusPayload(server: GodotServer) {
  // The slow questions first and this server's own state after, so the answer is of one moment: the
  // process table takes hundreds of milliseconds on Windows, and a handover finishing meanwhile
  // gave the old port with the new marker.
  const wasConnected = server.godotBridge.getStatus().connected;
  const launchedWasUp = !wasConnected && (await launchedEditorIsUp(server));
  // An editor of this project already running and not connected is coming whoever opened it: the
  // one reading independent of this server's age or memory, since a reconnect mid-restart left one
  // starting.
  const arrivingFound =
    wasConnected || server.ownProject === null
      ? []
      : ((await editorsNotYetConnected(server, server.ownProject)) ?? []);
  const status = server.godotBridge.getStatus();
  const launchedIsUp = !status.connected && launchedWasUp;
  const arriving = status.connected ? [] : arrivingFound;
  const isPortConflict = server.bridgeStartupError?.includes('EADDRINUSE') ?? false;
  // The addon an editor loaded at startup against the one this server ships: an install replaces
  // files under a running editor without changing what it serves, and the bridge asks such an
  // editor only to quit.
  const greeted = status.connected;
  const staleNote = server.godotBridge.anotherRelease();
  const unfinished = restartLeftUnfinished(server, status.connected);
  // A project without the editor addon has no editor that can dial in, whatever the bridge's age:
  // one opened on it loads no plugin, and editor_launch refuses it.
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
    // Whether `connected: false` is final: the editor dials in with back-off, so in a bridge's
    // first half-minute "nothing has connected" and "no editor" differ. Except after a half-done
    // restart: the editor was asked to quit and the launch never ran, so nothing is coming.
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

function editorStatusLaunch(server: GodotServer, context: EditorStatusContext) {
  const { status, launchedIsUp } = context;
  return {
    // Which reason the line above is true, for a launch: a window that closes in seconds and an
    // import taking minutes differ, and the pid is what a caller can watch.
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
    // Why `port` is not the configured one: after a reconnect the replaced server may still be
    // letting go of the pinned port, which otherwise reads as the pin being ignored.
    portNote:
      status.portWanted === undefined
        ? undefined
        : `Port ${status.portWanted}, the one this server was configured with, was held ${
            server.handover.notHandedOverBy === null
              ? 'by another process'
              : `by pid ${server.handover.notHandedOverBy}, the gdharness server this one replaced, which had not let go of it ${HANDOVER_MS / 1000} seconds after being told it was replaced`
          } when the bridge started, so it took ${status.port} and announced that where the editor looks for it${server.announcedAt === null ? '' : `, ${server.announcedAt}`}. The editor finds it there. The next server started takes ${status.portWanted} again if it is free.`,
    // Waiting for the server this one replaces to let go of the configured port, which it does
    // within seconds, so a bridge not yet listening reads as a handover in progress.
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
    retryingBridge: server.handover.bridgeRetry === null ? undefined : true,
    // Where the editor was told to look, when this server knows the project: it separates an editor
    // that cannot find this server from one not yet restarted.
    announcedAt: server.announcedAt ?? undefined,
    // The third version in play: `addonIsStale` catches an editor not restarted, this catches a
    // project upgraded while this server kept running.
    projectIs: projectHasMovedOn(server) ?? undefined,
    // The fourth: the version the config names is what the client fetches next, and moving a pin
    // kept elsewhere does not move it.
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
 * Whether the editor is scanning, and how long ago it last finished one, asked with the same short
 * wait as what it plays. Null from an editor that did not answer or runs another release's addon.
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
 * The run a status answer is about, named as editor_output names it, with when it started and
 * ended: an adopted run can have ended hours ago, and a pid and adopted true read the same for it.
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
  stoppedUnused?: string;
} {
  const restarts = restartsOf(run);
  return {
    pid: run.pid ?? announcedPidOf(server, run) ?? run.announcedPid ?? null,
    ...(run.throughEditor || run.projectPath === null ? {} : { project: run.projectPath }),
    ...(run.pickedUp === true ? { adopted: true as const } : {}),
    ...(restarts === undefined ? {} : { restartedFrom: restarts }),
    startedAt: new Date(run.startedAt).toISOString(),
    ...(run.endedAt === undefined ? {} : { endedAt: new Date(run.endedAt).toISOString() }),
    ...(run.idleStopped === undefined ? {} : { stoppedUnused: idleStopNotice(run.idleStopped) }),
  };
}

export async function handleEditorStatus(server: GodotServer): Promise<ToolResponse> {
  const located = await server.locator.find();

  // Every announced game is pinged with the short wait: a game held at a breakpoint accepts the
  // connection and never answers, and the full runtime timeout made the first call an agent makes
  // the slowest.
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
  // Whether the run is held, said here as editor_output says it: the list names a held game
  // unreachable and possibly paused, and the session can often say. Alongside the pings, since a
  // held game's wait is paid once.
  const askEditor = async () => {
    const playing = await editorPlayingState(server);
    await pickUpWhatTheEditorIsPlaying(server);
    const picked = await currentRun(server);
    const current = 'run' in picked ? picked.run : null;
    // Judged as `editor_output` judges `running`, from the editor's answer already fetched: an
    // editor-played run has no handle or pid here, so `stillRunning` alone said yes while the
    // editor said it played nothing. The hold is judged from the same answer.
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
  // An editor that finished arriving during the slow questions is connected in the payload but was
  // skipped as unanswerable for play, scan and ports, so those are asked again.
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
      // Counted again beside the list so the two are of one moment, with how long each call has
      // waited to tell a slow answer from one not coming.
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
      // Which run processActive is about, so the flag ties to an entry in runtimes: a bench fan-out
      // lists dozens, and an adopted run read the same as one this server started.
      run,
      // Every run going, when more than one is: `run` is null then, since no one of them is the
      // run.
      runs,
      playingInEditor: playing,
      // The same three answers editor_output gives, for the same run: absent when there is no
      // run to ask about.
      ...hold,
      // About the games a runtime_* call reaches without being told which, a configured project's
      // own: counting every game said true with none of its own running, and the next runtime call
      // was refused. Nor a game on another release's addon, which this server asks nothing.
      runtimeConnected: games.some(
        (game) => game.reachable && game.ofThisProject !== false && game.addonIsStale !== true,
      ),
      runtimes: games,
      // Games announcing a protocol this server cannot read, apart from the list above since
      // nothing here can reach them and calling them runtimes would offer tools that cannot work.
      // Reported because `runtimes: []` in an upgrade window would say nothing runs.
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
 * Whether the connected editor's language server and debug adapter accept connections on the ports
 * it names, with what to do when one does not. Empty before it names them.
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
 * The same for a restarted editor: asked again until both listen or the editor is past starting
 * them, since its language server comes up seconds after the greeting.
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
 * A restarted editor's debug adapter bound again in that editor when its port came up empty, rather
 * than left for a second restart. Godot tries the port once at start and says why it failed only in
 * its log panel. The language server binds once later, so it is reported and left.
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
 * again first when [param rebind] asks.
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
 * editor_launch rebind: the connected editor's debug adapter stopped and started again in place,
 * the cure for an adapter that did not bind at start without a restart, which saves and cannot
 * bring a hand-opened editor back hidden or on its ports.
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
