import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync } from 'node:fs';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { discoverRuntimes, type RuntimeEndpoint } from '../../src/runtime-announcements.js';
import { runtimeRequest } from '../../src/runtime-client.js';
import { installAddons } from '../../src/setup.js';
import { spawnHidden } from '../../src/spawn.js';
import { aProject, engineOr } from '../support/regression/locked-project.js';
import { delay } from '../support/regression/waiting.js';
import { sweep } from '../support/sweep.js';

async function saidToTheGame(endpoint: RuntimeEndpoint, sent: string): Promise<string> {
  return await new Promise((settle) => {
    let heard = '';
    const socket = createConnection(endpoint.port, endpoint.address);
    const done = (how: string): void => {
      clearTimeout(giveUp);
      socket.destroy();
      settle(`${how}: ${heard}`);
    };
    const giveUp = setTimeout(() => {
      done('still open');
    }, 5_000);
    socket.on('connect', () => {
      socket.write(sent);
    });
    socket.on('data', (data) => {
      heard += String(data);
      if (heard.includes('"pong"')) {
        done('answered');
      }
    });
    socket.on('error', () => undefined);
    socket.on('close', () => {
      done('closed');
    });
  });
}

export async function testAGameAnswersOnlyAClientThatHasItsKey(): Promise<void> {
  const godotPath = engineOr('runtime key');
  if (godotPath === undefined) {
    return;
  }
  const project = aProject('gdharness-runtime-key-');
  const runtime = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-runtime-key-rt-'));
  installAddons(project);
  const game = spawnHidden(godotPath, ['--headless', '--path', project], {
    env: { ...process.env, GDHARNESS_RUNTIME_DIR: runtime },
    stdio: 'ignore',
  });
  try {
    let endpoint: RuntimeEndpoint | undefined;
    for (let waited = 0; endpoint === undefined && waited < 60_000; waited += 100) {
      await delay(100);
      endpoint = discoverRuntimes([runtime])[0];
    }
    assert.ok(endpoint?.key, 'the game should announce itself with a key');

    const ping = { id: 1, command: 'ping', params: {} };
    const keyed = `${JSON.stringify({ ...ping, key: endpoint.key })}\n`;
    for (const [what, sent] of [
      ['a first line that is not JSON', `hello\n${keyed}`],
      ['no key', `${JSON.stringify(ping)}\n${keyed}`],
      ['a wrong key', `${JSON.stringify({ ...ping, key: 'f'.repeat(64) })}\n${keyed}`],
    ] as const) {
      assert.equal(await saidToTheGame(endpoint, sent), 'closed: ', `${what} ends the connection unanswered`);
    }
    assert.match(await saidToTheGame(endpoint, keyed), /^answered: .*"welcome"[\s\S]*"pong"/);
    const said = await runtimeRequest(endpoint, 'ping', {}, 10_000);
    assert.match(JSON.stringify(said), /"pong"/, `and the server has the key: ${JSON.stringify(said)}`);
  } finally {
    game.kill();
    sweep(project);
    sweep(runtime);
  }
}
