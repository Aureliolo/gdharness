/** Opening, restarting and closing the editor. */

import { setTimeout as delay } from 'node:timers/promises';
import { alive } from '../alive.js';
import type { ToolResponse } from '../answer-json.js';
import { DEFAULT_DAP_PORT } from '../dap_client.js';
import {
  type EditorOpened,
  type EditorStart,
  editorAddonMissing,
  editorAddonOfAnotherRelease,
  editorRestartTimeoutMs,
  inTurnToOpen,
  openEditorProcess,
  portsForAnEditor,
  restartUnderway,
} from '../editor-open.js';
import { errorMessage } from '../errors.js';
import { type GodotBridge, theEditorHasComeBack } from '../godot-bridge.js';
import { type EditorPorts, resolveSilent, startedAs, waitFromEnv } from '../launch.js';
import { DEFAULT_LSP_PORT } from '../lsp_client.js';
import { isSameDirectory } from '../paths.js';
import { editorsOfProjectIn, processTree, startTimesOf } from '../process-children.js';
import { settingsDroppedReport } from '../resources.js';
import { noteRestartBegun, restartOwed, restartSettled } from '../restart-note.js';
import { runningAs } from '../run-record.js';
import type { GodotServer } from '../server.js';
import { SERVER_VERSION } from '../server-version.js';
import { asParams, type OperationParams, readStringArray } from '../tool-args.js';
import { handleViaBridge } from './bridge-calls.js';
import {
  editorServersOnceStarted,
  editorServes,
  rebindTheDebugAdapter,
  settingKeysOf,
} from './editor-status.js';
import { launchedEditorIsUp } from './language-servers.js';
import { checkedProject, chosenEngine } from './project-checks.js';

/** The state of this job on one server, made the first time it is asked for. */
class LaunchState {
  /**
   * What project.godot held when this server opened an editor on it, until that editor arrives.
   *
   * The restart reports what the editor saved away in its own answer, because it waits for the
   * editor to come back. An open cannot: it returns when the process exists and the save happens
   * during the import, minutes later. So the reading is kept here and `editor_status` makes it once
   * there is an editor to have done the saving, after which there is nothing left to compare.
   */
  launchedFrom: { projectPath: string; before: Map<string, unknown> | null } | null = null;
  /** What the launched editor's import saved away, compared as it greeted and not yet reported. */
  launchedDropped: OperationParams | null = null;
}

const launchStateStates = new WeakMap<GodotServer, LaunchState>();

export function launchState(server: GodotServer): LaunchState {
  let state = launchStateStates.get(server);
  if (state === undefined) {
    state = new LaunchState();
    launchStateStates.set(server, state);
  }
  return state;
}

/**
 * How long a restart waits for a connected editor's greeting. It follows the socket by a frame, so
 * seconds cover an editor that is busy. One still silent after that is stuck, and the caller is
 * told rather than held. GDHARNESS_GREETING_WAIT_MS sets another.
 */
export function greetingWaitMs(): number {
  return waitFromEnv('GDHARNESS_GREETING_WAIT_MS', 10_000);
}

/**
 * The scenes an editor said it saved on its way out, from its answer to being asked to go, under
 * [param as].
 */
function savedScenesOf(asked: ToolResponse, as = 'savedScenes'): OperationParams {
  const saved = readStringArray(asParams(JSON.parse(asked.content[0]?.text ?? '{}')), 'saved');
  return saved === undefined ? {} : { [as]: saved };
}

// A hidden editor is always started silent: nobody sees it, so nobody should hear it either.
const HIDDEN_WITH_SOUND = 'A hidden editor plays no sound, so silent: false is refused with it.';

const HIDDEN_WITH_SOUND_FIX = 'Pass hidden: false to hear the editor, or leave silent out';

/**
 * editor_launch restart: the editor restarts itself, and this waits to see it come back.
 *
 * Installing over a running editor leaves it serving the code it read at startup, so an
 * upgrade is not in effect until somebody restarts it, and the only sign is a tool behaving
 * like the old version. The answer is the version that reconnected rather than the one that
 * was asked for: what matters is which addon the editor is holding now.
 */
