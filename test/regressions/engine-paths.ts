import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { mainCheckoutOf, worktreeCheckoutsOf } from '../../src/checkouts.js';
import { versionPrinted } from '../../src/command-values.js';
import { GodotLocator } from '../../src/godot-path.js';
import { recordedEnginePath } from '../../src/harness-recorded.js';
import { helperFailure, helperStep } from '../../src/helper-files.js';
import { isSameDirectory } from '../../src/paths.js';
import { VERSION_MARKER } from '../../src/project-scan.js';
import { worktreeAddonVersion } from '../../src/setup.js';
import { runHidden } from '../../src/spawn.js';
import { sweep } from '../support/sweep.js';

export async function testARelativeEnginePathIsMadeWhole(): Promise<void> {
  const before = process.env['GODOT_PATH'];
  const directory = process.cwd();
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-relative-engine-'));
  try {
    process.env['GODOT_PATH'] = join('nowhere', 'godot.exe');
    const missing = await new GodotLocator().find();
    assert.deepEqual(
      missing,
      { ok: false, named: resolve('nowhere', 'godot.exe'), reason: 'does not exist' },
      'a relative path that names nothing is named whole',
    );
    if (before === undefined || before === '') {
      console.log('relative engine path case skipped past the refusal: no GODOT_PATH');
    } else {
      process.chdir(dirname(resolve(before)));
      process.env['GODOT_PATH'] = basename(before);
      const version = versionPrinted((await runHidden(resolve(before), ['--version'])).stdout);
      assert.notEqual(version, null, 'the engine prints a version');
      const found = await new GodotLocator().find();
      assert.deepEqual(
        found,
        { ok: true, path: resolve(before), version },
        'an engine named relatively is found whole',
      );
      const forward = resolve(before).replaceAll('\\', '/');
      process.env['GODOT_PATH'] = forward;
      assert.deepEqual(
        await new GodotLocator().find(),
        { ok: true, path: forward, version },
        'an absolute engine path is kept as written',
      );
    }

    const written = join(scratch, 'error');
    assert.equal(helperFailure(written), null, 'no file is no failure');
    writeFileSync(written, '  \n');
    assert.equal(helperFailure(written), null, 'nor is an empty one');
    writeFileSync(written, 'Exception calling "Run": CreateProcessW godot.exe\r\n');
    assert.equal(helperFailure(written), 'Exception calling "Run": CreateProcessW godot.exe');
    const step = join(scratch, 'step');
    assert.equal(helperStep(step), 'the helper had not begun', 'no step is no start');
    writeFileSync(step, 'creating the gdharness desktop');
    assert.equal(helperStep(step), 'the helper was creating the gdharness desktop');
  } finally {
    process.chdir(directory);
    if (before === undefined) {
      delete process.env['GODOT_PATH'];
    } else {
      process.env['GODOT_PATH'] = before;
    }
    sweep(scratch);
  }
}

