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

/** `ws` throws past 123 bytes of reason rather than trimming, and it threw inside the message handler where nothing catches it. */
export function closeReason(text: string, keep: 'start' | 'end'): string {
  if (Buffer.byteLength(text) <= MOST_CLOSE_REASON_BYTES) {
    return text;
  }
  // By code point, so a character outside the basic plane is never split in half.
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

/** Its own code because the addon answers it differently: no retrying reaches a server that is not this project's, so the reason is put in front of a person once. */
const OTHER_PROJECT_CLOSE_CODE = 4001;

/** Its own code so the addon stops dialling in: the run is no editor however often it tries. */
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

/** Null for none, undefined when it cannot be told. A bridge without it takes every editor that greets. */
type OneShotReader = (pid: number) => Promise<string | null | undefined>;

/** The editor addon reads GDHARNESS_BRIDGE_PORT too, so the two agree by construction. */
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
  /** Empty for a copy of the addon gdharness did not install, which carries no markers. */
  addon_version: string;
  addon_digest: string;
  editor_pid: number;
  /** The three ports this editor serves, so a server talks to this one and not another, or 0 when it could not find out. */
  lsp_port: number;
  dap_port: number;
  debug_port: number;
  syncs_breakpoints: boolean;
  hidden: boolean;
  opened_by_a_server: boolean;
  /** Whether another editor started this one, and so none of the arguments it was given reached it. */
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

/** The editor either has not moved on in [param waits].waitMs, or has been busy ten times as long. */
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
  /** False for a question the caller waits on only briefly, such as editor_status's: an editor busy importing answers it late, and two outstanding read as two calls stuck. */
  readonly counted?: boolean;
  /** Each call's work gets the whole answer wait: a request naming 64 scripts to reload waits 64 times as long as one. */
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
  // The fields below are set from the greeting, and absent until it arrives.
  /** The addon version this editor loaded, which an install under it does not change. */
  addonVersion?: string;
  addonDigest?: string | undefined;
  editorPid?: number | undefined;
  /**
   * Undefined when the editor could not find out. Godot keeps one of each per machine rather than per editor, so a
   * second editor has to be moved off them.
   */
  lspPort?: number | undefined;
  dapPort?: number | undefined;
  debugPort?: number | undefined;
  openedByAServer?: boolean | undefined;
  /** Godot's own restart or the project manager opening a project: such an editor has the environment and none of the arguments of the one before it. */
  startedByAnEditor?: boolean | undefined;
  /**
   * Godot clears every script editor breakpoint on a session's `initialize` unless `network/debug_adapter/sync_breakpoints`
   * is on. The addon turns it on, so false is the setting turned off by hand.
   */
  syncsBreakpoints?: boolean | undefined;
  hidden?: boolean | undefined;
  /** True while the command line of a process that greeted without a server's mark is read. Until then it is not counted as connected. */
  identifying?: boolean;
  greeted?: boolean;
}

interface BridgeStatus {
  host: string;
  /**
   * Null while it listens on none: before it binds, while it waits for a predecessor to let go, and between a held port
   * refusing it and a free one taking it. The configured port would read as a bridge listening where it is not.
   */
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
  /** Present only when on another port because that was held. Beside a pinned `GDHARNESS_BRIDGE_PORT`, a different `port` otherwise looks like the pin being ignored. */
  portWanted?: number | undefined;
}

/**
 * The addon dials in itself and doubles its wait between tries up to thirty seconds, so an editor that talked to the
 * server this one replaced can be most of that away from noticing. Measured at thirty seconds to be taken.
 */
export const CONNECT_WINDOW_MS = 35_000;

/** True while the bridge is young or not listening, since nothing arrives at a port nobody holds. False means an editor would have reached it by now. */
export function mayYetConnect(listeningSince: Date | undefined, now: number = Date.now()): boolean {
  return listeningSince === undefined || now - listeningSince.getTime() < CONNECT_WINDOW_MS;
}

/** A connection newer than the restart counts only once the editor has greeted, so its version, pid and ports are there to read. */
export function theEditorHasComeBack(
  status: { connected: boolean; connectedAt?: Date | undefined },
  startedAt: number,
): boolean {
  return status.connected && (status.connectedAt?.getTime() ?? 0) > startedAt;
}

/** The editor reports its project as `ProjectSettings.globalize_path("res://")`, which ends in a separator, and answers then carried it as another path. */
export function withoutTrailingSeparator(path: string): string {
  if (path.length <= 1 || !/[\\/]$/.test(path) || /^[A-Za-z]:[\\/]$/.test(path)) {
    return path;
  }
  return path.slice(0, -1);
}

