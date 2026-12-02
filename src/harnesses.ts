/**
 * The agent harnesses gdharness can wire itself into, and how each spells a stdio server.
 * A table rather than an integration per harness. Every path and shape was read from the harness's own
 * documentation, since a guessed one fails silently. JSON, TOML and YAML are all written, never printed.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import process from 'node:process';
import type { AnnouncedServer } from './bridge-announce.js';
import {
  parsedYamlHas,
  removeToml,
  removeYaml,
  type TomlEntry,
  tomlHas,
  writeToml,
  writeYaml,
} from './config-formats.js';
import { Refusal } from './errors.js';
import { isGodotProject, isSameDirectory } from './paths.js';
import { isRecord } from './records.js';
import { gitCheckoutOf, gitTopOf } from './repository.js';
import { currentRunner, type Runner, spawnFor } from './runner.js';

export const SERVER_KEY = 'gdharness';

export interface Launch {
  readonly command: string;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
}

/**
 * Pinned, not `latest`: the server and the installed addons must match, and `editor_status` reports a
 * mismatch as `addonIsStale`.
 */
export function launchFor(
  version: string,
  godotPath: string,
  projectPath: string,
  runner: Runner = currentRunner(),
): Launch {
  const spawn = spawnFor(runner, version);
  // The project too, so the server can announce its editor bridge inside it. Without it two open projects
  // race for one port and the second editor gets no bridge.
  return {
    command: spawn.command,
    args: spawn.args,
    env: { GODOT_PATH: godotPath, GDHARNESS_PROJECT: projectPath },
  };
}

/**
 * The shape of one server entry. `plain` is what most took from Claude Desktop, `typed` names the transport
 * (VS Code and Factory), and opencode differs in every key.
 */
export type Shape = 'plain' | 'typed' | 'opencode';

interface PlatformPaths {
  readonly win32: HomePath;
  readonly darwin: HomePath;
  readonly linux: HomePath;
}

/** Relative to the home directory, or to roaming application data where Windows keeps it. */
type HomePath = string | { readonly appData: string };

export interface Harness {
  readonly id: string;
  readonly name: string;
  /** Project wherever the harness has a project file, since gdharness carries that project's Godot path. */
  readonly scope: 'project' | 'home';
  readonly file: string | PlatformPaths;
  readonly container: string;
  readonly shape: Shape;
  /**
   * A home directory showing the harness is installed, for a project-scoped one not yet used here. Read only,
   * and set only where documented, since a wrong marker offers a harness nobody has.
   */
  readonly home?: string;
  /** The harness's own directory, for one whose config sits at the project or home root with no parent to look for. */
  readonly marker?: string;
  /** Where it looks for skills when the shared `.agents/skills` is not all. Absent means the shared one only. */
  readonly skills?: {
    readonly dir: string;
    /** Whether it reads the shared directory as well. False means its own is the only one. */
    readonly shared: boolean;
  };
  readonly toml?: TomlEntry;
  readonly yaml?: {
    readonly path: readonly string[];
    readonly entry: (launch: Launch) => Record<string, unknown>;
  };
  /** What the reader must still do themselves, such as a trust prompt, which would otherwise look done and answer nothing. */
  readonly manual?: string;
  /** What to put in the file by hand, when the file is documented but its shape is not. A guessed key parses and does nothing. */
  readonly snippet?: (launch: Launch) => string;
}

function tomlArray(values: readonly string[]): string {
  return `[${values.map((value) => `"${value}"`).join(', ')}]`;
}

/** Inline, not a `[x.env]` header, so our entry stays one contiguous block that can be replaced without touching others. */
function tomlEnv(launch: Launch): string {
  const pairs = Object.entries(launch.env).map(([name, value]) => `${name} = "${value}"`);
  return `env = { ${pairs.join(', ')} }`;
}

function jsonSnippet(launch: Launch, container: string, shape: Shape): string {
  return JSON.stringify({ [container]: { [SERVER_KEY]: entryFor(shape, launch) } }, null, 2);
}

