import { setTimeout as delay } from 'node:timers/promises';
import { alive } from '../alive.js';
import type { ToolResponse } from '../answer-json.js';
import { howTheEditorEnded, readEditorExit } from '../editor-end.js';
import { editorLogPath } from '../editor-log.js';
import {
  editorAddonMissing,
  editorRestartTimeoutMs,
  inTurnToOpen,
  portsForAnEditor,
} from '../editor-open.js';
import { errorMessage } from '../errors.js';
import { AddonOfAnotherRelease, BridgeTimeout, EditorClosing, EditorDisconnected } from '../godot-bridge.js';
import { idleClosed, idleSettled, portsIn, stillQuitting } from '../idle-close.js';
import { startedAs } from '../launch.js';
import { isSameDirectory } from '../paths.js';
import { restartSettled } from '../restart-note.js';
import type { GodotServer } from '../server.js';
import { SERVER_VERSION } from '../server-version.js';
import { ENGINE_STARTS, START_RETRY_MS } from '../start-race.js';
import { endedAsItStarted } from '../start-watch.js';
import { type OperationParams, readNonEmptyString } from '../tool-args.js';
import {
  anEditorThatCannotConnect,
  editorOnTheBridge,
  editorsNotYetConnected,
  launchedEditorIsUp,
  openAnEditor,
  settingKeysOf,
  waitForBridge,
} from './editor-connection.js';
import { chosenEngine } from './project-checks.js';

const EDITOR_EXIT_WAIT_MS = 3000;

/**
 * How far past a call's deadline an exit note is waited for: the keeper writes it within about 25
 * ms.
 */
const EDITOR_EXIT_GRACE_MS = 250;

const FRESH_EDITOR_OPEN_MS = 2000;

function exitNoteWaitEnd(deadline: number): number {
  const now = Date.now();
  return Math.min(now + EDITOR_EXIT_WAIT_MS, Math.max(deadline, now + EDITOR_EXIT_GRACE_MS));
}

/**
 * Why a call finds no editor, or null once connected. An editor this server opened is waited for
 * while it runs: it dials in only after importing and loading plugins.
 */
export async function noEditorYet(
  server: GodotServer,
  args: OperationParams,
  instead: readonly string[],
): Promise<ToolResponse | null> {
  const project = readNonEmptyString(args, 'projectPath') ?? server.ownProject;
  // Opening an editor and enabling the plugin assume the addon is there, so a project never set up
  // is refused.
  const missing = project === null ? null : editorAddonMissing(project);
  if (missing !== null) {
    return server.createErrorResponse(
      `Editor not connected, and no editor of this project can connect: ${missing.why}.`,
      [...instead, ...missing.remedies, 'editor_launch then opens an editor that connects'],
    );
  }
  const notReopened = project === null ? null : await reopenAfterIdle(server, project);
  if (notReopened !== null) {
    return server.createErrorResponse(
      `Editor not connected: the hidden editor of ${project ?? ''} quit after going unused, and it could not be opened again: ${notReopened}`,
      [...instead, 'editor_launch open starts one on the project'],
    );
  }
  // The reopen waited for the quitting editor to go, and one may have connected meanwhile.
  if (server.godotBridge.isConnected()) {
    return null;
  }
  const launched = server.launchedEditor;
  if (launched !== null && (await launchedEditorIsUp(server))) {
    return await waitForTheLaunchedEditor(server, launched, instead);
  }
  const closed = server.closedHere;
  if (
    closed !== null &&
    (project === null || ((await editorsNotYetConnected(server, project)) ?? []).length === 0)
  ) {
    return server.createErrorResponse(
      `Editor not connected: this server closed the editor, pid ${closed.editorPid}, on request at ${closed.at}, so nothing is coming until one is opened.`,
      [...instead, 'editor_launch open starts one on the project'],
    );
  }
  return server.createErrorResponse(
    `Editor not connected: no Godot editor with the gdharness editor addon has reached this server.${howTheOpenedEditorWent(server, launched)}`,
    [
      ...instead,
      'Open the project in the editor with editor_launch, or by hand',
      // With a project to read, editorAddonMissing has found the addon installed and enabled.
      ...(project === null ? ['Enable the addon under Project > Project Settings > Plugins'] : []),
      'editor_status says whether the bridge is up and what it is listening on',
    ],
  );
}

function howTheOpenedEditorWent(
  server: GodotServer,
  launched: { pid: number; projectPath: string } | null,
): string {
  if (launched === null) {
    return '';
  }
  const went = server.greetedEditors.has(launched.pid)
    ? 'connected and has since exited'
    : 'exited before it connected';
  return ` The editor this server opened on ${launched.projectPath}, pid ${launched.pid}, ${went}: ${howTheEditorEnded(launched.projectPath, launched.pid)}.`;
}

