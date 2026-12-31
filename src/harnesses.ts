import { join } from 'node:path';
import { type TomlEntry, tomlString } from './config-formats.js';
import { entryFor, type Launch, SERVER_KEY, type Shape } from './harness-entry.js';

interface PlatformPaths {
  readonly win32: HomePath;
  readonly darwin: HomePath;
  readonly linux: HomePath;
}

export type HomePath = string | { readonly appData: string };

export interface CallTimeout {
  readonly key: string;
  readonly value: number;
}

// The longest a gdharness call runs. A harness gets it under the key its own documentation names.
const CALL_SECONDS = 600;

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
  readonly callTimeout?: CallTimeout;
  readonly snippet?: (launch: Launch) => string;
}

function tomlArray(values: readonly string[]): string {
  return `[${values.map(tomlString).join(', ')}]`;
}

function tomlEnv(launch: Launch): string {
  const pairs = Object.entries(launch.env).map(([name, value]) => `${name} = ${tomlString(value)}`);
  return `env = { ${pairs.join(', ')} }`;
}

export function newEntry(callTimeout: CallTimeout | undefined): Record<string, number> {
  return callTimeout === undefined ? {} : { [callTimeout.key]: callTimeout.value };
}

export function jsonSnippet(launch: Launch, container: string, shape: Shape, fresh?: object): string {
  return JSON.stringify({ [container]: { [SERVER_KEY]: entryFor(shape, launch, fresh) } }, null, 2);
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
    id: 'qwen',
    name: 'Qwen Code',
    scope: 'project',
    file: join('.qwen', 'settings.json'),
    container: 'mcpServers',
    shape: 'plain',
    home: '.qwen',
    skills: { dir: join('.qwen', 'skills'), shared: true },
    manual: 'Qwen Code connects no server in a folder you have not trusted.',
  },
  {
    id: 'antigravity',
    name: 'Antigravity',
    scope: 'project',
    file: join('.agents', 'mcp_config.json'),
    container: 'mcpServers',
    shape: 'plain',
    home: join('.gemini', 'config'),
    skills: { dir: join('.agents', 'skills'), shared: true },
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
    callTimeout: { key: 'timeout', value: CALL_SECONDS * 1000 },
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
    callTimeout: { key: 'tool_timeout_sec', value: CALL_SECONDS },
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
    callTimeout: { key: 'tool_timeout_sec', value: CALL_SECONDS },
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
    callTimeout: { key: 'timeout', value: CALL_SECONDS },
    yaml: {
      path: ['extensions', SERVER_KEY],
      entry: (launch) => ({
        name: SERVER_KEY,
        type: 'stdio',
        enabled: true,
        cmd: launch.command,
        args: [...launch.args],
        envs: { ...launch.env },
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
    callTimeout: { key: 'timeout', value: CALL_SECONDS },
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
    id: 'lmstudio',
    name: 'LM Studio',
    scope: 'home',
    file: join('.lmstudio', 'mcp.json'),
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
    snippet: (launch) =>
      jsonSnippet(launch, 'mcpServers', 'plain', newEntry({ key: 'toolTimeout', value: CALL_SECONDS })),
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

export function harnessById(id: string): Harness | undefined {
  return HARNESSES.find((harness) => harness.id === id);
}
