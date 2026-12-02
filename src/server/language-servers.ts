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

/** Which debug adapter connection and breakpoint note were checked. */
export class AdapterState {
  /** The adapter connection and editor the owner check last passed for. See [adapterBelongsElsewhere]. */
  adapterPassed: { connection: object; editorPid: number } | null = null;
  /** Which client has taken on which project's breakpoint note. See [dapHoldingBreakpointsOf]. */
  breakpointsSeededOn: { readonly client: GodotDAPClient; readonly project: string } | null = null;
}

export async function handleLSP(server: GodotServer, toolName: string, args: unknown): Promise<ToolResponse> {
  return await handleLSPTool(await lsp(server), toolName, args);
}

/**
 * The editor this server opened, waited for when it has not connected yet, so that a call for its
 * language server is asked on the port it serves. Until the editor says which port that is, the
 * default is all there is to ask on, and an editor opened here beside another project's is moved
 * off the default: a diagnostics call made straight after the open was asked of the other
 * project's editor and refused for it. Null when nothing is on its way or once it has connected,
 * and the refusal the bridge's calls give when it never does.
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

/** A script_info question for the language server, whose refusal is the caller's error. */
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
  // The language server reads a class the editor has not seen as nothing, so a completion after
  // self. in a script extending one came back empty and a hover lost its types, with no word of why.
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

/**
 * What the language server client refused, as an error carrying what clears it, or null for an
 * answer. `asked` names what was unavailable, and `perScript` says whether the refusal is about
 * this script rather than the language server, which would refuse every script the same way.
 */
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
  // A server still reading the project, or one the connected editor names and has yet to start,
  // is the right one on the right port, so the port and settings remedies would send the caller
  // after a fault that is not there.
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

