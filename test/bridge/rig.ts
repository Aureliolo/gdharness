import { accessSync, constants } from 'node:fs';
import { delimiter, join } from 'node:path';
import process from 'node:process';
import type { JsonRpcMessage } from '../support/json-rpc.js';
import type { ServerProcess } from '../support/server.js';

export const BRIDGE_HOST = process.env['GDHARNESS_BRIDGE_HOST'] ?? '127.0.0.1';

export const GODOT_PATH = resolveGodotPath(process.env['GODOT_PATH']);

export const HAS_USABLE_GODOT = Boolean(GODOT_PATH && isExecutableFile(GODOT_PATH));

function isExecutableFile(filePath: string): boolean {
  try {
    accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function findExecutableInPath(names: string[]): string {
  const pathEntries = (process.env['PATH'] ?? '').split(delimiter).filter(Boolean);
  for (const name of names) {
    for (const pathEntry of pathEntries) {
      const candidate = join(pathEntry, name);
      if (isExecutableFile(candidate)) return candidate;
    }
  }
  return '';
}

function resolveGodotPath(explicitPath: string | undefined): string {
  if (explicitPath) {
    if (isExecutableFile(explicitPath)) return explicitPath;
    if (!explicitPath.includes('/') && !explicitPath.includes('\\')) {
      return findExecutableInPath([explicitPath]) || explicitPath;
    }
    return explicitPath;
  }
  return findExecutableInPath(['godot', 'godot4', 'Godot']);
}

export interface BridgeRig {
  server: ServerProcess;
  call: (name: string, args: unknown) => Promise<JsonRpcMessage>;
  payload: (name: string, args: unknown) => Promise<unknown>;
  projectPath: string;
  bridgePort: number;
  runtimeDir: string;
}
