import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import type { RawData } from 'ws';
import { WebSocket, WebSocketServer } from 'ws';
import { callProgress } from './call-signal.js';
import { errorCode, errorMessage, Refusal, toError } from './errors.js';
import { idleClosed } from './idle-close.js';
import { waitFromEnv } from './launch.js';
import { isSameDirectory } from './paths.js';
import { PendingRequests } from './pending-requests.js';
import { portFromEnv } from './ports.js';
import { isRecord } from './records.js';
import { addonMismatch, SERVER_VERSION } from './server-version.js';
import { installedEditorDigest, shippedEditorDigest } from './setup.js';
import { Turns } from './turns.js';

const DEFAULT_PORT = 6505;
const DEFAULT_HOST = '127.0.0.1';
const KEEPALIVE_INTERVAL_MS = 10_000;
const CLOSE_GRACE_MS = 1000;
const SECOND_CONNECTION_CLOSE_CODE = 4000;

const REPLY_FIELDS: readonly (readonly [field: string, type: 'string' | 'boolean', optional: boolean])[] = [
  ['id', 'string', false],
  ['success', 'boolean', false],
  ['error', 'string', true],
  ['busy', 'boolean', true],
  ['busyWith', 'string', true],
  ['progress', 'string', true],
  ['closing', 'boolean', true],
];

function replyFaults(message: Readonly<Record<string, unknown>>): string[] {
  return REPLY_FIELDS.flatMap(([field, type, optional]) => {
    const value = message[field];
    if (typeof value === type || (optional && value === undefined)) {
      return [];
    }
    return [`${field} is ${value === undefined ? 'missing' : JSON.stringify(value)}, not a ${type}`];
  });
}

const MOST_CLOSE_REASON_BYTES = 123;

export function closeReason(text: string, keep: 'start' | 'end'): string {
  if (Buffer.byteLength(text) <= MOST_CLOSE_REASON_BYTES) {
    return text;
  }
  const characters = Array.from(text);
  const marker = '...';
  while (Buffer.byteLength(characters.join('')) + marker.length > MOST_CLOSE_REASON_BYTES) {
    if (keep === 'end') {
      characters.shift();
    } else {
      characters.pop();
    }
  }
  return keep === 'end' ? `${marker}${characters.join('')}` : `${characters.join('')}${marker}`;
}

const OTHER_PROJECT_CLOSE_CODE = 4001;

const ONE_SHOT_CLOSE_CODE = 4002;

const SECOND_GREETING_WAIT_MS = 5000;

function greetedPid(data: RawData): number | undefined {
  try {
    const parsed: unknown = JSON.parse(Buffer.isBuffer(data) ? data.toString('utf8') : '');
    if (!isRecord(parsed)) {
      return undefined;
    }
    const said = parsed;
    return said['type'] === 'godot_ready' &&
      said['opened_by_a_server'] !== true &&
      typeof said['editor_pid'] === 'number'
      ? said['editor_pid']
      : undefined;
  } catch {
    return undefined;
  }
}

interface TurnedAway {
  readonly pid: number;
  readonly option: string;
  readonly at: Date;
}

type OneShotReader = (pid: number) => Promise<string | null | undefined>;

function resolveDefaultBridgePort(): number {
  return portFromEnv('GDHARNESS_BRIDGE_PORT', DEFAULT_PORT);
}

function resolveDefaultBridgeHost(): string {
  const host = process.env['GDHARNESS_BRIDGE_HOST']?.trim();
  return host === undefined || host === '' ? DEFAULT_HOST : host;
}

interface ToolInvokeMessage {
  type: 'tool_invoke';
  id: string;
  tool: string;
  args: Record<string, unknown>;
}

interface ToolResultMessage {
  type: 'tool_result';
  id: string;
  success: boolean;
  result?: unknown;
  error?: string;
  busy?: boolean;
  busyWith?: string;
  progress?: string;
  closing?: boolean;
}

interface PingMessage {
  type: 'ping';
}

interface ActivityMessage {
  type: 'activity';
}

interface PongMessage {
  type: 'pong';
}

