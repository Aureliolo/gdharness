import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { connect, disconnect } from '../../src/harness-connect.js';
import { configPath } from '../../src/harness-detection.js';
import { launchFor, SERVER_KEY } from '../../src/harness-entry.js';
import { HARNESSES, harnessById } from '../../src/harnesses.js';
import { asObject, get } from '../support/json.js';
import { sweep } from '../support/sweep.js';
import { LAUNCH, mcpServers, project, projectFile, read } from './rig.js';

const JSON_WRITERS = HARNESSES.filter(
  (harness) => harness.snippet === undefined && harness.toml === undefined && harness.yaml === undefined,
);

const PRINTERS = HARNESSES.filter((harness) => harness.snippet !== undefined);

export function testAConfigIsWrittenWhereTheHarnessLooks(): void {
  for (const harness of JSON_WRITERS.filter((known) => known.scope === 'project')) {
    const root = project();
    try {
      const written = connect(harness, root, LAUNCH);
      assert.equal(written.action, 'written', `${harness.id} wrote a new file`);
      assert.equal(written.path, projectFile(harness, root), `${harness.id} wrote where it looks`);

      const config = read(written.path);
      const servers = asObject(config[harness.container], harness.container);
      assert.ok(servers[SERVER_KEY], `${harness.id} holds gdharness under ${harness.container}`);
    } finally {
      sweep(root);
    }
  }
}

export function testNothingAlreadyInTheFileIsLost(): void {
  const harness = harnessById('claude-code');
  assert.ok(harness, 'claude-code is in the table');
  const root = project();
  try {
    const path = projectFile(harness, root);
    writeFileSync(
      path,
      JSON.stringify({
        mcpServers: { other: { command: 'other-server' } },
        somethingElse: { kept: true },
      }),
      'utf8',
    );

    connect(harness, root, LAUNCH);

    const config = read(path);
    const servers = mcpServers(config);
    assert.deepEqual(servers['other'], { command: 'other-server' }, 'another server survives');
    assert.deepEqual(config['somethingElse'], { kept: true }, 'a key we know nothing about survives');
    assert.ok(servers[SERVER_KEY], 'and gdharness is there too');
  } finally {
    sweep(root);
  }
}

export function testWritingTwiceReplacesRatherThanDuplicates(): void {
  const harness = harnessById('cursor');
  assert.ok(harness, 'cursor is in the table');
  const root = project();
  try {
    assert.equal(connect(harness, root, LAUNCH).action, 'written');
    const second = connect(harness, root, launchFor('9.9.10', '/opt/godot/other', root, 'npx'));
    assert.equal(second.action, 'replaced', 'the second write says it replaced the entry');

    const servers = mcpServers(read(second.path));
    assert.deepEqual(get(servers, SERVER_KEY, 'args'), ['-y', 'gdharness@9.9.10'], 'the new version won');
    assert.equal(Object.keys(servers).length, 1, 'and there is still one gdharness');
  } finally {
    sweep(root);
  }
}

export function testAnUpgradeKeepsWhatWasPinnedByHand(): void {
  const harness = harnessById('claude-code');
  assert.ok(harness, 'claude-code is in the table');
  const root = project();
  try {
    connect(harness, root, LAUNCH);
    const path = configPath(harness, root);
    const before = read(path);
    const entry = asObject(mcpServers(before)[SERVER_KEY], 'the entry the install wrote to pin anything in');
    entry['env'] = {
      ...asObject(entry['env'], 'the env the install wrote'),
      GDHARNESS_BRIDGE_PORT: '6515',
      GDHARNESS_LSP_PORT: '6015',
    };
    entry['timeout'] = 120;
    writeFileSync(path, `${JSON.stringify(before, null, 2)}\n`, 'utf8');

    connect(harness, root, launchFor('9.9.10', '/opt/godot/other', root, 'npx'));

    const after = asObject(mcpServers(read(path))[SERVER_KEY], 'the gdharness entry still in the file');
    const env = asObject(after['env'], 'the env after the upgrade');
    assert.equal(env['GDHARNESS_BRIDGE_PORT'], '6515', 'a port pinned by hand survives the upgrade');
    assert.equal(env['GDHARNESS_LSP_PORT'], '6015', 'and so does the next one');
    assert.equal(after['timeout'], 120, 'and a key on the entry gdharness knows nothing about');

    assert.deepEqual(after['args'], ['-y', 'gdharness@9.9.10'], 'the version is re-pinned');
    assert.equal(env['GODOT_PATH'], '/opt/godot/other', 'and the engine path is written over');
    assert.equal(env['GDHARNESS_PROJECT'], root, 'and so is the project');
  } finally {
    sweep(root);
  }
}

export function testAnInstallSaysWhatItLaunchedInsteadOf(): void {
  const harness = harnessById('claude-code');
  assert.ok(harness, 'claude-code is in the table');
  const root = project();
  try {
    connect(harness, root, LAUNCH);
    const path = configPath(harness, root);
    const before = read(path);
    const entry = asObject(
      mcpServers(before)[SERVER_KEY],
      'the entry the install wrote to point somewhere else',
    );
    entry['command'] = 'node';
    entry['args'] = ['../gdharness/build/cli.js'];
    writeFileSync(path, `${JSON.stringify(before, null, 2)}\n`, 'utf8');

    const moved = connect(harness, root, LAUNCH);
    assert.equal(
      moved.wasLaunchedBy,
      'node ../gdharness/build/cli.js',
      'the line it replaced is named rather than dropped in silence',
    );

    assert.equal(connect(harness, root, LAUNCH).wasLaunchedBy, undefined, 'nothing moved, nothing said');
  } finally {
    sweep(root);
  }
}

