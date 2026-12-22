#!/usr/bin/env node
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import process from 'node:process';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { WebSocket } from 'ws';
import { MOST_DESCRIPTION_CHARACTERS } from '../src/tool-definitions.js';
import { isRecord } from './support/json-rpc.js';
import { reservePort, ServerProcess, testServerEnvironment } from './support/server.js';
import { sweep } from './support/sweep.js';

function badgedRevision(): string {
  const badge = /\[!\[MCP (\d{4}-\d{2}-\d{2})\]\(https:\/\/img\.shields\.io\/badge\/MCP-([\d-]+)-/.exec(
    readFileSync('README.md', 'utf8'),
  );
  assert.ok(badge?.[1] !== undefined && badge[2] !== undefined, 'the README carries an MCP revision badge');
  assert.equal(badge[2].replaceAll('--', '-'), badge[1], 'whose image says the revision its alt text does');
  return badge[1];
}

const TOOL_NAME_PATTERN = /^[a-z][a-z0-9_]{1,63}$/;

async function webSocketOpens(url: string): Promise<boolean> {
  return await new Promise<boolean>((resolve, reject) => {
    const ws = new WebSocket(url);
    const timer = setTimeout(() => {
      ws.terminate();
      reject(new Error(`timeout connecting to ${url}`));
    }, 3000);

    ws.once('open', () => {
      clearTimeout(timer);
      ws.close();
      resolve(true);
    });
    ws.on('error', () => {
      clearTimeout(timer);
      resolve(false);
    });
  });
}

function listOf(result: unknown, key: string): unknown[] {
  if (!isRecord(result) || !Array.isArray(result[key])) {
    throw new Error(`response carries no ${key} array`);
  }
  return result[key] as unknown[];
}

function checkToolList(tools: unknown[]): void {
  const invalidToolNames = tools
    .map((tool) => (isRecord(tool) ? tool['name'] : undefined))
    .filter((name) => typeof name !== 'string' || !TOOL_NAME_PATTERN.test(name));
  if (invalidToolNames.length > 0) {
    throw new Error(`tools/list exposed names outside domain_verb: ${invalidToolNames.join(', ')}`);
  }
  const longest = Math.max(
    ...tools.map((tool) =>
      isRecord(tool) && typeof tool['description'] === 'string' ? tool['description'].length : 0,
    ),
  );
  const cut = tools.filter(
    (tool) =>
      isRecord(tool) &&
      typeof tool['description'] === 'string' &&
      tool['description'].length > MOST_DESCRIPTION_CHARACTERS,
  );
  if (cut.length > 0 || longest === 0) {
    throw new Error(
      `tools/list descriptions past ${MOST_DESCRIPTION_CHARACTERS} characters, which Claude Code cuts: ${cut
        .map((tool) =>
          isRecord(tool) ? `${String(tool['name'])} (${String(tool['description']).length})` : '',
        )
        .join(', ')}`,
    );
  }
}

async function main(): Promise<void> {
  const host = process.env['GDHARNESS_BRIDGE_HOST'] ?? '127.0.0.1';
  const configuredPort = Number.parseInt(process.env['GDHARNESS_BRIDGE_PORT'] ?? '', 10);
  const port = Number.isInteger(configuredPort) && configuredPort > 0 ? configuredPort : await reservePort();

  const server = new ServerProcess({
    env: {
      GODOT_PATH: process.env['GODOT_PATH'] ?? process.execPath,
      GDHARNESS_BRIDGE_PORT: String(port),
      GDHARNESS_BRIDGE_HOST: host,
    },
  });

  try {
    const init = await server.initialize('ci-smoke');
    const capabilities = isRecord(init.result) ? init.result['capabilities'] : undefined;
    if (!isRecord(capabilities) || !capabilities['tools'] || !capabilities['resources']) {
      throw new Error('missing tools or resources capability');
    }

    const tools = listOf((await server.request('tools/list')).result, 'tools');
    if (tools.length === 0) {
      throw new Error('missing tools/list response');
    }
    checkToolList(tools);

    if (!(await webSocketOpens(`ws://${host}:${port}/godot`))) {
      throw new Error('the editor socket at /godot did not open');
    }
    if (await webSocketOpens(`ws://${host}:${port}/visualizer`)) {
      throw new Error('a socket to a path other than /godot was accepted');
    }

    await server.stop();
    await servesTheSdksClient(tools.length);
    await servesTheOlderHandshake(tools.length);
    console.log(`ci smoke passed with ${tools.length} tools on ${host}:${port}`);
  } catch (error) {
    await server.stop();
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}

function serverTransport(): { transport: StdioClientTransport; runtimeDir: string | null } {
  const { env, runtimeDir } = testServerEnvironment({
    GODOT_PATH: process.env['GODOT_PATH'] ?? process.execPath,
  });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['build/cli.js'],
    env,
    stderr: 'pipe',
  });
  return { transport, runtimeDir };
}

async function servesTheSdksClient(toolCount: number): Promise<void> {
  const revision = badgedRevision();
  const client = new Client(
    { name: 'ci-smoke-modern', version: '1.0.0' },
    { versionNegotiation: { mode: { pin: revision } } },
  );
  await answersAsASession(client, 'modern', revision, toolCount);
}

async function servesTheOlderHandshake(toolCount: number): Promise<void> {
  for (const revision of ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']) {
    const client = new Client(
      { name: 'ci-smoke-2025', version: '1.0.0' },
      { versionNegotiation: { mode: 'legacy' }, supportedProtocolVersions: [revision] },
    );
    await answersAsASession(client, 'legacy', revision, toolCount);
  }
}

async function answersAsASession(
  client: Client,
  era: 'legacy' | 'modern',
  revision: string,
  toolCount: number,
): Promise<void> {
  const { transport, runtimeDir } = serverTransport();
  try {
    await client.connect(transport);
    assert.equal(client.getProtocolEra(), era, `${revision} is served in the ${era} era`);
    assert.equal(client.getNegotiatedProtocolVersion(), revision, `at ${revision}`);
    const identity = client.getServerVersion();
    assert.equal(identity?.name, 'gdharness', 'the server names itself');
    assert.equal(identity.version, packageVersion(), 'with the version it was built as');

    const { tools } = await client.listTools();
    assert.equal(tools.length, toolCount, `${revision} lists the tools the hand-written frames do`);
    assert.ok((await client.listResources()).resources.length > 0, `${revision} lists the resources`);
    assert.ok((await client.listPrompts()).prompts.length > 0, `${revision} lists the prompts`);

    const status = await client.callTool({ name: 'editor_status', arguments: {} });
    assert.notEqual(status.isError, true, `editor_status answered: ${JSON.stringify(status)}`);
    const first = status.content[0];
    assert.ok(first?.type === 'text', 'with a text block');
    assert.ok(isRecord(JSON.parse(first.text)), 'carrying a JSON report');
  } finally {
    await client.close();
    if (runtimeDir !== null) sweep(runtimeDir);
  }
}

function packageVersion(): string {
  const parsed: unknown = JSON.parse(readFileSync('package.json', 'utf8'));
  assert.ok(isRecord(parsed) && typeof parsed['version'] === 'string', 'package.json names a version');
  return parsed['version'];
}

await main();
