import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import process from 'node:process';
import type { AnnouncedServer } from './bridge-announce.js';
import {
  parsedYaml,
  parsedYamlHas,
  removeToml,
  removeYaml,
  type TomlEntry,
  tomlBlock,
  tomlHas,
  tomlString,
  tomlStringAt,
  writeToml,
  writeYaml,
} from './config-formats.js';
import { Refusal } from './errors.js';
import { isGodotProject, isSameDirectory } from './paths.js';
import { isRecord } from './records.js';
import { gitCheckoutOf, gitTopOf } from './repository.js';
import { currentRunner, type Runner, spawnFor } from './runner.js';
import { ownLine } from './server-version.js';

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

interface PlatformPaths {
  readonly win32: HomePath;
  readonly darwin: HomePath;
  readonly linux: HomePath;
}

type HomePath = string | { readonly appData: string };

export interface Harness {
  readonly id: string;
  readonly name: string;
  readonly scope: 'project' | 'home';
  readonly file: string | PlatformPaths;
  readonly container: string;
  readonly shape: Shape;
  readonly formerHomeFile?: string;
  readonly home?: string;
  readonly marker?: string;
  readonly skills?: {
    readonly dir: string;
    readonly shared: boolean;
  };
  readonly toml?: TomlEntry;
  readonly yaml?: {
    readonly path: readonly string[];
    readonly entry: (launch: Launch) => Record<string, unknown>;
  };
  readonly manual?: string;
  readonly snippet?: (launch: Launch) => string;
}

function tomlArray(values: readonly string[]): string {
  return `[${values.map(tomlString).join(', ')}]`;
}

function tomlEnv(launch: Launch): string {
  const pairs = Object.entries(launch.env).map(([name, value]) => `${name} = ${tomlString(value)}`);
  return `env = { ${pairs.join(', ')} }`;
}

function jsonSnippet(launch: Launch, container: string, shape: Shape): string {
  return JSON.stringify({ [container]: { [SERVER_KEY]: entryFor(shape, launch) } }, null, 2);
}