/**
 * Either the bridge is young, or the server launched an editor that is alive without having dialled in: an editor loads
 * no plugin until the project is imported, which on a large project takes minutes rather than the half-minute window.
 */
export function anEditorIsStillComing(
  listeningSince: Date | undefined,
  launchedEditorIsAlive: boolean,
  now: number = Date.now(),
): boolean {
  return mayYetConnect(listeningSince, now) || launchedEditorIsAlive;
}

/** Apart from a refusal or a dropped connection, because it usually means the editor is busy: a hidden editor runs the import a scan sets off on the thread that answers requests. */
export class BridgeTimeout extends Error {
  readonly toolName: string;
  readonly waitedMs: number;

  constructor(toolName: string, waitedMs: number) {
    super(`Tool ${toolName} timed out after ${waitedMs}ms`);
    this.toolName = toolName;
    this.waitedMs = waitedMs;
  }
}

/** Not sent to an editor on another release's addon, whose answer would be that release's. The message is the remedy. */
export class AddonOfAnotherRelease extends Error {}

export class EditorClosing extends Error {}

export class EditorDisconnected extends Error {}

/** Kept in step with `ANSWER_BYTES` in the editor addon's bridge_client.gd, which sends a larger answer as an error saying its size. */
const EDITOR_ANSWER_BYTES = 64 * 1024 * 1024;

/** The editor reserves twice this as its socket opens and closes the socket on a larger message. Kept in step with `REQUEST_BYTES` in bridge_client.gd. */
export const EDITOR_REQUEST_BYTES = 4 * 1024 * 1024;

const QUIT_UNANSWERED = 'The editor quit after going unused before it answered, so the call was not run.';

/**
 * The editor writes the idle record before it quits and turns every call away from then on. Its turning-away reply can
 * be lost, since Godot sends what it queued on a later frame and the quit can come first.
 */
function quitUnused(gone: GodotConnectionInfo | null): boolean {
  if (gone?.projectPath === undefined || gone.editorPid === undefined) {
    return false;
  }
  return idleClosed(gone.projectPath)?.pid === gone.editorPid;
}

/** Only an editor's own addon can end it: the quit editor_launch close and a server's restart send, and the restart an editor opened by hand does itself. */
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

/**
 * The scan wait a game start is given, since it is the same scan: a few seconds covers a few hundred scripts. A task
 * that keeps stepping is waited for up to ten times as long. GDHARNESS_SCAN_WAIT_MS sets another.
 */
function busyWaitMs(): number {
  return waitFromEnv('GDHARNESS_SCAN_WAIT_MS', 30_000);
}

/** How long a call waits for the editor's answer. GDHARNESS_ANSWER_WAIT_MS sets another. */
function answerWaitMs(): number {
  return waitFromEnv('GDHARNESS_ANSWER_WAIT_MS', 30_000);
}

const BUSY_RETRY_MS = 100;

export class GodotBridge extends EventEmitter {
  /** The addon backs off between attempts, so "nothing has connected" means different things by how long it has been true. Null until the port is taken. */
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

  /** Null for a config written by hand: an editor is taken on the port alone, since the port is the whole contract when there is nowhere to announce. */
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

  /**
   * A one-shot run such as a gate's `godot --headless --import` loads the editor addon, which connected as the editor
   * and blocked a start for another project. The engine hands a plugin none of its options, so the bridge reads them
   * from the process. An editor a server opened is marked and not looked up.
   */
  public identifyEditorsWith(reader: OneShotReader): void {
    this.oneShotReader = reader;
  }

  /** Only when the editor can be told where to look, which is when this server knows its project and can announce there. */
  private get mayMove(): boolean {
    return this.ownProject !== null;
  }

  public get port(): number {
    return this.boundPort ?? this.wantedPort;
  }

  /** Folders an editor is let in for besides the served project: only ones an open named. */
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

  /**
   * Two projects open at once want the same port since nothing varies it per project. A server that can announce where
   * it landed need not take the agreed one. [param moveIfHeld] false refuses a held port, for a holder about to let go.
   */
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
      // The HTTP server exists only for the /godot WebSocket upgrade: no page, health endpoint or CORS, every other
      // request is a 404 and any other upgrade is closed.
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
          // Closed before the rejection, because a start that failed is tried again: the port is
          // usually held by a server on its way out, and an attempt per retry left behind would
          // be a leak that grows for as long as the wait lasts.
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

    // A close that half-fails must not look like one that worked: a bridge still holding its
    // port is the failure that costs a whole session to find, and silence is what hides it.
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

