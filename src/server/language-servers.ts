/** The language server and debug adapter clients, and the calls that go to them. */

import { join } from 'node:path';
import { answerJson, type ToolResponse } from '../answer-json.js';
import { readBreakpointNote, writeBreakpointNote } from '../breakpoint-note.js';
import { heldButGone, type UnseenClass, unseenByEditor } from '../class-cache.js';
import {
  DEFAULT_DAP_PORT,
  GodotDAPClient,
  type HeldBreakpoint,
  handleDAPTool,
  withoutBreakpoint,
} from '../dap_client.js';
import { errorMessage } from '../errors.js';
import { type DebugRequest, EVALUATE_MS, PAUSE_MS, READ_MS, STEP_MS } from '../game-debugger.js';
import type { GodotProcess } from '../godot-process.js';
import { idleClosed } from '../idle-close.js';
import { askTheKeepersDebugger } from '../keeper-channel.js';
import { DEFAULT_LSP_PORT, GodotLSPClient, handleLSPTool } from '../lsp_client.js';
import { isSameDirectory, realAsFarAsItExists } from '../paths.js';
import { listeningPid } from '../run-record.js';
import type { GodotServer } from '../server.js';
import { asParams, type OperationParams, readNonEmptyString } from '../tool-args.js';
import { noEditorYet } from './bridge-calls.js';
import { editorServes, launchedEditorIsUp } from './editor-connection.js';
import { writeToTranscript } from './error-report.js';
import { projectSpelling } from './refusals.js';
import { exited } from './run-facts.js';

export class AdapterState {
  adapterPassed: { connection: object; editorPid: number } | null = null;
  breakpointsSeededOn: { readonly client: GodotDAPClient; readonly project: string } | null = null;
}

export async function handleLSP(server: GodotServer, toolName: string, args: unknown): Promise<ToolResponse> {
  return await handleLSPTool(await lsp(server), toolName, args);
}

/**
 * Until the editor says its port, only the default is there to ask on, and an editor opened beside another
 * project's is moved off it, so a call made straight after the open went to the other editor. Null once connected
 * or when nothing is on its way, else the refusal the bridge gives when it never does.
 */
export async function waitForTheEditorOpenedHere(
  server: GodotServer,
  args: OperationParams,
  instead: readonly string[],
): Promise<ToolResponse | null> {
  if (server.godotBridge.isConnected()) {
    return null;
  }
  const project = readNonEmptyString(args, 'projectPath') ?? server.ownProject;
  const quitUnused = project !== null && idleClosed(project) !== null;
  if (!quitUnused && (server.launchedEditor === null || !(await launchedEditorIsUp(server)))) {
    return null;
  }
  return await noEditorYet(server, args, instead);
}

export async function askScriptInfo(
  server: GodotServer,
  toolName: string,
  asked: string,
  args: OperationParams,
): Promise<ToolResponse> {
  const waited = await waitForTheEditorOpenedHere(server, args, []);
  if (waited !== null) {
    return waited;
  }
  const answer = await handleLSP(server, toolName, args);
  const payload = asParams(JSON.parse(answer.content[0]?.text ?? '{}'));
  const refused = languageServerRefusal(server, payload, asked);
  if (refused !== null) {
    return refused.refusal;
  }
  if (!server.godotBridge.isConnected()) {
    return answer;
  }
  // The language server reads a class the editor has not seen as nothing, so completions came back empty with no word of why.
  const { unseen } = await classesTheEditorCannotSee(server, args);
  if (unseen.length === 0) {
    return answer;
  }
  const names = unseen.map((entry) => entry.className).join(', ');
  const empty = Array.isArray(payload['completions']) && payload['completions'].length === 0;
  const said = `The editor cannot see ${names} yet, though ${unseen.length === 1 ? 'its script declares it' : 'their scripts declare them'}, so the language server reads what reaches ${unseen.length === 1 ? 'it' : 'them'} as nothing${empty ? ', which is why no completions came back' : ''}. editor_rescan brings ${unseen.length === 1 ? 'it' : 'them'} in. Then ask again.`;
  return {
    ...answer,
    content: [{ type: 'text', text: answerJson({ ...payload, unseenByEditor: unseen, unseenNote: said }) }],
  };
}