export const HARNESSES: readonly Harness[] = [
  {
    id: 'claude-code',
    name: 'Claude Code',
    scope: 'project',
    file: '.mcp.json',
    container: 'mcpServers',
    shape: 'plain',
    home: '.claude',
    marker: '.claude',
    skills: { dir: join('.claude', 'skills'), shared: false },
    manual: 'Approve the server when Claude Code first asks, or it stays off.',
  },
  {
    id: 'copilot-cli',
    name: 'Copilot CLI',
    scope: 'project',
    file: '.mcp.json',
    container: 'mcpServers',
    shape: 'plain',
    home: '.copilot',
    skills: { dir: join('.github', 'skills'), shared: true },
    manual: 'Trust the folder when Copilot CLI first asks, or it reads no config here.',
  },
  {
    id: 'qoder',
    name: 'Qoder',
    scope: 'project',
    file: '.mcp.json',
    container: 'mcpServers',
    shape: 'plain',
    home: '.qoder',
    marker: '.qoder',
  },
  {
    id: 'command-code',
    name: 'Command Code',
    scope: 'project',
    file: '.mcp.json',
    container: 'mcpServers',
    shape: 'plain',
    home: '.commandcode',
  },
  {
    id: 'cursor',
    name: 'Cursor',
    scope: 'project',
    file: join('.cursor', 'mcp.json'),
    container: 'mcpServers',
    shape: 'plain',
    home: '.cursor',
    skills: { dir: join('.cursor', 'skills'), shared: true },
    manual: 'Cursor asks before each tool call by default, and the server can be toggled off.',
  },
  {
    id: 'vscode',
    name: 'VS Code',
    scope: 'project',
    file: join('.vscode', 'mcp.json'),
    container: 'servers',
    shape: 'typed',
    home: '.vscode',
    skills: { dir: join('.github', 'skills'), shared: true },
    manual: 'VS Code asks you to trust a server the first time it starts one.',
  },
  {
    id: 'opencode',
    name: 'opencode',
    scope: 'project',
    file: 'opencode.json',
    container: 'mcp',
    shape: 'opencode',
    home: join('.config', 'opencode'),
    marker: '.opencode',
    skills: { dir: join('.opencode', 'skills'), shared: true },
  },
  {
    id: 'junie',
    name: 'Junie',
    scope: 'project',
    file: join('.junie', 'mcp', 'mcp.json'),
    container: 'mcpServers',
    shape: 'plain',
    home: '.junie',
    skills: { dir: join('.junie', 'skills'), shared: true },
  },
  {
    id: 'kiro',
    name: 'Kiro',
    scope: 'project',
    file: join('.kiro', 'settings', 'mcp.json'),
    container: 'mcpServers',
    shape: 'plain',
    home: '.kiro',
    skills: { dir: join('.kiro', 'skills'), shared: false },
  },
  {
    id: 'gemini',
    name: 'Gemini CLI',
    scope: 'project',
    file: join('.gemini', 'settings.json'),
    container: 'mcpServers',
    shape: 'plain',
    home: '.gemini',
    skills: { dir: join('.gemini', 'skills'), shared: true },
    manual: 'Trust the folder when Gemini CLI first asks, or it starts no server here.',
  },
  {
    id: 'roo',
    name: 'Roo Code',
    scope: 'project',
    file: join('.roo', 'mcp.json'),
    container: 'mcpServers',
    shape: 'plain',
  },
  {
    id: 'kilo',
    name: 'Kilo Code',
    scope: 'project',
    file: join('.kilocode', 'mcp.json'),
    container: 'mcpServers',
    shape: 'plain',
  },
  {
    id: 'amazon-q',
    name: 'Amazon Q Developer CLI',
    scope: 'project',
    file: join('.amazonq', 'mcp.json'),
    container: 'mcpServers',
    shape: 'plain',
    home: join('.aws', 'amazonq'),
  },
  {
    id: 'zed',
    name: 'Zed',
    scope: 'project',
    file: join('.zed', 'settings.json'),
    container: 'context_servers',
    shape: 'plain',
  },
  {
    id: 'amp',
    name: 'Amp',
    scope: 'project',
    file: join('.amp', 'settings.json'),
    container: 'amp.mcpServers',
    shape: 'plain',
    home: join('.config', 'amp'),
  },
  {
    id: 'warp',
    name: 'Warp',
    scope: 'project',
    file: join('.warp', '.mcp.json'),
    container: 'mcpServers',
    shape: 'plain',
    home: '.warp',
    manual: 'Warp starts a project server only once you toggle it on, on its MCP servers page.',
  },
  {
    id: 'trae',
    name: 'Trae',
    scope: 'project',
    file: join('.trae', 'mcp.json'),
    container: 'mcpServers',
    shape: 'plain',
    home: '.trae',
  },
  {
    id: 'factory',
    name: 'Factory Droid',
    scope: 'project',
    file: join('.factory', 'mcp.json'),
    container: 'mcpServers',
    shape: 'typed',
    home: '.factory',
  },
  {
    id: 'tabnine',
    name: 'Tabnine',
    scope: 'project',
    file: join('.tabnine', 'mcp_servers.json'),
    container: 'mcpServers',
    shape: 'plain',
    home: '.tabnine',
  },
  {
    id: 'firebender',
    name: 'Firebender',
    scope: 'project',
    file: 'firebender.json',
    container: 'mcpServers',
    shape: 'plain',
  },
  {
    id: 'pi',
    name: 'pi',
    scope: 'project',
    file: join('.pi', 'mcp.json'),
    container: 'mcpServers',
    shape: 'plain',
    home: '.pi',
  },

  {
    id: 'mistral-vibe',
    name: 'Mistral Vibe',
    scope: 'project',
    file: join('.vibe', 'config.toml'),
    container: 'mcp_servers',
    shape: 'plain',
    toml: {
      header: '[[mcp_servers]]',
      identity: `name = "${SERVER_KEY}"`,
      block: (launch) =>
        [
          '[[mcp_servers]]',
          `name = "${SERVER_KEY}"`,
          'transport = "stdio"',
          `command = ${tomlString(launch.command)}`,
          `args = ${tomlArray(launch.args)}`,
          tomlEnv(launch),
        ].join('\n'),
    },
  },
  {
    id: 'vtcode',
    name: 'VT Code',
    scope: 'project',
    file: 'vtcode.toml',
    container: 'mcp.providers',
    shape: 'plain',
    marker: '.vtcode',
    toml: {
      header: '[[mcp.providers]]',
      identity: `name = "${SERVER_KEY}"`,
      enable: { header: '[mcp]', line: 'enabled = true' },
      block: (launch) =>
        [
          '[[mcp.providers]]',
          `name = "${SERVER_KEY}"`,
          'enabled = true',
          `command = ${tomlString(launch.command)}`,
          `args = ${tomlArray(launch.args)}`,
          tomlEnv(launch),
        ].join('\n'),
    },
  },
  {
    id: 'fast-agent',
    name: 'fast-agent',
    scope: 'project',
    file: 'fastagent.config.yaml',
    container: 'mcp',
    shape: 'plain',
    yaml: {
      path: ['mcp', 'servers', SERVER_KEY],
      entry: (launch) => ({ command: launch.command, args: [...launch.args], env: { ...launch.env } }),
    },
  },

  {
    id: 'codex',
    name: 'Codex CLI',
    scope: 'project',
    file: join('.codex', 'config.toml'),
    container: 'mcp_servers',
    shape: 'plain',
    home: '.codex',
    formerHomeFile: join('.codex', 'config.toml'),
    manual: 'Codex reads this file once you trust the project, so accept that when it asks, then restart it.',
    toml: {
      header: `[mcp_servers.${SERVER_KEY}]`,
      block: (launch) =>
        [
          `[mcp_servers.${SERVER_KEY}]`,
          `command = ${tomlString(launch.command)}`,
          `args = ${tomlArray(launch.args)}`,
          tomlEnv(launch),
        ].join('\n'),
    },
  },
  {
    id: 'cline',
    name: 'Cline',
    scope: 'home',
    file: join('.cline', 'data', 'settings', 'cline_mcp_settings.json'),
    container: 'mcpServers',
    shape: 'plain',
    marker: '.cline',
    skills: { dir: join('.cline', 'skills'), shared: false },
  },
  {
    id: 'goose',
    name: 'Goose',
    scope: 'home',
    file: {
      win32: { appData: join('Block', 'goose', 'config', 'config.yaml') },
      darwin: join('.config', 'goose', 'config.yaml'),
      linux: join('.config', 'goose', 'config.yaml'),
    },
    container: 'extensions',
    shape: 'plain',
    yaml: {
      path: ['extensions', SERVER_KEY],
      entry: (launch) => ({
        name: SERVER_KEY,
        type: 'stdio',
        enabled: true,
        cmd: launch.command,
        args: [...launch.args],
        envs: { ...launch.env },
        timeout: 300,
      }),
    },
  },
  {
    id: 'windsurf',
    name: 'Windsurf',
    scope: 'home',
    file: join('.codeium', 'windsurf', 'mcp_config.json'),
    container: 'mcpServers',
    shape: 'plain',
    skills: { dir: join('.windsurf', 'skills'), shared: true },
  },
  {
    id: 'hermes',
    name: 'Hermes',
    scope: 'home',
    file: join('.hermes', 'config.yaml'),
    container: 'mcp_servers',
    shape: 'plain',
    skills: { dir: join('.hermes', 'skills'), shared: true },
    yaml: {
      path: ['mcp_servers', SERVER_KEY],
      entry: (launch) => ({
        command: launch.command,
        args: [...launch.args],
        env: { ...launch.env },
        enabled: true,
      }),
    },
  },
  {
    id: 'openclaw',
    name: 'OpenClaw',
    scope: 'home',
    file: join('.openclaw', 'openclaw.json'),
    container: 'mcpServers',
    shape: 'plain',
  },
  {
    id: 'claude-desktop',
    name: 'Claude Desktop',
    scope: 'home',
    file: {
      win32: { appData: join('Claude', 'claude_desktop_config.json') },
      darwin: join('Library', 'Application Support', 'Claude', 'claude_desktop_config.json'),
      linux: join('.config', 'Claude', 'claude_desktop_config.json'),
    },
    container: 'mcpServers',
    shape: 'plain',
  },
  {
    id: 'zeroclaw',
    name: 'ZeroClaw',
    scope: 'home',
    file: join('.zeroclaw', 'config.toml'),
    container: 'mcp.servers',
    shape: 'plain',
    toml: {
      header: '[[mcp.servers]]',
      identity: `name = "${SERVER_KEY}"`,
      enable: { header: '[mcp]', line: 'enabled = true' },
      block: (launch) =>
        [
          '[[mcp.servers]]',
          `name = "${SERVER_KEY}"`,
          `command = ${tomlString(launch.command)}`,
          `args = ${tomlArray(launch.args)}`,
          tomlEnv(launch),
        ].join('\n'),
    },
  },
  {
    id: 'deepcode',
    name: 'Deep Code',
    scope: 'home',
    file: join('.deepcode', 'settings.json'),
    container: 'mcpServers',
    shape: 'plain',
  },
  {
    id: 'nanobot',
    name: 'nanobot',
    scope: 'home',
    file: join('.nanobot', 'config.json'),
    container: 'mcpServers',
    shape: 'plain',
    snippet: (launch) => jsonSnippet(launch, 'mcpServers', 'plain'),
  },
  {
    id: 'autohand',
    name: 'Autohand',
    scope: 'home',
    file: join('.autohand', 'config.json'),
    container: 'mcpServers',
    shape: 'plain',
    snippet: (launch) => jsonSnippet(launch, 'mcpServers', 'plain'),
  },
];