export async function handleRestartEditor(server: GodotServer, args: OperationParams): Promise<ToolResponse> {
  const before = server.godotBridge.getStatus();
  if (!before.connected && before.identifying !== true) {
    return server.createErrorResponse('No editor is connected, so there is nothing to restart.', [
      'editor_launch opens one on a project',
      'editor_status says whether the bridge is up and what has reached it',
    ]);
  }
  if (!before.connected) {
    // Who opened it decides which way it is restarted, and that arrives with the greeting: read
    // before it, an editor a server opened was taken for one opened by hand and asked to restart
    // itself, which brings it back without its ports. The call has already waited for the
    // greeting on its way in, so one still silent is refused rather than restarted on a guess.
    return server.createErrorResponse(
      `An editor has opened the bridge and has not said who it is within ${greetingWaitMs() / 1000}s, so whether this server or the editor itself restarts it cannot be told.`,
      ['editor_status says when it has, under greeting while it has not', 'Then ask for the restart again'],
    );
  }
  const mine = before.openedByAServer === true && before.projectPath !== undefined;
  const refused = mine ? null : refuseARestartThatWouldShowAWindow(server, args, before);
  if (refused !== null) {
    return refused;
  }

  return await restartWithTheStartItHad(server, args, before, mine);
}

/**
 * The refusal for a restart of an editor this server did not open that would not come back as it
 * is, or null when the restart may go ahead.
 *
 * Such an editor restarts itself, and Godot starts the new one with a few forwarded arguments
 * only: neither `--headless` nor anything after `--` is among them. So an editor with no window
 * comes back with one on the desktop of somebody working. Not taken over and started here
 * instead, because whoever opened it chose the engine and the arguments and this server knows
 * neither. Whether it has a window is what the editor said in its greeting, the same reading
 * editor_status reports. Asked for a window with `hidden: false`, the restart goes ahead.
 */
function refuseARestartThatWouldShowAWindow(
  server: GodotServer,
  args: OperationParams,
  before: ReturnType<GodotBridge['getStatus']>,
): ToolResponse | null {
  if (args['hidden'] === false) {
    return null;
  }
  const noWindow = before.hidden;
  const useHidden = 'editor_launch open with hidden: true starts a hidden one this server can restart';
  if (noWindow === undefined) {
    return server.createErrorResponse(
      'This editor was not opened by this server and did not say whether it has a window, so a restart could put one on the desktop. It was left running.',
      [
        'hidden: false restarts it and accepts a window',
        `Close it with editor_launch close, then ${useHidden}`,
      ],
    );
  }
  if (noWindow) {
    return server.createErrorResponse(
      args['hidden'] === true
        ? 'This editor runs headless or hidden and was not opened by this server. It restarts itself with a window, so it cannot come back hidden.'
        : 'This editor runs headless or hidden and was not opened by this server. It restarts itself with a window, so the restart would put one on the desktop. It was left running.',
      [
        `Close it with editor_launch close, then ${useHidden}`,
        'hidden: false restarts it and accepts a window',
      ],
    );
  }
  if (args['hidden'] === true) {
    return server.createErrorResponse(
      'This editor was opened by hand, and restarts itself as it was, so it cannot come back hidden.',
      [
        'Close it, then editor_launch open with hidden: true starts a hidden one this server can restart',
        'editor_launch restart without hidden restarts it as it is',
      ],
    );
  }
  return null;
}

/** A restart once an editor is connected: how it was started is read first, and a restart that cannot say is refused. */
async function restartWithTheStartItHad(
  server: GodotServer,
  args: OperationParams,
  before: ReturnType<GodotBridge['getStatus']>,
  mine: boolean,
): Promise<ToolResponse> {
  // What project.godot says before the editor is asked to go, because saving it on the way out
  // is not a copy: Godot writes only what differs from its own defaults, so a key named on
  // purpose at its default value is redundant to the editor and is dropped. A project that pins
  // one there is doing it to keep "off by decision" and "absent" apart, and losing it silently
  // hands the choice back to the engine. Measured downstream: one restart took
  // `gdscript/warnings/return_value_discarded=0` out and changed nothing else.
  // As the editor being replaced was started, unless the call says otherwise. Taken from the call
  // alone, a restart with no arguments put a window on the desktop of somebody working, in place
  // of an editor opened hidden. Read before the quit, so an editor whose start cannot be read is
  // refused while it is still running rather than replaced on a guess.
  let hidden = args['hidden'] === true;
  let silent = resolveSilent(args['silent']);
  // Read whatever the call says, since the process the editor saves and quits at is on its
  // command line only, and an editor opened to end with a session keeps ending with it.
  let until: number | null = null;
  if (mine) {
    const read = await howTheEditorWasStarted(server, args, before);
    if ('refusal' in read) {
      return read.refusal;
    }
    ({ hidden, silent, until } = read);
  }

  return await restartUnlessSilentIsRefused(server, args, before, { mine, hidden, silent, until });
}

