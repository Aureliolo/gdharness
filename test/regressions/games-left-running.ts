import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RUNTIME_PROTOCOL } from '../../src/runtime-announcements.js';
import { leftRunningNote } from '../../src/server/game-start-answer.js';
import { SERVER_VERSION } from '../../src/server-version.js';
import { shippedRuntimeDigest } from '../../src/setup.js';
import { asArray, asNumber, get, text } from '../support/json.js';
import { parseTextContent, textOf } from '../support/json-rpc.js';
import { standInEngine } from '../support/regression/playing-editor.js';
import { withStdioServer } from '../support/regression/stdio-server.js';
import { ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

export async function testAStartSaysWhatItLeftRunning(): Promise<void> {
  for (const protocol of [RUNTIME_PROTOCOL, RUNTIME_PROTOCOL + 1]) {
    await aStartLeaves(protocol);
  }
  assert.equal(leftRunningNote([]), '', 'nothing left running is nothing said');
  const two = leftRunningNote([
    { pid: 11, protocol: null },
    { pid: 12, protocol: RUNTIME_PROTOCOL + 1 },
  ]);
  assert.match(
    two,
    /^ 2 games of this project were already running and still are: pid 11, pid 12 on protocol \d+\. Starting this one did not end them/,
    two,
  );
  assert.match(two, /editor_run stop with the pid of each ends it and leaves this run going\.$/, two);
}

async function aStartLeaves(protocol: number): Promise<void> {
  const runtimeDir = mkdtempSync(join(tmpdir(), 'gdharness-stranded-'));
  const project = join(runtimeDir, 'mine');
  const announcements = join(runtimeDir, 'gdharness');
  mkdirSync(announcements, { recursive: true });
  mkdirSync(project, { recursive: true });
  writeFileSync(
    join(project, 'project.godot'),
    '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Mine"\n' +
      'run/main_scene="res://main.tscn"\n',
  );
  writeFileSync(join(project, 'main.gd'), 'extends Node\n');
  writeFileSync(
    join(project, 'main.tscn'),
    '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n' +
      '[node name="Main" type="Node"]\nscript = ExtResource("1")\n',
  );
  writeFileSync(
    join(announcements, `runtime-${process.pid}.json`),
    JSON.stringify({
      protocol,
      pid: process.pid,
      port: 51_993,
      address: '127.0.0.1',
      project: { name: 'Mine', path: project },
      addon_version: SERVER_VERSION,
      addon_digest: shippedRuntimeDigest(),
    }),
    'utf8',
  );

  try {
    let answer = '';
    await withStdioServer(
      async (call) => {
        answer = await call('editor_run', { op: 'start', projectPath: project, headless: true });
      },
      {
        GDHARNESS_RUNTIME_DIR: announcements,
        GDHARNESS_PROJECT: project,
        GODOT_PATH: standInEngine(),
      },
    );

    assert.match(
      answer,
      /"started":\s*true/,
      `the start should have gone through on protocol ${protocol}: ${answer}`,
    );
    assert.match(
      answer,
      new RegExp(`"alsoRunning":\\s*\\[\\s*${process.pid}`),
      `and should name the game it left running on protocol ${protocol}: ${answer}`,
    );
    assert.match(
      answer,
      /Starting this one did not end it/,
      `and say that starting did not end it on protocol ${protocol}: ${answer}`,
    );
    assert.match(
      answer,
      new RegExp(`editor_run stop with pid ${process.pid} ends it`),
      `and what the caller can do about it on protocol ${protocol}: ${answer}`,
    );
    assert.doesNotMatch(
      answer,
      new RegExp(`"pid":\\s*${process.pid}\\b`),
      `and not report this process as the run it started: ${answer}`,
    );
  } finally {
    sweep(runtimeDir);
  }
}

export async function testARefusalDoesNotDenyTheRuntimeItCanSee(): Promise<void> {
  const project = mkdtempSync(join(tmpdir(), 'gdharness-adopted-'));
  const runtimeDir = mkdtempSync(join(tmpdir(), 'gdharness-adopted-rt-'));
  const announcements = join(runtimeDir, 'gdharness');
  mkdirSync(announcements, { recursive: true });
  const server = new ServerProcess({
    env: { GDHARNESS_PROJECT: project, GDHARNESS_RUNTIME_DIR: announcements },
  });
  try {
    writeFileSync(
      join(project, 'project.godot'),
      '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Adopted"\n',
    );
    writeFileSync(
      join(announcements, `runtime-${process.pid}.json`),
      JSON.stringify({
        protocol: RUNTIME_PROTOCOL,
        pid: process.pid,
        port: 51_987,
        address: '127.0.0.1',
        project: { name: 'Adopted', path: project },
        addon_version: SERVER_VERSION,
        addon_digest: shippedRuntimeDigest(),
      }),
      'utf8',
    );

    await server.initialize('regression-test');
    const refused = textOf(
      await server.request('tools/call', {
        name: 'editor_run',
        arguments: { op: 'stop' },
      }),
    );
    assert.ok(refused !== null, 'the refusal should say something');
    const said = refused;

    assert.match(said, /A game is running/, `the runtime it can see is not denied: ${said}`);
    assert.match(said, new RegExp(String(process.pid)), `and is named by its pid: ${said}`);
    assert.match(said, /runtime_\*/, `with the tools that do reach it: ${said}`);
    assert.match(said, /leaves this game running as well/, `and what a start would leave: ${said}`);
    assert.doesNotMatch(
      said,
      /replaces the game that is playing/,
      `not the sentence for a game the editor is holding: ${said}`,
    );

    assert.doesNotMatch(said, /Start one with editor_run/, `the advice that would end it is gone: ${said}`);

    const neighbour = mkdtempSync(join(tmpdir(), 'gdharness-neighbour-'));
    try {
      writeFileSync(
        join(announcements, `runtime-${process.pid}.json`),
        JSON.stringify({
          protocol: RUNTIME_PROTOCOL,
          pid: process.pid,
          port: 51_988,
          address: '127.0.0.1',
          project: { name: 'Neighbour', path: neighbour },
          addon_version: SERVER_VERSION,
          addon_digest: shippedRuntimeDigest(),
        }),
        'utf8',
      );
      const aboutTheirs = String(
        textOf(await server.request('tools/call', { name: 'editor_run', arguments: { op: 'stop' } })),
      );
      assert.match(
        aboutTheirs,
        /No game is running/,
        `a run of another project's is not one this server reports: ${aboutTheirs}`,
      );
      assert.doesNotMatch(
        aboutTheirs,
        new RegExp(neighbour.replaceAll('\\', '\\\\')),
        `and it is not named in the refusal either: ${aboutTheirs}`,
      );
    } finally {
      sweep(neighbour);
    }

    for (const protocol of [RUNTIME_PROTOCOL + 1, RUNTIME_PROTOCOL - 1]) {
      writeFileSync(
        join(announcements, `runtime-${process.pid}.json`),
        JSON.stringify({
          protocol,
          pid: process.pid,
          port: 51_989,
          address: '127.0.0.1',
          project: { name: 'Adopted', path: project },
          addon_version: SERVER_VERSION,
          addon_digest: shippedRuntimeDigest(),
        }),
        'utf8',
      );
      const far = String(
        textOf(await server.request('tools/call', { name: 'editor_run', arguments: { op: 'stop' } })),
      );
      assert.match(far, /A game is running/, `a game too far off to read is still running: ${far}`);
      assert.match(far, new RegExp(String(process.pid)), `and is named by its pid: ${far}`);
      assert.match(far, new RegExp(`protocol ${protocol}`), `with the protocol it speaks: ${far}`);
      assert.match(
        far,
        protocol > RUNTIME_PROTOCOL ? /this server is the older half/ : /the addon is the older half/,
        `and which half is behind: ${far}`,
      );
      assert.match(
        far,
        /separate process rather than a replacement/,
        `and what a start would leave behind: ${far}`,
      );
      assert.doesNotMatch(
        far,
        /replaces the game that is playing/,
        `not the sentence for a game the editor is playing: ${far}`,
      );
      assert.doesNotMatch(
        far,
        /Start one with editor_run/,
        `the advice that would end it is gone here too: ${far}`,
      );

      const status = parseTextContent(
        await server.request('tools/call', { name: 'editor_status', arguments: {} }),
      );
      const unreadable = asArray(get(status, 'game', 'unreadable'));
      assert.equal(unreadable.length, 1, `the game it cannot read is reported: ${JSON.stringify(status)}`);
      assert.equal(asNumber(get(unreadable[0], 'pid')), process.pid, 'by its pid');
      assert.equal(asNumber(get(unreadable[0], 'protocol')), protocol, 'with the protocol it speaks');
      assert.equal(
        text(get(unreadable[0], 'behind')),
        protocol > RUNTIME_PROTOCOL ? 'server' : 'addon',
        'and which half is behind',
      );
      assert.deepEqual(get(status, 'game', 'runtimes'), [], 'and is not counted among the ones it can reach');
      assert.equal(get(status, 'game', 'runtimeConnected'), false, 'nor reported as connected');
    }
  } finally {
    await server.stop();
    sweep(project);
    sweep(runtimeDir);
  }
}
