import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { parsedYaml, tomlBlock, tomlStringAt } from './config-formats.js';
import { configPath } from './harness-detection.js';
import { SERVER_KEY } from './harness-entry.js';
import { HARNESSES, type Harness } from './harnesses.js';
import { isRecord } from './records.js';

export function recordedEnginePath(projectPath: string): string | null {
  for (const harness of HARNESSES) {
    if (harness.scope !== 'project') {
      continue;
    }
    const named = reach(entryEnvironment(harness, projectPath), 'GODOT_PATH');
    const path =
      typeof named !== 'string' || named === ''
        ? null
        : isAbsolute(named)
          ? named
          : resolve(projectPath, named);
    if (path !== null && existsSync(path)) {
      return path;
    }
  }
  return null;
}

function entryEnvironment(harness: Harness, projectPath: string): unknown {
  const path = configPath(harness, projectPath);
  if (harness.snippet || !existsSync(path)) {
    return undefined;
  }
  const text = readFileSync(path, 'utf8');
  if (harness.toml) {
    const block = tomlBlock(text, harness.toml);
    return block === null
      ? undefined
      : {
          GODOT_PATH: tomlStringAt(block, 'GODOT_PATH'),
          GDHARNESS_PROJECT: tomlStringAt(block, 'GDHARNESS_PROJECT'),
        };
  }
  if (harness.yaml) {
    const entry = harness.yaml.path.reduce(reach, parsedYaml(text));
    return reach(entry, 'env') ?? reach(entry, 'envs');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  const entry = reach(reach(parsed, harness.container), SERVER_KEY);
  return reach(entry, harness.shape === 'opencode' ? 'environment' : 'env');
}

export function servedProject(harness: Harness, projectPath: string): string | null {
  const named = reach(entryEnvironment(harness, projectPath), 'GDHARNESS_PROJECT');
  return typeof named === 'string' && named !== '' ? named : null;
}

export function reach(held: unknown, key: string): unknown {
  return isRecord(held) ? held[key] : undefined;
}
