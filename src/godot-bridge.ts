import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import type http from 'node:http';
import type { RawData, WebSocketServer } from 'ws';
import { WebSocket } from 'ws';
import { announcePortKey, withdrawBridge } from './bridge-announce.js';
import { AddonOfAnotherRelease, BridgeTimeout, EditorClosing, EditorDisconnected } from './bridge-errors.js';
import { closeServer, closeWithin, listenOn } from './bridge-listener.js';
import {
  closeReason,
  EDITOR_REQUEST_BYTES,
  type GodotReadyMessage,
  greetedPid,
  greetingFaults,
  type IncomingMessage,
  isIncomingMessage,
  KEYLESS_CLOSE_CODE,
  ONE_SHOT_CLOSE_CODE,
  OTHER_PROJECT_CLOSE_CODE,
  type OutgoingMessage,
  type PingMessage,
  replyFaults,
  SECOND_CONNECTION_CLOSE_CODE,
  servedPort,
  type ToolInvokeMessage,
  type ToolResultMessage,
  unkeyedGreeting,
  withoutTrailingSeparator,
} from './bridge-messages.js';
import type { BridgeStatus, GodotConnectionInfo, TurnedAway } from './bridge-status.js';
import { callProgress, clientCall } from './call-signal.js';
import { BUSY_RETRY_MS, type BusyWait, busyWaitMs, EditorBusy, noteBusy } from './editor-busy.js';
import { errorCode, errorMessage, Refusal, toError } from './errors.js';
import { idleClosed } from './idle-close.js';
import { waitFromEnv } from './launch.js';
import { isSameDirectory } from './paths.js';
import { PendingRequests } from './pending-requests.js';
import { portFromEnv } from './ports.js';
import { isRecord } from './records.js';
import { addonMismatch, SERVER_VERSION, staleAddon } from './server-version.js';
import { installedEditorDigest, shippedEditorDigest } from './setup.js';
import { Turns } from './turns.js';

const DEFAULT_PORT = 6505;
const DEFAULT_HOST = '127.0.0.1';
const KEEPALIVE_INTERVAL_MS = 10_000;

const SECOND_GREETING_WAIT_MS = 5000;

type OneShotReader = (pid: number) => Promise<string | null | undefined>;

function resolveDefaultBridgePort(): number {
  return portFromEnv('GDHARNESS_BRIDGE_PORT', DEFAULT_PORT);
}

function resolveDefaultBridgeHost(): string {
  const host = process.env['GDHARNESS_BRIDGE_HOST']?.trim();
  return host === undefined || host === '' ? DEFAULT_HOST : host;
}

type BridgeAnswer = ToolResultMessage | { readonly unreadable: readonly string[] };

interface WaitingCall {
  readonly tool: string;
  readonly startedAt: number;
  readonly counted: boolean;
}

interface InvokeOptions {
  readonly counted?: boolean;
  readonly calls?: number;
}

interface Asked {
  readonly counted: boolean;
  readonly waitMs: number;
}

const QUIT_UNANSWERED = 'The editor quit after going unused before it answered, so the call was not run.';

function quitUnused(gone: GodotConnectionInfo | null): boolean {
  if (gone?.projectPath === undefined || gone.editorPid === undefined) {
    return false;
  }
  return idleClosed(gone.projectPath)?.pid === gone.editorPid;
}

const ASKED_OF_ANY_RELEASE: ReadonlySet<string> = new Set(['quit_editor', 'restart_editor']);

// An editor that sent no key can be any program, so none of its words are passed on.
function answeredWithoutTheKey(tool: string, answer: BridgeAnswer): unknown {
  if (!('unreadable' in answer)) {
    if (answer.success) {
      return {};
    }
    if (answer.busy === true) {
      throw new EditorBusy(tool, 'busy', '');
    }
    if (answer.closing === true) {
      throw new EditorClosing(`The editor is quitting, so ${tool} was not run.`);
    }
  }
  throw new Error(
    `The editor runs another release's addon and did not carry out ${tool}. Look at its window, which may hold unsaved changes. A hidden editor does not restart itself: editor_launch close, then open.`,
  );
}

function answerWaitMs(): number {
  return waitFromEnv('GDHARNESS_ANSWER_WAIT_MS', 30_000);
}

