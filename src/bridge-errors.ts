export class BridgeTimeout extends Error {
  readonly toolName: string;
  readonly waitedMs: number;

  constructor(toolName: string, waitedMs: number) {
    super(`Tool ${toolName} timed out after ${waitedMs}ms`);
    this.toolName = toolName;
    this.waitedMs = waitedMs;
  }
}

export class AddonOfAnotherRelease extends Error {}

export class EditorClosing extends Error {}

export class EditorDisconnected extends Error {}