function appDataRoot(): string {
  return process.env['APPDATA'] ?? join(homedir(), 'AppData', 'Roaming');
}

function homePath(path: HomePath): string {
  return typeof path === 'string' ? join(homedir(), path) : join(appDataRoot(), path.appData);
}

function fileFor(harness: Harness, platform: NodeJS.Platform = process.platform): string | HomePath {
  if (typeof harness.file === 'string') {
    return harness.file;
  }
  return platform === 'win32'
    ? harness.file.win32
    : platform === 'darwin'
      ? harness.file.darwin
      : harness.file.linux;
}

export function configPath(harness: Harness, projectPath: string): string {
  const file = fileFor(harness);
  if (harness.scope !== 'project') {
    return homePath(file);
  }
  if (typeof file !== 'string') {
    throw new Error(`${harness.name} keeps its config in the project, so its file is a path in the project`);
  }
  return join(projectPath, file);
}

export function displayPath(harness: Harness, platform: NodeJS.Platform = process.platform): string {
  const file = fileFor(harness, platform);
  if (typeof file !== 'string') {
    return `%APPDATA%/${file.appData.replaceAll('\\', '/')}`;
  }
  return `${harness.scope === 'home' ? '~/' : ''}${file.replaceAll('\\', '/')}`;
}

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

