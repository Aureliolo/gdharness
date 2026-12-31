import { Refusal } from './errors.js';

export class LSPTimeout extends Error {
  readonly method: string;
  readonly seconds: number;

  constructor(method: string, timeoutMs: number) {
    super(`LSP request timed out after ${String(timeoutMs / 1000)}s: ${method}`);
    this.method = method;
    this.seconds = timeoutMs / 1000;
  }
}

export class LanguageServerNotListening extends Error {
  constructor(port: number, waitedMs: number) {
    super(
      `The editor on the bridge says its language server is on port ${port}, and nothing accepted a connection there in ${String(waitedMs / 1000)}s. An editor starts it a few seconds after it reaches the bridge, so straight after editor_launch this is the editor still starting, and calling again answers. One that goes on refusing could not take the port. editor_output shows what the editor printed.`,
    );
  }
}

export class ArgumentRefusal extends Refusal {}

export class NoDiagnosticsPublished extends Error {}

export class AnotherProjectsServer extends Refusal {
  readonly serves: string;

  constructor(port: number, serves: string, asked: string) {
    super(
      `The language server on port ${port} belongs to the editor of ${serves}. No editor of ${asked} answers there.`,
    );
    this.serves = serves;
  }
}

export function normalizeLSPError(error: unknown, port: number): string {
  if (error instanceof Error) {
    if (
      error.message.includes('ECONNREFUSED') ||
      error.message.includes('Failed to connect to Godot LSP') ||
      error.message.includes('socket closed')
    ) {
      return `Godot LSP is unavailable on port ${port}. editor_launch opens the project's editor, which runs the language server. Ask the user to enable Language Server in Editor Settings, or to set GDHARNESS_LSP_PORT to the port it serves.`;
    }
    if (error instanceof LSPTimeout && error.method === 'initialize') {
      return `The language server on port ${port} took the connection and did not answer initialize within ${String(error.seconds)}s. Godot reads every script in the project before it answers the first initialize after its editor starts, and goes on reading after this call stops waiting, so call again once the editor has settled.`;
    }
    return error.message;
  }

  return String(error);
}
