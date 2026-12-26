import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { type BridgeAnnouncement, serverBehind } from '../../src/bridge-announce.js';
import { harnessNote, unconnectedNote } from '../../src/harness-notes.js';
import { ownLine } from '../../src/server-version.js';
import { sweep } from '../support/sweep.js';
import { HOME, project } from './rig.js';

export function testTheUpgradeNoteNamesTheConfigRatherThanTheAddons(): void {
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

export function testTheUpgradeNoteNamesTheServerThatIsRunning(): void {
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

export function testAnAnnouncementIsReadOnlyFromTheProcessThatWroteIt(): void {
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

export function testTheUpgradeNoteSeparatesTheThreeWaysNothingMoved(): void {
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

export function testAnUnconnectedProjectIsToldTheCommandForEachHarnessFound(): void {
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