function merged(existing: unknown, harness: Harness, launch: Launch): Record<string, unknown> {
  const root: Record<string, unknown> = isRecord(existing) ? { ...existing } : {};
  const held = root[harness.container];
  const servers: Record<string, unknown> = isRecord(held) ? { ...held } : {};
  servers[SERVER_KEY] = entryFor(harness.shape, launch, servers[SERVER_KEY]);
  root[harness.container] = servers;
  return root;
}

export function harnessById(id: string): Harness | undefined {
  return HARNESSES.find((harness) => harness.id === id);
}

export function detect(projectPath: string): readonly Harness[] {
  return HARNESSES.filter((harness) => harness.scope === 'project' && present(harness, projectPath));
}

export function detectGlobal(projectPath: string): readonly Harness[] {
  return HARNESSES.filter((harness) => harness.scope === 'home' && present(harness, projectPath));
}

function present(harness: Harness, projectPath: string): boolean {
  const path = configPath(harness, projectPath);
  if (existsSync(path)) {
    return true;
  }
  const root = harness.scope === 'project' ? projectPath : homedir();
  const own = dirname(path);
  if (own !== root && existsSync(own)) {
    return true;
  }
  return harness.marker !== undefined && existsSync(join(root, harness.marker));
}

type Reason = 'configured' | 'installed' | 'machine-wide';

