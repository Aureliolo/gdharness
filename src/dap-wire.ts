import { createConnection, type Socket } from 'node:net';
import { Refusal } from './errors.js';
import { FrameReader, frame, OversizedStreamError } from './framing.js';
import { numbering, PendingRequests } from './pending-requests.js';
import { isRecord } from './records.js';

export const DEFAULT_DAP_PORT = 6006;

const DAP_REQUEST_TIMEOUT_MS = 10_000;

interface Connection {
  readonly socket: Socket;
  readonly reader: FrameReader;
  readonly requests: PendingRequests<number, DAPBody>;
}

interface DAPMessage {
  seq: number;
  type: 'request' | 'response' | 'event';
  command?: string;
  arguments?: unknown;
  request_seq?: number;
  success?: boolean;
  message?: string;
  body?: Record<string, unknown>;
  event?: string;
}

export type DAPBody = Record<string, unknown>;

export type ReceivedMessage = Omit<DAPMessage, 'seq' | 'arguments'>;

function receivedMessageOf(value: unknown): ReceivedMessage | null {
  if (!isRecord(value)) {
    return null;
  }
  const { type, command, request_seq: requestSeq, success, message, body, event } = value;
  if (type !== 'request' && type !== 'response' && type !== 'event') {
    return null;
  }
  return {
    type,
    ...(typeof command === 'string' ? { command } : {}),
    ...(typeof requestSeq === 'number' ? { request_seq: requestSeq } : {}),
    ...(typeof success === 'boolean' ? { success } : {}),
    ...(typeof message === 'string' ? { message } : {}),
    ...(isRecord(body) ? { body } : {}),
    ...(typeof event === 'string' ? { event } : {}),
  };
}

export function said(body: DAPBody | undefined, field: string): string {
  const value = body?.[field];
  return typeof value === 'string' ? value : '';
}

export abstract class DapWire {
  private socket: Socket | null = null;
  protected connected = false;
  readonly port: number;
  private readonly host: string;
  private readonly nextSeq = numbering();
  private requests = new PendingRequests<number, DAPBody>();
  private dialling: Promise<void> | null = null;
  protected initialized = false;

  constructor(port: number, host: string) {
    this.port = port;
    this.host = host;
  }

  async connect(): Promise<void> {
    if (this.connected) {
      return;
    }

    if (this.dialling === null) {
      const dialling = this.dial().finally(() => {
        if (this.dialling === dialling) {
          this.dialling = null;
        }
      });
      this.dialling = dialling;
    }
    await this.dialling;
  }

