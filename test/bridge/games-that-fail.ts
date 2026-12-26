import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { currentRunner, runLine } from '../../src/runner.js';
import { RUNTIME_PROTOCOL } from '../../src/runtime-announcements.js';
import { SERVER_VERSION } from '../../src/server-version.js';
import { shippedRuntimeDigest } from '../../src/setup.js';
import { get } from '../support/json.js';
import { textOf } from '../support/json-rpc.js';
import { reservePort } from '../support/server.js';
import { startMockRuntime } from './mock-runtime.js';
import type { BridgeRig } from './rig.js';

export async function checksGamesThatFailToAnswer(rig: BridgeRig): Promise<void> {
  const { call, payload, projectPath, runtimeDir } = rig;
  const silent = await startMockRuntime(runtimeDir, {
    pid: process.pid,
    projectPath,
    name: 'silent',
    silent: true,
  });
  try {
    assert.match(
      textOf(await call('runtime_inspect', {})) ?? '',
      /did not answer 'get_tree' within \d+ms/,
      'a game that accepts and says nothing is reported as busy',
    );
  } finally {
    await silent.close();
  }

  const older = await startMockRuntime(runtimeDir, {
    pid: process.pid,
    projectPath,
    name: 'older',
    protocol: 1,
  });
  try {
    assert.match(
      textOf(await call('runtime_inspect', {})) ?? '',
      new RegExp(`speaks runtime protocol 1 and this server speaks ${RUNTIME_PROTOCOL}`),
      'a game on another protocol is told apart from a broken one',
    );
  } finally {
    await older.close();
  }

  const behind = await startMockRuntime(runtimeDir, {
    pid: process.pid,
    projectPath,
    name: 'behind',
    addon: { version: '1.1.20', digest: 'an older digest' },
  });
  try {
    const listed = await payload('editor_status', {});
    assert.equal(get(listed, 'game', 'runtimes', 0, 'addonIsStale'), true, JSON.stringify(listed));
    assert.equal(get(listed, 'game', 'runtimes', 0, 'addonVersion'), '1.1.20');
    const staleNote = String(get(listed, 'game', 'runtimes', 0, 'staleNote'));
    assert.match(staleNote, /running the 1\.1\.20 runtime addon, while this server ships/, staleNote);
    assert.ok(
      staleNote.includes(
        `run  ${runLine(currentRunner(), SERVER_VERSION, `upgrade "${projectPath}"`)}  in a shell`,
      ),
      staleNote,
    );
    const refused = textOf(await call('runtime_inspect', {})) ?? '';
    assert.ok(refused.startsWith(staleNote), `a call is refused with the note: ${refused}`);
    assert.match(staleNote, /so this server asks it nothing/, staleNote);
  } finally {
    await behind.close();
  }
  const unsaid = await startMockRuntime(runtimeDir, {
    pid: process.pid,
    projectPath,
    name: 'unsaid',
    addon: { version: '', digest: '' },
  });
  try {
    const listed = await payload('editor_status', {});
    assert.equal(get(listed, 'game', 'runtimes', 0, 'addonVersion'), null, JSON.stringify(listed));
    assert.equal(get(listed, 'game', 'runtimes', 0, 'addonIsStale'), undefined, 'not guessed');
    assert.equal(get(await payload('runtime_inspect', {}), 'addonIsStale'), undefined);
  } finally {
    await unsaid.close();
  }

  const closedPort = await reservePort();
  const nobody = join(runtimeDir, `runtime-${process.pid}.json`);
  writeFileSync(
    nobody,
    JSON.stringify({
      protocol: RUNTIME_PROTOCOL,
      pid: process.pid,
      port: closedPort,
      address: '127.0.0.1',
      project: { name: 'nobody', path: projectPath },
      addon_version: SERVER_VERSION,
      addon_digest: shippedRuntimeDigest(),
    }),
  );
  try {
    assert.match(
      textOf(await call('runtime_inspect', {})) ?? '',
      /nothing answered on its port/,
      'an announced port nobody listens on is reported as refused',
    );
  } finally {
    rmSync(nobody, { force: true });
  }
}
