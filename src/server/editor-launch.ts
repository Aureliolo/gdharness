import { alive } from '../alive.js';
import type { ToolResponse } from '../answer-json.js';
import { DEFAULT_DAP_PORT } from '../dap_client.js';
import { type EditorStart, editorRestartTimeoutMs, inTurnToOpen, portsForAnEditor } from '../editor-open.js';
import { errorMessage } from '../errors.js';
import { type GodotBridge, theEditorHasComeBack } from '../godot-bridge.js';
import { resolveSilent, startedAs, waitFromEnv } from '../launch.js';
import { DEFAULT_LSP_PORT } from '../lsp_client.js';
import { settingsDroppedReport } from '../resources.js';
import { noteRestartBegun, restartOwed, restartSettled } from '../restart-note.js';
import { runningAs } from '../run-record.js';
import type { GodotServer } from '../server.js';
import { SERVER_VERSION } from '../server-version.js';
import { asParams, type OperationParams, readStringArray } from '../tool-args.js';
import { handleViaBridge } from './bridge-calls.js';
import {
  anEditorThatCannotConnect,
  aWorktreeAdmitted,
  editorHasOpen,
  editorServes,
  editorsNotYetConnected,
  launchedEditorIsUp,
  openAnEditor,
  settingKeysOf,
  waitForBridge,
} from './editor-connection.js';
import { editorServersOnceStarted, rebindTheDebugAdapter } from './editor-status.js';
import { checkedProject, chosenEngine } from './project-checks.js';

export class LaunchState {
  /**
   * What project.godot held when this server opened an editor, until that editor arrives. An open
   * returns before the import's save, so `editor_status` compares once the editor is there.
   */
  launchedFrom: { projectPath: string; before: Map<string, unknown> | null } | null = null;
  launchedDropped: OperationParams | null = null;
}

/**
 * How long a restart waits for a connected editor's greeting: seconds cover a busy one, a silent
 * one is stuck. GDHARNESS_GREETING_WAIT_MS sets another.
 */
export function greetingWaitMs(): number {
  return waitFromEnv('GDHARNESS_GREETING_WAIT_MS', 10_000);
}

function savedScenesOf(asked: ToolResponse, as = 'savedScenes'): OperationParams {
  const saved = readStringArray(asParams(JSON.parse(asked.content[0]?.text ?? '{}')), 'saved');
  return saved === undefined ? {} : { [as]: saved };
}

// A hidden editor is always started silent: nobody sees it, so nobody should hear it either.
const HIDDEN_WITH_SOUND = 'A hidden editor plays no sound, so silent: false is refused with it.';

const HIDDEN_WITH_SOUND_FIX = 'Pass hidden: false to hear the editor, or leave silent out';

