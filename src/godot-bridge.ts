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
/** How long a socket asked to close has to answer before it is ended, as the language server's is. */
const CLOSE_GRACE_MS = 1000;
const SECOND_CONNECTION_CLOSE_CODE = 4000;

/** How a tool_result's fields are typed, the optional ones being absent or of that type. */
const REPLY_FIELDS: readonly (readonly [field: string, type: 'string' | 'boolean', optional: boolean])[] = [
  ['id', 'string', false],
  ['success', 'boolean', false],
  ['error', 'string', true],
  ['busy', 'boolean', true],
  ['busyWith', 'string', true],
  ['progress', 'string', true],
  ['closing', 'boolean', true],
];

/** What is wrong with the fields of the tool_result [param message], one phrase a field. */
function replyFaults(message: Readonly<Record<string, unknown>>): string[] {
  return REPLY_FIELDS.flatMap(([field, type, optional]) => {
    const value = message[field];
    if (typeof value === type || (optional && value === undefined)) {
      return [];
    }
    return [`${field} is ${value === undefined ? 'missing' : JSON.stringify(value)}, not a ${type}`];
  });
}

/** The most a WebSocket close frame carries as its reason, in UTF-8 bytes. */
const MOST_CLOSE_REASON_BYTES = 123;

/**
 * [param text] cut to fit a close frame, with its start or its end kept.
 *
 * The protocol carries at most 123 bytes of reason, and `ws` throws past that rather than trimming.
 * It threw inside the message handler, where nothing catches it, so the process ended: a reason
 * naming two project paths took down any server an editor of another project dialled, and an
 * editor whose own server is gone dials the shared default port.
 */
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

/**
 * An editor belonging to another project, told so rather than served.
 *
 * Its own code, because the addon answers it differently from every other close: no amount of
 * retrying reaches a server that is not this project's, so the reason is worth putting in front of
 * a person once rather than backing off quietly forever.
 */
const OTHER_PROJECT_CLOSE_CODE = 4001;

/**
 * An engine run that loaded the editor addon to do one job and quit, such as a gate's
 * `--headless --import`, told so rather than served. Its own code so the addon stops dialling in:
 * the run is no editor however often it tries.
 */
const ONE_SHOT_CLOSE_CODE = 4002;

/** How long a connection turned away as a second one has to greet before it is refused unread. */
const SECOND_GREETING_WAIT_MS = 5000;

/** The pid a connection's greeting names, or undefined for anything else, or for an editor a server opened. */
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

/** What the bridge last turned away as a one-shot engine run, for editor_status to say. */
interface TurnedAway {
  readonly pid: number;
  readonly option: string;
  readonly at: Date;
}

/**
 * The option that makes a process one job that quits, null for none, undefined when it cannot be
 * told. Given to the server's own bridge. A bridge without it takes every editor that greets.
 */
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
  /** The tool was not run because the editor was busy, and can be asked again. */
  busy?: boolean;
  /** What the editor was busy with, such as "scanning its files". */
  busyWith?: string;
  /** A mark that changes as the editor gets on with what it is busy with. */
  progress?: string;
  /** The tool was not run because the editor is quitting after going unused. */
  closing?: boolean;
}

interface PingMessage {
  type: 'ping';
}

/** Calls are being made, so an editor that quits after going unused is in use. */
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
  /** Whether a debug session opening is told the editor's breakpoints, or takes them away. */
  syncs_breakpoints: boolean;
  /** Whether the editor runs headless, with no window anybody can see. */
  hidden: boolean;
  /** Whether a gdharness server started this editor, which decides who may start it again. */
  opened_by_a_server: boolean;
  /** Whether another editor started this one, and so none of the arguments it was given reached it. */
  started_by_an_editor: boolean;
}

/** Every field of the greeting with its type, which is what an editor of this release sends. */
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

/** The greeting fields [param message] lacks or holds as the wrong type, in the order above. */
export function greetingFaults(message: object): string[] {
  const sent = new Map<string, unknown>(Object.entries(message));
  return Object.entries(GREETING_FIELDS)
    .filter(([field, type]) => typeof sent.get(field) !== type)
    .map(([field]) => field);
}

type IncomingMessage = ToolResultMessage | PongMessage | GodotReadyMessage;
type OutgoingMessage = ToolInvokeMessage | PingMessage | ActivityMessage;