async function waitForTheLaunchedEditor(
  server: GodotServer,
  first: { pid: number; projectPath: string },
  instead: readonly string[],
): Promise<ToolResponse | null> {
  const began = Date.now();
  const deadline = began + editorRestartTimeoutMs();
  let launched = first;
  for (let starts = 1; ; starts += 1) {
    await waitForBridge(() => server.godotBridge.isConnected() || !alive(launched.pid), deadline);
    if (server.godotBridge.isConnected()) {
      return null;
    }
    const next =
      alive(launched.pid) || starts >= ENGINE_STARTS
        ? null
        : await startedAfterAnEditorDied(server, launched, deadline, starts);
    if (next === null) {
      break;
    }
    launched = next;
  }
  const opened = `the editor this server opened on ${launched.projectPath}, pid ${launched.pid}`;
  if (alive(launched.pid)) {
    return server.createErrorResponse(
      `Editor not connected: ${opened}, is still running and has not reached the bridge in the ${String(Math.round((Date.now() - began) / 1000))}s this call waited. An editor dials in once it has imported the project and loaded its plugins, and the first open of a large project imports for minutes.`,
      [
        ...instead,
        'Ask again: the call waits for this editor rather than opening another',
        'editor_status names it under awaitingLaunchedEditor until it has connected',
        'editor_output op editor shows what it is printing meanwhile',
      ],
    );
  }
  // The keeper notes the exit just after the process goes.
  await waitForBridge(
    () => readEditorExit(launched.projectPath, launched.pid) !== null,
    exitNoteWaitEnd(deadline),
  );
  return server.createErrorResponse(
    `Editor not connected: ${opened}, exited without reaching the bridge: ${howTheEditorEnded(launched.projectPath, launched.pid)}.`,
    [
      ...instead,
      'editor_output op editor shows what it printed before it went',
      'editor_launch open starts another',
    ],
  );
}

/**
 * The editor opened again whole when the one waited for [param dead] died as it started: a Windows
 * exception status with nothing printed, or the banner alone. Only if the record still names the
 * dead editor, so calls waiting on one death open one editor.
 */
async function startedAfterAnEditorDied(
  server: GodotServer,
  dead: { pid: number; projectPath: string },
  deadline: number,
  starts: number,
): Promise<{ pid: number; projectPath: string } | null> {
  const record = server.launchedEditor;
  if (record !== null && record.pid !== dead.pid) {
    // Another call's wait has opened it again already.
    return record;
  }
  if (
    record === null ||
    process.platform !== 'win32' ||
    !(await endedAsItStarted({
      pid: dead.pid,
      output: editorLogPath(dead.projectPath),
      until: exitNoteWaitEnd(deadline),
      exitCode: () => readEditorExit(dead.projectPath, dead.pid),
    }))
  ) {
    return null;
  }
  const backoff = START_RETRY_MS * 2 ** (starts - 1);
  if (Date.now() + backoff + FRESH_EDITOR_OPEN_MS > deadline) {
    return null;
  }
  await delay(backoff);
  return await inTurnToOpen(dead.projectPath, async () => {
    const now = server.launchedEditor;
    if (now?.pid !== dead.pid || server.godotBridge.isConnected()) {
      return now;
    }
    // A turn that came after the deadline opens nothing the call would wait for.
    if (Date.now() + FRESH_EDITOR_OPEN_MS > deadline) {
      return null;
    }
    const arriving = await editorsNotYetConnected(server, dead.projectPath);
    if (
      (arriving ?? []).some((one) => one.pid !== dead.pid) ||
      anEditorThatCannotConnect(server, dead.projectPath) !== null
    ) {
      return null;
    }
    const engine = await chosenEngine(server, dead.projectPath);
    if (!engine.ok) {
      return null;
    }
    const opened = await openAnEditor(
      server,
      engine.value,
      dead.projectPath,
      portsIn(now.arguments) ?? (await portsForAnEditor()),
      now.start,
    );
    if (opened.error !== null) {
      return null;
    }
    restartSettled(dead.projectPath);
    return server.launchedEditor;
  });
}

/**
 * Opens the hidden editor again, as it was started, when it quit unused and nothing has connected
 * since. Null when opened or none to open.
 */
async function reopenAfterIdle(server: GodotServer, projectPath: string): Promise<string | null> {
  const record = idleClosed(projectPath);
  if (record === null || server.godotBridge.isConnected()) {
    return null;
  }
  if (await stillQuitting(record)) {
    await waitForBridge(() => !alive(record.pid), Date.now() + editorRestartTimeoutMs());
    if (await stillQuitting(record)) {
      return `pid ${String(record.pid)} was still quitting after ${String(editorRestartTimeoutMs() / 1000)}s.`;
    }
  }
  return await inTurnToOpen(projectPath, async () => await reopenTheIdleEditor(server, projectPath, record));
}