/**
 * editor_launch restart: the editor restarts itself and this waits for it to come back. Installing
 * over a running editor leaves it on old code, so the answer is the version that reconnected, not
 * the one asked for.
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
    // Who opened it decides how it is restarted, and that arrives with the greeting: read before
    // it, an editor a server opened was restarted by itself and came back without its ports. A
    // silent one is refused.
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
 * is, or null. Godot restarts it with a few forwarded arguments only, so a windowless editor would
 * come back with a window. Asked with `hidden: false`, the restart goes ahead.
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

async function restartWithTheStartItHad(
  server: GodotServer,
  args: OperationParams,
  before: ReturnType<GodotBridge['getStatus']>,
  mine: boolean,
): Promise<ToolResponse> {
  // Read before the editor is asked to go: Godot drops a key saved at its default, which a project
  // may pin to tell "off by decision" from "absent". Started as the replaced editor was unless the
  // call says otherwise, so no window appears on a working desktop. An unreadable start is refused.
  let hidden = args['hidden'] === true;
  let silent = resolveSilent(args['silent']);
  // Read whatever the call says, since the process the editor saves and quits at is on its
  // command line only, and an editor opened to end with a session keeps ending with it.
  let until: number | null = null;
  let draws = args['draws'] === true;
  if (mine) {
    const read = await howTheEditorWasStarted(server, args, before);
    if ('refusal' in read) {
      return read.refusal;
    }
    ({ hidden, silent, until, draws } = read);
  }

  return await restartUnlessSilentIsRefused(server, args, before, { mine, hidden, silent, until, draws });
}

async function howTheEditorWasStarted(
  server: GodotServer,
  args: OperationParams,
  before: ReturnType<GodotBridge['getStatus']>,
): Promise<
  { hidden: boolean; silent: boolean; until: number | null; draws: boolean } | { refusal: ToolResponse }
> {
  const was = before.editorPid === undefined ? null : await runningAs(before.editorPid);
  if (was?.kind === 'commandLine') {
    const as = startedAs(was.text);
    return {
      hidden: typeof args['hidden'] === 'boolean' ? args['hidden'] : as.hidden,
      silent: typeof args['silent'] === 'boolean' ? args['silent'] : as.silent,
      until: as.until,
      draws: typeof args['draws'] === 'boolean' ? args['draws'] : as.draws,
    };
  }
  if (typeof args['hidden'] === 'boolean') {
    return {
      hidden: args['hidden'],
      silent: resolveSilent(args['silent']),
      until: null,
      draws: args['draws'] === true,
    };
  }
  const why = was === null ? 'the operating system would not say' : (was.unread ?? 'it gave no command line');
  return {
    refusal: server.createErrorResponse(
      `How the editor (pid ${before.editorPid ?? 'unknown'}) was started could not be read (${why}), so whether it was hidden cannot be told and it was left running.`,
      ['Pass hidden: true to bring it back with no window, or hidden: false to bring it back visible'],
    ),
  };
}

async function restartUnlessSilentIsRefused(
  server: GodotServer,
  args: OperationParams,
  before: ReturnType<GodotBridge['getStatus']>,
  plan: {
    readonly mine: boolean;
    readonly hidden: boolean;
    readonly silent: boolean;
    readonly until: number | null;
    readonly draws: boolean;
  },
): Promise<ToolResponse> {
  if (plan.hidden && args['silent'] === false) {
    return server.createErrorResponse(HIDDEN_WITH_SOUND, [HIDDEN_WITH_SOUND_FIX]);
  }
  return await restartAndWait(server, before, plan);
}

async function restartAndWait(
  server: GodotServer,
  before: ReturnType<GodotBridge['getStatus']>,
  plan: {
    readonly mine: boolean;
    readonly hidden: boolean;
    readonly silent: boolean;
    readonly until: number | null;
    readonly draws: boolean;
  },
): Promise<ToolResponse> {
  const { mine, hidden, silent, until, draws } = plan;
  const settingsBefore = settingKeysOf(before.projectPath);
  const asked = mine
    ? await startItAgain(server, before.projectPath ?? '', before.editorPid, { hidden, silent, until, draws })
    : await handleViaBridge(server, 'restart_editor', {});
  if (asked.isError === true) {
    return asked;
  }

  // A connection newer than the one that was there: the editor that answered is on its way out, and
  // one that ignored the request looks like one that came straight back.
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
  // With the value each one had, so the caller need not find it in a file that no longer has the
  // line: this alone keeps that setting alive.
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
 * editor_launch close: the connected editor saved and quit, and gone before this answers. A hidden
 * editor has no window to close. Waited for as a restart waits, so one still asking something on
 * the way out is not answered as closed.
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
 * editor_launch close for an editor this server opened before it connected. There is nothing to ask
 * it or save, since every change goes through the bridge it has not reached. Told nothing to close,
 * a caller left a hidden editor running.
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
  server.launch.launchedFrom = null;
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
 * The comparison for an editor this server opened, made as it greets: it saves project.godot during
 * import, before the addon loads, so a key removed later is somebody else's doing. Only the
 * launched editor is compared, and the reading is cleared either way.
 */
