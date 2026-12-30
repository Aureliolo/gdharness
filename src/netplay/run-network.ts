import { type OperationParams, readNumber, readParams, readString } from '../tool-args.js';
import { type Link, openRelay, type Traffic } from './relay.js';

export const RELAY_PORT = '{relayPort}';

interface NetworkReport {
  readonly relayPort: number;
  readonly hostPort: number;
  readonly protocol: Link['protocol'];
  readonly delayMs: number;
  readonly loss: number;
  readonly listening: boolean;
  readonly toHost: Traffic;
  readonly toClient: Traffic;
  readonly refusedByHost: number | undefined;
}

export interface RunNetwork {
  readonly port: number;
  readonly report: () => NetworkReport;
  readonly close: () => void;
  readonly closeWith: (going: () => boolean) => void;
}

const WATCHED_EVERY_MS = 500;

export function linkAsked(args: OperationParams): Link | undefined {
  const asked = readParams(args, 'network');
  const hostPort = asked === undefined ? undefined : readNumber(asked, 'hostPort');
  if (asked === undefined || hostPort === undefined) {
    return undefined;
  }
  return {
    hostPort,
    protocol: readString(asked, 'protocol') === 'tcp' ? 'tcp' : 'udp',
    delayMs: readNumber(asked, 'delayMs') ?? 0,
    loss: readNumber(asked, 'loss') ?? 0,
  };
}

export function namesTheRelay(args: readonly string[], env: Readonly<Record<string, string>> = {}): boolean {
  return [...args, ...Object.values(env)].some((value) => value.includes(RELAY_PORT));
}

export function withRelayPort(value: string, port: number): string {
  return value.replaceAll(RELAY_PORT, String(port));
}

export async function openRunNetwork(link: Link): Promise<RunNetwork> {
  const relay = await openRelay(link);
  let listening = true;
  let watch: NodeJS.Timeout | undefined;
  const close = (): void => {
    listening = false;
    clearInterval(watch);
    relay.close();
  };
  return {
    port: relay.port,
    report: () => ({
      relayPort: relay.port,
      ...link,
      listening,
      toHost: { ...relay.toHost },
      toClient: { ...relay.toClient },
      refusedByHost: link.protocol === 'tcp' ? relay.refusedByHost() : undefined,
    }),
    close,
    closeWith: (going) => {
      watch = setInterval(() => {
        if (!going()) {
          close();
        }
      }, WATCHED_EVERY_MS).unref();
    },
  };
}