  private dial(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const socket = createConnection({ host: this.host, port: this.port });
      this.socket = socket;
      const connection: Connection = {
        socket,
        reader: new FrameReader(),
        requests: new PendingRequests<number, DAPBody>(),
      };

      const connectTimeout = setTimeout(() => {
        socket.destroy();
        this.socket = null;
        reject(
          new Error(
            `Could not connect to Godot DAP server at ${this.host}:${this.port}. ` +
              'Make sure Godot is running with debug/DAP enabled.',
          ),
        );
      }, 3000);

      const handleConnect = (): void => {
        clearTimeout(connectTimeout);
        socket.off('error', handleError);
        this.connected = true;
        this.requests = connection.requests;

        socket.on('data', (chunk: Buffer) => {
          this.receiveChunk(connection, chunk);
        });

        socket.on('error', (error: Error) => {
          if (this.socket === socket) {
            this.forgetConnection();
          }
          connection.requests.drop(new Error(`DAP connection error: ${error.message}`));
        });

        socket.on('close', () => {
          if (this.socket === socket) {
            this.forgetConnection();
          }
          connection.requests.drop(new Error('DAP connection closed'));
        });

        resolve();
      };

      const handleError = (error: Error): void => {
        clearTimeout(connectTimeout);
        this.socket = null;
        reject(
          new Error(`Could not connect to Godot DAP server at ${this.host}:${this.port}: ${error.message}`),
        );
      };

      const handleLetGo = (): void => {
        clearTimeout(connectTimeout);
        reject(new Error('The DAP connection was let go before it opened'));
      };

      socket.once('connect', handleConnect);
      socket.once('error', handleError);
      socket.once('close', handleLetGo);
    });
  }

  private receiveChunk(connection: Connection, chunk: Buffer): void {
    const frames = this.framesOf(connection, chunk);
    if (frames === null) {
      return;
    }
    for (const received of frames) {
      if (received.kind === 'malformed') {
        console.error(
          `[GodotDAP] Discarding a ${received.byteLength} byte message that is not JSON: ${received.reason}`,
        );
        continue;
      }
      const message = receivedMessageOf(received.value);
      if (message === null) {
        console.error('[GodotDAP] Discarding a message that is not a request, a response or an event');
        continue;
      }
      this.handleMessage(connection, message);
    }
  }

  private framesOf(connection: Connection, chunk: Buffer): ReturnType<FrameReader['push']> | null {
    try {
      return connection.reader.push(chunk);
    } catch (error) {
      if (error instanceof OversizedStreamError) {
        this.failOversizedStream(connection, error.message);
        return null;
      }
      throw error;
    }
  }

  /** Godot stops the game on `disconnect` and ignores `terminateDebuggee: false`, so closing the transport is all that is done. */
  async abandon(): Promise<void> {
    const socket = this.socket;
    if (!socket) {
      this.forgetConnection();
      return;
    }

    const opening = !this.connected;
    this.forgetConnection();
    this.dialling = null;
    if (opening) {
      socket.destroy();
      return;
    }
    await new Promise<void>((resolve) => {
      const forced = setTimeout(() => {
        if (!socket.destroyed) {
          socket.destroy();
        }
        resolve();
      }, 500);
      socket.once('close', () => {
        clearTimeout(forced);
        resolve();
      });
      socket.end();
    });
  }

  private forgetConnection(): void {
    this.socket = null;
    this.connected = false;
    this.initialized = false;
    this.forgetSession();
  }

  protected abstract forgetSession(): void;

  protected async ensureConnected(): Promise<void> {
    if (!this.connected) {
      await this.connect();
    }
  }

  protected async sendRequest(
    command: string,
    args?: Record<string, unknown>,
    timeoutMs = DAP_REQUEST_TIMEOUT_MS,
  ): Promise<DAPBody> {
    await this.ensureConnected();

    const { socket, requests } = this;
    if (!socket) {
      throw new Refusal('DAP socket is not available');
    }

    const requestSeq = this.nextSeq();
    const request: DAPMessage = {
      seq: requestSeq,
      type: 'request',
      command,
      arguments: args,
    };

    const payload = frame(request);

    const reply = requests.wait(requestSeq, timeoutMs, () => new Error(`DAP request timed out: ${command}`));
    socket.write(payload, (error?: Error | null) => {
      if (error) {
        requests.fail(requestSeq, new Error(`Failed to send DAP request '${command}': ${error.message}`));
      }
    });
    return await reply;
  }

  private handleMessage(connection: Connection, message: ReceivedMessage): void {
    const { requests } = connection;
    if (message.type === 'response') {
      const requestSeq = message.request_seq;
      if (typeof requestSeq !== 'number') {
        return;
      }

      const settled = message.success
        ? requests.answer(requestSeq, message.body ?? {})
        : requests.fail(
            requestSeq,
            new Error(
              typeof message.message === 'string'
                ? message.message
                : `DAP request failed: ${message.command ?? 'unknown command'}`,
            ),
          );
      if (!settled) {
        console.error(`[GodotDAP] Discarding an answer to request ${requestSeq}, which nothing waits for`);
      }
    } else if (message.type === 'event') {
      this.handleEvent(message, this.socket === connection.socket);
    }
  }

  protected abstract handleEvent(event: ReceivedMessage, held: boolean): void;

  async initialize(): Promise<DAPBody> {
    await this.ensureConnected();

    if (this.initialized) {
      return {};
    }

    const response = await this.sendRequest('initialize', {
      adapterID: 'godot',
      clientID: 'gdharness',
      clientName: 'gdharness',
      locale: 'en',
      linesStartAt1: true,
      columnsStartAt1: true,
      pathFormat: 'path',
      supportsVariableType: true,
      supportsRunInTerminalRequest: false,
      supportsProgressReporting: false,
      supportsInvalidatedEvent: false,
      supportsMemoryReferences: false,
    });

    this.initialized = true;
    return response;
  }

  isConnected(): boolean {
    return this.connected;
  }

  connection(): object | null {
    return this.connected ? this.socket : null;
  }

  private failOversizedStream(connection: Connection, detail: string): void {
    if (this.socket === connection.socket) {
      this.forgetConnection();
    }
    connection.socket.destroy();

    connection.requests.drop(new Error(`Godot DAP ${detail}. The connection was dropped.`));
  }
}