interface GodotReadyMessage {
  type: 'godot_ready';
  project_path: string;
  addon_version: string;
  addon_digest: string;
  editor_pid: number;
  lsp_port: number;
  dap_port: number;
  debug_port: number;
  syncs_breakpoints: boolean;
  hidden: boolean;
  opened_by_a_server: boolean;
  started_by_an_editor: boolean;
}

const GREETING_FIELDS: Readonly<Record<string, 'string' | 'number' | 'boolean'>> = {
  project_path: 'string',
  addon_version: 'string',
  addon_digest: 'string',
  editor_pid: 'number',
  lsp_port: 'number',
  dap_port: 'number',
  debug_port: 'number',
  syncs_breakpoints: 'boolean',
  hidden: 'boolean',
  opened_by_a_server: 'boolean',
  started_by_an_editor: 'boolean',
};

export function greetingFaults(message: object): string[] {
  const sent = new Map<string, unknown>(Object.entries(message));
  return Object.entries(GREETING_FIELDS)
    .filter(([field, type]) => typeof sent.get(field) !== type)
    .map(([field]) => field);
}

type IncomingMessage = ToolResultMessage | PongMessage | GodotReadyMessage;
type OutgoingMessage = ToolInvokeMessage | PingMessage | ActivityMessage;

interface BusyWait {
  readonly began: number;
  stillAt: number;
  lastProgress: string | null;
  readonly progress: ReturnType<typeof callProgress>;
  toldDoing: string | null;
}

function noteBusy(wait: BusyWait, error: EditorBusy, waitMs: number): string | null {
  const now = Date.now();
  if (wait.progress !== undefined && error.doing !== wait.toldDoing) {
    wait.toldDoing = error.doing;
    wait.progress((now - wait.began) / 1000, `Waiting for the editor, which is ${error.doing}.`);
  }
  if (error.progress !== '' && error.progress !== wait.lastProgress) {
    wait.lastProgress = error.progress;
    wait.stillAt = now;
  }
  return busyGiveUpReason(error.doing, { now, began: wait.began, stillAt: wait.stillAt, waitMs });
}

function busyGiveUpReason(
  doing: string,
  waits: { now: number; began: number; stillAt: number; waitMs: number },
): string | null {
  const { now, began, stillAt, waitMs } = waits;
  if (now - stillAt >= waitMs) {
    return `The editor was ${doing} and had not moved on in ${Math.round(waitMs / 1000)} s`;
  }
  if (now - began >= waitMs * 10) {
    return `The editor was ${doing} for all of ${Math.round((now - began) / 1000)} s`;
  }
  return null;
}

