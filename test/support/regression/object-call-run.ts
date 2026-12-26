import assert from 'node:assert/strict';
import type { ChildProcess } from '../../../src/spawn.js';
import { get } from '../json.js';
import { parseTextContent, textOf } from '../json-rpc.js';
import type { ServerProcess } from '../server.js';
import { ENGINE_CALL_TIMEOUT_MS } from './played-games.js';

export interface ObjectCallRun {
  readonly server: ServerProcess;
  readonly project: string;
  readonly runtimeDir: string;
  readonly held: { game: ChildProcess | null };
  readonly invoke: (method: string, args: unknown[]) => Promise<{ result: unknown; said: string }>;
  readonly wearing: (index: number) => Promise<unknown>;
  readonly onClass: (nodePath: string, method: string, args: unknown[]) => Promise<string>;
  readonly set: (property: string, value: unknown) => Promise<{ written: boolean; said: string }>;
}

export async function inspectedNameAt(server: ServerProcess, nodePath: string): Promise<string> {
  return (
    textOf(
      await server.request(
        'tools/call',
        { name: 'runtime_inspect', arguments: { op: 'property', nodePath, property: 'name' } },
        ENGINE_CALL_TIMEOUT_MS,
      ),
    ) ?? ''
  );
}

export function anAnswerNotARefusal(said: string): unknown {
  assert.match(said, /^\{/, `an answer rather than a refusal: ${said}`);
  return JSON.parse(said);
}

export async function setOnTheGameMain(
  server: ServerProcess,
  property: string,
  value: unknown,
): Promise<{ written: boolean; said: string }> {
  const response = await server.request(
    'tools/call',
    { name: 'runtime_invoke', arguments: { op: 'set', nodePath: '/root/Main', property, value } },
    ENGINE_CALL_TIMEOUT_MS,
  );
  return { written: parseTextContent(response) !== null, said: textOf(response) ?? '' };
}

export async function invokeOnTheGameMain(
  server: ServerProcess,
  method: string,
  args: unknown[],
): Promise<{ result: unknown; said: string }> {
  const response = await server.request(
    'tools/call',
    { name: 'runtime_invoke', arguments: { op: 'call', nodePath: '/root/Main', method, args } },
    ENGINE_CALL_TIMEOUT_MS,
  );
  const parsed = parseTextContent(response);
  return {
    result: parsed === null ? undefined : get(parsed, 'result'),
    said: textOf(response) ?? '',
  };
}

export async function callOnTheGameAt(
  server: ServerProcess,
  nodePath: string,
  method: string,
  args: unknown[],
): Promise<string> {
  return (
    textOf(
      await server.request(
        'tools/call',
        { name: 'runtime_invoke', arguments: { op: 'call', nodePath, method, args } },
        ENGINE_CALL_TIMEOUT_MS,
      ),
    ) ?? ''
  );
}