/** What a call kept turned away by a busy editor has told the client and seen of the editor so far. */
interface BusyWait {
  readonly began: number;
  stillAt: number;
  lastProgress: string | null;
  readonly progress: ReturnType<typeof callProgress>;
  toldDoing: string | null;
}

/** Records a turn-away in [param wait], tells the client what is awaited, and answers why to give up, if so. */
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

/**
 * Why a call turned away by a busy editor is given up on, or null while it is worth asking again.
 * The editor either has not moved on in [param waits].waitMs, or has been busy ten times as long.
 */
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

/** A port an editor says it serves on, or undefined for 0, its word for not knowing, or anything else not a port. */
function servedPort(said: number): number | undefined {
  return Number.isInteger(said) && said > 0 && said <= 65535 ? said : undefined;
}

/** What a call waiting on the editor is told: its reply, or the fields of a reply that could not be read. */
type BridgeAnswer = ToolResultMessage | { readonly unreadable: readonly string[] };

/** What a call waiting on the editor is known by. */
interface WaitingCall {
  readonly tool: string;
  readonly startedAt: number;
  readonly counted: boolean;
}

/** How a request to the editor is sent. */
interface InvokeOptions {
  /**
   * False for a question the caller waits on only briefly and then gives up on, such as the ones
   * editor_status asks. Such a question is not reported as pending: an editor busy importing
   * answers it late, and two of them outstanding read as two calls stuck in the editor.
   */
  readonly counted?: boolean;
  /**
   * How many calls' work the request carries, each given the whole answer wait: a request naming
   * 64 scripts to reload waits 64 times as long as one naming a single script. One by default.
   */
  readonly calls?: number;
}

/** What [method GodotBridge.invokeToolDirect] needs of a request beyond the tool and its arguments. */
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
  /** The digest of the editor addon code it loaded. */
  addonDigest?: string | undefined;
  /** Which process is on the other end, since a restarted editor is a new one. */
  editorPid?: number | undefined;
  /**
   * Where this editor serves its language server, its debug adapter and its own debugger, each
   * undefined when the editor could not find out.
   *
   * Godot keeps one of each per machine rather than per editor, so the numbers are only worth
   * reporting because a second editor has to be moved off them.
   */
  lspPort?: number | undefined;
  dapPort?: number | undefined;
  debugPort?: number | undefined;
  /** Whether a gdharness server started this editor. One nothing claims restarts itself. */
  openedByAServer?: boolean | undefined;
  /**
   * Whether another editor started this one: Godot's own restart, or the project manager opening a
   * project. Such an editor has the environment and none of the arguments of the one before it, so
   * it serves the ports its editor settings name, writes no console a server asked for, and is not
   * the editor any server opened.
   */
  startedByAnEditor?: boolean | undefined;
  /**
   * Whether the editor keeps its breakpoints when a debug session opens.
   *
   * Godot clears every breakpoint in the script editor on a session's `initialize` unless
   * `network/debug_adapter/sync_breakpoints` is on. The addon turns it on as it loads and reports
   * it here, so false is the setting turned off again by hand.
   */
  syncsBreakpoints?: boolean | undefined;
  /** Whether the editor runs headless, with no window anybody can see. */
  hidden?: boolean | undefined;
  /**
   * True while the bridge reads the command line of a process that greeted without a server's
   * mark, before it is taken as the editor. Until then it is not counted as connected.
   */
  identifying?: boolean;
  /** Set once the greeting has been read. */
  greeted?: boolean;
}

interface BridgeStatus {
  host: string;
  /**
   * The port it listens on, or null while it listens on none: before it binds, while it waits for
   * a predecessor to let go, and between a held port refusing it and a free one taking it. The
   * configured port stood in for it there, and read as a bridge listening where it was not.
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
  /** The last engine run turned away for being one job that quits rather than an editor. */
  turnedAway?: TurnedAway | undefined;
  /** A process has greeted and is being looked up before it is taken as the editor. */
  identifying?: boolean | undefined;
  pendingRequests: number;
  queuedResources: number;
  /** When an editor already up could first have reached this bridge, absent until it listens. */
  listeningSince?: Date | undefined;
  /**
   * The port this bridge was configured with, present only when it is on another one because that
   * was held. Read beside a pinned `GDHARNESS_BRIDGE_PORT`, a different `port` otherwise looks like
   * the pin being ignored.
   */
  portWanted?: number | undefined;
}