/**
 * How the running editor was started, read off its command line, with what the call says taking
 * precedence, or the refusal when it cannot be read and the call does not say.
 */
async function howTheEditorWasStarted(
  server: GodotServer,
  args: OperationParams,
  before: ReturnType<GodotBridge['getStatus']>,
): Promise<{ hidden: boolean; silent: boolean; until: number | null } | { refusal: ToolResponse }> {
  const was = before.editorPid === undefined ? null : await runningAs(before.editorPid);
  if (was?.kind === 'commandLine') {
    const as = startedAs(was.text);
    return {
      hidden: typeof args['hidden'] === 'boolean' ? args['hidden'] : as.hidden,
      silent: typeof args['silent'] === 'boolean' ? args['silent'] : as.silent,
      until: as.until,
    };
  }
  if (typeof args['hidden'] === 'boolean') {
    return { hidden: args['hidden'], silent: resolveSilent(args['silent']), until: null };
  }
  const why = was === null ? 'the operating system would not say' : (was.unread ?? 'it gave no command line');
  return {
    refusal: server.createErrorResponse(
      `How the editor (pid ${before.editorPid ?? 'unknown'}) was started could not be read (${why}), so whether it was hidden cannot be told and it was left running.`,
      ['Pass hidden: true to bring it back with no window, or hidden: false to bring it back visible'],
    ),
  };
}

/** The restart, refused when a hidden editor was asked to keep its sound. */
async function restartUnlessSilentIsRefused(
  server: GodotServer,
  args: OperationParams,
  before: ReturnType<GodotBridge['getStatus']>,
  plan: {
    readonly mine: boolean;
    readonly hidden: boolean;
    readonly silent: boolean;
    readonly until: number | null;
  },
): Promise<ToolResponse> {
  if (plan.hidden && args['silent'] === false) {
    return server.createErrorResponse(HIDDEN_WITH_SOUND, [HIDDEN_WITH_SOUND_FIX]);
  }
  return await restartAndWait(server, before, plan);
}

/** The editor asked to restart and waited for until a newer connection is up. */
async function restartAndWait(
  server: GodotServer,
  before: ReturnType<GodotBridge['getStatus']>,
  plan: {
    readonly mine: boolean;
    readonly hidden: boolean;
    readonly silent: boolean;
    readonly until: number | null;
  },
): Promise<ToolResponse> {
  const { mine, hidden, silent, until } = plan;
  const settingsBefore = settingKeysOf(before.projectPath);
  const asked = mine
    ? await startItAgain(server, before.projectPath ?? '', before.editorPid, { hidden, silent, until })
    : await handleViaBridge(server, 'restart_editor', {});
  if (asked.isError === true) {
    return asked;
  }

  // A connection newer than the one that was there, rather than one that is merely up: the
  // editor that answered is on its way out, and an editor that ignored the request looks
  // exactly like one that came straight back.
  const startedAt = before.connectedAt?.getTime() ?? 0;
  const began = Date.now();
  const back = await waitForBridge(
    () => theEditorHasComeBack(server.godotBridge.getStatus(), startedAt),
    began + editorRestartTimeoutMs(),
  );

  if (!back) {
    return server.createErrorResponse(
      `The editor was asked to restart and has not come back within ${editorRestartTimeoutMs() / 1000}s.`,
      [
        'It may be asking what to do about an unsaved scene: look at the editor window',
        'An addon that no longer parses stops the editor reaching this server',
        'editor_status says whether anything has reached the bridge since',
      ],
    );
  }

  return await restartAnswer(server, before, { mine, hidden, asked, settingsBefore, began });
}

