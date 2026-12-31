import type { RawData } from 'ws';
import type { ClientCall } from './call-signal.js';
import { isRecord } from './records.js';

export const SECOND_CONNECTION_CLOSE_CODE = 4000;

export const OTHER_PROJECT_CLOSE_CODE = 4001;

export const ONE_SHOT_CLOSE_CODE = 4002;

export const KEYLESS_CLOSE_CODE = 4003;

export const EDITOR_REQUEST_BYTES = 4 * 1024 * 1024;

const REPLY_FIELDS: readonly (readonly [field: string, type: 'string' | 'boolean', optional: boolean])[] = [
  ['id', 'string', false],
  ['success', 'boolean', false],
  ['error', 'string', true],
  ['busy', 'boolean', true],
  ['busyWith', 'string', true],
  ['progress', 'string', true],
  ['closing', 'boolean', true],
];

export function replyFaults(message: Readonly<Record<string, unknown>>): string[] {
  return REPLY_FIELDS.flatMap(([field, type, optional]) => {
    const value = message[field];
    if (typeof value === type || (optional && value === undefined)) {
      return [];
    }
    return [`${field} is ${value === undefined ? 'missing' : JSON.stringify(value)}, not a ${type}`];
  });
}

const MOST_CLOSE_REASON_BYTES = 123;

export function closeReason(text: string, keep: 'start' | 'end'): string {
  if (Buffer.byteLength(text) <= MOST_CLOSE_REASON_BYTES) {
    return text;
  }
  const characters = Array.from(text);
  const marker = '...';
  while (Buffer.byteLength(characters.join('')) + marker.length > MOST_CLOSE_REASON_BYTES) {
    if (keep === 'end') {
      characters.shift();
    } else {
      characters.pop();
    }
  }
  return keep === 'end' ? `${marker}${characters.join('')}` : `${characters.join('')}${marker}`;
}

export function greetedPid(data: RawData): number | undefined {
  try {
    const parsed: unknown = JSON.parse(Buffer.isBuffer(data) ? data.toString('utf8') : '');
    if (!isRecord(parsed)) {
      return undefined;
    }
    const said = parsed;
    return said['type'] === 'godot_ready' &&
      said['opened_by_a_server'] !== true &&
      typeof said['editor_pid'] === 'number'
      ? said['editor_pid']
      : undefined;
  } catch {
    return undefined;
  }
}

export interface ToolInvokeMessage {
  type: 'tool_invoke';
  id: string;
  tool: string;
  args: Record<string, unknown>;
  asked?: ClientCall | undefined;
}

export interface ToolResultMessage {
  type: 'tool_result';
  id: string;
  success: boolean;
  result?: unknown;
  error?: string;
  busy?: boolean;
  busyWith?: string;
  progress?: string;
  closing?: boolean;
}

export interface PingMessage {
  type: 'ping';
}

interface ActivityMessage {
  type: 'activity';
}

interface PongMessage {
  type: 'pong';
}

export interface GodotReadyMessage {
  type: 'godot_ready';
  project_path: string;
  addon_version: string;
  addon_digest: string;
  editor_pid: number;
  lsp_port: number;
  dap_port: number;
  debug_port: number;
  syncs_breakpoints: boolean;
  hidden: boolean;
  opened_by_a_server: boolean;
  started_by_an_editor: boolean;
}

const GREETING_FIELDS: Readonly<Record<string, 'string' | 'number' | 'boolean'>> = {
  project_path: 'string',
  addon_version: 'string',
  addon_digest: 'string',
  editor_pid: 'number',
  lsp_port: 'number',
  dap_port: 'number',
  debug_port: 'number',
  syncs_breakpoints: 'boolean',
  hidden: 'boolean',
  opened_by_a_server: 'boolean',
  started_by_an_editor: 'boolean',
};

export function greetingFaults(message: object): string[] {
  const sent = new Map<string, unknown>(Object.entries(message));
  return Object.entries(GREETING_FIELDS)
    .filter(([field, type]) => typeof sent.get(field) !== type)
    .map(([field]) => field);
}

export interface UnkeyedGreeting {
  readonly addonVersion: string;
  readonly addonDigest: string;
  readonly editorPid: number | undefined;
  readonly openedByAServer: boolean | undefined;
  readonly hidden: boolean | undefined;
}

// An editor that sent no key can be any program, so only values of a strict shape are taken from it.
export function unkeyedGreeting(message: object, faulty: boolean): UnkeyedGreeting {
  const sent = new Map<string, unknown>(Object.entries(message));
  const shaped = (field: string, shape: RegExp): string => {
    const value = sent.get(field);
    return typeof value === 'string' && shape.test(value) ? value : '';
  };
  const flag = (field: string): boolean | undefined => {
    const value = sent.get(field);
    return !faulty && typeof value === 'boolean' ? value : undefined;
  };
  const pid = sent.get('editor_pid');
  return {
    addonVersion: shaped('addon_version', /^\d{1,6}\.\d{1,6}\.\d{1,6}$/),
    addonDigest: faulty ? '' : shaped('addon_digest', /^[0-9a-f]{64}$/),
    editorPid: typeof pid === 'number' && Number.isSafeInteger(pid) && pid > 0 ? pid : undefined,
    openedByAServer: flag('opened_by_a_server'),
    hidden: flag('hidden'),
  };
}

export type IncomingMessage = ToolResultMessage | PongMessage | GodotReadyMessage;
interface ServerReadyMessage {
  type: 'server_ready';
  version: string;
  proof?: string | undefined;
}

export type OutgoingMessage = ToolInvokeMessage | PingMessage | ActivityMessage | ServerReadyMessage;

export function isIncomingMessage(message: unknown): message is IncomingMessage {
  if (!isRecord(message)) {
    return false;
  }

  const type = message['type'];
  if (type !== 'tool_result' && type !== 'pong' && type !== 'godot_ready') {
    return false;
  }

  if (type === 'pong') {
    return true;
  }

  if (type === 'godot_ready') {
    return typeof message['project_path'] === 'string';
  }

  return replyFaults(message).length === 0;
}

export function servedPort(said: number): number | undefined {
  return Number.isInteger(said) && said > 0 && said <= 65535 ? said : undefined;
}

export function withoutTrailingSeparator(path: string): string {
  if (path.length <= 1 || !/[\\/]$/.test(path) || /^[A-Za-z]:[\\/]$/.test(path)) {
    return path;
  }
  return path.slice(0, -1);
}