export function settleTheLaunchReading(server: GodotServer): void {
  const watched = server.launch.launchedFrom;
  const status = server.godotBridge.getStatus();
  if (watched === null || !status.connected) {
    return;
  }
  server.launch.launchedFrom = null;
  if (status.editorPid === undefined || status.editorPid !== server.launchedEditor?.pid) {
    return;
  }
  server.launch.launchedDropped = whatTheEditorDropped(watched.before, settingKeysOf(watched.projectPath));
}

/**
 * The settings an editor saved away, as the fields that report them, with the value each held so
 * the caller can put it back. One home for the comparison and the sentence, since open and restart
 * differ only in when they can notice.
 */
function whatTheEditorDropped(
  before: Map<string, unknown> | null,
  after: Map<string, unknown> | null,
): OperationParams {
  return settingsDroppedReport(before, after);
}

/**
 * Restarts an editor this server opened by asking it to go and starting it again. Godot's own
 * restart drops the ports the editor was moved to, and storing them in the shared editor settings
 * leaked one project's port to every other editor. The same ports are reused.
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

  // Written before the quit is sent: a server can end in the gap, and its successor otherwise finds
  // nothing connected and no reason to think anything is owed.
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
  // Waited for: the editor saves on its way out, and a replacement started while it holds its ports
  // comes up on neither. By pid number, not handle, unlike `mayYetConnect`: both fail under pid
  // reuse, but the number only waits out the timeout, a stale handle opens the replacement early.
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

/**
 * editor_launch: the editor as its own process, started through a launcher so it is nobody's child
 * here, its output dropped: an unread pipe blocks the editor at 64KB, and the editor outlives this
 * server, which the harness ends by killing its process tree.
 */
export async function handleLaunchEditor(server: GodotServer, args: OperationParams): Promise<ToolResponse> {
  const project = checkedProject(server, args);
  if (!project.ok) {
    return project.response;
  }
  // One server, one editor: the bridge carries a single connection, and a second editor opened
  // here would be a second project answering on it rather than a second editor to talk to.
  if (server.godotBridge.isConnected()) {
    const open = server.godotBridge.getStatus().projectPath ?? '';
    const sameServer =
      server.godotBridge.serves(project.value.path) && !editorHasOpen(server, project.value.path);
    return server.createErrorResponse('An editor is already connected to this server.', [
      'editor_status says which editor is answering, and for which project',
      'editor_launch restart replaces the connected editor rather than joining it',
      sameServer
        ? `editor_launch close quits the editor of ${open}, and open then starts one on ${project.value.path}: this server holds one editor at a time`
        : 'Another project wants its own gdharness server, which is its own harness session',
    ]);
  }
  return await inTurnToOpen(project.value.path, () => launchInTurn(server, args, project.value));
}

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

async function launchInTurn(
  server: GodotServer,
  args: OperationParams,
  project: { path: string },
): Promise<ToolResponse> {
  const admitted = await aWorktreeAdmitted(server, project.path);
  if (admitted !== null) {
    return admitted;
  }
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
  // Read before the editor starts: opening imports the project and saves project.godot, dropping a
  // key at its default. This returns before the save, so it remembers and editor_status says it
  // once the editor is there.
  if (args['hidden'] === true && args['silent'] === false) {
    return server.createErrorResponse(HIDDEN_WITH_SOUND, [HIDDEN_WITH_SOUND_FIX]);
  }
  if (args['draws'] === true && args['hidden'] !== true) {
    return server.createErrorResponse('draws is for a hidden editor, so it needs hidden: true.', [
      'Pass hidden: true with draws: true, or leave draws out',
    ]);
  }
  const before = settingKeysOf(project.path);
  // Read before the launch settles it, so the answer can say this open finished something
  // rather than started something.
  const unfinished = restartOwed(project.path);
  const opened = await openAnEditor(server, engine.value, project.path, ports, {
    hidden: args['hidden'] === true,
    silent: resolveSilent(args['silent']),
    until: null,
    draws: args['draws'] === true,
  });
  if (opened.error !== null) {
    return server.createErrorResponse(`Could not start the editor: ${opened.error}`);
  }
  restartSettled(project.path);
  server.launch.launchedFrom = { projectPath: project.path, before };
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