// The editor addon stops dialling on this code only for a reason that begins with the server's proof.
// It is not sent as a message, since Godot drops one that arrives with the close.
function closeOneShot(socket: WebSocket, proof: string | null, said: string): void {
  const shown = proof === null ? said : `${proof} ${said}`;
  socket.close(ONE_SHOT_CLOSE_CODE, closeReason(shown, 'start'));
}

export class GodotBridge extends EventEmitter {
  private listeningSince: Date | null = null;
  private httpServer: http.Server | null = null;
  private godotWss: WebSocketServer | null = null;
  private socket: WebSocket | null = null;
  private keyed = false;
  private serverProof: string | null = null;
  private portKey: string | null = null;
  private boundHost = '';
  private pingInterval: NodeJS.Timeout | null = null;
  private connectionInfo: GodotConnectionInfo | null = null;
  private oneShotReader: OneShotReader | null = null;
  private readonly oneShots = new Map<number, string>();
  private turnedAway: TurnedAway | null = null;
  private readonly pending = new PendingRequests<string, BridgeAnswer, WaitingCall>();
  private readonly resourceQueues = new Turns<string>();

  private readonly wantedPort: number;
  private boundPort: number | null = null;
  private readonly host: string;
  private readonly timeoutMs: number;

  private readonly ownProject: string | null;
  private readonly alsoServing: string[] = [];

  public constructor(
    port: number = DEFAULT_PORT,
    host: string = DEFAULT_HOST,
    timeoutMs: number = answerWaitMs(),
    ownProject: string | null = null,
  ) {
    super();
    this.wantedPort = port;
    this.host = host;
    this.timeoutMs = timeoutMs;
    this.ownProject = ownProject;
  }

  public identifyEditorsWith(reader: OneShotReader): void {
    this.oneShotReader = reader;
  }

  private get mayMove(): boolean {
    return this.ownProject !== null;
  }

  public get port(): number {
    return this.boundPort ?? this.wantedPort;
  }

  public alsoServe(projectPath: string): void {
    if (!this.serves(projectPath)) {
      this.alsoServing.push(projectPath);
    }
  }

  public serves(projectPath: string): boolean {
    return (
      this.ownProject === null ||
      isSameDirectory(this.ownProject, projectPath) ||
      this.alsoServing.some((folder) => isSameDirectory(folder, projectPath))
    );
  }

  public get alsoServed(): readonly string[] {
    return this.alsoServing;
  }

  public get configuredPort(): number {
    return this.wantedPort;
  }

  public async start(moveIfHeld = true): Promise<void> {
    if (this.httpServer) {
      return;
    }
    try {
      await this.listenOn(this.wantedPort);
    } catch (error) {
      const held = errorCode(error) === 'EADDRINUSE';
      if (!held || !this.mayMove || !moveIfHeld) {
        throw error;
      }
      this.log('warn', `Editor bridge port ${this.wantedPort} is held, so another one is taken.`);
      await this.listenOn(0);
    }
    if (this.ownProject === null) {
      const bridge = { host: this.boundHost, port: this.port, version: SERVER_VERSION };
      this.portKey = await announcePortKey(bridge);
    }
  }

  private listenOn(port: number): Promise<void> {
    return listenOn(this.host, port, {
      connection: (socket, keyed, proof) => {
        this.handleConnection(socket, keyed, proof);
      },
      listening: (server, sockets, bound) => {
        this.listeningSince = new Date();
        this.httpServer = server;
        this.godotWss = sockets;
        this.boundPort = bound;
        const address = server.address();
        this.boundHost = typeof address === 'object' && address !== null ? address.address : this.host;
        this.log('info', `Editor bridge listening on ${this.host}:${this.port}`);
      },
      log: (level, message) => {
        this.log(level, message);
      },
    });
  }

