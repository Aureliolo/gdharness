/**
 * Whether the editor's language server and debug adapter are listening, asked of the ports rather
 * than taken from what the editor says it serves. Godot binds each once at start and reports a
 * failure only to the editor's own log panel, never stdout, so a restarted editor could name a port
 * nothing served.
 */

import { connect } from 'node:net';

const ANSWER_WITHIN_MS = 2000;

/**
 * Whether something accepts a connection on [param port], or null when it neither accepted nor
 * refused within two seconds. On loopback the kernel accepts for a listener before the program
 * does, so a listener answers at once however loaded the machine is.
 */
export function acceptsConnections(port: number): Promise<boolean | null> {
  return new Promise((resolve) => {
    const socket = connect({ host: '127.0.0.1', port });
    const settle = (answer: boolean | null): void => {
      socket.destroy();
      resolve(answer);
    };
    socket.setTimeout(ANSWER_WITHIN_MS, () => {
      settle(null);
    });
    socket.once('connect', () => {
      settle(true);
    });
    socket.once('error', () => {
      settle(false);
    });
  });
}

interface ServedPort {
  readonly port: number;
  readonly listening: boolean | null;
}

const STARTING_MS = 20_000;

/**
 * What a caller is told when the editor names a port nothing accepts connections on, or undefined
 * when both listen or neither could be asked. The language server comes up a few seconds after
 * [param greetedAgoMs], so a young editor's closed port may still be starting.
 */
export function notListeningNote(
  servers: { readonly lsp: ServedPort; readonly dap: ServedPort },
  greetedAgoMs: number | null,
): string | undefined {
  const down = [
    ...(servers.lsp.listening === false ? [{ name: 'language server', port: servers.lsp.port }] : []),
    ...(servers.dap.listening === false ? [{ name: 'debug adapter', port: servers.dap.port }] : []),
  ];
  if (down.length === 0) {
    return undefined;
  }
  const named = down.map((one) => `its ${one.name} on port ${one.port}`).join(' and ');
  const needs = down
    .map((one) =>
      one.name === 'debug adapter'
        ? 'played runs and the debug tools need the debug adapter'
        : 'diagnostics, symbols and renames need the language server',
    )
    .join(', and ');
  const starting =
    greetedAgoMs !== null && greetedAgoMs < STARTING_MS
      ? ` The editor greeted ${Math.round(greetedAgoMs / 1000)}s ago, so ${down.length === 1 ? 'it' : 'they'} may still be starting: ask again in a few seconds.`
      : '';
  // The adapter can be started again inside the editor. The language server starts once, on the
  // editor's first frame after it is ready, and only a restart runs that again.
  const cures = [
    ...(servers.dap.listening === false
      ? ['editor_launch rebind binds the debug adapter again in place']
      : []),
    ...(servers.lsp.listening === false ? ['editor_launch restart binds the language server again'] : []),
  ].join(', and ');
  return `The editor names ${named}, and nothing accepts connections there. Godot binds each once, as the editor starts, and reports a failure only in the editor's own log panel. ${needs.charAt(0).toUpperCase()}${needs.slice(1)}. ${cures}.${starting}`;
}
