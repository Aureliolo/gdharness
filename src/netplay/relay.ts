import { createSocket, type Socket as Datagram } from 'node:dgram';
import { once } from 'node:events';
import { connect, createServer, type Server, type Socket } from 'node:net';
import { performance } from 'node:perf_hooks';

type Protocol = 'udp' | 'tcp';

export interface Link {
  readonly hostPort: number;
  readonly protocol: Protocol;
  readonly delayMs: number;
  readonly loss: number;
}

export interface Traffic {
  passed: number;
  held: number;
  dropped: number;
  resent?: number;
}

export interface Relay {
  readonly port: number;
  readonly toHost: Traffic;
  readonly toClient: Traffic;
  readonly refusedByHost: () => number;
  readonly close: () => void;
}

const HERE = '127.0.0.1';

// A stream cannot lose bytes, so a lost packet costs what TCP's resend does: its shortest timeout.
const RESEND_MS = 200;

interface Way {
  readonly traffic: Traffic;
  readonly send: (deliver: () => void) => void;
  readonly stop: () => void;
}

// One timer for one queue, so that nothing overtakes what was sent before it.
function way(link: Link, traffic: Traffic, after: (deliver: () => void) => void): Way {
  const queue: { due: number; deliver: () => void }[] = [];
  let timer: NodeJS.Timeout | undefined;
  const wake = (): void => {
    const next = queue[0];
    if (timer !== undefined || next === undefined) {
      return;
    }
    timer = setTimeout(
      () => {
        timer = undefined;
        while (queue[0] !== undefined && queue[0].due <= performance.now() + 1) {
          after(queue.shift()?.deliver ?? (() => undefined));
        }
        wake();
      },
      Math.max(next.due - performance.now(), 0),
    ).unref();
  };
  return {
    traffic,
    send: (deliver) => {
      const lost = Math.random() < link.loss;
      if (lost && link.protocol === 'udp') {
        traffic.dropped += 1;
        return;
      }
      let extra = 0;
      if (lost) {
        traffic.resent = (traffic.resent ?? 0) + 1;
        extra = RESEND_MS + 2 * link.delayMs;
      }
      traffic.held += 1;
      queue.push({ due: performance.now() + link.delayMs + extra, deliver });
      wake();
    },
    stop: () => {
      clearTimeout(timer);
      queue.length = 0;
    },
  };
}

function ways(link: Link): { toHost: Way; toClient: Way } {
  const one = (): Way => {
    const traffic: Traffic = { passed: 0, held: 0, dropped: 0 };
    return way(link, traffic, (deliver) => {
      traffic.held -= 1;
      traffic.passed += 1;
      deliver();
    });
  };
  return { toHost: one(), toClient: one() };
}

async function udpRelay(link: Link): Promise<Relay> {
  const { toHost, toClient } = ways(link);
  const front = createSocket('udp4');
  const sessions = new Map<string, Datagram>();
  let open = true;
  const quiet = (): void => undefined;
  // One socket to the host for each client address, so that the host tells its peers apart.
  const sessionOf = (address: string, port: number): Datagram => {
    const key = `${address}:${port}`;
    const known = sessions.get(key);
    if (known !== undefined) {
      return known;
    }
    const back = createSocket('udp4');
    back.on('error', quiet);
    back.on('message', (datagram) => {
      toClient.send(() => {
        front.send(datagram, port, address, quiet);
      });
    });
    back.bind(0, HERE);
    back.unref();
    sessions.set(key, back);
    return back;
  };
  front.on('message', (datagram, from) => {
    const back = sessionOf(from.address, from.port);
    toHost.send(() => {
      back.send(datagram, link.hostPort, HERE, quiet);
    });
  });
  front.bind(0, HERE);
  await once(front, 'listening');
  front.on('error', quiet);
  front.unref();
  return {
    port: front.address().port,
    toHost: toHost.traffic,
    toClient: toClient.traffic,
    refusedByHost: () => 0,
    close: () => {
      if (!open) {
        return;
      }
      open = false;
      toHost.stop();
      toClient.stop();
      front.close();
      for (const back of sessions.values()) {
        back.close();
      }
    },
  };
}

async function tcpRelay(link: Link): Promise<Relay> {
  const { toHost, toClient } = ways(link);
  const sockets = new Set<Socket>();
  let refused = 0;
  const pipe = (from: Socket, to: Socket, along: Way): void => {
    from.on('data', (chunk) => {
      along.send(() => {
        to.write(chunk);
      });
    });
    from.on('end', () => {
      along.send(() => {
        to.end();
      });
    });
  };
  const server: Server = createServer((client) => {
    const host = connect(link.hostPort, HERE);
    let reached = false;
    host.once('connect', () => {
      reached = true;
    });
    for (const [socket, other] of [
      [client, host],
      [host, client],
    ] as const) {
      sockets.add(socket);
      socket.unref();
      socket.on('error', () => {
        if (socket === host && !reached) {
          refused += 1;
        }
        other.destroy();
      });
      socket.on('close', () => sockets.delete(socket));
    }
    pipe(client, host, toHost);
    pipe(host, client, toClient);
  });
  server.listen(0, HERE);
  await once(server, 'listening');
  server.unref();
  const address = server.address();
  return {
    port: typeof address === 'object' && address !== null ? address.port : 0,
    toHost: toHost.traffic,
    toClient: toClient.traffic,
    refusedByHost: () => refused,
    close: () => {
      if (!server.listening) {
        return;
      }
      toHost.stop();
      toClient.stop();
      server.close();
      for (const socket of sockets) {
        socket.destroy();
      }
    },
  };
}

export async function openRelay(link: Link): Promise<Relay> {
  return link.protocol === 'tcp' ? await tcpRelay(link) : await udpRelay(link);
}
