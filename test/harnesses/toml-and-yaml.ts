import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import process from 'node:process';
import { connect, disconnect, formerEntry } from '../../src/harness-connect.js';
import { launchFor, SERVER_KEY } from '../../src/harness-entry.js';
import { recordedEnginePath, servedProject } from '../../src/harness-recorded.js';
import { HARNESSES, harnessById } from '../../src/harnesses.js';
import { asObject, get } from '../support/json.js';
import { sweep } from '../support/sweep.js';
import { HOME, LAUNCH, project } from './rig.js';

export function testATomlConfigIsWrittenAndCarriesTheGodotPath(): void {
  const harness = harnessById('codex');
  assert.ok(harness?.toml, 'codex is in the table with a TOML block');
  const root = project();
  const local = { ...harness, scope: 'project' as const, file: 'config.toml' };
  try {
    const path = join(root, 'config.toml');
    writeFileSync(path, '# mine\nmodel = "something"\n\n[tools]\nweb_search = true\n', 'utf8');

    assert.equal(connect(local, root, LAUNCH).action, 'written');
    const written = readFileSync(path, 'utf8');
    assert.match(written, /^# mine$/m, 'their comment survives');
    assert.match(written, /^model = "something"$/m, 'and their keys');
    assert.match(written, /^\[tools]$/m, 'and their other tables');
    assert.match(written, /\[mcp_servers\.gdharness]/, 'ours is in it');
    assert.match(written, /GODOT_PATH = "\/opt\/godot\/godot"/, 'carrying this machine\u2019s engine');

    assert.equal(
      connect(local, root, launchFor('9.9.10', '/opt/godot/other', root, 'npx')).action,
      'replaced',
    );
    const again = readFileSync(path, 'utf8');
    assert.equal(again.match(/\[mcp_servers\.gdharness]/g)?.length, 1, 'still one entry');
    assert.match(again, /gdharness@9\.9\.10/, 'and it is the new version');

    assert.equal(disconnect(local, root).action, 'removed');
    const left = readFileSync(path, 'utf8');
    assert.doesNotMatch(left, /gdharness/, 'ours is gone');
    assert.match(left, /^# mine$/m, 'theirs is not');
    assert.match(left, /^\[tools]$/m);
  } finally {
    sweep(root);
  }
}

export function testEveryTomlStringReadsBackAsItWasGiven(): void {
  const awkward = 'C:\\Program Files\\new "quoted" Gödöt\\tools\u{7f}';
  const launch = { command: awkward, args: ['-y', awkward], env: { GODOT_PATH: awkward } };
  for (const harness of HARNESSES.filter((known) => known.toml !== undefined)) {
    const root = project();
    try {
      const { path } = connect(harness, root, launch);
      const text = readFileSync(path, 'utf8');
      const parsed = asObject(Bun.TOML.parse(text), harness.id);
      const [outer = '', inner] = harness.container.split('.');
      const servers = inner === undefined ? parsed[outer] : asObject(parsed[outer], harness.id)[inner];
      const entry = asObject(Array.isArray(servers) ? servers[0] : get(servers, SERVER_KEY), harness.id);
      assert.equal(entry['command'], awkward, `${harness.id}: ${text}`);
      assert.deepEqual(entry['args'], ['-y', awkward], harness.id);
      assert.deepEqual(entry['env'], { GODOT_PATH: awkward }, harness.id);
      if (harness.scope === 'home') {
        sweep(dirname(path));
      }
    } finally {
      sweep(root);
    }
  }
}

export function testCodexMovesItsBrokenMachineWideEntryIntoTheProject(): void {
  const harness = harnessById('codex');
  assert.ok(harness, 'codex is in the table');
  const root = project();
  const machineWide = join(HOME, '.codex', 'config.toml');
  const theirs = "# mine\n[mcp_servers.other]\ncommand = 'C:\\other.exe'  # kept\n";
  const broken = [
    '[mcp_servers.gdharness]',
    'command = "C:\\Program Files\\nodejs\\npx.cmd"',
    'args = ["-y", "gdharness@9.9.8"]',
    'env = { GODOT_PATH = "C:\\godot.exe", GDHARNESS_PROJECT = "C:\\Users\\x\\game" }',
  ].join('\n');
  try {
    mkdirSync(dirname(machineWide), { recursive: true });
    writeFileSync(machineWide, `${theirs}\n${broken}\n`, 'utf8');
    const launch = launchFor('9.9.9', '/opt/godot/godot', root, 'npx');

    const written = connect(harness, root, launch);
    assert.equal(written.path, join(root, '.codex', 'config.toml'), 'written inside the project');
    assert.deepEqual(written.tookFrom, { path: machineWide, served: 'C:\\Users\\x\\game' });
    assert.equal(readFileSync(machineWide, 'utf8'), theirs, 'their entry is left as they wrote it');
    assert.equal(formerEntry(harness, root), null);
    assert.equal(connect(harness, root, launch).tookFrom, undefined, 'and there is nothing left to take');
  } finally {
    sweep(root);
    sweep(join(HOME, '.codex'));
  }
}

export function testAYamlConfigKeepsItsComments(): void {
  const harness = harnessById('hermes');
  assert.ok(harness?.yaml, 'hermes is in the table with a YAML path');
  const root = project();
  const local = { ...harness, scope: 'project' as const, file: 'config.yaml' };
  try {
    const path = join(root, 'config.yaml');
    writeFileSync(
      path,
      '# my notes\nmodel: something\n\nmcp_servers:\n  # theirs, do not touch\n  other:\n    command: other\n',
      'utf8',
    );

    assert.equal(connect(local, root, LAUNCH).action, 'written');
    const written = readFileSync(path, 'utf8');
    assert.match(written, /# my notes/, 'the comment at the top survives');
    assert.match(written, /# theirs, do not touch/, 'and the one inside the mapping');
    assert.match(written, /^\s+other:$/m, 'their server survives');
    assert.match(written, /gdharness/, 'and ours is there');
    assert.match(written, /\/opt\/godot\/godot/, 'carrying the engine path');

    assert.equal(disconnect(local, root).action, 'removed');
    const left = readFileSync(path, 'utf8');
    assert.doesNotMatch(left, /gdharness/, 'ours is gone');
    assert.match(left, /# theirs, do not touch/, 'their comment is not');
    assert.match(left, /^\s+other:$/m, 'nor their server');
  } finally {
    sweep(root);
  }
}

export function testATomlOrYamlEntrySaysWhichProjectAndEngineItNames(): void {
  const root = project();
  const launch = launchFor('9.9.9', process.execPath, root, 'npx');
  const codex = harnessById('codex');
  assert.ok(codex);
  try {
    connect(codex, root, launch);
    assert.equal(recordedEnginePath(root), process.execPath);
    for (const id of ['goose', 'hermes', 'zeroclaw']) {
      const harness = harnessById(id);
      assert.ok(harness, id);
      connect(harness, root, launch);
      assert.equal(servedProject(harness, root), root, id);
      disconnect(harness, root);
    }
  } finally {
    sweep(root);
  }
}