function servedPort(said: number): number | undefined {
  return Number.isInteger(said) && said > 0 && said <= 65535 ? said : undefined;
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

interface GodotConnectionInfo {
  projectPath?: string;
  connectedAt: Date;
  lastPongAt?: Date;
  addonVersion?: string;
  addonDigest?: string | undefined;
  editorPid?: number | undefined;
  lspPort?: number | undefined;
  dapPort?: number | undefined;
  debugPort?: number | undefined;
  openedByAServer?: boolean | undefined;
  startedByAnEditor?: boolean | undefined;
  syncsBreakpoints?: boolean | undefined;
  hidden?: boolean | undefined;
  identifying?: boolean;
  greeted?: boolean;
}

interface BridgeStatus {
  host: string;
  port: number | null;
  connected: boolean;
  projectPath?: string | undefined;
  connectedAt?: Date | undefined;
  lastPongAt?: Date | undefined;
  addonVersion?: string | undefined;
  addonDigest?: string | undefined;
  editorPid?: number | undefined;
  lspPort?: number | undefined;
  dapPort?: number | undefined;
  debugPort?: number | undefined;
  openedByAServer?: boolean | undefined;
  startedByAnEditor?: boolean | undefined;
  syncsBreakpoints?: boolean | undefined;
  hidden?: boolean | undefined;
  turnedAway?: TurnedAway | undefined;
  identifying?: boolean | undefined;
  pendingRequests: number;
  queuedResources: number;
  listeningSince?: Date | undefined;
  portWanted?: number | undefined;
}

export const CONNECT_WINDOW_MS = 35_000;

export function mayYetConnect(listeningSince: Date | undefined, now: number = Date.now()): boolean {
  return listeningSince === undefined || now - listeningSince.getTime() < CONNECT_WINDOW_MS;
}

export function theEditorHasComeBack(
  status: { connected: boolean; connectedAt?: Date | undefined },
  startedAt: number,
): boolean {
  return status.connected && (status.connectedAt?.getTime() ?? 0) > startedAt;
}

export function withoutTrailingSeparator(path: string): string {
  if (path.length <= 1 || !/[\\/]$/.test(path) || /^[A-Za-z]:[\\/]$/.test(path)) {
    return path;
  }
  return path.slice(0, -1);
}

export function anEditorIsStillComing(
  listeningSince: Date | undefined,
  launchedEditorIsAlive: boolean,
  now: number = Date.now(),
): boolean {
  return mayYetConnect(listeningSince, now) || launchedEditorIsAlive;
}

export class BridgeTimeout extends Error {
  readonly toolName: string;
  readonly waitedMs: number;

  constructor(toolName: string, waitedMs: number) {
    super(`Tool ${toolName} timed out after ${waitedMs}ms`);
    this.toolName = toolName;
    this.waitedMs = waitedMs;
  }
}

export class AddonOfAnotherRelease extends Error {}

export class EditorClosing extends Error {}

export class EditorDisconnected extends Error {}

const EDITOR_ANSWER_BYTES = 64 * 1024 * 1024;

export const EDITOR_REQUEST_BYTES = 4 * 1024 * 1024;

const QUIT_UNANSWERED = 'The editor quit after going unused before it answered, so the call was not run.';

function quitUnused(gone: GodotConnectionInfo | null): boolean {
  if (gone?.projectPath === undefined || gone.editorPid === undefined) {
    return false;
  }
  return idleClosed(gone.projectPath)?.pid === gone.editorPid;
}

const ASKED_OF_ANY_RELEASE: ReadonlySet<string> = new Set(['quit_editor', 'restart_editor']);

class EditorBusy extends Error {
  readonly doing: string;
  readonly progress: string;

  constructor(toolName: string, doing: string, progress: string) {
    super(`The editor was ${doing}, so ${toolName} was not run.`);
    this.doing = doing;
    this.progress = progress;
  }
}

function busyWaitMs(): number {
  return waitFromEnv('GDHARNESS_SCAN_WAIT_MS', 30_000);
}

function answerWaitMs(): number {
  return waitFromEnv('GDHARNESS_ANSWER_WAIT_MS', 30_000);
}

const BUSY_RETRY_MS = 100;

export class GodotBridge extends EventEmitter {
  private listeningSince: Date | null = null;
  private httpServer: http.Server | null = null;
  private godotWss: WebSocketServer | null = null;
  private socket: WebSocket | null = null;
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
  }

  private listenOn(port: number): Promise<void> {
    return new Promise((resolve, reject) => {
      const server = http.createServer((_req, res) => {
        res.writeHead(404);
        res.end();
      });
      const godotWss = new WebSocketServer({ noServer: true, maxPayload: EDITOR_ANSWER_BYTES });
      let settled = false;

      server.on('upgrade', (request, socket, head) => {
        if (this.getRequestPathname(request.url) !== '/godot') {
          socket.destroy();
          return;
        }
        godotWss.handleUpgrade(request, socket, head, (ws) => {
          godotWss.emit('connection', ws, request);
        });
      });

      godotWss.on('connection', (socket) => {
        this.handleConnection(socket);
      });

      server.once('listening', () => {
        settled = true;
        this.listeningSince = new Date();
        this.httpServer = server;
        this.godotWss = godotWss;
        const bound = server.address();
        this.boundPort = typeof bound === 'object' && bound !== null ? bound.port : port;
        this.log('info', `Editor bridge listening on ${this.host}:${this.port}`);
        resolve();
      });

      server.once('error', (error) => {
        if (!settled) {
          settled = true;
          server.close();
          godotWss.close();
          reject(error);
          return;
        }

        this.log('error', `HTTP server error: ${error.message}`);
      });

      godotWss.on('error', (error) => {
        this.log('error', `Godot WebSocket server error: ${error.message}`);
      });

      server.listen(port, this.host);
    });
  }

  public async stop(): Promise<void> {
    this.stopKeepalive();
    this.pending.drop(new Error('GodotBridge stopped'));
    this.resourceQueues.clear();
    const closeTasks: Promise<void>[] = [];

    if (this.socket) {
      try {
        GodotBridge.closeWithin(this.socket);
      } catch (error) {
        this.log('debug', `Godot socket did not close cleanly: ${errorMessage(error)}`);
      }
      this.socket = null;
    }

    if (this.godotWss) {
      const godotWss = this.godotWss;
      for (const client of godotWss.clients) {
        try {
          GodotBridge.closeWithin(client);
        } catch (error) {
          this.log('debug', `Godot client did not close cleanly: ${errorMessage(error)}`);
        }
      }
      closeTasks.push(this.closeServer(godotWss));
      this.godotWss = null;
    }

    if (this.httpServer) {
      const httpServer = this.httpServer;
      closeTasks.push(this.closeServer(httpServer));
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

  private getRequestPathname(url: string | undefined): string {
    try {
      return new URL(url ?? '/', 'http://localhost').pathname;
    } catch {
      return '/';
    }
  }

  private static closeWithin(socket: WebSocket): void {
    socket.close();
    if (socket.readyState === WebSocket.CLOSED) {
      return;
    }
    const ended = setTimeout(() => {
      socket.terminate();
    }, CLOSE_GRACE_MS);
    socket.once('close', () => {
      clearTimeout(ended);
    });
  }

  private closeServer(server: { close(callback: () => void): unknown }): Promise<void> {
    return new Promise((resolve) => {
      let settled = false;
      const finish = () => {
        if (!settled) {
          settled = true;
          resolve();
        }
      };

      try {
        server.close(() => {
          finish();
        });
      } catch {
        finish();
      }
    });
  }

  private handleConnection(nextSocket: WebSocket): void {
    if (this.socket && this.socket.readyState !== WebSocket.CLOSED) {
      this.log('warn', 'Rejecting second Godot connection');
      this.refuseSecondConnection(nextSocket);
      return;
    }

    this.socket = nextSocket;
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

  private refuseSecondConnection(second: WebSocket): void {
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
      second.close(ONE_SHOT_CLOSE_CODE, closeReason(said, 'start'));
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

    if (!this.isIncomingMessage(parsed)) {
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
    info.projectPath = withoutTrailingSeparator(message.project_path);
    const faults = greetingFaults(message);
    if (faults.length > 0) {
      this.log('info', `Godot ready from another release's addon, which sent no ${faults.join(', ')}`);
      info.addonVersion = typeof message.addon_version === 'string' ? message.addon_version : '';
      info.addonDigest = '';
      info.editorPid = typeof message.editor_pid === 'number' ? message.editor_pid : undefined;
      info.greeted = true;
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
    info.greeted = true;
    if (!message.opened_by_a_server && this.oneShotReader !== null) {
      this.identify(message.editor_pid, info, this.oneShotReader);
      return;
    }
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
    const message: ToolInvokeMessage = {
      type: 'tool_invoke',
      id: requestId,
      tool: toolName,
      args,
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

  private sendElsewhere(theirProject: string): void {
    const said = `this server serves ${this.ownProject ?? ''}, and that editor has ${theirProject} open`;
    this.log('warn', `Turning away an editor from another project: ${said}`);
    const stranger = this.socket;
    this.socket = null;
    this.connectionInfo = null;
    this.stopKeepalive();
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
    const run = this.socket;
    this.socket = null;
    this.connectionInfo = null;
    this.stopKeepalive();
    run?.close(ONE_SHOT_CLOSE_CODE, closeReason(said, 'start'));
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

  private isIncomingMessage(message: unknown): message is IncomingMessage {
    if (!isRecord(message)) {
      return false;
    }

    const type = message['type'];
    if (type !== 'tool_result' && type !== 'pong' && type !== 'godot_ready') {
      return false;
    }

    if (type === 'pong') {
      return true;
    }

    if (type === 'godot_ready') {
      return typeof message['project_path'] === 'string';
    }

    return replyFaults(message).length === 0;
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
