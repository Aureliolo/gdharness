#!/usr/bin/env bun

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, delimiter, dirname, join } from 'node:path';
import process from 'node:process';
import { type BridgeAnnouncement, serverBehind } from '../src/bridge-announce.js';
import {
  candidates,
  configPath,
  connect,
  detect,
  detectGlobal,
  disconnect,
  displayPath,
  entryFor,
  formerEntry,
  groupByFile,
  HARNESSES,
  type Harness,
  harnessById,
  harnessNote,
  launchFor,
  recordedEnginePath,
  SERVER_KEY,
  servedProject,
  unconnectedNote,
} from '../src/harnesses.js';
import { currentRunner, givenExecPath, type Runner, spawnFor } from '../src/runner.js';
import { ownLine } from '../src/server-version.js';
import { spawnSyncHidden } from '../src/spawn.js';
import { withHome } from './support/cli-home.js';
import { asObject, get } from './support/json.js';
import { sweep } from './support/sweep.js';

const GIVEN_HOME = process.argv[2];
const HOME = GIVEN_HOME ?? mkdtempSync(join(tmpdir(), 'gdharness-harness-home-'));

const LAUNCH = launchFor('9.9.9', '/opt/godot/godot', '/home/you/game', 'npx');

function project(): string {
  return mkdtempSync(join(tmpdir(), 'gdharness-harness-'));
}

function read(path: string): Record<string, unknown> {
  return asObject(JSON.parse(readFileSync(path, 'utf8')), path);
}

function projectFile(harness: Harness, root: string): string {
  const { file } = harness;
  assert.ok(typeof file === 'string', `${harness.id} keeps one file in the project`);
  return join(root, file);
}

function mcpServers(config: Record<string, unknown>): Record<string, unknown> {
  return asObject(config['mcpServers'], 'mcpServers');
}

const JSON_WRITERS = HARNESSES.filter(
  (harness) => harness.snippet === undefined && harness.toml === undefined && harness.yaml === undefined,
);

const PRINTERS = HARNESSES.filter((harness) => harness.snippet !== undefined);

function testEveryIdIsUniqueAndFindable(): void {
  const ids = HARNESSES.map((harness) => harness.id);
  assert.equal(new Set(ids).size, ids.length, 'no harness id is listed twice');
  for (const id of ids) {
    assert.equal(harnessById(id)?.id, id, `${id} is findable by its own id`);
  }
  assert.equal(harnessById('no-such-harness'), undefined, 'an unknown id finds nothing');
}

function testTheLaunchIsTheSameEverywhere(): void {
  assert.equal(LAUNCH.command, 'npx');
  assert.deepEqual(LAUNCH.args, ['-y', 'gdharness@9.9.9'], 'the version is pinned, never latest');
  assert.deepEqual(LAUNCH.env, {
    GODOT_PATH: '/opt/godot/godot',
    GDHARNESS_PROJECT: '/home/you/game',
  });

  const bun = spawnFor('bunx', '9.9.9', '/somewhere/bin/bun');
  assert.deepEqual(bun.args.slice(-1), ['gdharness@9.9.9'], 'the version is pinned either way');
}

function testTheRunnerIsNamedByThePathItWasStartedThrough(): void {
  const root = project();
  try {
    const running = process.execPath;
    const name = basename(running);
    const link = join(root, '.tools', 'bun');
    mkdirSync(dirname(link), { recursive: true });
    symlinkSync(dirname(running), link, process.platform === 'win32' ? 'junction' : 'dir');
    const throughLink = join(link, name);
    assert.equal(givenExecPath(throughLink, running, root, ''), throughLink, 'the link, as it was given');
    assert.equal(
      givenExecPath(join('.tools', 'bun', name), running, root, ''),
      throughLink,
      'a relative path, read from where it ran',
    );
    const impostor = join(root, 'other');
    mkdirSync(impostor);
    writeFileSync(join(impostor, name), 'not bun');
    const bare = name.replace(/\.exe$/i, '');
    assert.equal(
      givenExecPath(bare, running, root, [impostor, link].join(delimiter)),
      throughLink,
      'found along PATH past a file of the same name that is another program',
    );
    assert.equal(
      givenExecPath(join(impostor, name), running, root, ''),
      running,
      'and another program given by path is never named for it',
    );
    assert.equal(givenExecPath('nothing-here', running, root, ''), running, 'nor a name nothing answers');
  } finally {
    sweep(root);
  }
}