export interface Candidate {
  readonly harness: Harness;
  readonly reason: Reason;
}

export function candidates(projectPath: string): readonly Candidate[] {
  const found: Candidate[] = [];
  for (const harness of HARNESSES) {
    if (harness.scope === 'home') {
      if (present(harness, projectPath)) {
        found.push({ harness, reason: 'machine-wide' });
      }
      continue;
    }
    if (present(harness, projectPath)) {
      found.push({ harness, reason: 'configured' });
    } else if (harness.home !== undefined && existsSync(join(homedir(), harness.home))) {
      found.push({ harness, reason: 'installed' });
    }
  }
  return found;
}

export function unconnectedNote(
  projectPath: string,
  version: string,
  runner: Runner = currentRunner(),
): string {
  const gdharness = `${runner === 'bunx' ? 'bunx --bun' : 'npx -y'} gdharness@${version}`;
  const where = projectPath === process.cwd() ? '' : ` "${projectPath}"`;
  const found = candidates(projectPath);
  if (found.length === 0) {
    return (
      'No agent is connected yet, and no harness was found on this machine.\n' +
      `  List the flags:  ${gdharness} harnesses\n` +
      `  Connect one:     ${gdharness} setup${where} --<harness>`
    );
  }
  return [
    'No agent is connected yet. To connect one, run:',
    ...found.map(({ harness }) => `  ${harness.name}: ${gdharness} setup${where} --${harness.id}`),
  ].join('\n');
}

export interface Group {
  readonly path: string;
  readonly harnesses: readonly Harness[];
  readonly writer: Harness;
}