export function testAConfigThatDoesNotParseIsLeftAlone(): void {
  const harness = harnessById('claude-code');
  assert.ok(harness, 'claude-code is in the table');
  const root = project();
  try {
    const path = projectFile(harness, root);
    const damaged = '{ this is not json';
    writeFileSync(path, damaged, 'utf8');

    assert.throws(
      () => connect(harness, root, LAUNCH),
      /not valid JSON[\s\S]*"mcpServers"[\s\S]*"gdharness"/,
      'it refuses rather than writes, and hands over the entry to paste',
    );
    assert.equal(readFileSync(path, 'utf8'), damaged, 'and the file is exactly as it was');
  } finally {
    sweep(root);
  }
}

export function testAHarnessWeCannotWriteIsNeverWrittenTo(): void {
  for (const harness of PRINTERS) {
    const root = project();
    try {
      const written = connect(harness, root, LAUNCH);
      assert.ok(
        written.action === 'command' || written.action === 'snippet',
        `${harness.id} hands back a command or a block`,
      );
      const shown = written.command?.join(' ') ?? written.snippet ?? '';
      assert.ok(shown.includes('gdharness@9.9.9'), `${harness.id} names the pinned version`);
      assert.ok(shown.includes('/opt/godot/godot'), `${harness.id} carries this machine's engine path`);
      assert.ok(!existsSync(written.path), `${harness.id} left its config alone`);
    } finally {
      sweep(root);
    }
  }
}

export function testAConfigWeCannotEditIsDescribedRatherThanTouched(): void {
  const harness = harnessById('nanobot');
  assert.ok(harness?.snippet, 'nanobot is one whose key is not documented');
  const root = project();
  const local = { ...harness, scope: 'project' as const, file: 'config.json' };
  try {
    const path = join(root, 'config.json');
    const theirs = '{ "something": true }';
    writeFileSync(path, theirs, 'utf8');

    const written = connect(local, root, LAUNCH);
    assert.equal(written.action, 'snippet');
    assert.match(written.snippet ?? '', /gdharness@9\.9\.9/, 'the block names the pinned version');
    assert.equal(readFileSync(path, 'utf8'), theirs, 'and the file is untouched');

    assert.equal(disconnect(local, root).action, 'manual');
    assert.equal(readFileSync(path, 'utf8'), theirs, 'removal leaves it alone too');
  } finally {
    sweep(root);
  }
}

export function testRemovingTakesOnlyOurEntry(): void {
  const harness = harnessById('cursor');
  assert.ok(harness, 'cursor is in the table');
  const root = project();
  try {
    const path = projectFile(harness, root);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(
      path,
      JSON.stringify({
        mcpServers: { other: { command: 'other-server' } },
        somethingElse: { kept: true },
      }),
      'utf8',
    );
    connect(harness, root, LAUNCH);

    const removal = disconnect(harness, root);
    assert.equal(removal.action, 'removed');
    const config = read(path);
    const servers = mcpServers(config);
    assert.deepEqual(servers['other'], { command: 'other-server' }, 'their server survives');
    assert.deepEqual(config['somethingElse'], { kept: true }, 'and so does a key we know nothing about');
    assert.equal(SERVER_KEY in servers, false, 'ours is gone');
  } finally {
    sweep(root);
  }
}

export function testAFileThatHeldOnlyUsIsDeleted(): void {
  const harness = harnessById('claude-code');
  assert.ok(harness, 'claude-code is in the table');
  const root = project();
  try {
    const written = connect(harness, root, LAUNCH);
    assert.equal(written.action, 'written');

    const removal = disconnect(harness, root);
    assert.equal(removal.action, 'deleted');
    assert.equal(existsSync(written.path), false, 'the file goes with the entry');
  } finally {
    sweep(root);
  }
}

export function testThereIsNothingToReportWhenWeWereNeverThere(): void {
  const harness = harnessById('cursor');
  const toml = harnessById('vtcode');
  assert.ok(harness && toml, 'both are in the table');
  const root = project();
  try {
    assert.equal(disconnect(harness, root).action, 'absent', 'no file at all');
    assert.equal(disconnect(toml, root).action, 'absent', 'and no advice about a file that is not there');

    const path = projectFile(harness, root);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify({ mcpServers: { other: { command: 'other' } } }), 'utf8');
    assert.equal(disconnect(harness, root).action, 'absent', 'a config holding only their servers');

    writeFileSync(path, '{ not json at all', 'utf8');
    assert.equal(disconnect(harness, root).action, 'absent', 'and one we could never have written to');
    assert.equal(readFileSync(path, 'utf8'), '{ not json at all', 'which is left exactly as it was');
  } finally {
    sweep(root);
  }
}