/** What a restart that came back answers: the editor now connected, what it saved and what it dropped. */
async function restartAnswer(
  server: GodotServer,
  before: ReturnType<GodotBridge['getStatus']>,
  done: {
    readonly mine: boolean;
    readonly hidden: boolean;
    readonly asked: ToolResponse;
    readonly settingsBefore: ReturnType<typeof settingKeysOf>;
    readonly began: number;
  },
): Promise<ToolResponse> {
  const { mine, hidden, asked, settingsBefore, began } = done;
  const { servers, report: rebinding } = await rebindTheDebugAdapter(
    server,
    await editorServersOnceStarted(server),
  );
  const now = server.godotBridge.getStatus();
  const after = settingKeysOf(before.projectPath);
  // With the value each one had, because naming the key alone leaves the caller to go and find
  // what it was set to in a file that no longer has the line. Downstream this has fired on three
  // consecutive restarts of the same project, so it is not a curiosity to read once: it is the
  // only thing keeping that setting alive, and what it is worth depends on how few steps there
  // are between reading it and putting the value back.
  return server.jsonTextResponse({
    restarted: true,
    // One opened by hand restarts itself, which only an editor with a window can do.
    hidden: mine && hidden,
    editorPid: now.editorPid,
    addonVersion: now.addonVersion,
    serverVersion: SERVER_VERSION,
    addonIsStale: server.godotBridge.anotherRelease() !== undefined,
    staleNote: server.godotBridge.anotherRelease(),
    ...savedScenesOf(asked),
    ...whatTheEditorDropped(settingsBefore, after),
    ...servers,
    ...rebinding,
    // One opened by hand restarts itself, with arguments the engine keeps to itself.
    ...(mine && server.launchedEditor !== null ? { arguments: server.launchedEditor.arguments } : {}),
    tookMs: Date.now() - began,
  });
}

/**
 * editor_launch close: the connected editor saved and quit, and gone before this answers.
 *
 * A hidden editor has no window to close, so without this the only way to end one was to find its
 * process and kill it, which loses what it had not saved. Waited for, the way a restart waits, so
 * an editor still asking about something on its way out is not answered as closed.
 */
export async function handleCloseEditor(server: GodotServer): Promise<ToolResponse> {
  const before = server.godotBridge.getStatus();
  if (!before.connected && before.identifying !== true) {
    const launched = server.launchedEditor;
    if (launched !== null && (await launchedEditorIsUp(server)) && !server.godotBridge.isConnected()) {
      return await stopTheLaunchedEditor(server, launched);
    }
    return server.createErrorResponse('No editor is connected, so there is nothing to close.', [
      'editor_status says whether the bridge is up and what has reached it',
    ]);
  }
  if (!before.connected || before.editorPid === undefined) {
    return server.createErrorResponse(
      `An editor has opened the bridge and has not said who it is within ${greetingWaitMs() / 1000}s, so there is no process to wait on once it is asked to quit.`,
      ['editor_status says when it has, under greeting while it has not', 'Then ask for the close again'],
    );
  }
  const pid = before.editorPid;
  const settingsBefore = settingKeysOf(before.projectPath);
  const asked = await handleViaBridge(server, 'quit_editor', {});
  if (asked.isError === true) {
    return asked;
  }
  const began = Date.now();
  // The process ending and the bridge hearing its connection close are two events, and a call
  // answered between them was told the editor just closed was still connected.
  const holding = (): boolean => {
    const now = server.godotBridge.getStatus();
    return now.connected && now.editorPid === pid;
  };
  const gone = await waitForBridge(() => !alive(pid) && !holding(), began + editorRestartTimeoutMs());
  if (!gone && alive(pid)) {
    return server.createErrorResponse(
      `The editor saved and was asked to quit, and pid ${pid} is still running after ${editorRestartTimeoutMs() / 1000}s.`,
      [
        'It may be asking what to do about unsaved changes, or a script may be holding up its exit',
        'editor_status says whether it is still connected',
      ],
    );
  }
  if (!gone) {
    return server.createErrorResponse(
      `The editor saved and was asked to quit, and pid ${pid} has exited, but its connection to the bridge was still open after ${editorRestartTimeoutMs() / 1000}s.`,
      ['editor_status says whether it is still connected'],
    );
  }
  server.closedHere = { editorPid: pid, at: new Date().toISOString() };
  if (server.launchedEditor?.pid === pid) {
    server.launchedEditor = null;
  }
  return server.jsonTextResponse({
    closed: true,
    editorPid: pid,
    projectPath: before.projectPath,
    ...savedScenesOf(asked),
    ...whatTheEditorDropped(settingsBefore, settingKeysOf(before.projectPath)),
    tookMs: Date.now() - began,
  });
}