/** `perScript` says whether the refusal is about this script rather than the language server, which would refuse every script. */
export function languageServerRefusal(
  server: GodotServer,
  payload: OperationParams,
  asked: string,
): { refusal: ToolResponse; perScript: boolean } | null {
  if (payload['error'] === undefined) {
    return null;
  }
  const reason = typeof payload['error'] === 'string' ? payload['error'] : JSON.stringify(payload['error']);
  if (payload['refusedArguments'] === true) {
    return { refusal: server.createErrorResponse(reason), perScript: true };
  }
  // A server still reading, or one the editor names and has yet to start, is the right one on the right port, so port remedies would mislead.
  if (payload['stillReading'] === true) {
    return { refusal: server.createErrorResponse(`${asked} unavailable: ${reason}`), perScript: false };
  }
  return {
    refusal: server.createErrorResponse(
      `${asked} unavailable: ${reason}`,
      languageServerSolutions(server, payload),
    ),
    perScript: typeof payload['serves'] !== 'string' && payload['aboutThisFile'] === true,
  };
}

export function languageServerSolutions(server: GodotServer, payload: OperationParams): string[] {
  if (typeof payload['serves'] === 'string') {
    return [
      ...(server.godotBridge.getStatus().connected
        ? ['editor_status names the editor on the bridge and the port it says it serves']
        : []),
      "editor_launch opens this project's own editor, on a language server port of its own",
      'GDHARNESS_LSP_PORT points this server at the right one',
    ];
  }
  return [
    `Ensure the Godot editor is running with its language server enabled, on port ${editorServes(server, 'lspPort', 'GDHARNESS_LSP_PORT', DEFAULT_LSP_PORT)}`,
    'GDHARNESS_LSP_PORT points this server at another one',
  ];
}

export async function lsp(server: GodotServer): Promise<GodotLSPClient> {
  const port = editorServes(server, 'lspPort', 'GDHARNESS_LSP_PORT', DEFAULT_LSP_PORT);
  const moved = server.lspClient;
  if (moved !== null && moved.port !== port) {
    // Let go before the wait, so a call arriving during it builds on the client made for the new port.
    server.lspClient = null;
    await moved.disconnect();
  }
  server.lspClient ??= new GodotLSPClient(port, undefined, undefined, () => {
    const status = server.godotBridge.getStatus();
    return status.connected && status.lspPort === port;
  });
  return server.lspClient;
}

export async function handleDAP(server: GodotServer, toolName: string, args: unknown): Promise<ToolResponse> {
  return await handleDAPTool(dap(server), toolName, args);
}

/**
 * Every editor would take the one default adapter port, so reporting it is not binding it. Null where the OS will
 * not say who listens or the editor gave no pid, since refusing a working setup costs more. Asked once per
 * connection, since asking per play started a process each time.
 */
export async function adapterBelongsElsewhere(server: GodotServer): Promise<string | null> {
  const status = server.godotBridge.getStatus();
  const ours = status.editorPid;
  if (ours === undefined) {
    return null;
  }
  const connection = server.dapClient?.connection() ?? null;
  if (
    connection !== null &&
    server.adapter.adapterPassed?.connection === connection &&
    server.adapter.adapterPassed.editorPid === ours
  ) {
    return null;
  }
  const port = editorServes(server, 'dapPort', 'GDHARNESS_DAP_PORT', DEFAULT_DAP_PORT);
  const askedAt = Date.now();
  const holder = await listeningPid(port);
  server.logDebug(
    `Asked who holds debug adapter port ${port} in ${Date.now() - askedAt}ms: ${holder ?? 'not said'}`,
  );
  if (holder === null || holder === ours) {
    server.adapter.adapterPassed = connection === null ? null : { connection, editorPid: ours };
    return null;
  }
  return `The debug adapter on port ${port} belongs to process ${holder}, and the editor on this server's bridge is process ${ours}. Godot gives every editor the same debug adapter port by default, so the one this editor names in its settings is not necessarily the one it holds. Playing the game now would put another editor's console and another project's debugger under this project's name.`;
}

