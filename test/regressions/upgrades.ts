import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { ownLine, SERVER_VERSION } from '../../src/server-version.js';
import { editorUpgradeNote, installAddons, loaderState, RUNTIME_AUTOLOAD } from '../../src/setup.js';
import { spawnSyncHidden } from '../../src/spawn.js';
import { withHome } from '../support/cli-home.js';
import { get, text } from '../support/json.js';
import { standInEngine } from '../support/regression/playing-editor.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { sweep } from '../support/sweep.js';

export function testAnUpgradeReadsTheEngineOutOfTheConfigItRewrites(): void {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('config engine path regression skipped (Godot not found)');
    return;
  }
  const projectDir = mkdtempSync(join(tmpdir(), 'gdharness-vendored-'));
  const { GODOT_PATH: _path, GODOT: _godot, PATH: _search, Path: _windowsPath, ...blind } = process.env;
  const cli = (...cliArgs: string[]): { status: number | null; output: string } => {
    const run = spawnSyncHidden(process.execPath, ['build/cli.js', ...cliArgs], {
      encoding: 'utf8',
      timeout: 180000,
      env: withHome(blind, join(projectDir, '.home')),
    });
    return { status: run.status, output: `${run.stdout}${run.stderr}` };
  };
  try {
    writeFileSync(
      join(projectDir, 'project.godot'),
      '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Vendored"\n',
    );
    const mcp = join(projectDir, '.mcp.json');
    writeFileSync(
      mcp,
      `${JSON.stringify(
        {
          mcpServers: {
            gdharness: {
              command: 'npx',
              args: ['-y', 'gdharness@0.0.1'],
              env: { GODOT_PATH: godotPath, GDHARNESS_PROJECT: projectDir },
            },
          },
        },
        null,
        2,
      )}\n`,
    );
    const nothing = cli('upgrade', projectDir);
    assert.notEqual(nothing.status, 0, `with no addons there is nothing to upgrade: ${nothing.output}`);
    assert.ok(
      nothing.output.includes(
        `gdharness is not installed in ${projectDir}. Run  ${ownLine(`setup ${projectDir}`)}  instead.`,
      ),
      nothing.output,
    );

    const first = cli('setup', projectDir, '--no-connect');
    assert.equal(first.status, 0, `setup should find the engine in the config: ${first.output}`);
    const digestMarker = join(projectDir, 'addons', 'gdharness_editor', '.gdharness-digest');
    assert.ok(existsSync(digestMarker), 'setup should have written the digest it is removed from here');
    rmSync(digestMarker);
    for (const addon of ['gdharness_editor', 'gdharness_runtime', 'auto_reload']) {
      const marker = join(projectDir, 'addons', addon, '.gdharness-version');
      assert.ok(existsSync(marker), `setup should have written the marker removed here for ${addon}`);
      rmSync(marker);
    }
    rmSync(join(projectDir, 'addons', 'gdharness_tests'), { recursive: true });

    const worktrees = mkdtempSync(join(tmpdir(), 'gdharness-vendored-worktrees-'));
    const behind = join(worktrees, 'behind');
    const level = join(worktrees, 'level');
    for (const [checkout, marked] of [
      [behind, '1.1.32'],
      [level, SERVER_VERSION],
    ] as const) {
      const entry = join(projectDir, '.git', 'worktrees', basename(checkout));
      mkdirSync(entry, { recursive: true });
      writeFileSync(join(entry, 'gitdir'), `${join(checkout, '.git')}\n`);
      mkdirSync(join(checkout, 'addons', 'gdharness_runtime'), { recursive: true });
      writeFileSync(join(checkout, 'project.godot'), 'config_version=5\n');
      writeFileSync(join(checkout, 'addons', 'gdharness_runtime', '.gdharness-version'), `${marked}\n`);
    }
    const upgraded = cli('upgrade', projectDir);
    rmSync(join(projectDir, '.git'), { recursive: true, force: true });
    rmSync(worktrees, { recursive: true, force: true });
    assert.equal(
      upgraded.status,
      0,
      `upgrade should not refuse for a path it is holding: ${upgraded.output}`,
    );
    assert.ok(
      upgraded.output.includes(`  ${behind}: 1.1.32. Run  ${ownLine(`upgrade ${behind}`)}`),
      `a worktree whose addons trail is named with the command that upgrades it: ${upgraded.output}`,
    );
    assert.ok(!upgraded.output.includes(level), `and one already on this version is not: ${upgraded.output}`);
    assert.match(upgraded.output, /an unmarked copy -> /, upgraded.output);
    assert.match(upgraded.output, /replaced .*gdharness_editor/, upgraded.output);
    assert.match(
      upgraded.output,
      /^installed .*gdharness_tests\n {2}addons\/gdharness_tests\/ is new to this project: a \.gitignore entry or export filter naming gdharness's addons one by one has to name it too$/m,
      upgraded.output,
    );
    assert.equal(
      [...upgraded.output.matchAll(/is new to this project/g)].length,
      1,
      `and only it: ${upgraded.output}`,
    );
    assert.match(
      upgraded.output,
      /2\. Nothing for the editor: none of this project is running, and the next one opened loads\n\s+these addons\./,
      upgraded.output,
    );
    assert.doesNotMatch(upgraded.output, /Restart/, upgraded.output);
    assert.ok(existsSync(digestMarker), 'and the upgrade writes the digest back');
    assert.equal(
      text(get(JSON.parse(readFileSync(mcp, 'utf8')), 'mcpServers', 'gdharness', 'env', 'GODOT_PATH')),
      godotPath,
      'the engine path should come through the rewrite unchanged',
    );

    rmSync(mcp);
    const refused = cli('classes', projectDir);
    assert.notEqual(
      refused.status,
      0,
      `with nothing recording the engine it should refuse: ${refused.output}`,
    );
    assert.match(refused.output, /No Godot executable found/, refused.output);
  } finally {
    sweep(projectDir);
  }
}

