import { realpathSync } from 'node:fs';
import { readFile, realpath } from 'node:fs/promises';
import { createConnection, type Socket } from 'node:net';
import { dirname, extname, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { answerJson, type ToolResponse } from './answer-json.js';
import { Refusal } from './errors.js';
import { FrameReader, frame, OversizedStreamError } from './framing.js';
import { waitFromEnv } from './launch.js';
import { isSameDirectory, notAGodotProject, resolveWithinProject } from './paths.js';
import { numbering, PendingRequests } from './pending-requests.js';
import { portFromEnv } from './ports.js';
import { isRecord } from './records.js';
import { Turns } from './turns.js';

export const DEFAULT_LSP_PORT = 6005;

interface Connection {
  readonly socket: Socket;
  readonly requests: PendingRequests<number, unknown>;
  readonly diagnostics: PendingRequests<string, unknown[]>;
}

type JsonRecord = Record<string, unknown>;

const DIAGNOSTICS_TIMEOUT_MS = 5000;

const REQUEST_TIMEOUT_MS = 10_000;

const REFERENCES_TIMEOUT_MS = 180_000;

function initializeTimeoutMs(): number {
  return waitFromEnv('GDHARNESS_LSP_INITIALIZE_TIMEOUT_MS', 180_000);
}

interface LSPTimeouts {
  readonly requestMs: number;
  readonly referencesMs: number;
  readonly initializeMs: number;
  readonly listenMs: number;
}

export class LSPTimeout extends Error {
  readonly method: string;
  readonly seconds: number;

  constructor(method: string, timeoutMs: number) {
    super(`LSP request timed out after ${String(timeoutMs / 1000)}s: ${method}`);
    this.method = method;
    this.seconds = timeoutMs / 1000;
  }
}

const LANGUAGE_SERVER_START_MS = 30_000;
const LANGUAGE_SERVER_RETRY_MS = 250;
const LANGUAGE_SERVER_CONNECT_MS = 3_000;

class LanguageServerNotListening extends Error {
  constructor(port: number, waitedMs: number) {
    super(
      `The editor on the bridge says its language server is on port ${port}, and nothing accepted a connection there in ${String(waitedMs / 1000)}s. An editor starts it a few seconds after it reaches the bridge, so straight after editor_launch this is the editor still starting, and calling again answers. One that goes on refusing could not take the port. editor_output shows what the editor printed.`,
    );
  }
}

class ArgumentRefusal extends Refusal {}

class NoDiagnosticsPublished extends Error {}

class AnotherProjectsServer extends Refusal {
  readonly serves: string;

  constructor(port: number, serves: string, asked: string) {
    super(
      `The language server on port ${port} belongs to the editor of ${serves}. No editor of ${asked} answers there.`,
    );
    this.serves = serves;
  }
}

function diagnosticsKey(uri: string): string {
  let decoded: string;
  try {
    decoded = decodeURIComponent(uri);
  } catch {
    decoded = uri;
  }

  if (process.platform !== 'win32') {
    return decoded;
  }

  try {
    return realpathSync.native(fileURLToPath(decoded)).toLowerCase();
  } catch {
    return decoded.toLowerCase();
  }
}

export class GodotLSPClient {
  private socket: Socket | null = null;
  private connected = false;
  readonly port: number;
  private readonly host: string;
  private readonly nextRequestId = numbering();
  private requests = new PendingRequests<number, unknown>();
  private diagnostics = new PendingRequests<string, unknown[]>();

  private connectPromise: Promise<void> | null = null;
  private initialized = false;
  private rootPath: string | null = null;
  private servedWorkspace: string | null = null;
  private readonly documentVersions = new Map<string, number>();
  private readonly documentTurns = new Turns<string>();

  private readonly timeouts: LSPTimeouts;
  private readonly servedHere: () => boolean;

  constructor(
    port = portFromEnv('GDHARNESS_LSP_PORT', DEFAULT_LSP_PORT),
    host = '127.0.0.1',
    timeouts: LSPTimeouts = {
      requestMs: REQUEST_TIMEOUT_MS,
      referencesMs: REFERENCES_TIMEOUT_MS,
      initializeMs: initializeTimeoutMs(),
      listenMs: LANGUAGE_SERVER_START_MS,
    },
    servedHere: () => boolean = () => false,
  ) {
    this.port = port;
    this.host = host;
    this.timeouts = timeouts;
    this.servedHere = servedHere;
  }

  async connect(): Promise<void> {
    const until = Date.now() + this.timeouts.listenMs;
    for (;;) {
      try {
        await this.connectOnce();
        return;
      } catch (error) {
        const refused = error instanceof Error && error.message.includes('ECONNREFUSED');
        if (!refused || !this.servedHere()) {
          throw error;
        }
        if (Date.now() >= until) {
          throw new LanguageServerNotListening(this.port, this.timeouts.listenMs);
        }
        await delay(LANGUAGE_SERVER_RETRY_MS);
      }
    }
  }

  private async connectOnce(): Promise<void> {
    if (this.connected && this.socket) {
      return;
    }

    if (this.connectPromise) {
      await this.connectPromise;
      return;
    }

    this.connectPromise = new Promise<void>((resolveConnect, rejectConnect) => {
      let settled = false;

      const socket = createConnection({ port: this.port, host: this.host });
      const connection: Connection = {
        socket,
        requests: new PendingRequests<number, unknown>(),
        diagnostics: new PendingRequests<string, unknown[]>(),
      };
      const reader = new FrameReader();
      const unanswered = setTimeout(() => {
        if (!settled) {
          settled = true;
          socket.destroy();
          rejectConnect(
            new Error(
              `Failed to connect to Godot LSP at ${this.host}:${this.port}: nothing answered the connection in ${String(LANGUAGE_SERVER_CONNECT_MS / 1000)}s`,
            ),
          );
        }
      }, LANGUAGE_SERVER_CONNECT_MS);

      socket.once('connect', () => {
        clearTimeout(unanswered);
        this.socket = socket;
        this.requests = connection.requests;
        this.diagnostics = connection.diagnostics;
        this.connected = true;

        if (!settled) {
          settled = true;
          resolveConnect();
        }
      });

      socket.on('data', (chunk: Buffer) => {
        let frames: ReturnType<FrameReader['push']>;
        try {
          frames = reader.push(chunk);
        } catch (error) {
          if (error instanceof OversizedStreamError) {
            this.failOversizedStream(connection, error.message);
            return;
          }
          throw error;
        }
        for (const received of frames) {
          if (received.kind === 'malformed') {
            console.error(
              `[GodotLSP] Discarding a ${received.byteLength} byte message that is not JSON: ${received.reason}`,
            );
            continue;
          }
          this.handleMessage(connection, received.value);
        }
      });

      socket.on('error', (error: Error) => {
        clearTimeout(unanswered);
        if (!settled) {
          settled = true;
          rejectConnect(
            new Error(`Failed to connect to Godot LSP at ${this.host}:${this.port}: ${error.message}`),
          );
        }
        this.endConnection(connection, new Error(`Godot LSP connection error: ${error.message}`));
      });

      socket.on('close', () => {
        clearTimeout(unanswered);
        this.endConnection(connection, new Error('Godot LSP socket closed'));
      });
    });

    try {
      await this.connectPromise;
    } finally {
      this.connectPromise = null;
    }
  }

  async disconnect(): Promise<void> {
    if (!this.socket) {
      this.connected = false;
      this.initialized = false;
      this.forgetOpenDocuments();
      return;
    }

    const socketToClose = this.socket;
    const { requests, diagnostics } = this;
    this.socket = null;
    this.connected = false;
    this.initialized = false;
    this.forgetOpenDocuments();

    await new Promise<void>((resolveClose) => {
      const forceClose = setTimeout(() => {
        if (!socketToClose.destroyed) {
          socketToClose.destroy();
        }
        resolveClose();
      }, 1000);
      socketToClose.once('close', () => {
        clearTimeout(forceClose);
        resolveClose();
      });
      socketToClose.end();
    });

    const disconnected = new Error('Disconnected from Godot LSP');
    requests.drop(disconnected);
    diagnostics.drop(disconnected);
  }

  private async ensureConnected(): Promise<void> {
    if (!this.connected || !this.socket) {
      await this.connect();
    }
  }

  private async ensureInitializedForFile(filePath: string): Promise<void> {
    if (this.initialized) {
      return;
    }

    const rootPath = this.rootPath ?? dirname(resolve(filePath));
    await this.initialize(rootPath);
  }

  private async sendRequest(
    method: string,
    params?: unknown,
    timeoutMs = this.timeouts.requestMs,
  ): Promise<unknown> {
    await this.ensureConnected();

    const { socket, requests } = this;
    if (!socket) {
      throw new Refusal('Not connected to Godot LSP');
    }

    const id = this.nextRequestId();
    const framed = frame({
      jsonrpc: '2.0',
      id,
      method,
      params,
    });

    const reply = requests.wait(id, timeoutMs, () => new LSPTimeout(method, timeoutMs));
    socket.write(framed, (error?: Error | null) => {
      if (error) {
        requests.fail(id, new Error(`Failed to send LSP request ${method}: ${error.message}`));
      }
    });
    return await reply;
  }

  private sendNotification(method: string, params?: unknown): void {
    if (!this.connected || !this.socket) {
      throw new Refusal('Not connected to Godot LSP');
    }

    const payload = {
      jsonrpc: '2.0',
      method,
      params,
    };

    this.socket.write(frame(payload));
  }

  private handleMessage(connection: Connection, message: unknown): void {
    if (!isRecord(message)) {
      return;
    }

    if (typeof message['id'] === 'number' && typeof message['method'] !== 'string') {
      this.settleRequest(connection, message['id'], message);
    }

    if (message['method'] === 'gdscript_client/changeWorkspace') {
      const path = asRecord(message['params'])['path'];
      this.servedWorkspace = typeof path === 'string' ? path : null;
    }

    if (message['method'] === 'textDocument/publishDiagnostics') {
      this.settleDiagnosticsWaiter(connection, message['params']);
    }
  }

  private settleRequest(connection: Connection, id: number, message: Record<string, unknown>): void {
    const errorPayload = message['error'];
    let settled: boolean;
    if (errorPayload && typeof errorPayload === 'object') {
      const errorObject = asRecord(errorPayload);
      const code = typeof errorObject['code'] === 'number' ? errorObject['code'] : 'unknown';
      const messageText =
        typeof errorObject['message'] === 'string' ? errorObject['message'] : 'Unknown LSP error';
      settled = connection.requests.fail(id, new Error(`LSP error (${code}): ${messageText}`));
    } else {
      settled = connection.requests.answer(id, message['result']);
    }
    if (!settled) {
      console.error(`[GodotLSP] Discarding an answer to request ${id}, which nothing waits for`);
    }
  }

  private settleDiagnosticsWaiter(connection: Connection, params: unknown): void {
    const paramsObject = isRecord(params) ? params : null;
    const uri = paramsObject && typeof paramsObject['uri'] === 'string' ? paramsObject['uri'] : null;
    const diagnostics =
      paramsObject && Array.isArray(paramsObject['diagnostics'])
        ? (paramsObject['diagnostics'] as unknown[])
        : [];
    if (typeof uri === 'string') {
      const key = diagnosticsKey(uri);
      connection.diagnostics.answer(key, diagnostics);
    }
  }

  private failOversizedStream(connection: Connection, detail: string): void {
    connection.socket.destroy();
    this.endConnection(connection, new Error(`Godot LSP ${detail}. The connection was dropped.`));
  }

  private endConnection(connection: Connection, error: Error): void {
    connection.requests.drop(error);
    connection.diagnostics.drop(error);
    if (this.socket !== connection.socket) {
      return;
    }
    this.socket = null;
    this.connected = false;
    this.initialized = false;
    this.forgetOpenDocuments();
  }

  private forgetOpenDocuments(): void {
    this.documentVersions.clear();
  }

  private toFileUri(filePath: string): string {
    return pathToFileURL(resolve(filePath)).href;
  }

  private syncDocument(filePath: string, content: string): string {
    const uri = this.toFileUri(filePath);
    const currentVersion = this.documentVersions.get(uri) ?? 0;
    const nextVersion = currentVersion + 1;
    this.documentVersions.set(uri, nextVersion);

    if (currentVersion === 0) {
      this.sendNotification('textDocument/didOpen', {
        textDocument: {
          uri,
          languageId: 'gdscript',
          version: nextVersion,
          text: content,
        },
      });
    } else {
      this.sendNotification('textDocument/didChange', {
        textDocument: {
          uri,
          version: nextVersion,
        },
        contentChanges: [
          {
            text: content,
          },
        ],
      });
    }

    return uri;
  }

  private closeDocument(uri: string): void {
    if (!this.documentVersions.delete(uri)) {
      return;
    }
    try {
      this.sendNotification('textDocument/didClose', { textDocument: { uri } });
    } catch {
      // The connection has gone.
    }
  }

  private forgetServedWorkspace(): void {
    this.servedWorkspace = null;
  }

  async initialize(rootPath: string): Promise<unknown> {
    await this.ensureConnected();

    const resolvedRootPath = resolve(rootPath);
    const rootUri = pathToFileURL(resolvedRootPath).href;

    this.forgetServedWorkspace();
    const result = await this.sendRequest(
      'initialize',
      {
        processId: process.pid,
        rootPath: resolvedRootPath,
        rootUri,
        capabilities: {
          textDocument: {
            publishDiagnostics: {},
            completion: {
              completionItem: {
                snippetSupport: true,
              },
            },
            hover: {
              contentFormat: ['markdown', 'plaintext'],
            },
            documentSymbol: {},
          },
        },
        workspaceFolders: [
          {
            uri: rootUri,
            name: resolvedRootPath,
          },
        ],
      },
      this.timeouts.initializeMs,
    );

    // Godot serves one project and answers an initialize naming another root by telling the client
    // to change to its own, so later answers would be read against the wrong `res://`.
    const served = this.servedWorkspace;
    if (served !== null && !isSameDirectory(served, resolvedRootPath)) {
      throw new AnotherProjectsServer(this.port, served, resolvedRootPath);
    }

    this.sendNotification('initialized', {});

    this.initialized = true;
    this.rootPath = resolvedRootPath;

    return result;
  }

  private async withDocument<T>(filePath: string, work: () => Promise<T>): Promise<T> {
    const key = diagnosticsKey(this.toFileUri(filePath));
    return await this.documentTurns.run(work, key);
  }

  async getDiagnostics(filePath: string, content: string): Promise<unknown[]> {
    await this.ensureConnected();
    await this.ensureInitializedForFile(filePath);

    return await this.withDocument(filePath, async () => {
      const key = diagnosticsKey(this.toFileUri(filePath));

      const opened = this.syncDocument(filePath, content);
      try {
        return await this.diagnostics.wait(
          key,
          DIAGNOSTICS_TIMEOUT_MS,
          // Not an empty array. Godot publishes an empty list for a file that is clean, so
          // resolving [] here makes a broken server look like healthy code.
          () =>
            new NoDiagnosticsPublished(
              `Godot published no diagnostics for ${key} within ${DIAGNOSTICS_TIMEOUT_MS}ms. ` +
                'The language server may not be running, or may not have this file in its workspace.',
            ),
        );
      } finally {
        this.closeDocument(opened);
      }
    });
  }

  async getCompletions(
    filePath: string,
    content: string,
    line: number,
    character: number,
  ): Promise<unknown[]> {
    await this.ensureConnected();
    await this.ensureInitializedForFile(filePath);

    const result = await this.withDocument(filePath, async () => {
      const uri = this.syncDocument(filePath, content);
      try {
        return await this.sendRequest('textDocument/completion', {
          textDocument: { uri },
          position: { line, character },
        });
      } finally {
        this.closeDocument(uri);
      }
    });

    if (Array.isArray(result)) {
      return result as unknown[];
    }

    const items = asRecord(result)['items'];
    return Array.isArray(items) ? (items as unknown[]) : [];
  }

  async getHover(filePath: string, content: string, line: number, character: number): Promise<unknown> {
    await this.ensureConnected();
    await this.ensureInitializedForFile(filePath);

    return await this.withDocument(filePath, async () => {
      const uri = this.syncDocument(filePath, content);
      try {
        return await this.sendRequest('textDocument/hover', {
          textDocument: { uri },
          position: { line, character },
        });
      } finally {
        this.closeDocument(uri);
      }
    });
  }

  async getReferences(
    filePath: string,
    content: string,
    line: number,
    character: number,
  ): Promise<{ file: string; line: number; character: number }[]> {
    await this.ensureConnected();
    await this.ensureInitializedForFile(filePath);

    const result = await this.withDocument(filePath, async () => {
      const uri = this.syncDocument(filePath, content);
      try {
        return await this.sendRequest(
          'textDocument/references',
          {
            textDocument: { uri },
            position: { line, character },
            context: { includeDeclaration: true },
          },
          this.timeouts.referencesMs,
        );
      } finally {
        this.closeDocument(uri);
      }
    });

    return locationsIn(result);
  }

  async getDefinitions(
    filePath: string,
    content: string,
    line: number,
    character: number,
  ): Promise<{ file: string; line: number; character: number }[]> {
    await this.ensureConnected();
    await this.ensureInitializedForFile(filePath);

    const result = await this.withDocument(filePath, async () => {
      const uri = this.syncDocument(filePath, content);
      try {
        return await this.sendRequest('textDocument/definition', {
          textDocument: { uri },
          position: { line, character },
        });
      } finally {
        this.closeDocument(uri);
      }
    });

    return locationsIn(result);
  }

  async getDocumentSymbols(filePath: string, content: string): Promise<unknown[]> {
    await this.ensureConnected();
    await this.ensureInitializedForFile(filePath);

    const result = await this.withDocument(filePath, async () => {
      const uri = this.syncDocument(filePath, content);
      try {
        return await this.sendRequest('textDocument/documentSymbol', {
          textDocument: { uri },
        });
      } finally {
        this.closeDocument(uri);
      }
    });

    return Array.isArray(result) ? (result as unknown[]) : [];
  }

  isConnected(): boolean {
    return this.connected;
  }
}

function locationsIn(result: unknown): { file: string; line: number; character: number }[] {
  const entries = Array.isArray(result)
    ? (result as unknown[])
    : result === null || result === undefined
      ? []
      : [result];
  const found: { file: string; line: number; character: number }[] = [];
  for (const entry of entries) {
    const location = asRecord(entry);
    const uri = location['uri'] ?? location['targetUri'];
    const start = asRecord(
      asRecord(location['range'])['start'] ?? asRecord(location['targetSelectionRange'])['start'],
    );
    const { line, character } = start;
    if (typeof uri !== 'string' || typeof line !== 'number' || typeof character !== 'number') {
      continue;
    }
    try {
      found.push({ file: fileURLToPath(uri), line, character });
    } catch {
      // A location that is not a file is nothing a rename can write.
    }
  }
  return found;
}

function asToolResponse(payload: unknown): ToolResponse {
  return {
    content: [
      {
        type: 'text',
        text: answerJson(payload),
      },
    ],
  };
}

export function normalizeLSPError(error: unknown, port: number): string {
  if (error instanceof Error) {
    if (
      error.message.includes('ECONNREFUSED') ||
      error.message.includes('Failed to connect to Godot LSP') ||
      error.message.includes('socket closed')
    ) {
      return `Godot LSP is unavailable on port ${port}. Start the Godot editor and enable Language Server in Editor Settings, or set GDHARNESS_LSP_PORT to the port it serves.`;
    }
    if (error instanceof LSPTimeout && error.method === 'initialize') {
      return `The language server on port ${port} took the connection and did not answer initialize within ${String(error.seconds)}s. Godot reads every script in the project before it answers the first initialize after its editor starts, and goes on reading after this call stops waiting, so call again once the editor has settled.`;
    }
    return error.message;
  }

  return String(error);
}

const SEVERITIES = ['error', 'warning', 'information', 'hint'];

const SYMBOL_KINDS = [
  'file',
  'module',
  'namespace',
  'package',
  'class',
  'method',
  'property',
  'field',
  'constructor',
  'enum',
  'interface',
  'function',
  'variable',
  'constant',
  'string',
  'number',
  'boolean',
  'array',
  'object',
  'key',
  'null',
  'enum member',
  'struct',
  'event',
  'operator',
  'type parameter',
];

const COMPLETION_KINDS = [
  'text',
  'method',
  'function',
  'constructor',
  'field',
  'variable',
  'class',
  'interface',
  'module',
  'property',
  'unit',
  'value',
  'enum',
  'keyword',
  'snippet',
  'color',
  'file',
  'reference',
  'folder',
  'enum member',
  'constant',
  'struct',
  'event',
  'operator',
  'type parameter',
];

function asRecord(value: unknown): JsonRecord {
  return isRecord(value) ? value : {};
}

function named(value: unknown, names: readonly string[]): unknown {
  return typeof value === 'number' && Number.isInteger(value) ? (names[value - 1] ?? value) : value;
}

function shownPosition(position: unknown): { line: number; column: number } | null {
  const { line, character } = asRecord(position);
  return typeof line === 'number' && typeof character === 'number'
    ? { line: line + 1, column: character + 1 }
    : null;
}

function shownRange(range: unknown): Record<string, number> {
  const start = shownPosition(asRecord(range)['start']);
  const end = shownPosition(asRecord(range)['end']);
  return {
    ...(start === null ? {} : { line: start.line, column: start.column }),
    ...(end === null ? {} : { endLine: end.line, endColumn: end.column }),
  };
}

const WARNING_NAME = /^[A-Z][A-Z0-9_]*$/;

function shownDiagnostic(entry: unknown): JsonRecord {
  const { range, severity, message, code } = asRecord(entry);
  const namedInCode = typeof code === 'string' && WARNING_NAME.test(code);
  const text =
    typeof message === 'string' && namedInCode && !message.startsWith(`(${code}): `)
      ? `(${code}): ${message}`
      : message;
  return {
    ...shownRange(range),
    severity: named(severity, SEVERITIES),
    message: text,
    ...(code === undefined || code === null || code === 0 || code === '' || namedInCode ? {} : { code }),
  };
}

function linesIn(content: string): number {
  const lines = content.split('\n');
  return Math.max(1, content.endsWith('\n') ? lines.length - 1 : lines.length);
}

function lastLineOf(whole: JsonRecord, lastOfDocument: number): number | null {
  const end = shownPosition(whole['end']);
  if (end === null) {
    return null;
  }
  const start = shownPosition(whole['start']);
  const exclusive = end.column === 1 && (start === null || end.line > start.line);
  return Math.min(exclusive ? end.line - 1 : end.line, lastOfDocument);
}

function shownSymbol(entry: unknown, lastOfDocument: number): JsonRecord {
  const symbol = asRecord(entry);
  const whole = asRecord(symbol['range'] ?? asRecord(symbol['location'])['range']);
  const at = shownPosition(asRecord(symbol['selectionRange'] ?? whole)['start']);
  const last = lastLineOf(whole, lastOfDocument);
  const children = Array.isArray(symbol['children']) ? (symbol['children'] as unknown[]) : [];
  const { documentation, native_class: nativeClass, deprecated, detail } = symbol;
  return {
    name: symbol['name'],
    kind: named(symbol['kind'], SYMBOL_KINDS),
    ...(typeof detail === 'string' && detail !== '' ? { detail } : {}),
    ...(at === null ? {} : { line: at.line, column: at.column }),
    ...(last === null ? {} : { lastLine: last }),
    ...(typeof documentation === 'string' && documentation !== '' ? { documentation } : {}),
    ...(typeof nativeClass === 'string' && nativeClass !== '' ? { nativeClass } : {}),
    ...(deprecated === true ? { deprecated } : {}),
    ...(children.length > 0 ? { children: children.map((child) => shownSymbol(child, lastOfDocument)) } : {}),
  };
}

const MOST_COMPLETIONS = 100;

export function typedBefore(content: string, line: number, character: number): string {
  const text = content.split(/\r?\n/)[line] ?? '';
  return /[\p{L}\p{N}_]*$/u.exec(text.slice(0, character))?.[0] ?? '';
}

export function narrowedCompletions(completions: readonly unknown[], typed: string): JsonRecord {
  const wanted = typed.toLowerCase();
  const matching =
    wanted === ''
      ? completions
      : completions.filter((entry) => {
          const record = asRecord(entry);
          const name = typeof record['filterText'] === 'string' ? record['filterText'] : record['label'];
          return typeof name === 'string' && name.toLowerCase().startsWith(wanted);
        });
  const shown = matching.slice(0, MOST_COMPLETIONS);
  return {
    ...(typed === '' ? {} : { typed }),
    completions: shown.map(shownCompletion),
    total: matching.length,
    ...(matching.length > shown.length
      ? {
          omitted: matching.length - shown.length,
          note: `${matching.length - shown.length} more are offered here than one answer carries. Ask at a position after more of the name to narrow them.`,
        }
      : {}),
  };
}

function shownCompletion(entry: unknown): JsonRecord {
  const { data: _request, kind, ...rest } = asRecord(entry);
  return { ...rest, kind: named(kind, COMPLETION_KINDS) };
}

function shownHover(hover: unknown): unknown {
  if (hover === null || typeof hover !== 'object') {
    return hover;
  }
  const { range, ...rest } = asRecord(hover);
  return { ...rest, ...shownRange(range) };
}

function protocolPosition(args: JsonRecord): { line: number; character: number } {
  const line = args['line'];
  const character = args['character'];
  if (
    typeof line !== 'number' ||
    typeof character !== 'number' ||
    !Number.isInteger(line) ||
    !Number.isInteger(character) ||
    line < 1 ||
    character < 1
  ) {
    throw new ArgumentRefusal(
      `line and character are counted from 1, as the editor shows them. This call gave line ${String(line)} and character ${String(character)}.`,
    );
  }
  return { line: line - 1, character: character - 1 };
}

export function notAScript(relativePath: string): string | null {
  if (relativePath.toLowerCase().endsWith('.gd')) {
    return null;
  }
  const said = `res://${relativePath} is not a GDScript file, and the language server reads .gd files only`;
  const kind = extname(relativePath).toLowerCase();
  return kind === '.tscn' || kind === '.scn'
    ? `${said}: scene_tree reads a scene's nodes, and with properties the script each carries.`
    : kind === '.tres' || kind === '.res'
      ? `${said}: resource_edit read reads a resource.`
      : `${said}.`;
}

async function resolveLSPPaths(
  projectPathValue: string,
  scriptPathValue: string,
): Promise<{ projectPath: string; scriptPath: string }> {
  const requestedProjectPath = resolve(projectPathValue);
  let projectPath: string;
  try {
    projectPath = await realpath(requestedProjectPath);
  } catch {
    throw new ArgumentRefusal(`Project path does not exist: ${requestedProjectPath}`);
  }
  const why = notAGodotProject(projectPath);
  if (why !== null) {
    throw new ArgumentRefusal(
      `Not a Godot project: ${projectPath} ${why}. Point projectPath at the directory holding project.godot.`,
    );
  }

  const contained = resolveWithinProject(projectPath, scriptPathValue);
  if (!contained.ok) {
    throw new ArgumentRefusal(contained.reason);
  }

  let scriptPath: string;
  try {
    scriptPath = await realpath(contained.absolutePath);
  } catch {
    throw new ArgumentRefusal(`Script file does not exist: res://${contained.relativePath}`);
  }
  const notScript = notAScript(contained.relativePath);
  if (notScript !== null) {
    throw new ArgumentRefusal(notScript);
  }

  return { projectPath, scriptPath };
}

export async function handleLSPTool(
  client: GodotLSPClient,
  toolName: string,
  args: unknown,
): Promise<ToolResponse> {
  try {
    if (!isRecord(args)) {
      throw new ArgumentRefusal('Tool arguments must be an object.');
    }

    const parsedArgs = args;
    const projectPathValue = parsedArgs['projectPath'];
    const scriptPathValue = parsedArgs['scriptPath'];

    if (typeof projectPathValue !== 'string' || projectPathValue.length === 0) {
      throw new ArgumentRefusal('Missing required argument: projectPath');
    }

    if (typeof scriptPathValue !== 'string' || scriptPathValue.length === 0) {
      throw new ArgumentRefusal('Missing required argument: scriptPath');
    }

    const { projectPath, scriptPath } = await resolveLSPPaths(projectPathValue, scriptPathValue);
    const content = await readFile(scriptPath, 'utf8');

    await client.initialize(projectPath);

    return await runLspTool(client, toolName, parsedArgs, scriptPath, content);
  } catch (error) {
    return lspFailure(error, client.port);
  }
}

async function runLspTool(
  client: GodotLSPClient,
  toolName: string,
  parsedArgs: Record<string, unknown>,
  scriptPath: string,
  content: string,
): Promise<ToolResponse> {
  switch (toolName) {
    case 'lsp_get_diagnostics': {
      const diagnostics = await client.getDiagnostics(scriptPath, content);
      return asToolResponse({ diagnostics: diagnostics.map(shownDiagnostic) });
    }

    case 'lsp_get_completions': {
      const { line, character } = protocolPosition(parsedArgs);
      const completions = await client.getCompletions(scriptPath, content, line, character);
      return asToolResponse(narrowedCompletions(completions, typedBefore(content, line, character)));
    }

    case 'lsp_get_hover': {
      const { line, character } = protocolPosition(parsedArgs);
      const hover = await client.getHover(scriptPath, content, line, character);
      return asToolResponse({ hover: shownHover(hover) });
    }

    case 'lsp_get_symbols': {
      const symbols = await client.getDocumentSymbols(scriptPath, content);
      return asToolResponse({ symbols: symbols.map((symbol) => shownSymbol(symbol, linesIn(content))) });
    }

    default:
      return asToolResponse({ error: `Unknown LSP tool: ${toolName}` });
  }
}

function lspFailure(error: unknown, port: number): ToolResponse {
  return asToolResponse({
    error: normalizeLSPError(error, port),
    ...(error instanceof AnotherProjectsServer ? { serves: error.serves } : {}),
    ...(error instanceof ArgumentRefusal ? { refusedArguments: true } : {}),
    ...(error instanceof NoDiagnosticsPublished ? { aboutThisFile: true } : {}),
    ...(error instanceof LSPTimeout && error.method === 'initialize' ? { stillReading: true } : {}),
    ...(error instanceof LanguageServerNotListening ? { stillReading: true } : {}),
  });
}
