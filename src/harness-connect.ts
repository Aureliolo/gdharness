import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  parsedYaml,
  parsedYamlHas,
  removeToml,
  removeYaml,
  tomlBlock,
  tomlHas,
  tomlStringAt,
  writeToml,
  writeYaml,
} from './config-formats.js';
import { Refusal } from './errors.js';
import { configPath } from './harness-detection.js';
import { entryFor, type Launch, SERVER_KEY } from './harness-entry.js';
import { reach } from './harness-recorded.js';
import { type Harness, jsonSnippet, newEntry } from './harnesses.js';
import { isSameDirectory } from './paths.js';
import { isRecord } from './records.js';

function merged(existing: unknown, harness: Harness, launch: Launch): Record<string, unknown> {
  const root: Record<string, unknown> = isRecord(existing) ? { ...existing } : {};
  const held = root[harness.container];
  const servers: Record<string, unknown> = isRecord(held) ? { ...held } : {};
  servers[SERVER_KEY] = entryFor(
    harness.shape,
    launch,
    servers[SERVER_KEY] ?? newEntry(harness.callTimeout),
  );
  root[harness.container] = servers;
  return root;
}

export interface Removed {
  readonly harness: Harness;
  readonly path: string;
  readonly action: 'removed' | 'deleted' | 'absent' | 'manual';
  readonly command?: readonly string[];
}

export function registered(harness: Harness, projectPath: string): boolean {
  const path = configPath(harness, projectPath);
  if (harness.snippet !== undefined || !existsSync(path)) {
    return false;
  }
  const text = readFileSync(path, 'utf8');
  if (harness.toml !== undefined) {
    return text.includes(harness.toml.identity ?? harness.toml.header);
  }
  if (harness.yaml !== undefined) {
    return parsedYamlHas(text, harness.yaml.path);
  }
  let existing: unknown;
  try {
    existing = JSON.parse(text);
  } catch {
    return false;
  }
  if (!isRecord(existing)) {
    return false;
  }
  const held = existing[harness.container];
  return isRecord(held) && SERVER_KEY in held;
}

export function disconnect(harness: Harness, projectPath: string): Removed {
  const path = configPath(harness, projectPath);
  if (!existsSync(path)) {
    return { harness, path, action: 'absent' };
  }
  if (harness.snippet !== undefined) {
    return { harness, path, action: 'manual' };
  }

  const text = readFileSync(path, 'utf8');
  if (harness.toml !== undefined) {
    return taken(harness, path, text, removeToml(text, harness.toml));
  }
  if (harness.yaml !== undefined) {
    return taken(harness, path, text, removeYaml(text, harness.yaml.path));
  }

  let existing: unknown;
  try {
    existing = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return { harness, path, action: 'absent' };
  }
  if (!isRecord(existing)) {
    return { harness, path, action: 'absent' };
  }

  const root = { ...existing };
  const held = root[harness.container];
  if (typeof held !== 'object' || held === null || Array.isArray(held) || !(SERVER_KEY in held)) {
    return { harness, path, action: 'absent' };
  }

  const servers: Record<string, unknown> = { ...(held as Record<string, unknown>) };
  delete servers[SERVER_KEY];
  if (Object.keys(servers).length === 0) {
    delete root[harness.container];
  } else {
    root[harness.container] = servers;
  }

  if (Object.keys(root).length === 0) {
    rmSync(path, { force: true });
    return { harness, path, action: 'deleted' };
  }
  writeFileSync(path, `${JSON.stringify(root, null, 2)}\n`, 'utf8');
  return { harness, path, action: 'removed' };
}

export interface Written {
  readonly harness: Harness;
  readonly path: string;
  readonly action: 'written' | 'replaced' | 'command' | 'snippet';
  readonly command?: readonly string[];
  readonly snippet?: string;
  readonly wasLaunchedBy?: string;
  readonly tookFrom?: FormerEntry;
}

export interface FormerEntry {
  readonly path: string;
  readonly served: string | null;
}

export function formerEntry(harness: Harness, projectPath: string): FormerEntry | null {
  if (harness.formerHomeFile === undefined || harness.toml === undefined) {
    return null;
  }
  const path = join(homedir(), harness.formerHomeFile);
  if (!existsSync(path) || isSameDirectory(dirname(path), dirname(configPath(harness, projectPath)))) {
    return null;
  }
  const block = tomlBlock(readFileSync(path, 'utf8'), harness.toml);
  return block === null ? null : { path, served: tomlStringAt(block, 'GDHARNESS_PROJECT') };
}

