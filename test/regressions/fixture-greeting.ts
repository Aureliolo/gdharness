import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import process from 'node:process';
import { WebSocket } from 'ws';
import { loadingTheTable } from '../../src/process-table.js';
import { portKeyHeaders } from '../support/bridge-key.js';
import { greeting } from '../support/greeting.js';
import { untilGreeted } from '../support/regression/greeted.js';
import { delay } from '../support/regression/waiting.js';
import { reservePort, ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

export async function testAFixtureEditorSlowToBeIdentifiedIsStillWaitedFor(): Promise<void> {
  if (process.platform !== 'win32') {
    console.log('slow identification regression skipped (only Windows compiles a process reader)');
    return;
  }
  const assembly = /LoadFrom\('(.+)'\)/.exec(await loadingTheTable())?.[1] ?? '';
  const temp = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-slow-reader-'));
  const lock = join(temp, `${basename(assembly)}.compiling`);
  writeFileSync(lock, String(process.pid));
  const port = await reservePort();
  const server = new ServerProcess({ env: { GDHARNESS_BRIDGE_PORT: String(port), TEMP: temp, TMP: temp } });
  let editor: WebSocket | null = null;
  try {
    await server.initialize('regression-test');
    const socket = new WebSocket(`ws://127.0.0.1:${port}/godot`, portKeyHeaders(port));
    editor = socket;
    await new Promise<void>((settle, reject) => {
      socket.once('open', () => {
        settle();
      });
      socket.once('error', reject);
    });
    socket.send(JSON.stringify(greeting(temp)));
    void delay(12_000).then(() => {
      rmSync(lock, { force: true });
    });
    await untilGreeted(server, temp);
  } finally {
    editor?.terminate();
    await server.stop();
    sweep(temp);
  }
}