export const HARNESSES: readonly Harness[] = [
  // Four harnesses read this one file, so writing it once serves all of them.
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
    // It walks from the working directory up to the repository root loading each .mcp.json it
    // passes, and the first launch in a folder asks whether to trust it before any of that.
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
    // Amp hangs its servers off a dotted key at the top level rather than a nested object.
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

  // Project-scoped, but the file is TOML or YAML, so it is printed rather than written.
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
          `command = "${launch.command}"`,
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
          `command = "${launch.command}"`,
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

  // Machine-wide: these harnesses have no project-level config at all, so the only way to wire
  // one up is outside the project. Never written without a flag or an answered prompt.
  {
    id: 'codex',
    name: 'Codex CLI',
    scope: 'home',
    file: join('.codex', 'config.toml'),
    container: 'mcp_servers',
    shape: 'plain',
    manual: 'Codex reads its config at startup, so restart it.',
    toml: {
      header: `[mcp_servers.${SERVER_KEY}]`,
      block: (launch) =>
        [
          `[mcp_servers.${SERVER_KEY}]`,
          `command = "${launch.command}"`,
          `args = ${tomlArray(launch.args)}`,
          tomlEnv(launch),
        ].join('\n'),
    },
  },
  {
    // Cline keeps rules, skills, hooks and agents per project but not servers.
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
          `command = "${launch.command}"`,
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
    // The file is documented, the key it holds servers under is not, so it is printed.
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
  // bub is deliberately absent: neither its config path nor its `bub mcp add` flags are
  // documented well enough to write or to print, and a guess would fail in a file nobody can find.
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

/** The two variables the install decides. Everything else in an entry belongs to somebody else. */
const OURS: ReadonlySet<string> = new Set(['GODOT_PATH', 'GDHARNESS_PROJECT']);

/**
 * The entry's environment: what was there, with the two variables the install owns written over it. Keeping the
 * rest matters most for the port variables, which nobody sets until they have a conflict.
 */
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

/**
 * The server entry in the harness's shape, built onto [param held]. The command and arguments carry the version
 * and are written over. Everything else stays, as in [method merged].
 */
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
  // Naming the transport leaves no guessing, and both harnesses on this shape document it.
  return {
    ...before,
    ...(shape === 'typed' ? { type: 'stdio' } : {}),
    command: launch.command,
    args: [...launch.args],
    env: environmentFor(launch, before['env']),
  };
}

/** The harness's config with gdharness in it. Anything already there stays, other servers and unknown keys included. */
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

/**
 * The harnesses already set up inside this project, the only ones written unasked, since everything they write
 * is in the project directory. Their own directory counts too, since one opened once may have no config yet.
 */
export function detect(projectPath: string): readonly Harness[] {
  return HARNESSES.filter((harness) => harness.scope === 'project' && present(harness, projectPath));
}

/**
 * The machine-wide harnesses on this computer, named and never written to unasked, since wiring them means writing
 * outside the project.
 */
export function detectGlobal(projectPath: string): readonly Harness[] {
  return HARNESSES.filter((harness) => harness.scope === 'home' && present(harness, projectPath));
}

/**
 * Whether the harness is set up where its config would go: the config file, or its own directory, which exists
 * before any server is written. A project-root config's parent is the project itself, which is no evidence.
 */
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

type Reason =
  /** Already configured in this project, so writing it is finishing what is there. */
  | 'configured'
  /** On this machine, but this project has not used it yet. */
  | 'installed'
  /** On this machine, and has nowhere but the machine to be configured. */
  | 'machine-wide';

export interface Candidate {
  readonly harness: Harness;
  readonly reason: Reason;
}

/**
 * Every harness worth offering, and why. Config alone misses the installed harness in a new project, so its home
 * directory is read too.
 */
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

export interface Group {
  readonly path: string;
  readonly harnesses: readonly Harness[];
  /** The one whose container and shape the write uses. The rest of the group agree with it. */
  readonly writer: Harness;
}

/** The harnesses collapsed to one entry per file they share, so `.mcp.json` is written once and reported for all. */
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
  /**
   * `removed` took our entry out, `deleted` took the file too since nothing else was in it, `absent` found nothing,
   * `manual` is a file we cannot edit.
   */
  readonly action: 'removed' | 'deleted' | 'absent' | 'manual';
  /** For `manual`, the command that removes it, when the harness documents one. */
  readonly command?: readonly string[];
}

/**
 * Whether the harness already has a gdharness entry, whatever version it pins: what an upgrade goes by. A file we
 * can only print a snippet for cannot be read back, so it answers false.
 */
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

/**
 * The engine path the project's own configuration already records, or null. A vendored engine kept off PATH is
 * recorded nowhere else. Project-scoped JSON configs only: a machine-wide one may be another project's, and
 * TOML and YAML are never re-read.
 */