/**
 * editor_launch close for the editor this server opened, before it has connected.
 *
 * There is nothing to ask it and nothing of this server's in it to save, since every change this
 * server makes in an editor goes through the bridge it has not reached. Told there was nothing to
 * close, a caller left a hidden editor running with no window to close and no server admitting to
 * it.
 */
async function stopTheLaunchedEditor(
  server: GodotServer,
  launched: {
    readonly pid: number;
    readonly projectPath: string;
  },
): Promise<ToolResponse> {
  const began = Date.now();
  try {
    process.kill(launched.pid);
  } catch (error) {
    if (alive(launched.pid)) {
      return server.createErrorResponse(
        `The editor this server opened, pid ${launched.pid}, has not connected, and stopping it failed: ${errorMessage(error)}`,
        ['editor_status says whether it has since connected'],
      );
    }
  }
  const editorStopWaitMs = 10_000;
  if (!(await waitForBridge(() => !alive(launched.pid), began + editorStopWaitMs))) {
    return server.createErrorResponse(
      `The editor this server opened, pid ${launched.pid}, had not connected and was told to stop, and is still running after ${editorStopWaitMs / 1000}s.`,
      ['editor_status says whether it has since connected'],
    );
  }
  server.closedHere = { editorPid: launched.pid, at: new Date().toISOString() };
  server.launchedEditor = null;
  launchState(server).launchedFrom = null;
  return server.jsonTextResponse({
    closed: true,
    editorPid: launched.pid,
    projectPath: launched.projectPath,
    beforeConnecting: true,
    note: "It had not reached the bridge, so it was stopped rather than asked to save and quit, and held nothing of this server's to save.",
    tookMs: Date.now() - began,
  });
}

/**
 * The comparison for an editor this server opened, made as that editor greets.
 *
 * At the greeting rather than at the next status call. The editor saves project.godot during its
 * import, before it loads the addon that greets, so what it dropped is gone by then, and a key
 * removed afterwards is somebody else's doing: a project_settings write, `gdharness runtime off`,
 * a person. Compared at the next status call, however much later, every one of those was credited
 * to the import, and the note told the caller to put back a setting removed on purpose. Only the
 * editor this server launched: another arriving first saved nothing this reading knows about.
 * Cleared either way, since a reading kept past its answer is compared against later edits.
 */
export function settleTheLaunchReading(server: GodotServer): void {
  const watched = launchState(server).launchedFrom;
  const status = server.godotBridge.getStatus();
  if (watched === null || !status.connected) {
    return;
  }
  launchState(server).launchedFrom = null;
  if (status.editorPid === undefined || status.editorPid !== server.launchedEditor?.pid) {
    return;
  }
  launchState(server).launchedDropped = whatTheEditorDropped(
    watched.before,
    settingKeysOf(watched.projectPath),
  );
}

/** The comparison made as the launched editor greeted, answered once. */
export function whatTheLaunchedEditorDropped(server: GodotServer): OperationParams {
  const dropped = launchState(server).launchedDropped ?? {};
  launchState(server).launchedDropped = null;
  return dropped;
}

/**
 * The settings an editor saved away, as the fields that report them.
 *
 * One home for the comparison and the sentence, because the same thing happens on an `open` and
 * the answer there said nothing at all about it. Godot does the stripping either way. The two
 * calls differ only in when they can notice, so they should not differ in what they say.
 *
 * With the value each one held, because naming the key alone leaves the caller to go and find
 * what it was set to in a file that no longer has the line. Downstream this has fired on six
 * launches of the same project, so it is not a curiosity to read once: it is the only thing
 * keeping that setting alive, and what it is worth depends on how few steps there are between
 * reading it and putting the value back.
 */
function whatTheEditorDropped(
  before: Map<string, unknown> | null,
  after: Map<string, unknown> | null,
): OperationParams {
  return settingsDroppedReport(before, after);
}

/**
 * Restarts an editor this server opened, by asking it to go and then starting it again.
 *
 * Godot's own restart cannot do it. The engine consumes the arguments an editor was started with
 * and hands none of them back, so an editor that restarts itself comes up without the ports it
 * was moved to. That used to be answered by writing those ports into Godot's editor settings, and
 * there is one of those for every editor of an engine version on the machine: a port chosen for
 * one project became the number every other project's editor came up on, so an editor opened by
 * hand for something else inherited it and collided with the editor it was moved away from.
 * Nothing is written anywhere now, because whatever wrote the arguments writes them again.
 *
 * The same ports rather than fresh ones, so that everything already pointed at this editor still
 * is. They are this editor's own and nothing else can be holding them once it has gone, which is
 * what the wait below is for.
 */
