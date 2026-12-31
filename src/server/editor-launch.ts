import { alive } from '../alive.js';
import type { ToolResponse } from '../answer-json.js';
import { theEditorHasComeBack } from '../bridge-status.js';
import { type EditorStart, editorRestartTimeoutMs, inTurnToOpen, portsForAnEditor } from '../editor-open.js';
import { errorMessage } from '../errors.js';
import type { GodotBridge } from '../godot-bridge.js';
import { resolveSilent, startedAs, waitFromEnv } from '../launch.js';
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
  launchedFrom: { projectPath: string; before: Map<string, unknown> | null } | null = null;
  launchedDropped: OperationParams | null = null;
}

export function greetingWaitMs(): number {
  return waitFromEnv('GDHARNESS_GREETING_WAIT_MS', 10_000);
}

function savedScenesOf(asked: ToolResponse, as = 'savedScenes'): OperationParams {
  const saved = readStringArray(asParams(JSON.parse(asked.content[0]?.text ?? '{}')), 'saved');
  return saved === undefined ? {} : { [as]: saved };
}

const HIDDEN_WITH_SOUND = 'A hidden editor plays no sound, so silent: false is refused with it.';

const HIDDEN_WITH_SOUND_FIX = 'Pass hidden: false to hear the editor, or leave silent out';

export async function handleRestartEditor(server: GodotServer, args: OperationParams): Promise<ToolResponse> {
  const before = server.godotBridge.getStatus();
  if (!before.connected && before.identifying !== true) {
    return server.createErrorResponse('No editor is connected, so there is nothing to restart.', [
      'editor_launch opens one on a project',
      'editor_status says whether the bridge is up and what has reached it',
    ]);
  }
  if (!before.connected) {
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
  let hidden = args['hidden'] === true;
  let silent = resolveSilent(args['silent']);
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
  return server.jsonTextResponse({
    restarted: true,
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
    ...(mine && server.launchedEditor !== null ? { arguments: server.launchedEditor.arguments } : {}),
    tookMs: Date.now() - began,
  });
}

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

function whatTheEditorDropped(
  before: Map<string, unknown> | null,
  after: Map<string, unknown> | null,
): OperationParams {
  return settingsDroppedReport(before, after);
}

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
  // An editor that sent no key has no ports taken from it, and the defaults can be another editor's.
  const free = await portsForAnEditor();
  const ports = {
    lsp: editorServes(server, 'lspPort', 'GDHARNESS_LSP_PORT', free.lsp),
    dap: editorServes(server, 'dapPort', 'GDHARNESS_DAP_PORT', free.dap),
  };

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
  const gone = await waitForBridge(() => !alive(editorPid), Date.now() + editorRestartTimeoutMs());
  if (!gone) {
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

export async function handleLaunchEditor(server: GodotServer, args: OperationParams): Promise<ToolResponse> {
  const project = checkedProject(server, args);
  if (!project.ok) {
    return project.response;
  }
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
  if (args['hidden'] === true && args['silent'] === false) {
    return server.createErrorResponse(HIDDEN_WITH_SOUND, [HIDDEN_WITH_SOUND_FIX]);
  }
  if (args['draws'] === true && args['hidden'] !== true) {
    return server.createErrorResponse('draws is for a hidden editor, so it needs hidden: true.', [
      'Pass hidden: true with draws: true, or leave draws out',
    ]);
  }
  const before = settingKeysOf(project.path);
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