  /** A socket that has only opened is not served, since its greeting can still start a lookup or turn it away: editor_status saw connected go true, false and true. */
  public isConnected(): boolean {
    const info = this.connectionInfo;
    return this.socket?.readyState === WebSocket.OPEN && info?.greeted === true && info.identifying !== true;
  }

  /** A call waits this out rather than being refused as not connected while the editor is a moment from being served. */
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
    // A process still being looked up is not yet the editor, so nothing it said about itself is
    // reported as the editor's: a project named before it is served read as an editor that had
    // that project open, and anything waiting on the name went on to act on it.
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
      // Not for port 0, which asks for whichever port is free and so is never moved off.
      portWanted:
        this.wantedPort !== 0 && this.boundPort !== null && this.boundPort !== this.wantedPort
          ? this.wantedPort
          : undefined,
    };
  }

  /** Undefined when it runs this server's addon or has not greeted yet. */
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

  /** A turned-away call did nothing, so asking again cannot run it twice, and one given up on cannot run later. */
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
      // A wait can run minutes, so the client hears what it is waiting on, not only that the call goes on.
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
    // Only the path is read, so the base names no host. An IPv6 host such as ::1 is no valid one.
    try {
      return new URL(url ?? '/', 'http://localhost').pathname;
    } catch {
      return '/';
    }
  }

  /** An editor busy importing answers nothing, and `ws` would wait thirty seconds for its close frame, which held the server's exit as long. */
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
    // godot_connected waits for the greeting: a process turned away once it greets, such as a
    // gate's --import, is no editor that came.
    this.log('info', 'Godot editor connected');

    nextSocket.on('message', (data) => {
      // A socket already turned away or replaced can still deliver a frame while it closes, and it
      // speaks for its own process, not the live one.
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

  /**
   * As one job that quits when its command line says so, which is quiet, and as a second editor otherwise, which the
   * addon warns of. The pid comes with the greeting, so the answer waits for it and one that never greets is refused.
   */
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
      // The server keeps ws's default binaryType, under which every message, however it was
      // fragmented, arrives as one Buffer. The other shapes come only with another binaryType.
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
      // Another release's addon, which this server asks nothing but to quit. The connection is
      // kept for that: closed, the addon dials straight back, and only it can quit its editor.
      this.log('info', `Godot ready from another release's addon, which sent no ${faults.join(', ')}`);
      info.addonVersion = typeof message.addon_version === 'string' ? message.addon_version : '';
      info.addonDigest = '';
      // Read when it is one, so editor_launch close and restart can wait on its process.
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
      // Every open socket, greeted or not, so one that goes quiet before greeting is still found.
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
    // The ping must not keep the process alive on its own: the socket and the server already do while open.
    this.pingInterval.unref();
  }

  private stopKeepalive(): void {
    if (!this.pingInterval) {
      return;
    }

    clearInterval(this.pingInterval);
    this.pingInterval = null;
  }

  /**
   * The addon falls back to the default port when its project has no announcement, so any server holding that port
   * served an editor showing another project. Only when this server knows its own: otherwise the port is the whole contract.
   */
  private belongsElsewhere(theirProject: string): boolean {
    if (this.ownProject === null || theirProject.trim() === '') {
      return false;
    }
    return !this.serves(theirProject);
  }

  /** The socket goes rather than the connection being left half made: a reply of any kind would answer for a project it cannot see. */
  private sendElsewhere(theirProject: string): void {
    const said = `this server serves ${this.ownProject ?? ''}, and that editor has ${theirProject} open`;
    this.log('warn', `Turning away an editor from another project: ${said}`);
    const stranger = this.socket;
    this.socket = null;
    this.connectionInfo = null;
    this.stopKeepalive();
    // Both projects when they fit. When they do not, whose server this is, which the editor cannot
    // see for itself, cut from the front so the project's folder survives a long path.
    const fits = closeReason(said, 'start') === said;
    stranger?.close(
      OTHER_PROJECT_CLOSE_CODE,
      fits ? said : closeReason(`this server serves ${this.ownProject ?? ''}`, 'end'),
    );
  }

  /**
   * A gate's `--import` of a fresh worktree has no announcement and dials the shared default port. Told it was another
   * project's editor it prints a warning gates refuse a push on, so the command line is read first.
   */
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

  /** Until the answer comes the connection is not counted. A command line that cannot be read is taken as an editor's: the bridge errs towards serving a real editor. */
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

  /** Dropped, the caller waited out its whole timeout and was told the editor was busy. */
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