function testTheRunnerRunningUsIsNamedByItsPathRatherThanItsName(): void {
  const mine = currentRunner();
  const here = spawnFor(mine, '9.9.9', '/somewhere/bin/bun');
  assert.notEqual(here.command, mine, 'the runner running us is named by a path, not by a name');
  assert.ok(here.args.includes('gdharness@9.9.9'), 'and is still asked for the pinned version');
  if (mine === 'bunx') {
    assert.equal(here.command, '/somewhere/bin/bun');
    assert.deepEqual(here.args, ['x', '--bun', 'gdharness@9.9.9'], '`bunx` is `bun x`');
  }

  const theirs: Runner = mine === 'bunx' ? 'npx' : 'bunx';
  assert.equal(spawnFor(theirs, '9.9.9').command, theirs);
}

function testABunEntryRunsUnderBun(): void {
  for (const spawn of [spawnFor('bunx', '9.9.9', '/somewhere/bin/bun'), spawnFor('bunx', '9.9.9')]) {
    assert.ok(
      spawn.args.includes('--bun'),
      `a bunx entry should ask for Bun's own runtime, got ${JSON.stringify(spawn)}`,
    );
  }
  assert.ok(
    !spawnFor('npx', '9.9.9').args.includes('--bun'),
    'and npx, which has no such flag, should not be handed one',
  );
}

function testEachShapeIsWrittenAsItsHarnessReadsIt(): void {
  const plain = entryFor('plain', LAUNCH);
  assert.equal(plain['command'], 'npx');
  assert.equal(plain['type'], undefined, 'the common shape carries no type');

  const typed = entryFor('typed', LAUNCH);
  assert.equal(typed['type'], 'stdio', 'VS Code and Factory are told the transport');
  assert.equal(typed['command'], 'npx');

  const open = entryFor('opencode', LAUNCH);
  assert.equal(open['type'], 'local');
  assert.deepEqual(open['command'], ['npx', '-y', 'gdharness@9.9.9'], 'opencode takes one array');
  assert.deepEqual(open['environment'], LAUNCH.env, 'opencode calls it environment, not env');
  assert.equal(open['enabled'], true);
}