async function startItAgain(
  server: GodotServer,
  projectPath: string,
  editorPid: number | undefined,
  start: EditorStart,
): Promise<ToolResponse> {
  const engine = await chosenEngine(server, projectPath);
  if (!engine.ok) {
    return engine.response;
  }
  const ports = {
    lsp: editorServes(server, 'lspPort', 'GDHARNESS_LSP_PORT', DEFAULT_LSP_PORT),
    dap: editorServes(server, 'dapPort', 'GDHARNESS_DAP_PORT', DEFAULT_DAP_PORT),
  };

  // Written before the quit is sent, because the gap between the two acts is where this server
  // can be ended: a caller restarts the editor to take an upgrade, and the user reconnects the
  // harness for the same upgrade in the same minute. The successor then finds nothing connected
  // and no reason to think anything is owed, unless it is told.
  await noteRestartBegun({
    projectPath,
    editorPid: editorPid ?? null,
    ports,
    quitAt: new Date().toISOString(),
    byPid: process.pid,
  });
  const asked = await handleViaBridge(server, 'quit_editor', {});
  if (asked.isError === true) {
    restartSettled(projectPath);
    return asked;
  }
  // Waited for rather than assumed. The editor saves on its way out, so it is not gone the moment
  // it answers, and starting the replacement while it still holds its ports is how the new one
  // comes up on neither of them.
  //
  // The number rather than the handle, which is the opposite of what `mayYetConnect` asks and is
  // deliberate. Both readings are unsound under pid reuse and they fail in opposite directions:
  // the number says an editor that has gone is still going, and waits out the timeout before
  // opening a replacement that then works, while a handle belonging to an earlier editor of ours
  // says gone about the editor actually on the bridge, and opens the replacement while that one
  // still holds the ports, which is the thing this wait exists to prevent. A deadline covers the
  // first and nothing covers the second.
  const gone = await waitForBridge(() => !alive(editorPid), Date.now() + editorRestartTimeoutMs());
  if (!gone) {
    // Not launched past the deadline: the replacement would come up on ports the old editor still
    // holds and bind neither, while reporting both, and the answer was "restarted".
    restartSettled(projectPath);
    return server.createErrorResponse(
      `The editor was asked to quit and pid ${editorPid ?? 'unknown'} is still running after ${editorRestartTimeoutMs() / 1000}s, so no replacement was started: it would find the language server and debug adapter ports still held.`,
      [
        'It may be asking what to do about unsaved changes, or a script may be holding up its exit',
        `editor_launch open starts one on ${projectPath} once it has gone`,
      ],
    );
  }

  const opened = await openAnEditor(server, engine.value, projectPath, ports, start);
  // Settled either way: a launch that failed is answered to the caller who asked, which is not
  // an interruption, and leaving the note would have the next server explain a failure this one
  // already explained.
  restartSettled(projectPath);
  if (opened.error !== null) {
    return server.createErrorResponse(
      `The editor was asked to quit and could not be started again: ${opened.error}`,
      [`editor_launch opens one on ${projectPath}`],
    );
  }
  return server.jsonTextResponse({
    restarting: true,
    pid: opened.pid,
    engineNote: engine.note ?? undefined,
    ...savedScenesOf(asked, 'saved'),
  });
}

/** Polls until the bridge is in the state asked for, or until the deadline passes. */
export async function waitForBridge(reached: () => boolean, deadline: number): Promise<boolean> {
  for (;;) {
    if (reached()) {
      return true;
    }
    if (Date.now() >= deadline) {
      return false;
    }
    await delay(250);
  }
}

/**
 * editor_launch: the editor as its own process, started through a launcher so it is nobody's
 * child here, with its output dropped. A pipe nobody reads fills up and blocks the editor at the
 * first 64KB it prints, and the editor is meant to outlive this server, which the harness ends by
 * killing its process tree.
 */
