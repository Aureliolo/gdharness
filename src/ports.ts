/**
 * Ports that can be moved, read from the environment or taken from the machine. Each belongs to
 * something outside this process, and Godot lets a user move the language server and debug adapter
 * ports, so a server tied to the default stops working when somebody does.
 */

import { createServer } from 'node:net';
import { Refusal } from './errors.js';

/**
 * The port in this variable, or null when nothing set it. A default and a choice are different
 * facts. A value that is not a port throws rather than falling back, since quietly using the
 * default would leave the server talking to the wrong place.
 */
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

/**
 * A port nothing is listening on, the one asked for when free. Editor settings are shared by every
 * editor, so a second editor would bind neither and its tools would be answered by the first about
 * another project. The default is kept when free, for hand-configured clients. Asked by binding.
 */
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