  public async stop(): Promise<void> {
    withdrawBridge(this.portKey);
    this.portKey = null;
    this.stopKeepalive();
    this.pending.drop(new Error('GodotBridge stopped'));
    this.resourceQueues.clear();
    const closeTasks: Promise<void>[] = [];

    if (this.socket) {
      try {
        closeWithin(this.socket);
      } catch (error) {
        this.log('debug', `Godot socket did not close cleanly: ${errorMessage(error)}`);
      }
      this.socket = null;
    }

    if (this.godotWss) {
      const godotWss = this.godotWss;
      for (const client of godotWss.clients) {
        try {
          closeWithin(client);
        } catch (error) {
          this.log('debug', `Godot client did not close cleanly: ${errorMessage(error)}`);
        }
      }
      closeTasks.push(closeServer(godotWss));
      this.godotWss = null;
    }

    if (this.httpServer) {
      const httpServer = this.httpServer;
      closeTasks.push(closeServer(httpServer));
      this.httpServer = null;
    }

    await Promise.all(closeTasks);

    this.boundPort = null;
    this.connectionInfo = null;
    this.log('info', 'WebSocket bridge stopped');
  }

  public isConnected(): boolean {
    const info = this.connectionInfo;
    return this.socket?.readyState === WebSocket.OPEN && info?.greeted === true && info.identifying !== true;
  }

  public isArriving(): boolean {
    const info = this.connectionInfo;
    return (
      this.socket?.readyState === WebSocket.OPEN &&
      info !== null &&
      (info.greeted !== true || info.identifying === true)
    );
  }

  public requestsInFlight(): { tool: string; startedAt: number }[] {
    return this.pending
      .waiting()
      .flatMap((call) => (call?.counted === true ? [{ tool: call.tool, startedAt: call.startedAt }] : []))
      .toSorted((a, b) => a.startedAt - b.startedAt);
  }

  public getStatus(): BridgeStatus {
    const identifying = this.isArriving();
    const editor = identifying ? null : this.connectionInfo;
    return {
      host: this.host,
      port: this.boundPort,
      connected: this.isConnected(),
      projectPath: editor?.projectPath,
      connectedAt: editor?.connectedAt,
      lastPongAt: editor?.lastPongAt,
      addonVersion: editor?.addonVersion,
      addonDigest: editor?.addonDigest,
      editorPid: editor?.editorPid,
      lspPort: editor?.lspPort,
      dapPort: editor?.dapPort,
      debugPort: editor?.debugPort,
      openedByAServer: editor?.openedByAServer,
      startedByAnEditor: editor?.startedByAnEditor,
      syncsBreakpoints: editor?.syncsBreakpoints,
      hidden: editor?.hidden,
      turnedAway: this.turnedAway ?? undefined,
      identifying: identifying ? true : undefined,
      pendingRequests: this.requestsInFlight().length,
      queuedResources: this.resourceQueues.waiting,
      listeningSince: this.listeningSince ?? undefined,
      portWanted:
        this.wantedPort !== 0 && this.boundPort !== null && this.boundPort !== this.wantedPort
          ? this.wantedPort
          : undefined,
    };
  }

  public anotherRelease(): string | undefined {
    const info = this.connectionInfo;
    if (info?.greeted !== true || info.addonVersion === undefined || info.addonDigest === undefined) {
      return undefined;
    }
    const project = info.projectPath;
    return addonMismatch(
      info.addonVersion,
      SERVER_VERSION,
      info.addonDigest,
      shippedEditorDigest(),
      project === undefined || project === '' ? undefined : installedEditorDigest(project),
      info.openedByAServer !== true,
    );
  }

  public invokeTool(
    toolName: string,
    args: Record<string, unknown>,
    options: InvokeOptions = {},
  ): Promise<unknown> {
    const asked: Asked = {
      counted: options.counted ?? true,
      waitMs: this.timeoutMs * Math.max(1, options.calls ?? 1),
    };
    const resourceKey = this.getResourceKey(args);
    if (!resourceKey) {
      return this.invokeUntilTaken(toolName, args, asked);
    }

    return this.enqueueResourceRequest(resourceKey, () => this.invokeUntilTaken(toolName, args, asked));
  }

  private async invokeUntilTaken(
    toolName: string,
    args: Record<string, unknown>,
    asked: Asked,
  ): Promise<unknown> {
    const waitMs = busyWaitMs();
    const began = Date.now();
    const wait: BusyWait = {
      began,
      stillAt: began,
      lastProgress: null,
      progress: callProgress(),
      toldDoing: null,
    };
    for (;;) {
      try {
        return await this.invokeToolDirect(toolName, args, asked);
      } catch (error) {
        if (!(error instanceof EditorBusy)) {
          throw error;
        }
        const said = noteBusy(wait, error, waitMs);
        if (said !== null) {
          throw new Error(
            `${said}, so ${toolName} was not run and nothing it would change was changed. Ask again once the editor is done.`,
            { cause: error },
          );
        }
      }
      await new Promise((settle) => {
        setTimeout(settle, BUSY_RETRY_MS);
      });
    }
  }