/**
 * How long a bridge has to have been listening before nothing having connected means no editor.
 *
 * The addon dials in by itself and doubles its wait between tries up to thirty seconds, so an
 * editor that was talking to the server this one replaced can be most of that away from noticing.
 * Measured downstream at thirty seconds between an editor starting and the bridge taking it.
 */
export const CONNECT_WINDOW_MS = 35_000;

/**
 * Whether an editor that is up could still be on its way to a bridge nothing has connected to.
 *
 * True while the bridge is young enough that an editor has not had its chance yet, and while it is
 * not listening at all, since nothing arrives at a port nobody holds. False is the answer worth
 * having: the bridge has been open long enough that an editor would have reached it, so there is
 * no editor rather than one not reached yet.
 */
export function mayYetConnect(listeningSince: Date | undefined, now: number = Date.now()): boolean {
  return listeningSince === undefined || now - listeningSince.getTime() < CONNECT_WINDOW_MS;
}

/**
 * Whether the editor a restart asked for has come back: a connection newer than the restart, which
 * counts only once the editor has greeted, so its version, pid and ports are there to be read.
 */
export function theEditorHasComeBack(
  status: { connected: boolean; connectedAt?: Date | undefined },
  startedAt: number,
): boolean {
  return status.connected && (status.connectedAt?.getTime() ?? 0) > startedAt;
}

/**
 * [param path] without the separator it ends in, unless it is a root.
 *
 * The editor reports its project as `ProjectSettings.globalize_path("res://")`, which ends in one,
 * and every answer naming the project carried it as though it were another path from the one the
 * caller had passed.
 */
export function withoutTrailingSeparator(path: string): string {
  if (path.length <= 1 || !/[\\/]$/.test(path) || /^[A-Za-z]:[\\/]$/.test(path)) {
    return path;
  }
  return path.slice(0, -1);
}

/**
 * Whether an editor could still reach this bridge. One the server started itself counts.
 *
 * Two reasons and either is enough. The bridge may be young, which covers an editor that was
 * already running and has to notice the port. Or the server launched one and that process is still
 * alive without having dialled in, which covers the import: an editor loads no plugin until the
 * project is imported, and on a large project that is minutes rather than the half-minute the window
 * allows. Measured downstream at nine minutes, over which the answer read "an editor that is not
 * there" about an editor the same server had just started.
 */
export function anEditorIsStillComing(
  listeningSince: Date | undefined,
  launchedEditorIsAlive: boolean,
  now: number = Date.now(),
): boolean {
  return mayYetConnect(listeningSince, now) || launchedEditorIsAlive;
}

/**
 * A request the editor took in and did not answer in time. Apart from a refusal or a dropped
 * connection, because it usually means the editor is busy rather than gone: a hidden editor runs
 * the import a scan sets off on the thread that answers requests, and answers nothing until it is
 * done.
 */
export class BridgeTimeout extends Error {
  readonly toolName: string;
  readonly waitedMs: number;

  constructor(toolName: string, waitedMs: number) {
    super(`Tool ${toolName} timed out after ${waitedMs}ms`);
    this.toolName = toolName;
    this.waitedMs = waitedMs;
  }
}

/**
 * A tool not sent to an editor running another release's addon, whose answer would be that
 * release's. The message is the remedy.
 */
export class AddonOfAnotherRelease extends Error {}

/** The editor turned a tool away unrun because it is quitting after going unused. */
export class EditorClosing extends Error {}

/** The connection to the editor ended while a call waited on it, so the editor answered nothing. */
export class EditorDisconnected extends Error {}

/**
 * The most one answer from the editor may carry. Kept in step with `ANSWER_BYTES` in the editor
 * addon's bridge_client.gd, which sends a larger answer as an error saying its size.
 */
const EDITOR_ANSWER_BYTES = 64 * 1024 * 1024;

/**
 * The most one request to the editor may carry. The editor reserves twice this as its socket
 * opens and closes the socket on a larger message, so a larger one is refused here. Kept in step
 * with `REQUEST_BYTES` in the editor addon's bridge_client.gd.
 */
export const EDITOR_REQUEST_BYTES = 4 * 1024 * 1024;

const QUIT_UNANSWERED = 'The editor quit after going unused before it answered, so the call was not run.';

/**
 * Whether the editor [gone] was is the one its project's idle record names. It writes the record
 * before it quits and turns every call away from then on, so a call it held unanswered was not
 * run. Its turning-away reply can still be lost: Godot sends what it queued on a later frame, and
 * the quit can come first.
 */