export function dap(server: GodotServer): GodotDAPClient {
  const port = editorServes(server, 'dapPort', 'GDHARNESS_DAP_PORT', DEFAULT_DAP_PORT);
  if (server.dapClient !== null && server.dapClient.port !== port) {
    // Not disconnected first: the client whose port moved has an editor that is gone.
    server.dapClient = null;
  }
  if (server.dapClient === null) {
    server.dapClient = new GodotDAPClient(port);
    server.dapClient.engineVersion = server.locator.ownVersion();
    // The sink reads the run in hand each time it fires, so a second play and a run picked up later write to their own file.
    server.dapClient.setOutputSink((line) => {
      writeToTranscript(server, line);
    });
    // The note follows the held set when it changes without a call, such as a breakpoint clicked off in the gutter,
    // or the next server put back what the user had removed.
    const client = server.dapClient;
    // Into the note of the project whose set the client holds, which after a call naming another project is not the editor's.
    client.setBreakpointsSink((held) => {
      const seeded = server.adapter.breakpointsSeededOn;
      const project =
        seeded?.client === client
          ? seeded.project
          : (server.godotBridge.getStatus().projectPath ?? server.ownProject);
      if (project !== null) {
        writeBreakpointNote(project, held);
      }
    });
    // The gutter is the editor project's, so a line clicked off there is taken out of that project's note.
    client.setRemovedNotHeldSink((scriptPath, line) => {
      const project = server.godotBridge.getStatus().projectPath;
      if (typeof project !== 'string') {
        return;
      }
      const kept = withoutBreakpoint(readBreakpointNote(project), scriptPath, line);
      if (kept !== null) {
        writeBreakpointNote(project, kept);
      }
    });
  }
  return server.dapClient;
}

/**
 * Seeded once per client and project, and again for a client replaced because its editor moved. A call naming
 * another project lets go of the first's set and takes on the other's note, since a breakpoint is a line of one project's script.
 */
export function dapHoldingBreakpointsOf(server: GodotServer, projectPath: string): GodotDAPClient {
  const client = dap(server);
  const project = realAsFarAsItExists(projectPath);
  const seeded = server.adapter.breakpointsSeededOn;
  if (seeded?.client !== client || seeded.project !== project) {
    for (const { scriptPath, lines } of client.breakpointsHeld()) {
      for (const line of lines) {
        client.forgetBreakpoint(scriptPath, line);
      }
    }
    client.holdBreakpoints(readBreakpointNote(projectPath));
    server.adapter.breakpointsSeededOn = { client, project };
  }
  return client;
}

/**
 * Godot's adapter answers `initialize` by clearing every breakpoint unless `network/debug_adapter/sync_breakpoints`
 * is on. The addon turns it on, so an editor reporting it off had it turned off again since.
 */
export function breakpointsAtRisk(server: GodotServer): { breakpointsAtRisk?: string } {
  if (server.godotBridge.getStatus().syncsBreakpoints !== false) {
    return {};
  }
  return {
    breakpointsAtRisk:
      'This editor clears every breakpoint in its script editor whenever a debug session opens on its adapter, which this server does for its first breakpoint or stack read: network/debug_adapter/sync_breakpoints is off. The addon turns it on as it loads, so it was turned off since. Turn it on in Editor Settings > Network > Debug Adapter, or editor_launch restart turns it on again.',
  };
}