  private handleConnection(nextSocket: WebSocket, keyed: boolean, proof: string | null): void {
    if (this.socket && this.socket.readyState !== WebSocket.CLOSED) {
      if (this.keyed || !keyed) {
        this.log('warn', 'Rejecting second Godot connection');
        this.refuseSecondConnection(nextSocket, proof);
        return;
      }
      this.giveWayToTheKey(this.socket);
    }

    this.socket = nextSocket;
    this.keyed = keyed;
    this.serverProof = proof;
    this.connectionInfo = {
      connectedAt: new Date(),
    };

    this.startKeepalive();
    this.log('info', 'Godot editor connected');

    nextSocket.on('message', (data) => {
      if (nextSocket !== this.socket) {
        return;
      }
      this.handleRawMessage(data);
    });

    nextSocket.on('close', (code, reasonBuffer) => {
      const reason = reasonBuffer.toString();
      this.log('warn', `Godot disconnected (code=${code}, reason=${reason || 'none'})`);
      this.handleDisconnect(nextSocket, new EditorDisconnected('Godot disconnected during request'));
    });

    nextSocket.on('error', (error) => {
      this.log('error', `WebSocket error: ${error.message}`);
      if (nextSocket.readyState === WebSocket.CLOSED || nextSocket.readyState === WebSocket.CLOSING) {
        this.handleDisconnect(
          nextSocket,
          new EditorDisconnected(`Godot disconnected during request: ${error.message}`),
        );
      }
    });
  }

  private giveWayToTheKey(unkeyed: WebSocket): void {
    this.log('warn', 'An editor with the key takes over from one without it');
    this.handleDisconnect(unkeyed, new EditorDisconnected('Godot disconnected during request'));
    unkeyed.close(SECOND_CONNECTION_CLOSE_CODE, 'Godot already connected');
    closeWithin(unkeyed);
  }

  private refuseSecondConnection(second: WebSocket, proof: string | null): void {
    const reader = this.oneShotReader;
    if (reader === null) {
      second.close(SECOND_CONNECTION_CLOSE_CODE, 'Godot already connected');
      return;
    }
    let decided = false;
    const decide = (option: string | null, pid?: number): void => {
      if (decided) {
        return;
      }
      decided = true;
      clearTimeout(giveUp);
      if (second.readyState !== WebSocket.OPEN) {
        return;
      }
      if (option === null || pid === undefined) {
        second.close(SECOND_CONNECTION_CLOSE_CODE, 'Godot already connected');
        return;
      }
      this.oneShots.set(pid, option);
      const said = `pid ${pid} was started with ${option}, which does one job and quits, so it is not an editor`;
      this.log('info', `Turning away an engine run: ${said}`);
      this.turnedAway = { pid, option, at: new Date() };
      closeOneShot(second, proof, said);
    };
    const giveUp = setTimeout(() => {
      decide(null);
    }, SECOND_GREETING_WAIT_MS);
    giveUp.unref();
    second.on('error', () => {
      decide(null);
    });
    second.once('message', (data) => {
      const pid = greetedPid(data);
      if (pid === undefined) {
        decide(null);
        return;
      }
      const known = this.oneShots.get(pid);
      if (known !== undefined) {
        decide(known, pid);
        return;
      }
      void reader(pid)
        .catch(() => undefined)
        .then((option) => {
          decide(typeof option === 'string' ? option : null, pid);
        });
    });
  }

  private handleRawMessage(data: RawData): void {
    let parsed: unknown;

    try {
      parsed = JSON.parse(Buffer.isBuffer(data) ? data.toString('utf8') : '');
    } catch (error) {
      this.log('error', `Invalid JSON from Godot: ${errorMessage(error)}`);
      return;
    }

    if (!isIncomingMessage(parsed)) {
      if (this.refusedUnreadable(parsed)) {
        return;
      }
      this.log('warn', 'Ignoring unknown Godot message payload');
      return;
    }

    this.handleMessage(parsed);
  }

