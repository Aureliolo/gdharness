
import { createServer } from 'node:net';
import { Refusal } from './errors.js';

export function portFromEnvOrNull(variable: string): number | null {
  const raw = process.env[variable]?.trim();
  if (!raw) {
    return null;
  }

  const parsed = portIn(raw);
  if (parsed === null) {
    throw new Refusal(`${variable} is "${raw}", not a port between 1 and 65535.`);
  }
  return parsed;
}

export function portIn(raw: string): number | null {
  const parsed = Number.parseInt(raw, 10);
  return Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535 && String(parsed) === raw ? parsed : null;
}

export function portFromEnv(variable: string, fallback: number): number {
  return portFromEnvOrNull(variable) ?? fallback;
}

export async function freePort(preferred: number): Promise<number> {
  const asked = await bindable(preferred);
  if (asked !== null) {
    return asked;
  }
  const spare = await bindable(0);
  if (spare === null) {
    throw new Refusal(`No port could be bound on ${LOOPBACK}.`);
  }
  return spare;
}

const LOOPBACK = '127.0.0.1';

function bindable(port: number): Promise<number | null> {
  return new Promise((resolve) => {
    const probe = createServer();
    probe.once('error', () => {
      resolve(null);
    });
    probe.once('listening', () => {
      const bound = probe.address();
      const taken = typeof bound === 'object' && bound !== null ? bound.port : port;
      probe.close(() => {
        resolve(taken);
      });
    });
    probe.listen(port, LOOPBACK);
  });
}
