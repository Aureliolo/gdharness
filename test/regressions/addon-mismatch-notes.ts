import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { currentRunner, runLine } from '../../src/runner.js';
import { addonMismatch, SERVER_VERSION } from '../../src/server-version.js';
import { holds } from '../support/json.js';
import { parseTextContent, textOf } from '../support/json-rpc.js';
import { ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

export async function testAProjectUpgradedUnderTheServerIsSaid(): Promise<void> {
  const project = mkdtempSync(join(tmpdir(), 'gdharness-moved-'));
  const addon = join(project, 'addons', 'gdharness_editor');
  mkdirSync(addon, { recursive: true });
  writeFileSync(join(addon, '.gdharness-version'), '99.99.99\n');

  const server = new ServerProcess({ env: { GDHARNESS_PROJECT: project } });
  try {
    await server.initialize('regression-test');

    const answered = await server.request('tools/call', { name: 'editor_status', arguments: {} });
    const said = textOf(answered);
    assert.ok(
      holds(JSON.stringify(parseTextContent(answered)), { projectIs: '99.99.99' }),
      `editor_status should say what the project has moved on to: ${said}`,
    );

    assert.match(said ?? '', /project_upgraded_under_this_server/, 'and say so on the answer');
    assert.match(said ?? '', /reconnect/i, 'and say what replaces it');
  } finally {
    await server.stop();
  }

  writeFileSync(join(addon, '.gdharness-version'), '0.0.1\n');
  const behind = new ServerProcess({ env: { GDHARNESS_PROJECT: project } });
  try {
    await behind.initialize('regression-test');
    const answered = await behind.request('tools/call', { name: 'editor_status', arguments: {} });
    const said = textOf(answered) ?? '';
    assert.ok(holds(JSON.stringify(parseTextContent(answered)), { projectIs: '0.0.1' }), said);
    assert.match(said, /project_addons_behind_this_server/, `the older direction is its own notice: ${said}`);
    assert.ok(
      said.includes(
        JSON.stringify(
          `offer to run  ${runLine(currentRunner(), SERVER_VERSION, `upgrade "${project}"`)}  in a shell`,
        ).slice(1, -1),
      ),
      `naming the remedy that works, as the command to type: ${said}`,
    );
    assert.doesNotMatch(said, /project_upgraded_under_this_server/, said);
  } finally {
    await behind.stop();
    sweep(project);
  }
}

export function testAStaleNoteKnowsWhatARestartLoads(): void {
  const onDiskOld = addonMismatch('1.1.0', '1.1.5', 'old-digest', 'new-digest', 'old-digest');
  assert.ok(
    (onDiskOld ?? '').includes(
      `run  ${runLine(currentRunner(), '1.1.5', 'upgrade')}  in a shell in the project directory, which installs the 1.1.5 addons`,
    ),
    String(onDiskOld),
  );
  assert.equal(
    (onDiskOld ?? '').includes('npx'),
    currentRunner() === 'npx',
    `the command names the runner running the server: ${String(onDiskOld)}`,
  );
  const onDiskNew = addonMismatch('1.1.0', '1.1.5', 'old-digest', 'new-digest', 'new-digest');
  assert.match(onDiskNew ?? '', /Restart it with editor_launch restart/, String(onDiskNew));
  assert.doesNotMatch(onDiskNew ?? '', /\bupgrade\b/, String(onDiskNew));
  const noProject = addonMismatch('1.1.0', '1.1.5', 'old-digest', 'new-digest');
  assert.match(noProject ?? '', /Restart it with editor_launch restart/, String(noProject));
  assert.doesNotMatch(noProject ?? '', /hidden: false/, 'an editor a server opened needs no argument');
}

export function testAStaleNoteOfAnEditorOpenedElsewhereNamesHiddenFalse(): void {
  const note = addonMismatch('1.1.0', '1.1.5', 'old-digest', 'new-digest', undefined, true);
  assert.match(note ?? '', /editor_launch restart.*pass hidden: false to accept one\./, String(note));
}