  private handleToolResult(message: ToolResultMessage): void {
    if (!this.pending.answer(message.id, message)) {
      this.log('warn', `Received tool_result for unknown id=${message.id}`);
    }
  }

  private handleGodotReady(message: GodotReadyMessage, info: GodotConnectionInfo): void {
    if (this.belongsElsewhere(message.project_path)) {
      this.elsewhereUnlessOneShot(message.project_path, message.editor_pid, message.opened_by_a_server, info);
      return;
    }
    const faults = greetingFaults(message);
    if (!this.keyed) {
      this.greetedWithoutTheKey(message, info, faults);
      return;
    }
    info.projectPath = withoutTrailingSeparator(message.project_path);
    if (faults.length > 0) {
      this.log('info', `Godot ready from another release's addon, which sent no ${faults.join(', ')}`);
      info.addonVersion = typeof message.addon_version === 'string' ? message.addon_version : '';
      info.addonDigest = '';
      info.editorPid = typeof message.editor_pid === 'number' ? message.editor_pid : undefined;
      info.greeted = true;
      if (this.serverProof !== null) {
        this.sendReady();
      }
      this.emit('godot_connected');
      return;
    }
    info.addonVersion = message.addon_version;
    info.addonDigest = message.addon_digest;
    info.editorPid = message.editor_pid;
    info.lspPort = servedPort(message.lsp_port);
    info.dapPort = servedPort(message.dap_port);
    info.debugPort = servedPort(message.debug_port);
    info.openedByAServer = message.opened_by_a_server;
    info.startedByAnEditor = message.started_by_an_editor;
    info.syncsBreakpoints = message.syncs_breakpoints;
    info.hidden = message.hidden;
    this.log('info', `Godot ready: ${message.project_path}`);
    this.welcome(info, message.editor_pid, message.opened_by_a_server);
  }

  private welcome(info: GodotConnectionInfo, pid: number, openedByAServer: boolean): void {
    info.greeted = true;
    this.sendReady();
    if (!openedByAServer && this.oneShotReader !== null) {
      this.identify(pid, info, this.oneShotReader);
      return;
    }
    this.emit('godot_connected');
  }

  private sendReady(): void {
    if (this.socket?.readyState === WebSocket.OPEN) {
      this.sendMessage({
        type: 'server_ready',
        version: SERVER_VERSION,
        proof: this.serverProof ?? undefined,
      });
    }
  }

  // An editor on another release has no key, and is let in so that quit and restart bring it into step.
  private greetedWithoutTheKey(
    message: GodotReadyMessage,
    info: GodotConnectionInfo,
    faults: readonly string[],
  ): void {
    if (faults.length === 0 && !staleAddon(message.addon_digest, shippedEditorDigest())) {
      this.log('warn', 'Turning away an editor that sent no key');
      const where =
        this.ownProject === null ? 'this server keeps for its port' : 'in .godot/gdharness-bridge.json';
      this.releaseEditor()?.close(KEYLESS_CLOSE_CODE, `that editor did not send the key ${where}`);
      return;
    }
    const theirs = message.project_path.trim();
    const served = this.ownProject === null ? [] : [this.ownProject, ...this.alsoServing];
    const matched = served.find((folder) => theirs !== '' && isSameDirectory(folder, theirs));
    const shown = matched ?? this.ownProject;
    if (shown !== null) {
      info.projectPath = shown;
    }
    const said = unkeyedGreeting(message, faults.length > 0);
    info.addonVersion = said.addonVersion;
    info.addonDigest = said.addonDigest;
    info.editorPid = said.editorPid;
    info.openedByAServer = said.openedByAServer;
    info.hidden = said.hidden;
    this.log('info', 'Godot ready from an editor on another release, which sent no key');
    if (faults.length === 0 && said.editorPid !== undefined) {
      this.welcome(info, said.editorPid, said.openedByAServer === true);
      return;
    }
    info.greeted = true;
    this.emit('godot_connected');
  }

  private handleMessage(message: IncomingMessage): void {
    switch (message.type) {
      case 'tool_result':
        this.handleToolResult(message);
        return;

      case 'godot_ready':
        if (this.connectionInfo) {
          this.handleGodotReady(message, this.connectionInfo);
        }
        return;

      case 'pong':
        if (this.connectionInfo) {
          this.connectionInfo.lastPongAt = new Date();
        }
        break;
    }
  }

