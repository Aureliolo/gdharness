import { realpathSync } from 'node:fs';
import { createConnection } from 'node:net';
import { dirname, resolve } from 'node:path';
import type { Duplex } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Refusal } from './errors.js';
import { FrameReader, frame, OversizedStreamError } from './framing.js';
import { waitFromEnv } from './launch.js';
import { locationsIn } from './lsp-answers.js';
import {
  AnotherProjectsServer,
  LanguageServerNotListening,
  LSPTimeout,
  NoDiagnosticsPublished,
  normalizeLSPError,
} from './lsp-errors.js';
import { isSameDirectory } from './paths.js';
import { numbering, PendingRequests } from './pending-requests.js';
import { portFromEnv } from './ports.js';
import { asRecord, isRecord } from './records.js';
import { Turns } from './turns.js';

export const DEFAULT_LSP_PORT = 6005;

interface Connection {
  readonly socket: Duplex;
  readonly requests: PendingRequests<number, unknown>;
  readonly diagnostics: PendingRequests<string, unknown[]>;
}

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

const LANGUAGE_SERVER_START_MS = 30_000;
const LANGUAGE_SERVER_RETRY_MS = 250;
const LANGUAGE_SERVER_CONNECT_MS = 3_000;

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
  readonly extension: string = '.gd';
  protected readonly languageId: string = 'gdscript';
  private socket: Duplex | null = null;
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

  protected dial(): Duplex {
    return createConnection({ port: this.port, host: this.host });
  }

  explain(error: unknown): string {
    return normalizeLSPError(error, this.port);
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

      const socket = this.dial();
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

  protected async sendRequest(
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

    const { id, method, params } = message;
    if (typeof method === 'string') {
      const reply = this.heard(method, params);
      if (id !== undefined && reply !== undefined) {
        connection.socket.write(frame({ jsonrpc: '2.0', id, ...reply }));
      }
    }

    if (message['method'] === 'gdscript_client/changeWorkspace') {
      const path = asRecord(message['params'])['path'];
      this.servedWorkspace = typeof path === 'string' ? path : null;
    }

    if (message['method'] === 'textDocument/publishDiagnostics') {
      this.settleDiagnosticsWaiter(connection, message['params']);
    }
  }

  protected heard(_method: string, _params: unknown): { result: unknown } | undefined {
    return undefined;
  }

  protected capabilities(): Record<string, unknown> {
    return {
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
    };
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

  protected syncDocument(filePath: string, content: string): string {
    const uri = this.toFileUri(filePath);
    const currentVersion = this.documentVersions.get(uri) ?? 0;
    const nextVersion = currentVersion + 1;
    this.documentVersions.set(uri, nextVersion);

    if (currentVersion === 0) {
      this.sendNotification('textDocument/didOpen', {
        textDocument: {
          uri,
          languageId: this.languageId,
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

  protected closeDocument(uri: string): void {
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
        capabilities: this.capabilities(),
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

  protected async withDocument<T>(filePath: string, work: () => Promise<T>): Promise<T> {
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
