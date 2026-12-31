import { timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import { WebSocket, WebSocketServer } from 'ws';
import {
  BRIDGE_KEY,
  BRIDGE_KEY_HEADER,
  BRIDGE_NONCE_HEADER,
  BRIDGE_PROOF_HEADER,
  bridgeProof,
} from './bridge-announce.js';

const CLOSE_GRACE_MS = 1000;
const EDITOR_ANSWER_BYTES = 64 * 1024 * 1024;
const NONCES_KEPT = 4096;
const acceptedNonces = new Set<string>();

type BridgeLog = (level: 'debug' | 'info' | 'warn' | 'error', message: string) => void;

interface ListenerEvents {
  readonly connection: (socket: WebSocket, keyed: boolean, proof: string | null) => void;
  readonly listening: (server: http.Server, sockets: WebSocketServer, port: number) => void;
  readonly log: BridgeLog;
}

function requestPathname(url: string | undefined): string {
  try {
    return new URL(url ?? '/', 'http://localhost').pathname;
  } catch {
    return '/';
  }
}

function listed(request: http.IncomingMessage, header: string): string[] {
  const sent = request.headers[header];
  return typeof sent === 'string' ? sent.split(', ') : [];
}

// The answering proof is null unless the editor proved this server's key, for the port it reached,
// with a nonce no earlier handshake was accepted with.
function serverProofFor(request: http.IncomingMessage): string | null {
  const nonce = request.headers[BRIDGE_NONCE_HEADER];
  const port = request.socket.localPort;
  if (typeof nonce !== 'string' || !/^[0-9a-f]{64}$/.test(nonce) || port === undefined) {
    return null;
  }
  const wanted = Buffer.from(bridgeProof('editor', nonce, port));
  const proven = listed(request, BRIDGE_PROOF_HEADER).some((proof) => {
    const sent = Buffer.from(proof);
    return sent.length === wanted.length && timingSafeEqual(sent, wanted);
  });
  if (!proven || acceptedNonces.has(nonce)) {
    return null;
  }
  acceptedNonces.add(nonce);
  if (acceptedNonces.size > NONCES_KEPT) {
    const [oldest] = acceptedNonces;
    acceptedNonces.delete(oldest ?? nonce);
  }
  return bridgeProof('server', nonce, port);
}

export function closeWithin(socket: WebSocket): void {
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

export function closeServer(server: { close(callback: () => void): unknown }): Promise<void> {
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

export function listenOn(host: string, port: number, heard: ListenerEvents): Promise<void> {
  return new Promise((resolve, reject) => {
    const server = http.createServer((_req, res) => {
      res.writeHead(404);
      res.end();
    });
    const godotWss = new WebSocketServer({ noServer: true, maxPayload: EDITOR_ANSWER_BYTES });
    let settled = false;

    server.on('upgrade', (request, socket, head) => {
      // A browser names the page's origin on every upgrade and Godot sends none.
      if (requestPathname(request.url) !== '/godot' || request.headers.origin !== undefined) {
        socket.destroy();
        return;
      }
      godotWss.handleUpgrade(request, socket, head, (ws) => {
        godotWss.emit('connection', ws, request);
      });
    });

    godotWss.on('connection', (socket, request: http.IncomingMessage) => {
      // A client can send the key itself. Either header lists several, since one can be a dead server's.
      const proof = serverProofFor(request);
      heard.connection(
        socket,
        proof !== null || listed(request, BRIDGE_KEY_HEADER).includes(BRIDGE_KEY),
        proof,
      );
    });

    server.once('listening', () => {
      settled = true;
      const bound = server.address();
      heard.listening(server, godotWss, typeof bound === 'object' && bound !== null ? bound.port : port);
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

      heard.log('error', `HTTP server error: ${error.message}`);
    });

    godotWss.on('error', (error) => {
      heard.log('error', `Godot WebSocket server error: ${error.message}`);
    });

    server.listen(port, host);
  });
}