function quitUnused(gone: GodotConnectionInfo | null): boolean {
  if (gone?.projectPath === undefined || gone.editorPid === undefined) {
    return false;
  }
  return idleClosed(gone.projectPath)?.pid === gone.editorPid;
}

/**
 * The commands an editor of another release is still sent, since only its addon can end it: the
 * quit editor_launch close and a server's own restart send, and the restart an editor opened by
 * hand does itself.
 */
const ASKED_OF_ANY_RELEASE: ReadonlySet<string> = new Set(['quit_editor', 'restart_editor']);

/** The editor turned a tool away unrun because it was busy with [param doing]. */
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
 * How long a tool the editor turns away is asked for again after the editor last moved on with what
 * it is busy with. The scan wait a game start is given, since it is the same scan: a few seconds
 * covers a few hundred scripts, and what runs longer is an import of large assets. A task that keeps
 * stepping is waited for up to ten times as long, since a hidden editor registered forty new classes
 * over more than thirty seconds. GDHARNESS_SCAN_WAIT_MS sets another.
 */
function busyWaitMs(): number {
  return waitFromEnv('GDHARNESS_SCAN_WAIT_MS', 30_000);
}

/** How long a call waits for the editor's answer. GDHARNESS_ANSWER_WAIT_MS sets another. */
function answerWaitMs(): number {
  return waitFromEnv('GDHARNESS_ANSWER_WAIT_MS', 30_000);
}

/** How often a tool turned away by a busy editor is asked for again. */
const BUSY_RETRY_MS = 100;

export class GodotBridge extends EventEmitter {
  /**
   * When this bridge started listening, which is when an editor already up could first reach it.
   *
   * The addon dials in on its own and backs off between attempts, so "nothing has connected" means
   * two different things depending on how long that has been true. Null until the port is taken.
   */
  private listeningSince: Date | null = null;
  private httpServer: http.Server | null = null;
  private godotWss: WebSocketServer | null = null;
  private socket: WebSocket | null = null;
  private pingInterval: NodeJS.Timeout | null = null;
  private connectionInfo: GodotConnectionInfo | null = null;
  private oneShotReader: OneShotReader | null = null;
  /** Processes already found to be one-shot runs, so one that dials in again is told at once. */
  private readonly oneShots = new Map<number, string>();
  private turnedAway: TurnedAway | null = null;
  private readonly pending = new PendingRequests<string, BridgeAnswer, WaitingCall>();
  private readonly resourceQueues = new Turns<string>();

  private readonly wantedPort: number;
  private boundPort: number | null = null;
  private readonly host: string;
  private readonly timeoutMs: number;

  /**
   * The project this bridge serves, or null when nothing said which.
   *
   * Null for a config written by hand: an editor is taken on the port alone, because the port is
   * the whole contract when there is nowhere to announce.
   */
  private readonly ownProject: string | null;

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
   * Has every process that greets without a server's mark looked up before it is taken as the
   * editor, and turned away when its command line makes it one job that quits.
   *
   * A gate's `godot --headless --path <project> --import` loads the editor addon, which connected
   * as the editor: a start for another project on the same server was refused for as long as the
   * import ran, and the project's real editor, dialling in meanwhile, was the one turned away as a
   * second connection. The addon cannot tell, since the engine hands a plugin none of its options,
   * so the bridge reads them from the process. An editor a server opened is marked as such and is
   * not looked up.
   */
  public identifyEditorsWith(reader: OneShotReader): void {
    this.oneShotReader = reader;
  }

  /**
   * Whether a port somebody else is holding is a reason to take another one.
   *
   * Only when the editor can be told where to look, which is when this server knows its project
   * and can announce there. Without that, moving off the port would mean an editor connecting to
   * nothing.
   */
  private get mayMove(): boolean {
    return this.ownProject !== null;
  }

  /** The port it is actually on, which is the one it asked for until that one was taken. */
  public get port(): number {
    return this.boundPort ?? this.wantedPort;
  }

  /** The port it was configured with, whichever one it ends up on. */
  public get configuredPort(): number {
    return this.wantedPort;
  }

