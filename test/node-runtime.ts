#!/usr/bin/env bun
/**
 * The shipped bundle, started by Node. Every harness spawns the server with `npx`, which is Node, so a
 * bundle only Bun can start installs nowhere. The shebang is not consulted here: `packaging-consistency.ts`
 * asserts it and the release's install job types the line out.
 */

import assert from 'node:assert/strict';
import process from 'node:process';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocket } from 'ws';
import { spawnHidden } from '../src/spawn.js';
import { reservePort } from './support/server.js';
import './support/slots.js';

const HOST = '127.0.0.1';
const ENTRY = 'build/cli.js';

function upgrades(port: number, path: string, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = new WebSocket(`ws://${HOST}:${port}${path}`);
    const settle = (opened: boolean): void => {
      clearTimeout(timer);
      socket.close();
      resolve(opened);
    };
    const timer = setTimeout(() => {
      settle(false);
    }, timeoutMs);
    socket.on('open', () => {
      settle(true);
    });
    socket.on('error', () => {
      settle(false);
    });
  });
}

const port = await reservePort();
// stdin stays open: the server speaks MCP over stdio and stops the moment it reads EOF.
const child = spawnHidden('node', [ENTRY], {
  env: { ...process.env, GDHARNESS_BRIDGE_PORT: String(port), GDHARNESS_BRIDGE_HOST: HOST },
  stdio: ['pipe', 'pipe', 'pipe'],
});

let answered = '';
child.stdout.setEncoding('utf8');
child.stdout.on('data', (chunk: string) => {
  answered += chunk;
});

try {
  child.stdin.write(
    `${JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'server/discover',
      params: {
        _meta: {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          'io.modelcontextprotocol/clientInfo': { name: 'node-runtime-test', version: '1' },
          'io.modelcontextprotocol/clientCapabilities': {},
        },
      },
    })}\n`,
  );

  // A refused connection fails instantly, so the attempts are spaced: without this the whole
  // budget is spent before the server has finished binding.
  let opened = false;
  for (let attempt = 0; attempt < 60 && !opened; attempt += 1) {
    opened = await upgrades(port, '/godot', 1000);
    if (!opened) {
      await delay(250);
    }
  }
  assert.ok(opened, 'Node serves the editor socket at /godot');
  assert.equal(await upgrades(port, '/visualizer', 1500), false, 'and refuses a socket to any other path');

  assert.match(
    answered,
    /"io\.modelcontextprotocol\/serverInfo":\{"name":"gdharness"/,
    `Node answers server/discover over stdio, naming gdharness: ${answered}`,
  );
} finally {
  child.kill();
}

console.log(`node runtime test passed: ${ENTRY} starts under node and serves the editor socket`);