/** What to do about a language server that refused [param payload]'s call for itself. */
export function languageServerSolutions(server: GodotServer, payload: OperationParams): string[] {
  if (typeof payload['serves'] === 'string') {
    return [
      // Only with an editor there to name: with none, the status call answers nothing about the port.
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

/** The client for the language server of the editor this server follows, on the port it serves. */
export async function lsp(server: GodotServer): Promise<GodotLSPClient> {
  const port = editorServes(server, 'lspPort', 'GDHARNESS_LSP_PORT', DEFAULT_LSP_PORT);
  const moved = server.lspClient;
  if (moved !== null && moved.port !== port) {
    // Let go before the wait, so a call arriving during it builds on the client already made
    // for the new port instead of finding the old one and tearing the new one down.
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
 * Why the debug adapter on the port this editor named is not this editor's, or null.
 *
 * Godot has one default debug adapter port and every editor on a machine would take it, so the
 * addon reporting the port its editor's settings name is not the same as that editor having
 * bound it: two editors opened by hand both answer 6006, one of them holds it, and the answer
 * does not say which. A server connecting on that number then reads a console belonging to
 * another project, which is the wrong answer said with every field well-formed. It happened
 * here, to a fixture in this repository, against a real editor of another project on this
 * machine.
 *
 * Null where the operating system will not say who is listening, and null where the editor did
 * not say its own process id. Not knowing whose it is has never been grounds to refuse anywhere
 * else in this server and is not grounds here: the cost of refusing a working setup is a caller
 * who cannot run their game at all.
 *
 * Asked once per connection to the adapter and editor on the bridge, because the answer cannot
 * change while both last: a connection is to the process that accepted it. Asked before every
 * play, it started a process for every play, and a played start on a machine with every core
 * taken sat nine and then fourteen seconds before playing, in the stretch this query is part of.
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

/** The one debug adapter client, which the debug tools and an editor-played game share. */
export function dap(server: GodotServer): GodotDAPClient {
  const port = editorServes(server, 'dapPort', 'GDHARNESS_DAP_PORT', DEFAULT_DAP_PORT);
  if (server.dapClient !== null && server.dapClient.port !== port) {
    // Not disconnected first: the client whose port has moved is one whose editor is gone, so
    // there is nothing on the other end of it to say goodbye to.
    server.dapClient = null;
  }
  if (server.dapClient === null) {
    server.dapClient = new GodotDAPClient(port);
    // Written where it lands rather than where it is polled. The sink reads the run in hand each
    // time it fires, so a second play and a run picked up after a reconnect both write to their
    // own file without anything having to remember to re-point it.
    server.dapClient.setOutputSink((line) => {
      writeToTranscript(server, line);
    });
    // The note follows the held set when it changes without a call: a breakpoint of this
    // server's clicked off in the editor's gutter, or a file the adapter would not take back
    // before a play. Without this the next server put back what the user had just removed.
    const client = server.dapClient;
    // Into the note of the project whose set the client holds, which after a call naming
    // another project is not the editor's.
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
    // The gutter is the editor's project's, so a line clicked off there while the client holds
    // another project's set is taken out of the editor project's note.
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
 * The adapter client, with the breakpoints noted in [projectPath] as well as its own.
 *
 * Seeded once per client and project. What an earlier server set is taken on before this one's
 * first breakpoint call and before its first play, and a client replaced because its editor moved
 * is seeded again, since the set it held went with it. A call naming another project lets go of
 * the set held for the first and takes on the other's note, because a breakpoint is a line of one
 * project's script. Each project's own set stays in its note.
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
 * What a caller should know when the editor is one that clears its breakpoints as a session
 * opens. Empty when the editor keeps them.
 *
 * Godot's adapter answers `initialize` by clearing every breakpoint in the script editor unless
 * `network/debug_adapter/sync_breakpoints` is on. The addon turns it on as it loads, so an editor
 * reporting it off had it turned off again since.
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

/** Every held breakpoint as a game started here is handed it: `res://path:line`. */
export function breakpointsForAGame(server: GodotServer, projectPath: string): string[] {
  return dapHoldingBreakpointsOf(server, projectPath)
    .breakpointsHeld()
    .flatMap((one) => one.lines.map((line) => `${projectSpelling(projectPath, one.scriptPath)}:${line}`));
}

/**
 * The running game when this server started it and its keeper is its debugger, which answers the
 * debug_* tools for it. Null for a game the editor plays, and for none.
 */
export function keptRun(game: GodotProcess | null): (GodotProcess & { keeper: string }) | null {
  if (game === null || game.throughEditor || exited(game) || game.keeper === undefined) {
    return null;
  }
  return { ...game, keeper: game.keeper };
}

/** [param request] put to the debugger of the run this server started, as a tool's answer. */
export async function askTheKeptGame(
  server: GodotServer,
  keeper: string,
  request: DebugRequest,
  projectPath: string,
): Promise<ToolResponse> {
  // An evaluate reads the frame before it asks, and then waits out the engine's first load.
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

/** The held set as the project spells its files, which is how the caller named them. */
export function breakpointsAsProjectSpells(
  projectPath: string,
  held: readonly HeldBreakpoint[],
): { scriptPath: string; lines: readonly number[] }[] {
  return held.map((one) => ({
    scriptPath: projectSpelling(projectPath, one.scriptPath),
    lines: one.lines,
  }));
}

/**
 * How long a question to a kept game's debugger is given: a pause that lands between frames waits
 * for the game to stop and then for the next line of script, and its stack is read after that.
 */
export const KEEPER_DEBUG_MS = PAUSE_MS + STEP_MS + 2 * READ_MS;

/**
 * The project's own classes a connected editor is not holding, after a scan has finished.
 *
 * Asked of the editor rather than of the cache, because the cache is on disk and the state
 * worth reporting is the one where disk is right and the editor is not.
 *
 * An editor that will not answer says so under `unchecked` rather than answering with nothing.
 * Nothing is what a clean project answers, and a check whose failure is spelled the same as its
 * pass is a check that stops being read: this one exists because two projects were told they
 * were clean by three things in a row that were only silent.
 */
export async function classesTheEditorCannotSee(
  server: GodotServer,
  args: OperationParams,
): Promise<{ unseen: UnseenClass[]; stillHeld?: string[]; unchecked?: string }> {
  const projectPath = typeof args['projectPath'] === 'string' ? args['projectPath'] : '';
  if (projectPath === '') {
    return { unseen: [], unchecked: 'no projectPath, so there was nothing to read the cache from' };
  }
  // An editor open on something else holds a list for that project, and every class here would
  // be missing from it. Comparing them names the whole project as unseen, which is a wrong
  // answer said loudly, and the failure this exists to end was a wrong answer said quietly.
  const open = server.godotBridge.getStatus().projectPath;
  if (open === undefined || !isSameDirectory(open, projectPath)) {
    return {
      unseen: [],
      unchecked: `the connected editor is open on ${open ?? 'a project it did not name'}, not this one`,
    };
  }
  // The list itself is the evidence, rather than an `ok` beside it: the editor plugin erases
  // that key from every result it reports as a success, so a caller waiting to see one waits
  // for ever and calls the project clean while doing it. A refusal arrives as a rejection.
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