  /**
   * Takes the port it was given, or any free one when that is held and it is allowed to move.
   *
   * Two projects open at once both want the same port, because nothing varies it per project, so
   * the second editor bridge never came up at all. A server that can announce where it landed
   * does not need the port to be the one anybody agreed on beforehand. [param moveIfHeld] false
   * refuses a held port instead, for a caller that knows the holder is about to let it go.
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
      // The HTTP server exists to take the WebSocket upgrade for /godot and nothing else: no
      // page, no health endpoint, no CORS. Every other request is a 404, and an upgrade for
      // any other path is closed, so the port carries the editor's socket and nothing a browser
      // tab could reach.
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

  /**
   * Whether the editor is served: it has greeted and been taken as the editor. A socket that has
   * only opened is not, since its greeting can still start a lookup or turn it away, and editor_status
   * read through that window saw connected go true, false and true again as the greeting arrived.
   */
  public isConnected(): boolean {
    const info = this.connectionInfo;
    return this.socket?.readyState === WebSocket.OPEN && info?.greeted === true && info.identifying !== true;
  }

  /**
   * Whether a process has opened the socket and is not yet settled as the editor or turned away:
   * it has not greeted, or its command line is still being read. A call waits this out rather than
   * being refused as not connected while the editor is a moment from being served.
   */
  public isArriving(): boolean {
    const info = this.connectionInfo;
    return (
      this.socket?.readyState === WebSocket.OPEN &&
      info !== null &&
      (info.greeted !== true || info.identifying === true)
    );
  }

  /** The counted requests sent to the editor and not yet answered, oldest first. */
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

  /**
   * Why the connected editor is asked nothing but to quit, with what to do about it, or undefined
   * when it runs this server's addon or has not greeted yet.
   */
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

  /**
   * The tool, asked again for as long as the editor turns it away and keeps moving on with what it
   * is busy with. A turned-away call did nothing, so asking again cannot run it twice, and one given
   * up on cannot run later.
   */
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

  /**
   * Asks [param socket] to close, and ends it if it has not answered within [constant CLOSE_GRACE_MS].
   * An editor busy importing answers nothing, and `ws` would wait thirty seconds for its close frame,
   * which held the server's exit as long.
   */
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
   * Turns away a connection that came while an editor is held: as one job that quits when its
   * command line says so, which is quiet, and as a second editor otherwise, which the addon warns
   * of. A gate's `--import` during an upgrade dials the old server's address, and was told another
   * editor was served for as long as the real one stayed open.
   *
   * The pid comes with the greeting, so the answer waits for it, and a connection that never
   * greets is refused as a second editor.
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

  /** Tells the connected editor calls are being made, so it does not quit as unused. */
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
    // The socket and the server hold the process for as long as either is open. A ping left behind
    // by a connection nobody closed kept a finished test run alive for hours.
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
   * Whether the editor that just said hello belongs to a different project than this server.
   *
   * The addon falls back to the default port when its own project has no announcement in it, which
   * is every project whose server has not run yet. Any server holding that port then took the
   * connection, said "Godot editor connected" and served it: tool calls reached an editor showing
   * another project's scenes, and both sides reported a healthy bridge. One server serves one
   * editor was the rule, and nothing anywhere checked it.
   *
   * Only when this server knows which project is its own. Without that there is nothing to compare
   * against and the port stays the whole contract, which is what a hand-written config relies on.
   */
  private belongsElsewhere(theirProject: string): boolean {
    if (this.ownProject === null || theirProject.trim() === '') {
      return false;
    }
    return !isSameDirectory(this.ownProject, theirProject);
  }

  /**
   * Turns away an editor from another project and says whose server this is.
   *
   * The socket goes rather than the connection being left half made: it was never this server's
   * editor, so a reply of any kind would be answering for a project it cannot see.
   */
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
   * Turns away a process of another project, as a one-shot run when its command line makes it one
   * and as another project's editor otherwise.
   *
   * A gate's `--import` of a fresh worktree has no announcement and dials the shared default port,
   * so it reaches whichever server holds that port. Told it was another project's editor, it prints
   * a warning that gates refuse a push on, so the command line is read before either close: a
   * one-shot run is closed quietly, and a real editor is still told whose server this is.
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

  /**
   * Takes the process that just greeted as the editor once its command line says it is one, and
   * turns it away when the command line makes it one job that quits. Until the answer comes the
   * connection is not counted, so nothing is refused or sent to it on the strength of it.
   *
   * A command line that cannot be read is taken as an editor's, which is what every connection was
   * before this asked: the bridge errs towards serving a real editor rather than refusing one.
   */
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

  /**
   * Refuses the request a tool_result answers when the reply's fields are the wrong type, and
   * answers whether it did. Dropped, the caller waited out its whole timeout and was told the
   * editor was busy.
   */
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