export function testAWorktreeFindsItsMainCheckoutsEngine(): void {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-worktree-'));
  try {
    const engine = join(root, 'main', '.tools', 'godot.exe');
    mkdirSync(dirname(engine), { recursive: true });
    writeFileSync(engine, '');
    const entry = join(root, 'main', '.git', 'worktrees', 'next');
    mkdirSync(entry, { recursive: true });
    writeFileSync(join(entry, 'commondir'), '../..\n');
    for (const checkout of ['main', 'next']) {
      mkdirSync(join(root, checkout, 'game'), { recursive: true });
      writeFileSync(join(root, checkout, 'game', 'project.godot'), 'config_version=5\n');
    }
    writeFileSync(
      join(root, 'main', 'game', '.mcp.json'),
      JSON.stringify({ mcpServers: { gdharness: { command: 'npx', env: { GODOT_PATH: engine } } } }),
    );
    const worktree = join(root, 'next', 'game');
    writeFileSync(join(root, 'next', '.git'), `gitdir: ${entry.replaceAll('\\', '/')}\n`);

    assert.equal(recordedEnginePath(worktree), null, 'the worktree names no engine of its own');
    const mainCheckout = mainCheckoutOf(worktree);
    assert.ok(
      mainCheckout !== null && isSameDirectory(mainCheckout, join(root, 'main', 'game')),
      `the main checkout: ${mainCheckout}`,
    );
    assert.equal(recordedEnginePath(mainCheckout), engine, "and its config's engine is the one found");
    const forward = engine.replaceAll('\\', '/');
    writeFileSync(
      join(root, 'main', 'game', '.mcp.json'),
      JSON.stringify({ mcpServers: { gdharness: { command: 'npx', env: { GODOT_PATH: forward } } } }),
    );
    assert.equal(recordedEnginePath(mainCheckout), forward, 'an absolute engine path is read as written');
    writeFileSync(
      join(root, 'main', 'game', '.mcp.json'),
      JSON.stringify({
        mcpServers: { gdharness: { command: 'npx', env: { GODOT_PATH: '../.tools/godot.exe' } } },
      }),
    );
    assert.equal(
      recordedEnginePath(mainCheckout),
      engine,
      'a relative engine path is read from the project, made whole',
    );
    assert.equal(recordedEnginePath(worktree), null, 'and still names nothing from the worktree');

    writeFileSync(join(root, 'next', '.git'), 'gitdir: ../main/.git/worktrees/next\n');
    const relativeMain = mainCheckoutOf(worktree);
    assert.ok(
      relativeMain !== null && isSameDirectory(relativeMain, join(root, 'main', 'game')),
      `a relative pointer is read from the worktree: ${relativeMain}`,
    );

    assert.equal(mainCheckoutOf(join(root, 'main', 'game')), null, 'the main checkout is no worktree');

    writeFileSync(join(entry, 'gitdir'), `${join(root, 'next', '.git').replaceAll('\\', '/')}\n`);
    const absolute = worktreeCheckoutsOf(join(root, 'main', 'game'));
    assert.ok(
      absolute.length === 1 && isSameDirectory(absolute[0] ?? '', worktree),
      `the main checkout names its worktree's project: ${JSON.stringify(absolute)}`,
    );
    writeFileSync(join(entry, 'gitdir'), '../../../../next/.git\n');
    const relativeOnes = worktreeCheckoutsOf(join(root, 'main', 'game'));
    assert.ok(
      relativeOnes.length === 1 && isSameDirectory(relativeOnes[0] ?? '', worktree),
      `and from a relative gitdir: ${JSON.stringify(relativeOnes)}`,
    );
    assert.deepEqual(worktreeCheckoutsOf(worktree), [], 'a worktree lists none of its own');
    rmSync(join(root, 'next', 'game', 'project.godot'));
    assert.deepEqual(worktreeCheckoutsOf(join(root, 'main', 'game')), [], 'nor one without the project');
    writeFileSync(join(root, 'next', 'game', 'project.godot'), 'config_version=5\n');
    rmSync(join(root, 'main', 'game', 'project.godot'));
    assert.equal(mainCheckoutOf(worktree), null, 'a main checkout without the project');
    writeFileSync(join(root, 'main', 'game', 'project.godot'), 'config_version=5\n');
    writeFileSync(join(entry, 'commondir'), '../../../bare.git\n');
    assert.equal(mainCheckoutOf(worktree), null, 'a bare repository has no checkout');

    const addon = join(worktree, 'addons', 'gdharness_editor');
    mkdirSync(addon, { recursive: true });
    assert.equal(worktreeAddonVersion(worktree), null, 'an addon with no marker');
    writeFileSync(join(addon, VERSION_MARKER), '1.2.3\n');
    assert.equal(worktreeAddonVersion(worktree), '1.2.3', 'the marked version');
    rmSync(join(worktree, 'project.godot'));
    assert.equal(worktreeAddonVersion(worktree), undefined, 'a worktree being removed reads as none');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