export function recordedEnginePath(projectPath: string): string | null {
  for (const harness of HARNESSES) {
    if (harness.scope !== 'project') {
      continue;
    }
    const named = reach(entryEnvironment(harness, projectPath), 'GODOT_PATH');
    // Relative to the project, where the harness starts the server. An absolute one as written, as for GODOT_PATH.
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

/**
 * The main checkout of [param projectPath] when it is in a linked git worktree, or null. A worktree's untracked
 * files are its own, so a vendored engine is not there. Its `.git` file points at an entry whose `commondir` is the main `.git`.
 */
export function mainCheckoutOf(projectPath: string): string | null {
  const found = gitCheckoutOf(projectPath);
  if (found === null || !found.linked || found.separate === true) {
    return null;
  }
  const { top, common } = found;
  // A bare repository has no checkout to read a config from.
  if (basename(common) !== '.git') {
    return null;
  }
  const main = join(dirname(common), relative(top, resolve(projectPath)));
  return isSameDirectory(main, projectPath) || !isGodotProject(main) ? null : main;
}

/**
 * Every linked git worktree of the main checkout [param projectPath] is in, or none. Each worktree's untracked addons
 * are its own, so an upgrade of the main checkout never reaches them. Git lists them under `worktrees`, each with a
 * `gitdir` naming its `.git` file, absolute or relative to that entry.
 */
export function worktreeCheckoutsOf(projectPath: string): string[] {
  const top = gitTopOf(projectPath);
  if (top === null) {
    return [];
  }
  // Only whether `.git` is a folder is asked, so a linked worktree's unreadable `.git` file answers none.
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

/** The environment block of our entry, or undefined when there is none or it cannot be read back. */
function entryEnvironment(harness: Harness, projectPath: string): unknown {
  if (harness.toml || harness.yaml || harness.snippet) {
    return undefined;
  }
  const path = configPath(harness, projectPath);
  if (!existsSync(path)) {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return undefined;
  }
  const entry = reach(reach(parsed, harness.container), SERVER_KEY);
  return reach(entry, harness.shape === 'opencode' ? 'environment' : 'env');
}

/**
 * The project our entry serves, or null. Asked of a machine-wide config before rewriting it, since an entry written
 * for another project would send that project's sessions to a server serving this one.
 */
export function servedProject(harness: Harness, projectPath: string): string | null {
  const named = reach(entryEnvironment(harness, projectPath), 'GDHARNESS_PROJECT');
  return typeof named === 'string' && named !== '' ? named : null;
}

function reach(held: unknown, key: string): unknown {
  return isRecord(held) ? held[key] : undefined;
}

/** Takes gdharness out of one harness's config. Only our key is touched, and a file left empty is removed. */
export function disconnect(harness: Harness, projectPath: string): Removed {
  const path = configPath(harness, projectPath);
  if (!existsSync(path)) {
    return { harness, path, action: 'absent' };
  }
  // A file we could not write we cannot read our way out of either, so the most this can say is
  // that the file is there and that our entry has to come out of it by hand.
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
    // A config we cannot parse is one we never wrote to either, so there is nothing of ours in it.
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
  /** `written` and `replaced` touched the file. The other two leave it to the reader. */
  readonly action: 'written' | 'replaced' | 'command' | 'snippet';
  /** For `command`, what to run. For `snippet`, what to put in the file. */
  readonly command?: readonly string[];
  readonly snippet?: string;
  /**
   * What launched gdharness before this write, when the write moved it. An install overwrites a command set by hand,
   * so the success message would hide a session running a different server than chosen.
   */
  readonly wasLaunchedBy?: string;
}

interface Repinned {
  readonly moved: readonly string[];
  readonly written: number;
  /** How many harnesses were handed back a command or a snippet, because this cannot write them. */
  readonly byHand: number;
}

/**
 * The note after an upgrade, said off [param repinned].moved, the launch lines this install replaced, not off the
 * previous addon version: a hand-set command makes that version say nothing about the spawned server. An empty
 * `moved` is three states (already this line, only commands printed, no config here), so it says less than it could.
 */
export function harnessNote(
  repinned: Repinned,
  now: string,
  running: { readonly server: AnnouncedServer; readonly isThisVersion: boolean } | null = null,
): string {
  // Carried into the first two answers rather than branching again: a project can hold a config this
  // writes and a harness it cannot, and the config's own answer is still the true one.
  const alsoByHand =
    repinned.byHand === 0
      ? ''
      : `\n     ${repinned.byHand === 1 ? 'One harness above was' : `${repinned.byHand} harnesses above were`} handed a command to run instead. Run it too.`;
  // Read from the server's own announcement when a live one exists: the config's previous line is what would spawn
  // next, not what ran.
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
    '     config for a reconnect to read. Run  gdharness setup  to write one, or point your\n' +
    `     harness at  ${now}  yourself, then restart it.`
  );
}

function launchedBy(entry: unknown): string | undefined {
  if (!isRecord(entry)) {
    return undefined;
  }
  // opencode carries the whole line in `command`. Everything else splits it across two keys.
  const whole = entry['command'];
  const args: unknown[] = Array.isArray(entry['args']) ? (entry['args'] as unknown[]) : [];
  const parts: unknown[] = Array.isArray(whole) ? (whole as unknown[]) : [whole, ...args];
  const said = parts.filter((part): part is string => typeof part === 'string');
  return said.length === 0 ? undefined : said.join(' ');
}

/** gdharness put into one harness's config. A malformed config is left alone, since the file belongs to the harness. */
export function connect(harness: Harness, projectPath: string, launch: Launch): Written {
  const path = configPath(harness, projectPath);
  if (harness.snippet !== undefined) {
    return { harness, path, action: 'snippet', snippet: harness.snippet(launch) };
  }

  const held = existsSync(path) ? readFileSync(path, 'utf8') : '';

  if (harness.toml !== undefined) {
    const already = tomlHas(held, harness.toml);
    return put(harness, path, writeToml(held, harness.toml, launch), already);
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

/** One entry taken out of a non-JSON file. Emptied means the file held only our entry. */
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
