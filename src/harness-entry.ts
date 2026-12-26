import { isRecord } from './records.js';
import { currentRunner, type Runner, spawnFor } from './runner.js';

export const SERVER_KEY = 'gdharness';

export interface Launch {
  readonly command: string;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
}

export function launchFor(
  version: string,
  godotPath: string,
  projectPath: string,
  runner: Runner = currentRunner(),
): Launch {
  const spawn = spawnFor(runner, version);
  return {
    command: spawn.command,
    args: spawn.args,
    env: { GODOT_PATH: godotPath, GDHARNESS_PROJECT: projectPath },
  };
}

export type Shape = 'plain' | 'typed' | 'opencode';

const OURS: ReadonlySet<string> = new Set(['GODOT_PATH', 'GDHARNESS_PROJECT']);

function environmentFor(launch: Launch, held: unknown): Record<string, string> {
  const kept: Record<string, string> = {};
  if (isRecord(held)) {
    for (const [name, value] of Object.entries(held)) {
      if (typeof value === 'string' && !OURS.has(name)) {
        kept[name] = value;
      }
    }
  }
  return { ...kept, ...launch.env };
}

export function entryFor(shape: Shape, launch: Launch, held?: unknown): Record<string, unknown> {
  const before: Record<string, unknown> = isRecord(held) ? { ...held } : {};
  if (shape === 'opencode') {
    return {
      ...before,
      type: 'local',
      command: [launch.command, ...launch.args],
      environment: environmentFor(launch, before['environment']),
      enabled: true,
    };
  }
  return {
    ...before,
    ...(shape === 'typed' ? { type: 'stdio' } : {}),
    command: launch.command,
    args: [...launch.args],
    env: environmentFor(launch, before['env']),
  };
}