async function reopenTheIdleEditor(
  server: GodotServer,
  projectPath: string,
  record: NonNullable<ReturnType<typeof idleClosed>>,
): Promise<string | null> {
  // Another server, or this one for another call, may have opened it while this one waited.
  const arriving = await editorsNotYetConnected(server, projectPath);
  if (server.godotBridge.isConnected() || idleClosed(projectPath) === null || (arriving ?? []).length > 0) {
    return null;
  }
  const refused = anEditorThatCannotConnect(server, projectPath);
  if (refused !== null) {
    return refused.content[0]?.text ?? 'it could not reach this server.';
  }
  const engine = await chosenEngine(server, projectPath);
  if (!engine.ok) {
    return engine.response.content[0]?.text ?? 'no engine was found.';
  }
  const was = startedAs(record.arguments.join(' '));
  const held = was.until;
  const opened = await openAnEditor(
    server,
    engine.value,
    projectPath,
    portsIn(record.arguments) ?? (await portsForAnEditor()),
    { hidden: true, silent: true, until: held !== null && alive(held) ? held : null, draws: was.draws },
  );
  if (opened.error !== null) {
    return opened.error;
  }
  idleSettled(projectPath);
  server.launch.launchedFrom = { projectPath, before: settingKeysOf(projectPath) };
  return null;
}

export async function handleViaBridge(
  server: GodotServer,
  toolName: string,
  args: OperationParams,
  askedAs?: string,
): Promise<ToolResponse> {
  const answered = await askViaBridge(server, toolName, args, askedAs);
  if (!(answered instanceof BridgeTimeout)) {
    return answered;
  }
  return server.createErrorResponse(
    `The editor took ${askedAs ?? toolName} in and did not answer within ${String(answered.waitedMs / 1000)}s. An editor answers nothing while it imports files.`,
    [
      'editor_status says whether it is scanning or importing',
      'The editor still carries the request out once it is free, so read what it changed before asking again',
    ],
  );
}

/**
 * [method handleViaBridge], but a request the editor did not answer in time comes back as the
 * timeout. [param askedAs] is the tool and op the caller named, which a refusal names: a caller
 * told connect_animation_states failed went looking for that tool.
 */
export async function askViaBridge(
  server: GodotServer,
  toolName: string,
  args: OperationParams,
  askedAs?: string,
  afterAClose = false,
): Promise<ToolResponse | BridgeTimeout> {
  const callName = askedAs ?? toolName;
  if (!server.godotBridge.isConnected()) {
    const refused = await noEditorYet(server, args, []);
    if (refused !== null) {
      return refused;
    }
  }
  // A server serves one editor, which answers about its own project whatever path the call names,
  // so a call naming another project is refused: the bridge's rule from the other end.
  const open = server.godotBridge.getStatus().projectPath;
  const elsewhere = callNamesAnotherProject(server, args, open);
  if (elsewhere !== null) {
    return elsewhere;
  }
  try {
    return server.jsonTextResponse(await server.godotBridge.invokeTool(toolName, args));
  } catch (error) {
    if (error instanceof BridgeTimeout) {
      return error;
    }
    // Asked again once it has gone, of the editor that opens again in its place.
    if (error instanceof EditorClosing && !afterAClose) {
      await waitForBridge(() => !server.godotBridge.isConnected(), Date.now() + editorRestartTimeoutMs());
      return await askViaBridge(server, toolName, args, askedAs, true);
    }
    return bridgeErrorAnswer(server, error, { toolName, callName, open });
  }
}

function callNamesAnotherProject(
  server: GodotServer,
  args: OperationParams,
  open: string | undefined,
): ToolResponse | null {
  const meant = readNonEmptyString(args, 'projectPath');
  if (open === undefined || open === '' || meant === undefined || isSameDirectory(open, meant)) {
    return null;
  }
  return server.createErrorResponse(
    `This call names ${meant}, and ${editorOnTheBridge(server)} has ${open} open.`,
    [
      "editor_status names the project this server's editor is showing",
      'One server serves one editor: start a second server for the other project',
    ],
  );
}

function bridgeErrorAnswer(
  server: GodotServer,
  error: unknown,
  call: { toolName: string; callName: string; open: string | undefined },
): ToolResponse {
  const { toolName, callName, open } = call;
  if (error instanceof AddonOfAnotherRelease) {
    return server.createErrorResponse(error.message, ['editor_status says which addon the editor holds']);
  }
  const message = errorMessage(error);
  if (error instanceof EditorDisconnected) {
    return server.createErrorResponse(
      `The connection to the editor was lost during ${callName}: ${message}`,
      ['editor_status says whether the editor is connected'],
    );
  }
  // The bridge sends nothing to another release's addon, so a missing command means a script of
  // this one failed to compile in this engine and left its commands unregistered.
  if (message.includes(`Unknown tool: ${toolName}`)) {
    const log =
      open === undefined || open === ''
        ? "the editor's Output panel"
        : `${editorLogPath(open)} for an editor editor_launch opened, or the Output panel of one opened by hand`;
    return server.createErrorResponse(
      `The editor's gdharness addon is this ${SERVER_VERSION} server's own and still has no ${callName}, so a script of the addon failed to load in this editor and the commands it holds were never registered. The script and the error are in ${log}.`,
      ['editor_status says which addon the editor holds'],
    );
  }
  return server.createErrorResponse(`The editor answered ${callName} with an error: ${message}`);
}