  private async invokeToolDirect(
    toolName: string,
    args: Record<string, unknown>,
    { counted, waitMs }: Asked,
  ): Promise<unknown> {
    if (!this.isConnected()) {
      throw new Error('Godot is not connected');
    }
    const otherRelease = ASKED_OF_ANY_RELEASE.has(toolName) ? undefined : this.anotherRelease();
    if (otherRelease !== undefined) {
      throw new AddonOfAnotherRelease(otherRelease);
    }

    const requestId = randomUUID();
    const keyed = this.keyed;
    const message: ToolInvokeMessage = {
      type: 'tool_invoke',
      id: requestId,
      tool: toolName,
      args: keyed ? args : {},
      asked: keyed ? clientCall() : undefined,
    };

    const startedAt = Date.now();
    const reply = this.pending.wait(requestId, waitMs, () => new BridgeTimeout(toolName, waitMs), {
      tool: toolName,
      startedAt,
      counted,
    });
    try {
      this.sendMessage(message);
    } catch (error) {
      this.pending.fail(requestId, toError(error));
    }

    const answer = await reply;
    this.log('debug', `Tool ${toolName} finished in ${Date.now() - startedAt}ms`);
    if (!keyed) {
      return answeredWithoutTheKey(toolName, answer);
    }
    if ('unreadable' in answer) {
      throw new Error(
        `The editor answered ${toolName} with a reply gdharness cannot read: ${answer.unreadable.join(', ')}. Sending the call again gets the same reply.`,
      );
    }
    if (answer.success) {
      return answer.result;
    }
    if (answer.busy === true) {
      throw new EditorBusy(toolName, answer.busyWith ?? 'busy', answer.progress ?? '');
    }
    if (answer.closing === true) {
      throw new EditorClosing(answer.error ?? `The editor is quitting, so ${toolName} was not run.`);
    }
    throw new Error(answer.error ?? `Tool ${toolName} failed`);
  }

  public noteActivity(): void {
    if (this.isConnected()) {
      this.sendMessage({ type: 'activity' });
    }
  }

  private sendMessage(message: OutgoingMessage): void {
    if (this.socket?.readyState !== WebSocket.OPEN) {
      throw new Refusal('Godot is not connected');
    }

    const text = JSON.stringify(message);
    const bytes = Buffer.byteLength(text);
    if (bytes > EDITOR_REQUEST_BYTES) {
      throw new Refusal(
        `The request is ${String(bytes)} bytes, more than the ${String(EDITOR_REQUEST_BYTES)} one message to the editor carries, so it was not sent.`,
      );
    }
    this.socket.send(text);
  }

  private startKeepalive(): void {
    this.stopKeepalive();

    this.pingInterval = setInterval(() => {
      if (this.socket?.readyState !== WebSocket.OPEN) {
        return;
      }

      try {
        const ping: PingMessage = { type: 'ping' };
        this.sendMessage(ping);
      } catch (error) {
        this.log('warn', `Failed to send ping: ${errorMessage(error)}`);
      }
    }, KEEPALIVE_INTERVAL_MS);
    this.pingInterval.unref();
  }

  private stopKeepalive(): void {
    if (!this.pingInterval) {
      return;
    }

    clearInterval(this.pingInterval);
    this.pingInterval = null;
  }

  private belongsElsewhere(theirProject: string): boolean {
    if (this.ownProject === null || theirProject.trim() === '') {
      return false;
    }
    return !this.serves(theirProject);
  }

  // A close is not done until the other end answers, and the next editor is taken before that.
  private releaseEditor(): WebSocket | null {
    const socket = this.socket;
    this.socket = null;
    this.connectionInfo = null;
    this.stopKeepalive();
    return socket;
  }

  private sendElsewhere(theirProject: string): void {
    const said = `this server serves ${this.ownProject ?? ''}, and that editor has ${theirProject} open`;
    this.log('warn', `Turning away an editor from another project: ${said}`);
    const stranger = this.releaseEditor();
    const fits = closeReason(said, 'start') === said;
    stranger?.close(
      OTHER_PROJECT_CLOSE_CODE,
      fits ? said : closeReason(`this server serves ${this.ownProject ?? ''}`, 'end'),
    );
  }

