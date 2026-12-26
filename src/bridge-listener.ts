import http from 'node:http';
import { WebSocket, WebSocketServer } from 'ws';

const CLOSE_GRACE_MS = 1000;
const EDITOR_ANSWER_BYTES = 64 * 1024 * 1024;

type BridgeLog = (level: 'debug' | 'info' | 'warn' | 'error', message: string) => void;

interface ListenerEvents {
  readonly connection: (socket: WebSocket) => void;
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
      if (requestPathname(request.url) !== '/godot') {
        socket.destroy();
        return;
      }
      godotWss.handleUpgrade(request, socket, head, (ws) => {
        godotWss.emit('connection', ws, request);
      });
    });

    godotWss.on('connection', (socket) => {
      heard.connection(socket);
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