export async function handleLaunchEditor(server: GodotServer, args: OperationParams): Promise<ToolResponse> {
  const project = checkedProject(server, args);
  if (!project.ok) {
    return project.response;
  }
  // One server, one editor: the bridge carries a single connection, and a second editor opened
  // here would be a second project answering on it rather than a second editor to talk to.
  if (server.godotBridge.isConnected()) {
    return server.createErrorResponse('An editor is already connected to this server.', [
      'editor_status says which editor is answering, and for which project',
      'editor_launch restart replaces the connected editor rather than joining it',
      'Another project wants its own gdharness server, which is its own harness session',
    ]);
  }
  return await inTurnToOpen(project.value.path, () => launchInTurn(server, args, project.value));
}

/** The refusal to open an editor while one of the project's has not reached this server yet, or null. */
async function anEditorStillArriving(server: GodotServer, projectPath: string): Promise<ToolResponse | null> {
  const arriving = await editorsNotYetConnected(server, projectPath);
  if (arriving === undefined || arriving.length === 0) {
    return null;
  }
  const pids = arriving
    .map((one) => `pid ${one.pid}${one.startedAt === null ? '' : `, started ${one.startedAt}`}`)
    .join('; ');
  return server.createErrorResponse(
    `An editor of this project is already running (${pids}) and has not reached this server yet: an editor dials in once it is up, later while it imports, so opening another would put two editors on one project and one language server port.`,
    [
      'editor_status names it under editorsNotYetConnected and says when it has connected',
      `If it never connects it is not reaching this server: end ${arriving.length === 1 ? 'that pid' : 'those pids'} and open again`,
    ],
  );
}

/** editor_launch open once no other open of the project's editor is under way. */
async function launchInTurn(
  server: GodotServer,
  args: OperationParams,
  project: { path: string },
): Promise<ToolResponse> {
  const refused = anEditorThatCannotConnect(server, project.path);
  if (refused !== null) {
    return refused;
  }
  const arrivingRefusal = await anEditorStillArriving(server, project.path);
  if (arrivingRefusal !== null) {
    return arrivingRefusal;
  }
  const engine = await chosenEngine(server, project.path);
  if (!engine.ok) {
    return engine.response;
  }
  server.logDebug(`Launching Godot editor for project: ${project.path}`);
  const ports = await portsForAnEditor();
  // Read before the editor is started, for the same reason the restart reads it: opening a
  // project imports it and saves project.godot, and Godot drops a key that is at its own default.
  // A restart can say so in its own answer because it waits for the editor to come back. This
  // returns as soon as the process exists, minutes before the save, so what it can do is
  // remember and let editor_status say it once the editor is actually there.
  if (args['hidden'] === true && args['silent'] === false) {
    return server.createErrorResponse(HIDDEN_WITH_SOUND, [HIDDEN_WITH_SOUND_FIX]);
  }
  const before = settingKeysOf(project.path);
  // Read before the launch settles it, so the answer can say this open finished something
  // rather than started something.
  const unfinished = restartOwed(project.path);
  const opened = await openAnEditor(server, engine.value, project.path, ports, {
    hidden: args['hidden'] === true,
    silent: resolveSilent(args['silent']),
    until: null,
  });
  if (opened.error !== null) {
    return server.createErrorResponse(`Could not start the editor: ${opened.error}`);
  }
  restartSettled(project.path);
  launchState(server).launchedFrom = { projectPath: project.path, before };
  return server.jsonTextResponse({
    launched: true,
    pid: opened.pid,
    projectPath: project.path,
    engineNote: engine.note ?? undefined,
    lspPort: ports.lsp,
    dapPort: ports.dap,
    arguments: opened.arguments,
    finishesRestart:
      unfinished === null
        ? undefined
        : `This is the launch half of a restart begun at ${unfinished.quitAt} by server pid ${unfinished.byPid}, which quit editor pid ${unfinished.editorPid ?? 'unknown'} and was ended before it could start one.`,
    settingsNote:
      before === null
        ? 'project.godot could not be read before this editor was opened, so nothing here will be able to say what the import saved away. Opening a project rewrites the file and drops any key sitting at its own default.'
        : before.size === 0
          ? undefined
          : 'Opening a project imports it and saves project.godot, and Godot drops any key sitting at its own default. editor_status names anything lost under settingsDropped once this editor has connected, and leaves settingsDropped out when nothing was.',
  });
}

/**
 * The editors of [param projectPath] running and not connected here, with when each started, or
 * undefined when the platform would not list its processes. The connected editor is left out.
 */