  private elsewhereUnlessOneShot(
    theirProject: string,
    pid: number | undefined,
    openedByAServer: boolean,
    info: GodotConnectionInfo,
  ): void {
    const known = pid === undefined ? undefined : this.oneShots.get(pid);
    if (pid !== undefined && known !== undefined) {
      this.turnAway(pid, known);
      return;
    }
    const socket = this.socket;
    const reader = this.oneShotReader;
    if (pid === undefined || openedByAServer || reader === null) {
      this.sendElsewhere(theirProject);
      return;
    }
    info.identifying = true;
    void reader(pid)
      .catch(() => undefined)
      .then((option) => {
        if (this.socket !== socket || this.connectionInfo !== info) {
          return;
        }
        if (typeof option === 'string') {
          this.oneShots.set(pid, option);
          this.turnAway(pid, option);
          return;
        }
        this.sendElsewhere(theirProject);
      });
  }

  private identify(pid: number, info: GodotConnectionInfo, reader: OneShotReader): void {
    const known = this.oneShots.get(pid);
    if (known !== undefined) {
      this.turnAway(pid, known);
      return;
    }
    const socket = this.socket;
    info.identifying = true;
    void reader(pid)
      .catch(() => undefined)
      .then((option) => {
        if (this.socket !== socket || this.connectionInfo !== info) {
          return;
        }
        if (typeof option === 'string') {
          this.oneShots.set(pid, option);
          this.turnAway(pid, option);
          return;
        }
        info.identifying = false;
        this.log('info', `Godot editor identified: pid ${pid}`);
        this.emit('godot_connected');
      });
  }

  private turnAway(pid: number, option: string): void {
    const said = `pid ${pid} was started with ${option}, which does one job and quits, so it is not an editor`;
    this.log('info', `Turning away an engine run: ${said}`);
    this.turnedAway = { pid, option, at: new Date() };
    const proof = this.serverProof;
    const run = this.releaseEditor();
    if (run !== null) {
      closeOneShot(run, proof, said);
    }
  }

  private handleDisconnect(disconnectedSocket: WebSocket, reason: Error): void {
    if (this.socket && disconnectedSocket !== this.socket) {
      this.log('debug', 'Ignoring stale Godot socket disconnect event');
      return;
    }

    this.stopKeepalive();

    const gone = this.connectionInfo;
    this.socket = null;
    this.connectionInfo = null;

    this.pending.drop(quitUnused(gone) ? new EditorClosing(QUIT_UNANSWERED) : reason);
    this.resourceQueues.clear();
  }

  private enqueueResourceRequest<T>(resourceKey: string, task: () => Promise<T>): Promise<T> {
    return this.resourceQueues.run(task, resourceKey);
  }

  private getResourceKey(args: Record<string, unknown>): string | undefined {
    const scenePath = this.getStringArg(args, 'scenePath') ?? this.getStringArg(args, 'scene_path');
    if (scenePath) {
      return `scene:${scenePath}`;
    }

    const resourcePath = this.getStringArg(args, 'resourcePath') ?? this.getStringArg(args, 'resource_path');
    if (resourcePath) {
      return `resource:${resourcePath}`;
    }

    return undefined;
  }

  private getStringArg(args: Record<string, unknown>, key: string): string | undefined {
    const value = args[key];
    return typeof value === 'string' && value.length > 0 ? value : undefined;
  }

  private refusedUnreadable(message: unknown): boolean {
    if (!isRecord(message) || message['type'] !== 'tool_result' || typeof message['id'] !== 'string') {
      return false;
    }
    return this.pending.answer(message['id'], { unreadable: replyFaults(message) });
  }

  private log(level: 'debug' | 'info' | 'warn' | 'error', message: string): void {
    console.error(`[${new Date().toISOString()}] [GodotBridge:${level.toUpperCase()}] ${message}`);
  }
}

let defaultBridge: GodotBridge | null = null;

export function getDefaultBridge(ownProject: string | null = null): GodotBridge {
  defaultBridge ??= new GodotBridge(
    resolveDefaultBridgePort(),
    resolveDefaultBridgeHost(),
    answerWaitMs(),
    ownProject,
  );
  return defaultBridge;
}

export function createBridge(
  port?: number,
  timeoutMs?: number,
  host?: string,
  ownProject?: string,
): GodotBridge {
  return new GodotBridge(port, host, timeoutMs, ownProject ?? null);
}
