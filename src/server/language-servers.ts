import { join } from 'node:path';
import { answerJson, type ToolResponse } from '../answer-json.js';
import { readBreakpointNote, writeBreakpointNote } from '../breakpoint-note.js';
import { heldButGone, type UnseenClass, unseenByEditor } from '../class-cache.js';
import { type HeldBreakpoint, withoutBreakpoint } from '../dap-breakpoints.js';
import { GodotDAPClient } from '../dap-client.js';
import { handleDAPTool } from '../dap-tools.js';
import { DEFAULT_DAP_PORT } from '../dap-wire.js';
import type { DebugRequest } from '../debug-requests.js';
import { EVALUATE_MS, PAUSE_MS, READ_MS, STEP_MS } from '../debug-requests.js';
import { errorMessage } from '../errors.js';
import type { GodotProcess } from '../godot-process.js';
import { idleClosed } from '../idle-close.js';
import { askTheKeepersDebugger } from '../keeper-channel.js';
import { DEFAULT_LSP_PORT, GodotLSPClient } from '../lsp_client.js';
import { handleLSPTool } from '../lsp-tools.js';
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
      'Ask the user to point GDHARNESS_LSP_PORT at the right one',
    ];
  }
  return [
    "editor_launch opens the project's editor, which runs the language server",
    `Ask the user to enable Language Server in Editor Settings, on port ${editorServes(server, 'lspPort', 'GDHARNESS_LSP_PORT', DEFAULT_LSP_PORT)}`,
    'Or ask the user to set GDHARNESS_LSP_PORT to the port it serves',
  ];
}

export async function lsp(server: GodotServer): Promise<GodotLSPClient> {
  server.editorCallsTaken++;
  const port = editorServes(server, 'lspPort', 'GDHARNESS_LSP_PORT', DEFAULT_LSP_PORT);
  const moved = server.lspClient;
  if (moved !== null && moved.port !== port) {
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
    server.dapClient = null;
  }
  if (server.dapClient === null) {
    server.dapClient = new GodotDAPClient(port);
    server.dapClient.engineVersion = server.locator.ownVersion();
    server.dapClient.setOutputSink((line) => {
      writeToTranscript(server, line);
    });
    const client = server.dapClient;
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

export const KEEPER_DEBUG_MS = PAUSE_MS + STEP_MS + 2 * READ_MS;

export async function classesTheEditorCannotSee(
  server: GodotServer,
  args: OperationParams,
): Promise<{ unseen: UnseenClass[]; stillHeld?: string[]; unchecked?: string }> {
  const projectPath = typeof args['projectPath'] === 'string' ? args['projectPath'] : '';
  if (projectPath === '') {
    return { unseen: [], unchecked: 'no projectPath, so there was nothing to read the cache from' };
  }
  const open = server.godotBridge.getStatus().projectPath;
  if (open === undefined || !isSameDirectory(open, projectPath)) {
    return {
      unseen: [],
      unchecked: `the connected editor is open on ${open ?? 'a project it did not name'}, not this one`,
    };
  }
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