export function testAnUpgradeRestartsOnlyAnEditorThatIsOpen(): void {
  assert.match(
    editorUpgradeNote(true, [41]),
    /^ {2}2\. Nothing for the editor: this upgrade left the editor addons the same code/,
  );
  assert.equal(
    editorUpgradeNote(false, []),
    '  2. Nothing for the editor: none of this project is running, and the next one opened loads\n     these addons.',
  );
  assert.equal(
    editorUpgradeNote(false, [41]),
    '  2. The open editor (pid 41) is still running the addons loaded at startup. Once the MCP server is\n     reconnected, restart with the editor_launch restart tool, which closes and reopens\n     the window.',
  );
  assert.match(
    editorUpgradeNote(false, [41, 57]),
    /^ {2}2\. The open editors \(pids 41, 57\) are still running/,
  );
  assert.match(
    editorUpgradeNote(false, null),
    /^ {2}2\. An editor of this project that is open is still running/,
  );
}

export function testAnUpgradeOfUnchangedAddonsStartsNoEngine(): void {
  const projectDir = mkdtempSync(join(tmpdir(), 'gdharness-same-upgrade-'));
  const cli = (): { status: number | null; output: string } => {
    const run = spawnSyncHidden(process.execPath, ['build/cli.js', 'upgrade', projectDir], {
      encoding: 'utf8',
      timeout: 120000,
      env: { ...withHome(process.env, join(projectDir, '.home')), GODOT_PATH: standInEngine() },
    });
    return { status: run.status, output: `${run.stdout}${run.stderr}` };
  };
  try {
    writeFileSync(
      join(projectDir, 'project.godot'),
      [
        'config_version=5',
        '',
        '[application]',
        'config/name="Same"',
        '',
        '[autoload]',
        `${RUNTIME_AUTOLOAD.name}="res://${RUNTIME_AUTOLOAD.path}"`,
        '',
        '[editor_plugins]',
        'enabled=PackedStringArray("res://addons/gdharness_editor/plugin.cfg", "res://addons/auto_reload/plugin.cfg")',
        '',
      ].join('\n'),
    );
    installAddons(projectDir);
    const same = cli();
    assert.equal(same.status, 0, `no engine step runs: ${same.output}`);
    assert.match(same.output, /class list: left as it was, since the addons are the same code/, same.output);
    assert.equal(loaderState(projectDir), 'current', 'the loader is still written');

    const plugin = join(projectDir, 'addons', 'gdharness_editor', 'plugin.cfg');
    writeFileSync(plugin, `${readFileSync(plugin, 'utf8')}\n; edited\n`);
    const changed = cli();
    assert.notEqual(changed.status, 0, `changed code asks the engine: ${changed.output}`);
    assert.match(changed.output, /rebuilding the class list/, changed.output);
  } finally {
    sweep(projectDir);
  }
}

export function testACodexConfigAloneNamesTheEngineForUpgradeAndUninstall(): void {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('codex engine path regression skipped (Godot not found)');
    return;
  }
  const projectDir = mkdtempSync(join(tmpdir(), 'gdharness-codex-engine-'));
  const { GODOT_PATH: _path, GODOT: _godot, PATH: _search, Path: _windowsPath, ...blind } = process.env;
  const cli = (env: NodeJS.ProcessEnv, ...cliArgs: string[]): void => {
    const run = spawnSyncHidden(process.execPath, ['build/cli.js', ...cliArgs], {
      encoding: 'utf8',
      timeout: 180000,
      env: withHome(env, join(projectDir, '.home')),
    });
    assert.equal(run.status, 0, `${cliArgs.join(' ')}: ${run.stdout}${run.stderr}`);
  };
  try {
    writeFileSync(join(projectDir, 'project.godot'), 'config_version=5\n');
    cli({ ...blind, GODOT_PATH: godotPath }, 'setup', projectDir, '--codex');
    rmSync(join(projectDir, 'addons', 'gdharness_editor', '.gdharness-digest'));
    cli(blind, 'upgrade', projectDir);
    cli(blind, 'uninstall', projectDir);
    assert.ok(!existsSync(join(projectDir, 'addons')), 'uninstall took the addons out');
  } finally {
    sweep(projectDir);
  }
}

export function testAnUninstallWithNothingForTheEngineAsksForNone(): void {
  const projectDir = mkdtempSync(join(tmpdir(), 'gdharness-config-only-'));
  const { GODOT_PATH: _path, GODOT: _godot, PATH: _search, Path: _windowsPath, ...blind } = process.env;
  const home = join(projectDir, '.home');
  const windsurf = join(home, '.codeium', 'windsurf', 'mcp_config.json');
  try {
    writeFileSync(join(projectDir, 'project.godot'), 'config_version=5\n');
    mkdirSync(dirname(windsurf), { recursive: true });
    writeFileSync(
      windsurf,
      JSON.stringify({
        mcpServers: {
          other: { command: 'theirs' },
          gdharness: { command: 'npx', env: { GDHARNESS_PROJECT: projectDir } },
        },
      }),
    );
    const run = spawnSyncHidden(process.execPath, ['build/cli.js', 'uninstall', projectDir, '--windsurf'], {
      encoding: 'utf8',
      timeout: 120000,
      env: withHome(blind, home),
    });
    assert.equal(run.status, 0, `${run.stdout}${run.stderr}`);
    assert.deepEqual(get(JSON.parse(readFileSync(windsurf, 'utf8')), 'mcpServers'), {
      other: { command: 'theirs' },
    });
  } finally {
    sweep(projectDir);
  }
}
