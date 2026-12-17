import assert from 'node:assert/strict';
import type { JsonRpcMessage } from '../json-rpc.js';
import { textOf } from '../json-rpc.js';
import { ServerProcess } from '../server.js';

export type ToolCall = (name: string, args: unknown, timeoutMs?: number) => Promise<string>;

export type RawRequest = (method: string, params: unknown, timeoutMs?: number) => Promise<JsonRpcMessage>;

export async function withStdioServer(
  body: (call: ToolCall, request: RawRequest) => Promise<void>,
  env: Record<string, string> = {},
): Promise<void> {
  const server = new ServerProcess({ env });

  const request: RawRequest = async (method, params, timeoutMs) =>
    await server.request(method, params, timeoutMs);

  const call: ToolCall = async (name, args, timeoutMs) => {
    const response = await request('tools/call', { name, arguments: args }, timeoutMs);
    const said = textOf(response);
    assert.ok(said !== null, `${name} answered with no text content: ${JSON.stringify(response)}`);
    return said;
  };

  try {
    await server.initialize('regression-test');
    await body(call, request);
  } finally {
    await server.stop();
  }
}