export function breakpointsForAGame(server: GodotServer, projectPath: string): string[] {
  return dapHoldingBreakpointsOf(server, projectPath)
    .breakpointsHeld()
    .flatMap((one) => one.lines.map((line) => `${projectSpelling(projectPath, one.scriptPath)}:${line}`));
}

/** Null for a game the editor plays, and for none. */
export function keptRun(game: GodotProcess | null): (GodotProcess & { keeper: string }) | null {
  if (game === null || game.throughEditor || exited(game) || game.keeper === undefined) {
    return null;
  }
  return { ...game, keeper: game.keeper };
}

export async function askTheKeptGame(
  server: GodotServer,
  keeper: string,
  request: DebugRequest,
  projectPath: string,
): Promise<ToolResponse> {
  // An evaluate reads the frame before it asks, then waits out the engine's first load.
  const answered = await askTheKeepersDebugger(
    keeper,
    request,
    request.op === 'evaluate' ? EVALUATE_MS + 2 * READ_MS : KEEPER_DEBUG_MS,
  );
  if ('unreached' in answered) {
    return server.createErrorResponse(
      `The debugger of the running game did not answer: ${String(answered.unreached)}.`,
      [
        'editor_run start starts the game again, with a debugger',
        'editor_status says whether it is still running',
      ],
    );
  }
  if (typeof answered['refused'] === 'string') {
    return server.createErrorResponse(answered['refused']);
  }
  // Each frame also says where its script is on this machine, as the editor's adapter names it.
  const stack = answered['stack'];
  return server.jsonTextResponse({
    ...answered,
    ...(Array.isArray(stack)
      ? {
          stack: stack.map((frame: Record<string, unknown>) => ({
            ...frame,
            ...(projectPath !== '' &&
            typeof frame['script'] === 'string' &&
            frame['script'].startsWith('res://')
              ? { path: join(projectPath, frame['script'].slice('res://'.length)) }
              : {}),
          })),
        }
      : {}),
  });
}

export function breakpointsAsProjectSpells(
  projectPath: string,
  held: readonly HeldBreakpoint[],
): { scriptPath: string; lines: readonly number[] }[] {
  return held.map((one) => ({
    scriptPath: projectSpelling(projectPath, one.scriptPath),
    lines: one.lines,
  }));
}

/** A pause that lands between frames waits for the game to stop and then for the next line of script. */
export const KEEPER_DEBUG_MS = PAUSE_MS + STEP_MS + 2 * READ_MS;

/**
 * Asked of the editor rather than of the cache, since the state worth reporting is disk right and editor not.
 * An editor that will not answer says so under `unchecked`, since a failure spelled like a pass stops being read.
 */
export async function classesTheEditorCannotSee(
  server: GodotServer,
  args: OperationParams,
): Promise<{ unseen: UnseenClass[]; stillHeld?: string[]; unchecked?: string }> {
  const projectPath = typeof args['projectPath'] === 'string' ? args['projectPath'] : '';
  if (projectPath === '') {
    return { unseen: [], unchecked: 'no projectPath, so there was nothing to read the cache from' };
  }
  // An editor open on something else holds a list for that project, so comparing would name the whole project unseen.
  const open = server.godotBridge.getStatus().projectPath;
  if (open === undefined || !isSameDirectory(open, projectPath)) {
    return {
      unseen: [],
      unchecked: `the connected editor is open on ${open ?? 'a project it did not name'}, not this one`,
    };
  }
  // The list itself is the evidence, since the editor plugin erases `ok` from every success result.
  let held: OperationParams;
  try {
    held = asParams(await server.godotBridge.invokeTool('global_classes', args));
  } catch (error) {
    return {
      unseen: [],
      unchecked: `the editor would not say what classes it is holding: ${errorMessage(error)}`,
    };
  }
  if (!Array.isArray(held['classes'])) {
    return { unseen: [], unchecked: 'the editor answered without a class list in it' };
  }
  const holds = held['classes'].map(String);
  return { unseen: unseenByEditor(projectPath, holds), stillHeld: heldButGone(projectPath, holds) };
}