function testAConfigIsWrittenWhereTheHarnessLooks(): void {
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

function testHarnessesSharingAFileAreWrittenOnce(): void {
  const root = project();
  try {
    const groups = groupByFile(
      HARNESSES.filter((known) => known.scope === 'project'),
      root,
    );
    const paths = groups.map((group) => group.path);
    assert.equal(new Set(paths).size, paths.length, 'no file is written by two groups');

    const shared = groups.find((group) => group.path === join(root, '.mcp.json'));
    assert.ok(shared, '.mcp.json is one group');
    const names = new Set(shared.harnesses.map((harness) => harness.id));
    for (const id of ['claude-code', 'copilot-cli', 'qoder', 'command-code']) {
      assert.ok(names.has(id), `${id} reads .mcp.json and is named on that group`);
    }

    const grouped = groups.flatMap((group) => group.harnesses).length;
    assert.equal(
      grouped,
      HARNESSES.filter((known) => known.scope === 'project').length,
      'every harness is in exactly one group',
    );
  } finally {
    sweep(root);
  }
}

function testEveryHarnessHasAReadablePathOnEveryPlatform(): void {
  for (const platform of ['win32', 'darwin', 'linux'] as const) {
    for (const harness of HARNESSES) {
      const shown = displayPath(harness, platform);
      assert.ok(shown.length > 0, `${harness.id} has a path on ${platform}`);
      assert.ok(!shown.includes('\\'), `${harness.id} shows forward slashes on ${platform}`);
      if (harness.scope === 'home') {
        assert.ok(
          shown.startsWith('~/') || shown.startsWith('%APPDATA%/'),
          `${harness.id} is shown as leaving the project on ${platform}`,
        );
      }
    }
  }
}

function testNothingAlreadyInTheFileIsLost(): void {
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

function testWritingTwiceReplacesRatherThanDuplicates(): void {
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

function testAnUpgradeKeepsWhatWasPinnedByHand(): void {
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

function testAnInstallSaysWhatItLaunchedInsteadOf(): void {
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

function testTheUpgradeNoteNamesTheConfigRatherThanTheAddons(): void {
  const moved = harnessNote(
    { moved: ['node ../gdharness/build/cli.js'], written: 1, byHand: 0 },
    'npx -y gdharness@9.9.10',
  );
  assert.match(moved, /node \.\.\/gdharness\/build\/cli\.js/, 'it names what the config held');
  assert.match(moved, /npx -y gdharness@9\.9\.10/, 'and what it holds now');

  const still = harnessNote({ moved: [], written: 1, byHand: 0 }, 'npx -y gdharness@9.9.10');
  assert.match(still, /already named this version/, 'it says the config was already there');
  assert.doesNotMatch(still, /9\.9\.10 *\n? *when/, 'and claims nothing about what is running');
  assert.match(still, /Reconnect the MCP server/, 'and still says what to do');
}

function testTheUpgradeNoteNamesTheServerThatIsRunning(): void {
  const now = 'npx -y gdharness@1.0.16';
  const repinned = { moved: ['npx -y gdharness@1.0.15'], written: 1, byHand: 0 };

  const older = harnessNote(repinned, now, {
    server: { version: '1.0.13', pid: 4242 },
    isThisVersion: false,
  });
  assert.match(older, /server serving this project is gdharness 1\.0\.13 \(pid 4242\)/, older);
  assert.match(older, /config held npx -y gdharness@1\.0\.15 before this upgrade/, older);
  assert.match(older, /Reconnect the MCP server/, older);
  assert.doesNotMatch(older, /still running the server it spawned from/, older);

  const unseen = harnessNote(repinned, now, null);
  assert.match(unseen, /No gdharness server is announcing itself for this project/, unseen);
  assert.match(unseen, /config held npx -y gdharness@1\.0\.15 before this upgrade/, unseen);
  assert.match(unseen, /Reconnect the MCP server/, unseen);

  const current = harnessNote(repinned, now, {
    server: { version: '1.0.16', pid: 4242 },
    isThisVersion: true,
  });
  assert.match(current, /Nothing for the harness: .*gdharness 1\.0\.16/s, current);
  assert.doesNotMatch(current, /Reconnect/, current);

  const already = harnessNote({ moved: [], written: 1, byHand: 0 }, now, {
    server: { version: '1.0.13', pid: 4242 },
    isThisVersion: false,
  });
  assert.match(already, /already named this version/, already);
  assert.match(already, /gdharness 1\.0\.13 \(pid 4242\)/, already);

  assert.equal(new Set([older, unseen, current]).size, 3, 'the three readings give three answers');
}

function testAnAnnouncementIsReadOnlyFromTheProcessThatWroteIt(): void {
  const at = '2026-09-23T01:00:00.000Z';
  const announced: BridgeAnnouncement = {
    protocol: 1,
    host: '127.0.0.1',
    port: 6505,
    pid: 4242,
    version: '1.0.13',
    startedAt: at,
  };
  const written = Date.parse(at);
  assert.deepEqual(serverBehind(announced, written - 5_000), { version: '1.0.13', pid: 4242 }, 'the writer');
  assert.deepEqual(
    serverBehind(announced, written + 500),
    { version: '1.0.13', pid: 4242 },
    'within the second a platform gives',
  );
  assert.equal(serverBehind(announced, written + 60_000), null, 'a process that took the number afterwards');
  assert.equal(serverBehind(announced, undefined), null, 'a pid nobody holds');
}

function testTheUpgradeNoteSeparatesTheThreeWaysNothingMoved(): void {
  const now = 'npx -y gdharness@9.9.10';

  const written = harnessNote({ moved: [], written: 2, byHand: 0 }, now);
  assert.match(written, /already named this version/, 'a config that held this line says so');
  assert.match(written, /Reconnect the MCP server/, 'and a reconnect is what picks it up');

  const byHand = harnessNote({ moved: [], written: 0, byHand: 1 }, now);
  assert.match(byHand, /Run what is printed above/, 'a harness this cannot write asks for the command');
  assert.doesNotMatch(byHand, /already named this version/, 'and claims no config holds this line');

  const none = harnessNote({ moved: [], written: 0, byHand: 0 }, now);
  assert.match(none, /No harness config here names gdharness/, 'nothing found says nothing was found');
  assert.equal(
    none,
    '  2. No harness config here names gdharness, so nothing was re-pinned and there is no\n' +
      '     config for a reconnect to read. Run the command below to write one, or point your\n' +
      `     harness at  ${now}  yourself, then restart it.\n     ${ownLine('setup')}`,
    'and offers the command that writes one, naming the line to point at',
  );

  assert.equal(new Set([written, byHand, none]).size, 3, 'the three states give three answers');

  const both = harnessNote({ moved: ['node build/cli.js'], written: 1, byHand: 2 }, now);
  assert.match(both, /node build\/cli\.js/, 'the config that moved is still named');
  assert.match(
    both,
    /2 harnesses above were handed a command/,
    'and the ones it could not write are counted',
  );
  assert.match(
    harnessNote({ moved: [], written: 1, byHand: 1 }, now),
    /One harness above was handed a command/,
    'one of them reads as one',
  );
}

function testAConfigThatDoesNotParseIsLeftAlone(): void {
  const harness = harnessById('claude-code');
  assert.ok(harness, 'claude-code is in the table');
  const root = project();
  try {
    const path = projectFile(harness, root);
    const damaged = '{ this is not json';
    writeFileSync(path, damaged, 'utf8');

    assert.throws(() => connect(harness, root, LAUNCH), /not valid JSON/, 'it refuses rather than writes');
    assert.equal(readFileSync(path, 'utf8'), damaged, 'and the file is exactly as it was');
  } finally {
    sweep(root);
  }
}

function makeEveryProjectHarnessPresent(root: string): void {
  for (const harness of HARNESSES.filter((known) => known.scope === 'project')) {
    const path = configPath(harness, root);
    if (dirname(path) !== root) {
      mkdirSync(dirname(path), { recursive: true });
    } else if (harness.marker !== undefined) {
      mkdirSync(join(root, harness.marker), { recursive: true });
    } else {
      writeFileSync(path, '', 'utf8');
    }
  }
}

function testDetectionNeverReachesOutOfTheProject(): void {
  const root = project();
  try {
    makeEveryProjectHarnessPresent(root);

    const found = detect(root);
    assert.equal(
      found.length,
      HARNESSES.filter((harness) => harness.scope === 'project').length,
      'every project-scoped harness is found once its directory is there',
    );
    for (const harness of found) {
      assert.ok(
        configPath(harness, root).startsWith(root),
        `${harness.id} would be written at ${configPath(harness, root)}, outside the project`,
      );
    }

    const global = HARNESSES.filter((harness) => harness.scope === 'home');
    assert.ok(global.length > 0, 'the table has machine-wide harnesses, or this proves nothing');
    for (const harness of global) {
      assert.equal(found.includes(harness), false, `${harness.id} must never be written unasked`);
      assert.equal(
        configPath(harness, root).startsWith(root),
        false,
        `${harness.id} is only worth this test because its config is outside the project`,
      );
    }
    assert.equal(
      detectGlobal(root).every((harness) => global.includes(harness)),
      true,
    );
  } finally {
    sweep(root);
  }
}

function testEveryManualStepIsSaidOutLoud(): void {
  const named = HARNESSES.filter((harness) => harness.manual !== undefined);
  for (const harness of named) {
    const line = harness.manual ?? '';
    assert.match(line, /^[A-Z]/, `${harness.id}: the line should read as a sentence: ${line}`);
    assert.match(line, /\.$/, `${harness.id}: and end like one: ${line}`);
    assert.ok(line.length > 20, `${harness.id}: and actually say something: ${line}`);
  }
  for (const id of ['codex', 'cursor', 'vscode', 'copilot-cli', 'warp']) {
    assert.ok(
      named.some((harness) => harness.id === id),
      `${id} makes the reader do something, and should say so`,
    );
  }
}

function testEveryCandidateCarriesWhyItIsOffered(): void {
  const root = project();
  try {
    assert.equal(
      candidates(root).some((one) => one.reason === 'configured'),
      false,
      'an empty project has nothing configured in it',
    );

    makeEveryProjectHarnessPresent(root);

    const offered = candidates(root);
    const configured = offered.filter((one) => one.reason === 'configured');
    assert.equal(
      configured.length,
      HARNESSES.filter((harness) => harness.scope === 'project').length,
      'every project-scoped harness is offered once its directory is there',
    );
    for (const one of configured) {
      assert.ok(
        configPath(one.harness, root).startsWith(root),
        `${one.harness.id} is offered as a project write but would land outside it`,
      );
    }
    for (const one of offered.filter((candidate) => candidate.reason === 'machine-wide')) {
      assert.equal(one.harness.scope, 'home', `${one.harness.id} is only machine-wide if it has to be`);
      assert.equal(
        configPath(one.harness, root).startsWith(root),
        false,
        `${one.harness.id} is only worth asking about because its config is outside the project`,
      );
    }
  } finally {
    sweep(root);
  }
}

function testEveryInstalledMarkerIsUnderHome(): void {
  const marked = HARNESSES.filter((harness) => harness.home !== undefined);
  assert.ok(marked.length > 0, 'some harnesses carry a home marker, or this proves nothing');
  for (const harness of marked) {
    assert.equal(harness.scope, 'project', `${harness.id} only needs a marker if it is project-scoped`);
    assert.ok(
      !(harness.home ?? '').startsWith('/'),
      `${harness.id} names a path under home, not an absolute one`,
    );
    assert.ok(!(harness.home ?? '').includes('..'), `${harness.id} does not climb out of home`);
  }
}

function testAHarnessIsDetectedByItsOwnDirectory(): void {
  const harness = harnessById('vscode');
  assert.ok(harness, 'vscode is in the table');
  const root = project();
  try {
    assert.ok(!detect(root).includes(harness), 'an empty project detects no VS Code');
    mkdirSync(dirname(configPath(harness, root)), { recursive: true });
    assert.ok(detect(root).includes(harness), 'its directory is enough');
  } finally {
    sweep(root);
  }
}

function testAHarnessWeCannotWriteIsNeverWrittenTo(): void {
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

function testATomlConfigIsWrittenAndCarriesTheGodotPath(): void {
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

function testEveryTomlStringReadsBackAsItWasGiven(): void {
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

function testCodexMovesItsBrokenMachineWideEntryIntoTheProject(): void {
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

function testAnUnconnectedProjectIsToldTheCommandForEachHarnessFound(): void {
  const root = project();
  try {
    assert.match(unconnectedNote(root, '9.9.9', 'npx'), /no harness was found[\s\S]*--<harness>$/);
    mkdirSync(join(HOME, '.claude'));
    mkdirSync(join(HOME, '.codex'));
    assert.equal(
      unconnectedNote(root, '9.9.9', 'npx'),
      [
        'No agent is connected yet. To connect one, run:',
        `  Claude Code: npx -y gdharness@9.9.9 setup "${root}" --claude-code`,
        `  Codex CLI: npx -y gdharness@9.9.9 setup "${root}" --codex`,
      ].join('\n'),
    );
  } finally {
    sweep(root);
    sweep(join(HOME, '.claude'));
    sweep(join(HOME, '.codex'));
  }
}

function testAYamlConfigKeepsItsComments(): void {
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

function testATomlOrYamlEntrySaysWhichProjectAndEngineItNames(): void {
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

function testAConfigWeCannotEditIsDescribedRatherThanTouched(): void {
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

function testRemovingTakesOnlyOurEntry(): void {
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

function testAFileThatHeldOnlyUsIsDeleted(): void {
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

function testThereIsNothingToReportWhenWeWereNeverThere(): void {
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

const TESTS = [
  testEveryIdIsUniqueAndFindable,
  testTheLaunchIsTheSameEverywhere,
  testEachShapeIsWrittenAsItsHarnessReadsIt,
  testAConfigIsWrittenWhereTheHarnessLooks,
  testTheRunnerRunningUsIsNamedByItsPathRatherThanItsName,
  testTheRunnerIsNamedByThePathItWasStartedThrough,
  testABunEntryRunsUnderBun,
  testHarnessesSharingAFileAreWrittenOnce,
  testEveryHarnessHasAReadablePathOnEveryPlatform,
  testNothingAlreadyInTheFileIsLost,
  testWritingTwiceReplacesRatherThanDuplicates,
  testAnUpgradeKeepsWhatWasPinnedByHand,
  testAnInstallSaysWhatItLaunchedInsteadOf,
  testTheUpgradeNoteNamesTheConfigRatherThanTheAddons,
  testTheUpgradeNoteSeparatesTheThreeWaysNothingMoved,
  testTheUpgradeNoteNamesTheServerThatIsRunning,
  testAnAnnouncementIsReadOnlyFromTheProcessThatWroteIt,
  testAConfigThatDoesNotParseIsLeftAlone,
  testDetectionNeverReachesOutOfTheProject,
  testEveryCandidateCarriesWhyItIsOffered,
  testEveryManualStepIsSaidOutLoud,
  testEveryInstalledMarkerIsUnderHome,
  testAHarnessIsDetectedByItsOwnDirectory,
  testAHarnessWeCannotWriteIsNeverWrittenTo,
  testATomlConfigIsWrittenAndCarriesTheGodotPath,
  testAYamlConfigKeepsItsComments,
  testEveryTomlStringReadsBackAsItWasGiven,
  testCodexMovesItsBrokenMachineWideEntryIntoTheProject,
  testAnUnconnectedProjectIsToldTheCommandForEachHarnessFound,
  testRemovingTakesOnlyOurEntry,
  testAFileThatHeldOnlyUsIsDeleted,
  testThereIsNothingToReportWhenWeWereNeverThere,
  testAConfigWeCannotEditIsDescribedRatherThanTouched,
  testATomlOrYamlEntrySaysWhichProjectAndEngineItNames,
];

// Bun reads the home folder from the environment its process started with, so a change made here
// would leave these tests writing to the real one.
if (GIVEN_HOME === undefined) {
  const { status } = spawnSyncHidden(process.execPath, [import.meta.filename, HOME], {
    env: withHome(process.env, HOME),
    stdio: 'inherit',
  });
  sweep(HOME);
  process.exitCode = status ?? 1;
} else {
  assert.equal(homedir(), HOME, 'the home folder is the stand-in');
  for (const test of TESTS) {
    test();
  }
  console.log(`harness table tests passed for ${HARNESSES.length} harnesses`);
  process.exitCode = 0;
}