export function dropFormerEntry(harness: Harness, former: FormerEntry): void {
  if (harness.toml !== undefined) {
    const text = readFileSync(former.path, 'utf8');
    taken(harness, former.path, text, removeToml(text, harness.toml));
  }
}

function launchedBy(entry: unknown): string | undefined {
  if (!isRecord(entry)) {
    return undefined;
  }
  const whole = entry['command'];
  const args: unknown[] = Array.isArray(entry['args']) ? (entry['args'] as unknown[]) : [];
  const parts: unknown[] = Array.isArray(whole) ? (whole as unknown[]) : [whole, ...args];
  const said = parts.filter((part): part is string => typeof part === 'string');
  return said.length === 0 ? undefined : said.join(' ');
}

export function entryBlock(harness: Harness, launch: Launch): string {
  if (harness.snippet !== undefined) {
    return harness.snippet(launch);
  }
  if (harness.toml !== undefined) {
    return writeToml('', harness.toml, launch, harness.callTimeout).trim();
  }
  if (harness.yaml !== undefined) {
    const entry = { ...harness.yaml.entry(launch), ...newEntry(harness.callTimeout) };
    return writeYaml('', harness.yaml.path, entry).trim();
  }
  return jsonSnippet(launch, harness.container, harness.shape, newEntry(harness.callTimeout));
}

export function connect(harness: Harness, projectPath: string, launch: Launch): Written {
  const path = configPath(harness, projectPath);
  if (harness.snippet !== undefined) {
    return { harness, path, action: 'snippet', snippet: harness.snippet(launch) };
  }

  const held = existsSync(path) ? readFileSync(path, 'utf8') : '';

  if (harness.toml !== undefined) {
    const already = tomlHas(held, harness.toml);
    const former = formerEntry(harness, projectPath);
    const next = writeToml(held, harness.toml, launch, harness.callTimeout);
    const written = put(harness, path, next, already);
    if (former === null) {
      return written;
    }
    dropFormerEntry(harness, former);
    return { ...written, tookFrom: former };
  }
  if (harness.yaml !== undefined) {
    const already = parsedYamlHas(held, harness.yaml.path);
    const entry = {
      ...harness.yaml.entry(launch),
      ...(already ? heldTimeout(held, harness) : newEntry(harness.callTimeout)),
    };
    return put(harness, path, writeYaml(held, harness.yaml.path, entry), already);
  }

  let existing: unknown = {};
  if (held.trim() !== '') {
    try {
      existing = JSON.parse(held);
    } catch (error) {
      throw new Refusal(
        `${path} is not valid JSON, so gdharness was not added to it. Add this to it yourself, beside what it holds:\n${entryBlock(harness, launch)}`,
        { cause: error },
      );
    }
  }
  const container = reach(existing, harness.container);
  const already = typeof container === 'object' && container !== null && SERVER_KEY in container;

  const written = put(
    harness,
    path,
    `${JSON.stringify(merged(existing, harness, launch), null, 2)}\n`,
    already,
  );
  const was = launchedBy(reach(container, SERVER_KEY));
  const now = launchedBy(entryFor(harness.shape, launch));
  return was === undefined || was === now ? written : { ...written, wasLaunchedBy: was };
}

function heldTimeout(text: string, harness: Harness): Record<string, unknown> {
  const key = harness.callTimeout?.key;
  let held: unknown = parsedYaml(text);
  for (const step of harness.yaml?.path ?? []) {
    held = isRecord(held) ? held[step] : undefined;
  }
  return key !== undefined && isRecord(held) && key in held ? { [key]: held[key] } : {};
}

function put(harness: Harness, path: string, contents: string, already: boolean): Written {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, contents, 'utf8');
  return { harness, path, action: already ? 'replaced' : 'written' };
}

function taken(harness: Harness, path: string, held: string, stripped: string): Removed {
  if (stripped === held) {
    return { harness, path, action: 'absent' };
  }
  if (stripped.trim() === '' || stripped.trim() === '{}') {
    rmSync(path, { force: true });
    return { harness, path, action: 'deleted' };
  }
  writeFileSync(path, stripped, 'utf8');
  return { harness, path, action: 'removed' };
}