export async function editorsNotYetConnected(
  server: GodotServer,
  projectPath: string,
): Promise<{ pid: number; startedAt: string | null }[] | undefined> {
  const tree = await processTree();
  if (tree === undefined) {
    return undefined;
  }
  const connected = server.godotBridge.isConnected() ? server.godotBridge.getStatus().editorPid : undefined;
  // A process ended a moment ago can still be listed: on Windows it stays in the process table
  // until its termination finishes, after its exit code is set, and an editor killed just before
  // the listing was reported as one on its way.
  const pids = editorsOfProjectIn(tree, projectPath).filter((pid) => pid !== connected && alive(pid));
  const started = await startTimesOf(pids);
  return pids.map((pid) => {
    const at = started.get(pid) ?? tree.get(pid)?.startedAt;
    return { pid, startedAt: at === undefined ? null : new Date(at).toISOString() };
  });
}

/**
 * Why an editor opened on [param projectPath] could never reach this server, or null.
 *
 * Opened anyway, the launch answered launched and every status after it said the editor was on
 * its way for as long as the window stayed open: one of another project dials that project's
 * server or is turned away here, one without the editor addon enabled never dials at all, and a
 * restart under way is opening one already. A launch also clears the project's editor log and
 * restart note, which for another project are that project's server's.
 */
export function anEditorThatCannotConnect(server: GodotServer, projectPath: string): ToolResponse | null {
  if (server.ownProject !== null && !isSameDirectory(server.ownProject, projectPath)) {
    return server.createErrorResponse(
      `This server serves ${server.ownProject}, and an editor of ${projectPath} would dial that project's own server rather than this one.`,
      [
        "Open it from that project's own gdharness session",
        `editor_launch with projectPath ${server.ownProject} opens the editor this server serves`,
      ],
    );
  }
  const missing = editorAddonMissing(projectPath);
  if (missing !== null) {
    return server.createErrorResponse(
      `${missing.why}, so an editor opened on it would never reach this server.`,
      missing.remedies,
    );
  }
  const another = editorAddonOfAnotherRelease(projectPath);
  if (another !== null) {
    return server.createErrorResponse(
      `${another.why}, so an editor opened on it would be asked nothing but to quit.`,
      another.remedies,
    );
  }
  const owed = restartOwed(projectPath);
  if (owed !== null && restartUnderway(owed)) {
    return server.createErrorResponse(
      `A restart of this project's editor is under way: gdharness server pid ${owed.byPid} asked it to quit at ${owed.quitAt} and is starting it again, so opening another would put two editors on one project.`,
      ['editor_status says when it has connected'],
    );
  }
  return null;
}

/**
 * Starts an editor on a project, on the ports named, and answers the process or what stopped it.
 *
 * Shared with the restart, because they are the same act. The engine consumes the arguments an
 * editor was started with and hands none of them back, so the only thing that can bring one back
 * as itself is whatever wrote those arguments in the first place.
 */
export async function openAnEditor(
  server: GodotServer,
  engine: string,
  projectPath: string,
  ports: EditorPorts,
  start: EditorStart,
): Promise<EditorOpened> {
  const opened = await openEditorProcess(engine, projectPath, ports, start);
  if (opened.pid === null) {
    return opened;
  }
  // Remembered so that "nothing is coming" and "the editor this server just started is still
  // importing" stop being the same answer. The grace window is measured from the bridge taking
  // its port, which is the right reference for an editor that was already up and has to notice,
  // and no reference at all for one started afterwards: a launch on a server that has been up
  // longer than the window reads as final the moment it returns.
  //
  // The pid with the time it started, because a pid alone is only good while the process holds
  // it: an editor that exited without connecting left its number behind, and a later process the
  // operating system handed it to answered yes, so the server reported an editor still on its way
  // and named a pid belonging to something else. The launcher leaves no handle to ask instead.
  server.launchedEditor = {
    pid: opened.pid,
    startedAt: opened.startedAt,
    projectPath,
    arguments: opened.arguments,
    start,
  };
  server.closedHere = null;
  return opened;
}

/**
 * The editor connected to this bridge, by its process id when it gave one: a refusal naming
 * only "the editor" sent a caller looking for an editor window when what held the bridge was a
 * headless engine run with no window at all.
 */
export function editorOnTheBridge(server: GodotServer): string {
  const pid = server.godotBridge.getStatus().editorPid;
  return pid === undefined ? 'the editor on this bridge' : `the editor on this bridge (pid ${pid})`;
}
