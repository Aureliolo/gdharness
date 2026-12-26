import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { theEditorHasComeBack } from '../../src/bridge-status.js';
import { createBridge } from '../../src/godot-bridge.js';
import { addonMismatch, SERVER_VERSION, sameCodeNote, staleAddon } from '../../src/server-version.js';
import { installAddons, installedEditorDigest, shippedEditorDigest } from '../../src/setup.js';
import { greeting } from '../support/greeting.js';
import { get, text } from '../support/json.js';
import { isRecord, parseTextContent } from '../support/json-rpc.js';
import { connectFake, FakeSocket } from '../support/regression/fake-editor.js';
import { runnerPrefix } from '../support/regression/played-games.js';
import { delay } from '../support/regression/waiting.js';
import { reservePort, ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

export function testARestartWaitsForTheEditorToSayWhoItIs(): void {
  const startedAt = Date.now() - 5_000;
  assert.equal(
    theEditorHasComeBack({ connected: true, connectedAt: new Date(startedAt - 5_000) }, startedAt),
    false,
    'the connection that was already there is the one being replaced',
  );

  const bridge = createBridge(0, 1000, '127.0.0.1');
  const socket = new FakeSocket('back');
  connectFake(bridge, socket);
  const silent = bridge.getStatus();
  assert.equal(
    theEditorHasComeBack(silent, startedAt),
    false,
    'a socket that has said nothing is not an answer',
  );
  assert.equal(silent.identifying, true, `it is arriving: ${JSON.stringify(silent)}`);

  socket.emit('message', Buffer.from(JSON.stringify(greeting(process.cwd(), { addon_version: '' }))));
  const greeted = bridge.getStatus();
  assert.equal(theEditorHasComeBack(greeted, startedAt), true, `the greeting is: ${JSON.stringify(greeted)}`);
  assert.equal(greeted.addonVersion, '', 'with its version, or the lack of one, there to read');
  socket.emit('close', 1000, Buffer.from('done'));
}

export function testTheStaleHalfIsNamedCorrectly(): void {
  const ours = 'a'.repeat(64);
  const theirs = 'b'.repeat(64);
  assert.equal(addonMismatch('0.5.0', '0.5.0', ours, ours), undefined, 'the same code says nothing');

  const behind = addonMismatch('0.4.2', '0.5.0', theirs, ours) ?? '';
  assert.match(behind, /editor_launch restart/, 'an old editor is restarted');
  assert.doesNotMatch(behind, /reconnect/i, 'and reconnecting the server would not help it');

  const ahead = addonMismatch('0.6.0', '0.5.0', theirs, ours) ?? '';
  assert.match(ahead, /reconnect/i, 'an old server is reconnected');
  assert.doesNotMatch(ahead, /editor_launch restart/, 'and restarting the editor would widen it');
  assert.match(ahead, /0\.6\.0/, 'naming the version the harness should be spawning');

  const unversioned = addonMismatch('', '0.5.0', '', ours) ?? '';
  assert.match(unversioned, /an addon with no version marker/, 'a hand-copied addon is named as one');
  assert.match(unversioned, /editor_launch restart/, 'and is restarted');

  for (const [what, said] of [
    ['a version', behind],
    ['no version', unversioned],
    ['a newer version', ahead],
  ] as const) {
    assert.equal(
      said.match(/\baddon\b/g)?.length,
      1,
      `the note for ${what} should name the addon once: ${said}`,
    );
    assert.match(said, /^The editor is running (an|the) \S/, `and should read as a sentence: ${said}`);
  }
}

export function testStalenessIsTheEditorCodeNotTheVersion(): void {
  const same = 'a'.repeat(64);
  const other = 'b'.repeat(64);

  assert.equal(staleAddon(same, same), false, 'the same code is not stale');
  assert.equal(addonMismatch('1.0.11', '1.0.12', same, same), undefined, 'under an older number either');

  assert.equal(staleAddon(other, same), true, 'different code is');
  const rebuilt = addonMismatch('1.0.12', '1.0.12', other, same) ?? '';
  assert.match(rebuilt, /different build of the 1\.0\.12 addon/, rebuilt);
  assert.match(rebuilt, /editor_launch restart/, rebuilt);
  assert.equal(rebuilt.match(/\baddon\b/g)?.length, 1, `names the addon once: ${rebuilt}`);
  assert.equal(staleAddon('', same), true, 'nor is a copy with no digest');

  const source = mkdtempSync(join(tmpdir(), 'gdharness-digest-source-'));
  const projects = [0, 1, 2, 3].map(() => mkdtempSync(join(tmpdir(), 'gdharness-digest-')));
  try {
    installAddons(projects[0] ?? '');
    installAddons(projects[1] ?? '');
    const written = installedEditorDigest(projects[0] ?? '') ?? '';
    assert.match(written, /^[0-9a-f]{64}$/, `an install writes a digest: ${written}`);
    assert.equal(written, shippedEditorDigest(), 'which is the one the server holds');
    assert.equal(installedEditorDigest(projects[1] ?? ''), written, 'and every install writes the same one');

    cpSync('src/godot/addons', source, { recursive: true });
    const runtime = join(source, 'gdharness_runtime', 'runtime_autoload.gd');
    writeFileSync(runtime, `${readFileSync(runtime, 'utf8')}\n`);
    installAddons(projects[2] ?? '', source);
    assert.equal(
      installedEditorDigest(projects[2] ?? ''),
      written,
      'a runtime change is not an editor change',
    );
    const plugin = join(source, 'auto_reload', 'plugin.cfg');
    writeFileSync(plugin, `${readFileSync(plugin, 'utf8')}\n`);
    installAddons(projects[3] ?? '', source);
    const changed = installedEditorDigest(projects[3] ?? '') ?? '';
    assert.match(changed, /^[0-9a-f]{64}$/, changed);
    assert.notEqual(changed, written, 'a change to either editor plugin is');
  } finally {
    sweep(source);
    for (const project of projects) {
      sweep(project);
    }
  }
}

export async function testAnEditorOnTheShippedCodeIsNotCalledStale(): Promise<void> {
  const statusFor = async (addonDigest: string, onDisk?: string): Promise<unknown> => {
    const project = mkdtempSync(join(tmpdir(), 'gdharness-digest-editor-'));
    if (onDisk !== undefined) {
      mkdirSync(join(project, 'addons', 'gdharness_editor'), { recursive: true });
      writeFileSync(join(project, 'addons', 'gdharness_editor', '.gdharness-digest'), `${onDisk}\n`);
    }
    const port = await reservePort();
    let editor: WebSocket | null = null;
    const server = new ServerProcess({ env: { GDHARNESS_BRIDGE_PORT: String(port) } });
    try {
      writeFileSync(
        join(project, 'project.godot'),
        '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Digest"\n',
      );
      await server.initialize('regression-test');
      const socket = new WebSocket(`ws://127.0.0.1:${port}/godot`);
      editor = socket;
      await new Promise<void>((settle, reject) => {
        socket.once('open', () => {
          settle();
        });
        socket.once('error', reject);
      });
      socket.on('message', (raw: Buffer) => {
        const message: unknown = JSON.parse(String(raw));
        if (isRecord(message) && message['type'] === 'tool_invoke') {
          socket.send(
            JSON.stringify({ type: 'tool_result', id: message['id'], success: true, result: { ok: true } }),
          );
        }
      });
      socket.send(
        JSON.stringify(greeting(project, { addon_version: '0.0.1-behind', addon_digest: addonDigest })),
      );
      for (let waited = 0; waited < 10_000; waited += 100) {
        const status = parseTextContent(
          await server.request('tools/call', { name: 'editor_status', arguments: {} }),
        );
        if (text(get(status, 'editor', 'projectPath')) === project) {
          return status;
        }
        await delay(100);
      }
      throw new Error('the fake editor was never greeted');
    } finally {
      editor?.close();
      await server.stop();
      sweep(project);
    }
  };

  const shipped = shippedEditorDigest();
  const current = await statusFor(shipped);
  assert.equal(get(current, 'editor', 'addonVersion'), '0.0.1-behind', JSON.stringify(current));
  assert.equal(get(current, 'editor', 'addonDigest'), shipped, JSON.stringify(current));
  assert.equal(
    get(current, 'editor', 'addonIsStale'),
    false,
    `the shipped code is current: ${JSON.stringify(current)}`,
  );
  assert.equal(
    get(current, 'editor', 'addonNote'),
    `The editor loaded the 0.0.1-behind addons, which are the same code this ${SERVER_VERSION} server ships, so nothing needs restarting. addonVersion is the version the editor loaded when it started.`,
    JSON.stringify(current),
  );
  assert.equal(
    sameCodeNote('99.0.0', SERVER_VERSION),
    `The editor loaded the 99.0.0 addons, which are the same code this ${SERVER_VERSION} server ships, so nothing needs restarting. This server is the older of the two, which a reconnect in your harness settles once the project pins 99.0.0.`,
  );

  const behind = await statusFor('0'.repeat(64));
  assert.equal(get(behind, 'editor', 'addonIsStale'), true, `other code is stale: ${JSON.stringify(behind)}`);
  assert.match(text(get(behind, 'editor', 'staleNote')), /editor_launch restart/, JSON.stringify(behind));
  const oldOnDisk = await statusFor('0'.repeat(64), '0'.repeat(64));
  assert.match(
    text(get(oldOnDisk, 'editor', 'staleNote')),
    new RegExp(`${runnerPrefix()} gdharness@\\S+ upgrade {2}in a shell in the project directory`),
    `old addons on disk are named as what a restart would load: ${JSON.stringify(oldOnDisk)}`,
  );
  const newOnDisk = await statusFor('0'.repeat(64), shipped);
  assert.match(
    text(get(newOnDisk, 'editor', 'staleNote')),
    /editor_launch restart/,
    JSON.stringify(newOnDisk),
  );
  assert.doesNotMatch(
    text(get(newOnDisk, 'editor', 'staleNote')),
    /\bupgrade\b/,
    `addons on disk that match this server need only the restart: ${JSON.stringify(newOnDisk)}`,
  );
  assert.equal(
    get(behind, 'editor', 'addonNote'),
    undefined,
    `stale code is not called the same code: ${JSON.stringify(behind)}`,
  );
  assert.equal(sameCodeNote(SERVER_VERSION, SERVER_VERSION), undefined);
  assert.equal(sameCodeNote('', SERVER_VERSION), undefined);
}
