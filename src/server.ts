/**
 * The MCP server: one tool call in, one answer out.
 *
 * Every tool is answered by one of four things. A headless operation runs the engine on the
 * project with the operations script and answers with its JSON. The editor addon answers over
 * the bridge, and a running game over the runtime socket. A few are answered here, by reading the
 * project directory or driving a game process. Which is which is decided in
 * `dispatch`, and the arguments have been checked against the tool's spec before it is reached.
 */

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { McpServer, ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server';
import { type StdioServerHandle, serveStdio } from '@modelcontextprotocol/server/stdio';
import { alive } from './alive.js';
import { answerJson, type ToolResponse } from './answer-json.js';
import { announcementPath, readAnnouncement, withdrawBridge } from './bridge-announce.js';
import {
  type CallProgress,
  newCallNotes,
  type SlotWaits,
  stillGoingSaid,
  withCallSignal,
} from './call-signal.js';
import type { GodotDAPClient } from './dap_client.js';
import { ensureHelperCompiled } from './desktop.js';
import { emptyRecord } from './dictionary.js';
import type { EditorStart } from './editor-open.js';
import { errorCode, errorMessage } from './errors.js';
import { type GodotBridge, getDefaultBridge } from './godot-bridge.js';
import { GodotLocator } from './godot-path.js';
import type { GodotProcess } from './godot-process.js';
import { idleSettled, usesTheEditor } from './idle-close.js';
import { DefectsSeen } from './issues.js';
import { EDITOR_PID_VARIABLE, envValue } from './launch.js';
import { type CallInFlight, callsInFlight, writeLifecycle } from './lifecycle-log.js';
import type { GodotLSPClient } from './lsp_client.js';
import { SnapshotStore } from './object-snapshot.js';
import { isGodotProject } from './paths.js';
import { oneShotOptionOf } from './process-children.js';
import { ensureProcessTable } from './process-table.js';
import { type ProtocolServer, setupPromptHandlers } from './prompts.js';
import { isRecord } from './records.js';
import { setupResourceHandlers } from './resources.js';
import { runningAs } from './run-record.js';
import { sweepAbandonedScratch } from './scratch.js';
import { answeredWithNotes, toldAnswer } from './server/answers.js';
import { settleTheLaunchReading } from './server/editor-launch.js';
import type { ExportOptions } from './server/export.js';
import { ourProject } from './server/game-pick.js';
import {
  announceTheBridge,
  keepTryingTheBridge,
  stopTryingTheBridge,
  stopWatchingForASuccessor,
  takeOverFromAPredecessor,
  tellTheEditorItIsInUse,
} from './server/handover.js';
import type { ClassRebuild } from './server/import-scan.js';
import type { CallOnAGame } from './server/runtime-calls.js';
import { heartbeatMs } from './server/test-run.js';
import { validateArguments } from './server/validation.js';
import { serverInstructions } from './server-instructions.js';
import { DEBUG_MODE, SERVER_VERSION } from './server-version.js';
import { shippedListedRunner, shippedOperationsScript } from './setup.js';
import { asParams, type OperationParams } from './tool-args.js';
import { buildToolDefinitions, type MCPToolDefinition, TOOL_SPECS, toolSpec } from './tool-definitions.js';
import { UpdateCheck } from './update-check.js';

/** How long a server runs before the lifecycle log asks which process started it. */
const PARENT_ASKED_AFTER_MS = 5_000;

/** Tool arguments as the client sent them, copied onto an object with no prototype. */
function ownArguments(params: unknown): OperationParams {
  // The keys are the `arguments` member of a tools/call, straight off the wire. JSON.parse
  // makes `__proto__` an own enumerable property, and a write of it to an ordinary object would
  // re-parent that object onto caller-supplied data rather than store a key.
  const result: OperationParams = emptyRecord();
  const source = asParams(params);
  for (const key of Object.keys(source)) {
    result[key] = source[key];
  }
  return result;
}

const STATIC_LIST_HINT = { ttlMs: 5 * 60_000, cacheScope: 'private' } as const;

export class GodotServer {
  private stdio: StdioServerHandle | null = null;
  readonly locator = new GodotLocator();
  readonly operationsScript = shippedOperationsScript();
  /** The options of each platform's presets, by engine and platform, read once in an editor. */
  readonly exportOptionsRead = new Map<string, ExportOptions>();
  /** By project, the stale classes the last class cache rebuild left out, one per line. */
  readonly unlistedClasses = new Map<string, string>();
  /** By project, the class cache rebuild in progress, which a call arriving meanwhile waits on. */
  readonly classRebuilds = new Map<string, Promise<ClassRebuild>>();
  /**
   * By project, the rebuild of a class list the engine could not read that failed, with the list
   * file's size and time when it did. It is tried again once the file changes.
   */
  readonly failedListRebuilds = new Map<string, { file: string; failure: string }>();
  /** The pending calls answered while the kept game was held, whose timing counts the hold. */
  readonly heldWhilePending = new Set<number>();
  /** The object snapshots taken while this server runs, by the id each answer named. */
  readonly objectSnapshots = new SnapshotStore();
  // The game hands the errors an evaluate raises to whatever call it is held inside.
  readonly evaluatedWhilePending = new Set<number>();
  readonly listedRunner = shippedListedRunner();
  readonly godotBridge: GodotBridge;
  private readonly tools: MCPToolDefinition[] = buildToolDefinitions();
  /**
   * Every run this server holds, in start order, and the only place they are listed. A run that has
   * ended stays until a start of its place replaces it or newer ended runs push it out, so what it
   * printed and how it ended can still be read. Read through [pickRun] and [currentRun].
   */
  readonly runs: GodotProcess[] = [];
  // When this server last answered an editor_run check, whose run is kept nowhere afterwards.
  lastCheckAt: number | null = null;
  readonly updates = new UpdateCheck(SERVER_VERSION);
  noticedUpdate = false;
  callsSinceNotice = 0;
  callsSinceFeedback = 0;
  readonly defectsSeen = new DefectsSeen();
  lspClient: GodotLSPClient | null = null;
  dapClient: GodotDAPClient | null = null;
  /** The adapter connection and editor the owner check last passed for. See [adapterBelongsElsewhere]. */
  adapterPassed: { connection: object; editorPid: number } | null = null;
  /** Which client has taken on which project's breakpoint note. See [dapHoldingBreakpointsOf]. */
  breakpointsSeededOn: { readonly client: GodotDAPClient; readonly project: string } | null = null;
  bridgeStartupError: string | null = null;
  bridgeRetry: NodeJS.Timeout | null = null;
  successorWatch: NodeJS.Timeout | null = null;
  /**
   * The answer of every call once a newer server of this project has replaced this one: settled
   * then, so the calls still running are answered with it too.
   */
  readonly replaced = Promise.withResolvers<ToolResponse>();
  replacedAnswer: ToolResponse | null = null;
  consoleWatch: NodeJS.Timeout | null = null;
  private lastProjectPath: string | null = null;
  shutdownInitiated = false;
  /**
   * The editor this server started that has not dialled in yet, by pid, or null.
   *
   * An editor imports a project before it loads a plugin, and on a large one that is minutes. While
   * this process is alive and nothing has connected, the honest answer to "is an editor coming" is
   * yes, whatever the bridge's own grace window says: the window is measured from the port being
   * taken, which is the right reference for an editor that was already running and has to notice,
   * and no reference at all for one started afterwards.
   */
  launchedEditor: {
    readonly pid: number;
    readonly startedAt: number | null;
    readonly projectPath: string;
    /** What it was started with, which a restart answers with as an open does. */
    readonly arguments: readonly string[];
    /** How it was started, so a start that died as it started can be made again the same way. */
    readonly start: EditorStart;
  } | null = null;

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

  /**
   * The editor this server closed on request, until another connects or is opened.
   *
   * Positive evidence that nothing is coming, which the bridge's grace window does not have: a close
   * in a server's first half-minute was followed by mayYetConnect true, so a caller would have waited
   * for the editor it had just closed.
   */
  closedHere: { readonly editorPid: number; readonly at: string } | null = null;
  /**
   * Every editor that has greeted this server, by pid. The editor this server launched stays its
   * launched editor after it connects, so one that connected and then went is told apart from one
   * that never connected only by this.
   */
  readonly greetedEditors = new Set<number>();

  /** A number for a call to [param tool], noting whether it uses the editor. */
  private takeCall(tool: string): number {
    if (usesTheEditor(tool)) {
      this.editorCallsTaken++;
    }
    return this.callsTaken++;
  }

  /** The calls being answered, by a number of their own, which the lifecycle log's ended line names. */
  readonly inFlight = new Map<number, CallInFlight>();
  /** The runtime calls being answered, each with the game it went to. */
  readonly callsOnGames = new Set<CallOnAGame>();
  private callsTaken = 0;
  /** The calls taken that use the editor or its game. */
  editorCallsTaken = 0;
  /** [member editorCallsTaken] when the editor was last told calls are being made. */
  callsToldOf = 0;
  /** Where answers too large to send are written, made the first time one is. */
  answersDirectory: string | undefined;
  /** The client the lifecycle log last named, so a line is written only when it changes. */
  private clientNoted: string | null = null;
  /** The command line of the process that started this one, once asked, for the ended line. */
  private parentCommand: string | null = null;
  private endNoted = false;

  /**
   * The project this server was set up for, from the config `setup` wrote, or null.
   *
   * Null for a config written by hand or a bare `npx gdharness`: without it there is nowhere to
   * announce a bridge, so the port stays the whole contract and the server holds out for it.
   */
  readonly ownProject: string | null;
  announcedAt: string | null = null;
  /** The predecessor this server is waiting on for the configured bridge port, while it waits. */
  handingOverFrom: number | null = null;
  /** The predecessor that was still holding the configured port when the wait for it ran out. */
  notHandedOverBy: number | null = null;

  constructor() {
    this.ownProject = envValue('GDHARNESS_PROJECT') ?? null;
    this.godotBridge = getDefaultBridge(this.ownProject);
    this.godotBridge.identifyEditorsWith(oneShotOptionOf);
    this.godotBridge.on('godot_connected', () => {
      const greeted = this.godotBridge.getStatus().editorPid;
      if (greeted !== undefined) {
        this.greetedEditors.add(greeted);
      }
      this.closedHere = null;
      const project = this.godotBridge.getStatus().projectPath;
      if (project !== undefined && project !== '') {
        idleSettled(project);
      }
      settleTheLaunchReading(this);
    });
    this.setupShutdownHandlers();
  }

  /** Debug lines go to stderr, since stdout is the JSON-RPC stream. */
  logDebug(message: string): void {
    if (DEBUG_MODE) {
      console.error(`[DEBUG] ${message}`);
    }
  }

  createErrorResponse(message: string, possibleSolutions: string[] = []): ToolResponse {
    console.error(`[SERVER] Error response: ${message}`);
    const response: ToolResponse = { content: [{ type: 'text', text: message }], isError: true };
    if (possibleSolutions.length > 0) {
      response.content.push({
        type: 'text',
        text: `Next:\n- ${possibleSolutions.join('\n- ')}`,
      });
    }
    return response;
  }

  jsonTextResponse(payload: unknown): ToolResponse {
    return { content: [{ type: 'text', text: answerJson(payload) }] };
  }

  /**
   * An answer the editor gave, saying so under readBy or writtenBy as a headless one does. A caller
   * told the headless engine by a field and the editor by its absence could not tell the editor from
   * an answer that left the field out.
   */
  byTheEditor(answered: ToolResponse, effect: 'reads' | 'writes'): ToolResponse {
    const [first, ...rest] = answered.content;
    if (answered.isError === true || first?.type !== 'text') {
      return answered;
    }
    let payload: unknown;
    try {
      payload = JSON.parse(first.text);
    } catch {
      return answered;
    }
    if (!isRecord(payload)) {
      return answered;
    }
    const said = effect === 'reads' ? { readBy: 'the editor' } : { writtenBy: 'the editor' };
    return { ...answered, content: [{ type: 'text', text: answerJson({ ...payload, ...said }) }, ...rest] };
  }

  async run(): Promise<void> {
    this.noteTheStart();

    // A 2025 initialize is answered with the unsupported-protocol-version error naming 2026-07-28,
    // and the connection stays open for a modern opening.
    this.stdio = serveStdio(() => this.protocol(), {
      legacy: 'reject',
      onerror: (error) => {
        console.error('[MCP Error]', error);
      },
    });
    process.stdin.once('end', () => {
      void this.handleShutdown('stdin:end', 0);
    });
    console.error('gdharness running on stdio');
    tellTheEditorItIsInUse(this);
    // Looked for beside the first requests, not before them: an engine's first --version on a
    // loaded machine held server/discover past the client's thirty seconds.
    void this.locator.find().then((located) => {
      console.error(
        located.ok
          ? `[SERVER] Using Godot at: ${located.path}`
          : `[SERVER] ${GodotLocator.refusal(located).message} Until that is fixed every tool that runs the engine will say so.`,
      );
    });
    sweepAbandonedScratch();
    // The helper a windowed run starts through and the process table, compiled now rather than
    // inside the first windowed start or listing, which on a slow machine took longer than either
    // is given. Once per machine and version. A server finding another already compiling goes on
    // without waiting.
    if (process.platform === 'win32') {
      void ensureHelperCompiled(undefined, undefined, false);
      void ensureProcessTable(false);
    }

    // A bridge that cannot bind must not take the stdio server down with it: the tools that
    // need no editor still work, and editor_status says what happened.
    try {
      try {
        await takeOverFromAPredecessor(this);
        await this.godotBridge.start();
      } finally {
        // Cleared once the bridge is on a port, not when the wait ends: a held port refusing and a
        // free one taking it is the last step of the handover, and a status read between the two
        // said no handover and no port.
        this.handingOverFrom = null;
      }
      this.bridgeStartupError = null;
      const bridgeStatus = this.godotBridge.getStatus();
      console.error(`[SERVER] Godot Editor Bridge started on ${bridgeStatus.host}:${bridgeStatus.port}`);
      await announceTheBridge(this);
    } catch (bridgeError) {
      const code = errorCode(bridgeError) ?? null;
      const reason = errorMessage(bridgeError);
      this.bridgeStartupError = code && !reason.includes(code) ? `${code}: ${reason}` : reason;
      console.error(`[SERVER] Warning: Godot Editor Bridge failed to start: ${this.bridgeStartupError}`);
      console.error('[SERVER] Continuing without bridge-backed editor tools, and trying again.');
      keepTryingTheBridge(this);
    }
  }

  private async cleanup(): Promise<void> {
    this.logDebug('Cleaning up resources');
    stopTryingTheBridge(this);
    stopWatchingForASuccessor(this);
    if (this.consoleWatch !== null) {
      clearInterval(this.consoleWatch);
      this.consoleWatch = null;
    }
    withdrawBridge(this.announcedAt);
    this.announcedAt = null;
    // The run is left running. It is spawned detached and its output goes to a file precisely so
    // that this server going away is not the end of it: the harness restarts this process on its
    // own schedule, and killing the game here would be this server doing by hand exactly what
    // detaching was for. A game the editor plays is the editor's to end and was never killed
    // here anyway. The note on disk is what the next server picks it back up by, and
    // `editor_run stop` is what ends it.
    this.runs.length = 0;
    // Each of these is allowed to fail without stopping the rest of the shutdown, but a
    // failure has to leave a trace: a stop that did not release the language server port is
    // indistinguishable from one that did until the next run cannot bind.
    if (this.lspClient) {
      try {
        await this.lspClient.disconnect();
      } catch (error) {
        this.logDebug(`LSP client did not disconnect cleanly: ${errorMessage(error)}`);
      }
      this.lspClient = null;
    }
    if (this.dapClient) {
      try {
        // Abandoned rather than disconnected. Godot stops the game it is playing when this session
        // sends the protocol's disconnect, `terminateDebuggee: false` and all, so saying goodbye
        // here ended an editor-played run on every reconnect a harness performed.
        await this.dapClient.abandon();
      } catch (error) {
        this.logDebug(`DAP client did not let go cleanly: ${errorMessage(error)}`);
      }
      this.dapClient = null;
    }
    try {
      await this.godotBridge.stop();
    } catch (error) {
      this.logDebug(`Godot bridge did not stop cleanly: ${errorMessage(error)}`);
    }
    await this.stdio?.close();
  }

  /**
   * The lifecycle log's started line, and the replaced line when a live server of the same project
   * holds its announcement. The parent's command line follows on a line of its own a few seconds
   * in: reading it costs a question to the platform, and a server started and ended within
   * seconds, as a test suite starts hundreds, then costs none.
   */
  private noteTheStart(): void {
    const cwd = process.cwd();
    const mcpJson = join(cwd, '.mcp.json');
    const announced = this.ownProject === null ? null : readAnnouncement(announcementPath(this.ownProject));
    const predecessor =
      announced !== null && announced.pid !== process.pid && alive(announced.pid) ? announced.pid : null;
    writeLifecycle('started', {
      argv: process.argv.slice(1),
      cwd,
      project: this.ownProject,
      mcpJson: existsSync(mcpJson) ? mcpJson : null,
    });
    if (predecessor !== null) {
      writeLifecycle('replaced', { project: this.ownProject, predecessor });
    }
    const ask = setTimeout(() => {
      void runningAs(process.ppid).then((parent) => {
        this.parentCommand = parent?.kind === 'commandLine' ? parent.text : null;
        writeLifecycle('parent', {
          command: this.parentCommand,
          ...(parent === null ? { why: 'the platform would not say' } : {}),
          ...(parent?.unread === undefined ? {} : { why: parent.unread }),
        });
      });
    }, PARENT_ASKED_AFTER_MS);
    ask.unref();
  }

  /** The lifecycle log's ended line, written once, by whichever way out is taken first. */
  noteTheEnd(cause: string, more: Record<string, unknown> = {}): void {
    if (this.endNoted) {
      return;
    }
    this.endNoted = true;
    writeLifecycle('ended', {
      cause,
      project: this.ownProject,
      ...(this.parentCommand === null ? {} : { parentCommand: this.parentCommand }),
      ...(this.clientNoted === null ? {} : { client: this.clientNoted }),
      inFlight: callsInFlight(this.inFlight.values()),
      ...more,
    });
  }

  /** The lifecycle log's client line, when a request names a client other than the last named. */
  private noteTheClient(client: { readonly name: string; readonly version: string } | undefined): void {
    if (client === undefined) {
      return;
    }
    const said = `${client.name} ${client.version}`;
    if (said === this.clientNoted) {
      return;
    }
    this.clientNoted = said;
    writeLifecycle('client', { client: { name: client.name, version: client.version } });
  }

  private setupShutdownHandlers(): void {
    const requestShutdown = (source: string, exitCode?: number): void => {
      void this.handleShutdown(source, exitCode);
    };
    // Written down before the process goes, which Node's own report of an uncaught error does not
    // do anywhere the next session can read. Then the same end Node gives it.
    process.on('uncaughtException', (error: unknown, origin: string) => {
      this.noteTheEnd(origin === 'unhandledRejection' ? 'unhandledRejection' : 'uncaughtException', {
        error: error instanceof Error ? (error.stack ?? error.message) : String(error),
      });
      console.error(error);
      process.exit(1);
    });
    process.once('SIGINT', () => {
      requestShutdown('SIGINT', 0);
    });
    process.once('SIGTERM', () => {
      requestShutdown('SIGTERM', 0);
    });
    process.once('SIGHUP', () => {
      requestShutdown('SIGHUP', 0);
    });
    process.once('beforeExit', (code: number) => {
      requestShutdown(`beforeExit:${code}`);
    });
    process.once('exit', (code: number) => {
      this.noteTheEnd(`exit:${code}`);
      this.forceCleanupOnExit();
    });
  }

  async handleShutdown(source: string, exitCode?: number): Promise<void> {
    if (this.shutdownInitiated) {
      return;
    }
    this.shutdownInitiated = true;
    this.noteTheEnd(source);
    this.logDebug(`Shutting down server via ${source}`);
    try {
      await this.cleanup();
    } catch (error) {
      console.error(`[SERVER] Shutdown cleanup failed (${source}):`, error);
    } finally {
      if (typeof exitCode === 'number') {
        process.exit(exitCode);
      }
    }
  }

  private forceCleanupOnExit(): void {
    if (this.shutdownInitiated) {
      return;
    }
    this.shutdownInitiated = true;
    // Nothing left to do here. 'exit' runs synchronously and the process is gone the moment this
    // returns, so killing the game was the only thing that could still happen. It no longer
    // should, for the reason cleanup() gives. The bridge's close is a promise that would never
    // settle, and the sockets go with the process anyway.
    this.runs.length = 0;
  }

  /**
   * A protocol object answering for this server, built afresh each time the stdio entry asks.
   *
   * It holds no state of its own: everything a call reads or changes lives on this server, which
   * outlives every protocol object made for it.
   */
  private protocol(): McpServer {
    // Handlers go on the low-level server McpServer wraps rather than through registerTool: the
    // schemas are authored as data in tool-definitions.ts and validated against the same data
    // before dispatch. The capabilities are declared there too, because McpServer handed a tools
    // capability installs handlers of its own and tells clients the list can change, which this one
    // never does.
    const mcp = new McpServer(
      { name: 'gdharness', version: SERVER_VERSION },
      {
        instructions: serverInstructions(),
        // What a 2026 client may keep without asking again. The lists and the discovery answer are
        // fixed for the life of a server, and a client keys what it keeps by the server's name and
        // version, so an upgrade is never answered from an older list. Five minutes rather than the
        // life of the server, because a build of the same version can add a tool. A resource read is
        // a project file and stays uncached.
        cacheHints: {
          'server/discover': STATIC_LIST_HINT,
          'tools/list': STATIC_LIST_HINT,
          'resources/list': STATIC_LIST_HINT,
          'resources/templates/list': STATIC_LIST_HINT,
        },
      },
    );
    const protocol = mcp.server;
    protocol.registerCapabilities({ tools: {}, resources: {}, completions: {}, prompts: {} });
    this.setupToolHandlers(protocol);
    setupPromptHandlers(protocol);
    // The project this server serves first, so a call naming another project's game does not move
    // what the resources read. The last project named stands in only for a server that can name
    // none.
    setupResourceHandlers(protocol, () => ourProject(this) ?? this.lastProjectPath);
    protocol.onerror = (error) => {
      console.error('[MCP Error]', error);
    };
    return mcp;
  }

  private setupToolHandlers(protocol: ProtocolServer): void {
    // From the envelope every request carries, which the SDK lifts out of _meta under its own keys.
    const clientOf = (envelope: object | undefined): { name: string; version: string } | undefined => {
      const client = isRecord(envelope) ? envelope['io.modelcontextprotocol/clientInfo'] : undefined;
      if (isRecord(client)) {
        const { name, version } = client;
        if (typeof name === 'string' && typeof version === 'string') {
          return { name, version };
        }
      }
      return undefined;
    };
    protocol.setRequestHandler('tools/list', (_request, ctx) => {
      this.noteTheClient(clientOf(ctx.mcpReq.envelope));
      return { tools: this.tools };
    });
    protocol.setRequestHandler('tools/call', async (request, ctx) => {
      this.logDebug(`Handling tool request: ${request.params.name}`);
      if (this.replacedAnswer !== null) {
        return this.replacedAnswer;
      }
      this.noteTheClient(clientOf(ctx.mcpReq.envelope));
      const spec = toolSpec(request.params.name);
      if (!spec) {
        throw new ProtocolError(
          ProtocolErrorCode.MethodNotFound,
          `Unknown tool: ${request.params.name}. Tools: ${TOOL_SPECS.map((tool) => tool.name).join(', ')}`,
        );
      }

      const args = ownArguments(request.params.arguments);
      const checked = validateArguments(this, spec, args);
      if (!checked.ok) {
        return checked.response;
      }
      // Only a project, since it becomes the root the godot:// resources are read under: any
      // directory named here, the root of a drive included, was taken as one.
      const project = args['projectPath'];
      if (typeof project === 'string' && isGodotProject(project)) {
        this.lastProjectPath = project;
      }
      // Started here and not waited for: whatever it learns lands on a later call, and a
      // registry that never answers costs this one nothing.
      this.updates.refresh();
      // Only to a client that sent a token, which is how it says it wants to hear: a long call
      // that says nothing is cut off by a client's idle limit, a test tier past thirty minutes
      // included, and every finished suite went with it.
      const token = ctx.mcpReq._meta?.progressToken;
      const progress: CallProgress | undefined =
        token === undefined
          ? undefined
          : (done, message) => {
              ctx.mcpReq
                .notify({
                  method: 'notifications/progress',
                  params: { progressToken: token, progress: done, message },
                })
                .catch((error: unknown) => {
                  this.logDebug(`Progress for ${spec.name} was not sent: ${errorMessage(error)}`);
                });
            };
      const call = this.takeCall(spec.name);
      this.inFlight.set(call, { tool: spec.name, op: checked.op ?? '', startedAt: Date.now() });
      const slotWaits: SlotWaits = { ms: 0, said: undefined };
      const notes = newCallNotes();
      try {
        const won = await Promise.race([
          withCallSignal(
            ctx.mcpReq.signal,
            () => answeredWithNotes(this, spec.name, checked.op ?? '', args),
            progress,
            {
              everyMs: heartbeatMs(),
              said: (elapsedMs) => stillGoingSaid(spec.name, checked.op, elapsedMs),
            },
            slotWaits,
            notes,
          ).then((answered) => ({ answered, replaced: false })),
          this.replaced.promise.then((answered) => ({ answered, replaced: true })),
        ]);
        return won.replaced ? won.answered : toldAnswer(this, spec.name, won.answered, notes, slotWaits);
      } finally {
        this.inFlight.delete(call);
      }
    });
  }
}

export async function runGodotServer(): Promise<void> {
  // A server is never an editor, so this variable in its environment is another editor's: one whose
  // terminal started the harness. Everything this server starts would inherit it, a game then
  // announcing itself as that editor's and an editor reading itself as started by it.
  delete process.env[EDITOR_PID_VARIABLE];
  const server = new GodotServer();
  await server.run();
}
