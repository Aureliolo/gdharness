import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { RUNTIME_PROTOCOL } from '../../src/runtime-announcements.js';
import { SERVER_VERSION } from '../../src/server-version.js';
import { shippedRuntimeDigest } from '../../src/setup.js';
import { text } from '../support/json.js';
import { isRecord } from '../support/json-rpc.js';
import { listenOnAReservedPort, unheldPort } from '../support/server.js';
import type { BridgeRig } from './rig.js';

const ONE_PIXEL_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7Z0r0AAAAASUVORK5CYII=';

interface MockRuntimeOptions {
  pid: number;
  projectPath: string;
  name: string;
  protocol?: number;
  silent?: boolean;
  addon?: { version: string; digest: string };
  offer?: () => Promise<number>;
}

export interface MockRuntime {
  port: number;
  announcement: string;
  close(): Promise<void>;
}

function mockRuntimeAnswer(name: string, request: Record<string, unknown>): unknown {
  const id = request['id'];
  const params = isRecord(request['params']) ? request['params'] : {};
  switch (request['command']) {
    case 'ping':
      return { type: 'pong', id, timestamp: Date.now() };
    case 'get_tree': {
      const root = typeof params['root'] === 'string' ? params['root'] : '/root';
      return {
        type: 'tree',
        id,
        root: {
          name,
          type: 'Node',
          path: root,
          children: [{ name: 'Player', type: 'CharacterBody2D', path: `${root}/Player` }],
        },
      };
    }
    case 'set_property':
      return {
        type: 'property_set',
        id,
        path: params['path'],
        property: params['property'],
        old_value: false,
        new_value: params['value'],
      };
    case 'call_method':
      return {
        type: 'method_result',
        id,
        path: params['path'],
        method: params['method'],
        result: { echoed_args: params['args'] ?? [] },
      };
    case 'get_metrics':
      return { type: 'metrics', id, data: { fps: 60, object_node_count: 42 } };
    case 'find_nodes':
      return {
        type: 'nodes',
        id,
        count: 1,
        truncated: false,
        nodes: [{ name: 'Player', type: 'CharacterBody2D', path: '/root/Player' }],
        asked: params,
      };
    case 'click':
      return {
        type: 'clicked',
        id,
        path: params['path'],
        hovered: params['path'],
        landed: true,
        control_afterwards: 'in_tree',
        asked: params,
      };
    case 'wait_signal':
      return { type: 'signal', id, fired: true, args: [3], elapsed_ms: 12, asked: params };
    case 'wait_until':
      return { type: 'condition', id, met: true, value: 34, asked: params };
    case 'capture_screenshot':
    case 'capture_viewport': {
      const screenshotPath = text(params['output_path']);
      writeFileSync(screenshotPath, Buffer.from(ONE_PIXEL_PNG_BASE64, 'base64'));
      return { type: 'screenshot_file', id, path: screenshotPath, width: 1, height: 1, format: 'png' };
    }
    default:
      return { type: 'error', id, message: `Unknown command: ${String(request['command'])}` };
  }
}

export function startMockRuntime(directory: string, options: MockRuntimeOptions): Promise<MockRuntime> {
  const open = new Set<Socket>();
  const runtime = createServer((socket: Socket) => {
    open.add(socket);
    socket.once('close', () => {
      open.delete(socket);
    });
    socket.setEncoding('utf8');
    const reply = (payload: unknown): void => {
      socket.write(`${JSON.stringify(payload)}\n`);
    };
    reply({
      type: 'welcome',
      protocol: options.protocol ?? RUNTIME_PROTOCOL,
      pid: options.pid,
      commands: ['ping', 'get_tree'],
    });
    if (options.silent) {
      socket.resume();
      return;
    }

    let buffer = '';
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      let newline = buffer.indexOf('\n');
      while (newline !== -1) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf('\n');
        if (line) {
          answer(line);
        }
      }
    });

    const answer = (line: string): void => {
      const request: unknown = JSON.parse(line);
      if (!isRecord(request)) {
        throw new Error(`the mock runtime was sent a line that is not an object: ${line}`);
      }
      reply(mockRuntimeAnswer(options.name, request));
    };
  });

  return new Promise<MockRuntime>((resolve, reject) => {
    listenOnAReservedPort(runtime, '127.0.0.1', options.offer)
      .then(() => {
        const address = runtime.address();
        if (!address || typeof address === 'string') {
          reject(new Error('the mock runtime has no port'));
          return;
        }
        const announcement = join(directory, `runtime-${options.pid}.json`);
        const addon = options.addon ?? { version: SERVER_VERSION, digest: shippedRuntimeDigest() };
        writeFileSync(
          announcement,
          JSON.stringify({
            protocol: RUNTIME_PROTOCOL,
            pid: options.pid,
            port: address.port,
            address: '127.0.0.1',
            project: { name: options.name, path: options.projectPath },
            addon_version: addon.version,
            addon_digest: addon.digest,
          }),
        );
        resolve({
          port: address.port,
          announcement,
          close: () =>
            new Promise<void>((done, fail) => {
              rmSync(announcement, { force: true });
              for (const socket of open) {
                socket.destroy();
              }
              runtime.close((error) => {
                if (error) fail(error);
                else done();
              });
            }),
        });
      })
      .catch(reject);
  });
}

export async function checksThePortOffers(rig: BridgeRig): Promise<void> {
  const { projectPath } = rig;
  const takenPort = await unheldPort();
  const nextPort = await unheldPort();
  const takenBy = createServer();
  await once(takenBy.listen(takenPort, '127.0.0.1'), 'listening');
  const offerDir = mkdtempSync(join(tmpdir(), 'gdharness-offer-'));
  const offered = { pid: process.pid, projectPath, name: 'offered' };
  try {
    const numbers = [takenPort, nextPort];
    const moved = await startMockRuntime(offerDir, {
      ...offered,
      offer: () => Promise.resolve(numbers.shift() ?? 0),
    });
    try {
      assert.equal(moved.port, nextPort, 'a held number is passed over for the next one offered');
    } finally {
      await moved.close();
    }
    let timer: NodeJS.Timeout | undefined;
    const outOfTime = new Promise<string>((settle) => {
      timer = setTimeout(() => {
        settle('unsettled');
      }, 5000);
    });
    const refused = startMockRuntime(offerDir, {
      ...offered,
      offer: () => Promise.resolve(takenPort),
    }).then(
      async (started) => {
        await started.close();
        return 'started';
      },
      (error: unknown) => (error instanceof Error ? error.message : String(error)),
    );
    const outcome = await Promise.race([refused, outOfTime]);
    clearTimeout(timer);
    assert.match(outcome, /already offered/, `a number offered twice is refused: ${outcome}`);
  } finally {
    rmSync(offerDir, { recursive: true, force: true });
    await new Promise<void>((done) => {
      takenBy.close(() => {
        done();
      });
    });
  }
}
