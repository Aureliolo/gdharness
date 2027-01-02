import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { McpServer, ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server';
import { type StdioServerHandle, serveStdio } from '@modelcontextprotocol/server/stdio';
import { accessRefusal, accessSettings } from './access.js';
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
import type { CsharpLspClient } from './csharp-lsp.js';
import type { GodotDAPClient } from './dap-client.js';
import { ensureHelperCompiled } from './desktop.js';
import { emptyRecord } from './dictionary.js';
import type { EditorStart } from './editor-open.js';
import { callSlotLimitMs } from './engine-slots.js';
import { errorCode, errorMessage, Refusal } from './errors.js';
import { type GodotBridge, getDefaultBridge } from './godot-bridge.js';
import { GodotLocator } from './godot-path.js';
import type { GodotProcess } from './godot-process.js';
import { idleSettled, projectOfCall, usesTheEditorOf, usesTheGame } from './idle-close.js';
import { EDITOR_PID_VARIABLE, envValue } from './launch.js';
import { type CallInFlight, callsInFlight, writeLifecycle } from './lifecycle-log.js';
import type { GodotLSPClient } from './lsp_client.js';
import { isGodotProject } from './paths.js';
import { oneShotOptionOf } from './process-children.js';
import { ensureProcessTable } from './process-table.js';
import { type ProtocolServer, setupPromptHandlers } from './prompts.js';
import { isRecord } from './records.js';
import { setupResourceHandlers } from './resources.js';
import { runningAs } from './run-record.js';
import { sweepAbandonedScratch } from './scratch.js';
import { AnswerState, answeredWithNotes, toldAnswer } from './server/answers.js';
import { DebugState } from './server/debug-tools.js';
import { LaunchState, settleTheLaunchReading } from './server/editor-launch.js';
import { ExportState } from './server/export.js';
import { stopForgottenGames } from './server/forgotten-games.js';
import { CheckState } from './server/game-pick.js';
import {
  announceTheBridge,
  HandoverState,
  keepTryingTheBridge,
  stopTryingTheBridge,
  stopWatchingForASuccessor,
  takeOverFromAPredecessor,
  tellTheEditorItIsInUse,
} from './server/handover.js';
import { HeadlessState } from './server/headless-ops.js';
import { packTheRunsWhenIdle } from './server/idle-runs.js';
import { ClassCacheState } from './server/import-scan.js';
import { AdapterState } from './server/language-servers.js';
import { ourProject } from './server/run-identity.js';
import { RuntimeCallState } from './server/runtime-ask.js';
import { heartbeatMs } from './server/test-engine.js';
import { TestRunState } from './server/test-run.js';
import { validateArguments } from './server/validation.js';
import { serverInstructions } from './server-instructions.js';
import { DEBUG_MODE, SERVER_VERSION } from './server-version.js';
import { shippedOperationsScript } from './setup.js';
import { skillFiles } from './skill.js';
import { asParams, type OperationParams } from './tool-args.js';
import { buildToolDefinitions, type MCPToolDefinition, TOOL_SPECS, toolSpec } from './tool-definitions.js';
import { listingNote, takenCall, toolListing } from './tool-listing.js';
import { UpdateCheck } from './update-check.js';

const PARENT_ASKED_AFTER_MS = 5_000;

function ownArguments(params: unknown): OperationParams {
  const result: OperationParams = emptyRecord();
  const source = asParams(params);
  for (const key of Object.keys(source)) {
    result[key] = source[key];
  }
  return result;
}

const STATIC_LIST_HINT = { ttlMs: 5 * 60_000, cacheScope: 'private' } as const;

export class GodotServer {
  // Read as the server is built, so a setting that does not parse stops the start.
  readonly access = accessSettings();
  readonly answers = new AnswerState();
  readonly exports = new ExportState();
  readonly classCache = new ClassCacheState();
  readonly headless = new HeadlessState();
  readonly runtimeCalls = new RuntimeCallState();
  readonly debug = new DebugState();
  readonly testRuns = new TestRunState();
  readonly adapter = new AdapterState();
  readonly handover = new HandoverState();
  readonly launch = new LaunchState();
  readonly checks = new CheckState();

  private stdio: StdioServerHandle | null = null;
  readonly locator = new GodotLocator();
  readonly operationsScript = shippedOperationsScript();
  readonly godotBridge: GodotBridge;
  private readonly listing = toolListing();
  private readonly tools: MCPToolDefinition[] = buildToolDefinitions(this.listing.specs);
  readonly runs: GodotProcess[] = [];
  readonly updates = new UpdateCheck(SERVER_VERSION);
  lspClient: GodotLSPClient | null = null;
  csharpLsp: CsharpLspClient | null = null;
  dapClient: GodotDAPClient | null = null;
  bridgeStartupError: string | null = null;
  consoleWatch: NodeJS.Timeout | null = null;
  private lastProjectPath: string | null = null;
  shutdownInitiated = false;
  launchedEditor: {
    readonly pid: number;
    readonly startedAt: number | null;
    readonly projectPath: string;
    readonly arguments: readonly string[];
    readonly start: EditorStart;
  } | null = null;

  closedHere: { readonly editorPid: number; readonly at: string } | null = null;
  readonly greetedEditors = new Set<number>();

  private takeCall(tool: string, project: string | null): number {
    if (usesTheEditorOf(tool, project, this.godotBridge.getStatus().projectPath)) {
      this.editorCallsTaken++;
    }
    this.noteGameUse(tool);
    return this.callsTaken++;
  }

  private noteGameUse(tool: string): void {
    this.calledAt = Date.now();
    if (usesTheGame(tool)) {
      this.gameUsedAt = Date.now();
    }
  }

  readonly inFlight = new Map<number, CallInFlight>();
  gameUsedAt = Date.now();
  calledAt = Date.now();
  private callsTaken = 0;
  editorCallsTaken = 0;
  private clientNoted: string | null = null;
  private parentCommand: string | null = null;
  private endNoted = false;

  readonly ownProject: string | null;
  announcedAt: string | null = null;
  handingOverFrom: number | null = null;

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

    this.stdio = serveStdio(() => this.protocol(), {
      legacy: 'serve',
      onerror: (error) => {
        console.error('[MCP Error]', error);
      },
    });
    process.stdin.once('end', () => {
      void this.handleShutdown('stdin:end', 0);
    });
    console.error('gdharness running on stdio');
    tellTheEditorItIsInUse(this);
    stopForgottenGames(this);
    packTheRunsWhenIdle(this);
    void this.locator.find().then((located) => {
      console.error(
        located.ok
          ? `[SERVER] Using Godot at: ${located.path}`
          : `[SERVER] ${GodotLocator.refusal(located).message} Until that is fixed every tool that runs the engine will say so.`,
      );
    });
    sweepAbandonedScratch();
    if (process.platform === 'win32') {
      void ensureHelperCompiled(undefined, undefined, false);
      void ensureProcessTable(false);
    }

    try {
      try {
        await takeOverFromAPredecessor(this);
        await this.godotBridge.start();
      } finally {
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
    for (const folder of this.godotBridge.alsoServed) {
      withdrawBridge(announcementPath(folder));
    }
    for (const run of this.runs) {
      run.network?.close();
    }
    this.runs.length = 0;
    if (this.lspClient) {
      try {
        await this.lspClient.disconnect();
      } catch (error) {
        this.logDebug(`LSP client did not disconnect cleanly: ${errorMessage(error)}`);
      }
      this.lspClient = null;
    }
    await this.csharpLsp?.disconnect();
    this.csharpLsp = null;
    if (this.dapClient) {
      try {
        // Abandoned rather than disconnected: Godot stops the game it is playing when the session
        // sends the protocol's disconnect, even with `terminateDebuggee: false`.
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
    this.runs.length = 0;
  }

  private protocol(): McpServer {
    // Handlers go on the low-level server, not registerTool: McpServer with a tools capability installs
    // its own handlers and says the list can change.
    const mcp = new McpServer(
      { name: 'gdharness', version: SERVER_VERSION },
      {
        instructions: serverInstructions(listingNote(this.listing)),
        // What a 2026 client may cache, keyed by server name and version: five minutes covers a
        // same-version build adding a tool.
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
    setupResourceHandlers(protocol, {
      projectPath: () => ourProject(this) ?? this.lastProjectPath,
      guide: (file) => skillFiles(SERVER_VERSION).get(join(...file.split('/'))) ?? '',
      call: async (tool, op, args) => await this.answerForResource(tool, op, args),
    });
    protocol.onerror = (error) => {
      console.error('[MCP Error]', error);
    };
    return mcp;
  }

  private async answerForResource(tool: string, op: string, args: Record<string, unknown>): Promise<string> {
    const project = projectOfCall(args);
    const call = this.takeCall(tool, project);
    this.inFlight.set(call, { tool, op, startedAt: Date.now(), project });
    try {
      const answered = await answeredWithNotes(this, tool, op, args);
      const said = answered.content.flatMap((item) => (item.type === 'text' ? [item.text] : [])).join('\n');
      if (answered.isError === true) {
        throw new Refusal(said);
      }
      return said;
    } finally {
      this.inFlight.delete(call);
      this.noteGameUse(tool);
    }
  }

  private projectAskedOf(args: OperationParams): string | null {
    return projectOfCall(args) ?? ourProject(this) ?? this.lastProjectPath;
  }

  private setupToolHandlers(protocol: ProtocolServer): void {
    const clientOf = (envelope: object | undefined): { name: string; version: string } | undefined => {
      const client = isRecord(envelope) ? envelope['io.modelcontextprotocol/clientInfo'] : undefined;
      if (isRecord(client)) {
        const { name, version } = client;
        if (typeof name === 'string' && typeof version === 'string') {
          return { name, version };
        }
      }
      // oxlint-disable-next-line typescript/no-deprecated -- a 2025 client names itself only in initialize
      return protocol.getClientVersion();
    };
    protocol.setRequestHandler('tools/list', (_request, ctx) => {
      this.noteTheClient(clientOf(ctx.mcpReq.envelope));
      return { tools: this.tools };
    });
    protocol.setRequestHandler('tools/call', async (request, ctx) => {
      this.logDebug(`Handling tool request: ${request.params.name}`);
      this.noteTheClient(clientOf(ctx.mcpReq.envelope));
      const taken = takenCall(
        this,
        this.listing,
        request.params.name,
        ownArguments(request.params.arguments),
      );
      if ('response' in taken) {
        return taken.response;
      }
      const spec = toolSpec(taken.name);
      if (!spec) {
        throw new ProtocolError(
          ProtocolErrorCode.MethodNotFound,
          `Unknown tool: ${taken.name}. Tools: ${TOOL_SPECS.map((tool) => tool.name).join(', ')}`,
        );
      }

      const args = ownArguments(taken.args);
      const checked = validateArguments(this, spec, args);
      if (!checked.ok) {
        return checked.response;
      }
      const refused = await accessRefusal(spec, checked.op, args, this.projectAskedOf(args));
      if (refused !== null) {
        return this.createErrorResponse(refused);
      }
      const project = args['projectPath'];
      if (typeof project === 'string' && isGodotProject(project)) {
        this.lastProjectPath = project;
      }
      this.updates.refresh();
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
      const calledOn = projectOfCall(args);
      const call = this.takeCall(spec.name, calledOn);
      this.inFlight.set(call, {
        tool: spec.name,
        op: checked.op ?? '',
        startedAt: Date.now(),
        project: calledOn,
      });
      const slotWaits: SlotWaits = { ms: 0, said: undefined, limitMs: callSlotLimitMs() };
      const notes = newCallNotes();
      try {
        const answered = await withCallSignal(
          ctx.mcpReq.signal,
          () => answeredWithNotes(this, spec.name, checked.op ?? '', args),
          progress,
          {
            everyMs: heartbeatMs(),
            said: (elapsedMs) => stillGoingSaid(spec.name, checked.op, elapsedMs),
          },
          slotWaits,
          notes,
        );
        return toldAnswer(this, spec.name, answered, notes, slotWaits);
      } finally {
        this.inFlight.delete(call);
        this.noteGameUse(spec.name);
      }
    });
  }
}

export async function runGodotServer(): Promise<void> {
  delete process.env[EDITOR_PID_VARIABLE];
  const server = new GodotServer();
  await server.run();
}