export function groupByFile(harnesses: readonly Harness[], projectPath: string): readonly Group[] {
  const groups = new Map<string, { path: string; harnesses: Harness[]; writer: Harness }>();
  for (const harness of harnesses) {
    const path = configPath(harness, projectPath);
    const key = `${path}\u0000${harness.container}\u0000${harness.shape}`;
    const held = groups.get(key);
    if (held === undefined) {
      groups.set(key, { path, harnesses: [harness], writer: harness });
    } else {
      held.harnesses.push(harness);
    }
  }
  return [...groups.values()];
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

export function mainCheckoutOf(projectPath: string): string | null {
  const found = gitCheckoutOf(projectPath);
  if (found === null || !found.linked || found.separate === true) {
    return null;
  }
  const { top, common } = found;
  if (basename(common) !== '.git') {
    return null;
  }
  const main = join(dirname(common), relative(top, resolve(projectPath)));
  return isSameDirectory(main, projectPath) || !isGodotProject(main) ? null : main;
}

export function worktreeCheckoutsOf(projectPath: string): string[] {
  const top = gitTopOf(projectPath);
  if (top === null) {
    return [];
  }
  const listed = join(top, '.git', 'worktrees');
  if (!statSync(join(top, '.git')).isDirectory() || !existsSync(listed)) {
    return [];
  }
  const below = relative(top, resolve(projectPath));
  return readdirSync(listed).flatMap((name) => {
    const pointer = join(listed, name, 'gitdir');
    if (!existsSync(pointer)) {
      return [];
    }
    const checkout = dirname(resolve(listed, name, readFileSync(pointer, 'utf8').trim()));
    const project = join(checkout, below);
    return isGodotProject(project) ? [project] : [];
  });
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

function reach(held: unknown, key: string): unknown {
  return isRecord(held) ? held[key] : undefined;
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

interface Repinned {
  readonly moved: readonly string[];
  readonly written: number;
  readonly byHand: number;
}

export function harnessNote(
  repinned: Repinned,
  now: string,
  running: { readonly server: AnnouncedServer; readonly isThisVersion: boolean } | null = null,
): string {
  const alsoByHand =
    repinned.byHand === 0
      ? ''
      : `\n     ${repinned.byHand === 1 ? 'One harness above was' : `${repinned.byHand} harnesses above were`} handed a command to run instead. Run it too.`;
  const serving =
    running === null
      ? '     No gdharness server is announcing itself for this project, so which one your harness\n' +
        '     is running cannot be read from here.\n'
      : `     The server serving this project is gdharness ${running.server.version} (pid ${running.server.pid})${running.isThisVersion ? ', which is already this version.' : '.'}\n`;
  if (
    running?.isThisVersion === true &&
    repinned.byHand === 0 &&
    (repinned.moved.length > 0 || repinned.written > 0)
  ) {
    return `  2. Nothing for the harness: the server serving this project is gdharness ${running.server.version}\n     (pid ${running.server.pid}), which is already this version.`;
  }
  if (repinned.moved.length > 0) {
    return (
      `  2. Your harness config held ${repinned.moved.join(', ')} before this upgrade.\n` +
      `     It names ${now} now.\n` +
      serving +
      `     Reconnect the MCP server, or restart the harness.${alsoByHand}`
    );
  }
  if (repinned.written > 0) {
    return (
      '  2. Your harness config already named this version.\n' +
      serving +
      `     Reconnect the MCP server, or restart the harness.${alsoByHand}`
    );
  }
  if (repinned.byHand > 0) {
    return (
      '  2. None of the harness configs found here can be written for you, so nothing was\n' +
      `     re-pinned and a reconnect on its own would come back on the same server.\n` +
      '     Run what is printed above, then reconnect the MCP server or restart the harness.'
    );
  }
  return (
    '  2. No harness config here names gdharness, so nothing was re-pinned and there is no\n' +
    '     config for a reconnect to read. Run the command below to write one, or point your\n' +
    `     harness at  ${now}  yourself, then restart it.\n     ${ownLine('setup')}`
  );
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

export function connect(harness: Harness, projectPath: string, launch: Launch): Written {
  const path = configPath(harness, projectPath);
  if (harness.snippet !== undefined) {
    return { harness, path, action: 'snippet', snippet: harness.snippet(launch) };
  }

  const held = existsSync(path) ? readFileSync(path, 'utf8') : '';

  if (harness.toml !== undefined) {
    const already = tomlHas(held, harness.toml);
    const former = formerEntry(harness, projectPath);
    const written = put(harness, path, writeToml(held, harness.toml, launch), already);
    if (former === null) {
      return written;
    }
    dropFormerEntry(harness, former);
    return { ...written, tookFrom: former };
  }
  if (harness.yaml !== undefined) {
    const already = parsedYamlHas(held, harness.yaml.path);
    return put(harness, path, writeYaml(held, harness.yaml.path, harness.yaml.entry(launch)), already);
  }

  let existing: unknown = {};
  if (held.trim() !== '') {
    try {
      existing = JSON.parse(held);
    } catch (error) {
      throw new Refusal(`${path} is not valid JSON, so gdharness was not added to it.`, { cause: error });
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
