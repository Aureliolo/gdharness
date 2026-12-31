import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { EngineUsageError } from '../../src/errors.js';
import { DEFAULT_LSP_PORT } from '../../src/lsp_client.js';
import {
  editorRecordsIn,
  LSP_WAIT_SECONDS,
  liveEditorRecords,
  lspOptionsOf,
  lspPortChoices,
  removeLeftRecords,
} from '../../src/lsp-bridge.js';
import { connect, entryBlock } from '../../src/harness-connect.js';
import { launchFor } from '../../src/harness-entry.js';
import { harnessById } from '../../src/harnesses.js';
import { isSameDirectory } from '../../src/paths.js';
import { ownLine } from '../../src/server-version.js';
import { loaderState, RUNTIME_AUTOLOAD, RUNTIME_SCRIPT, shippedLoader } from '../../src/setup.js';
import type { SpawnSyncReturns } from '../../src/spawn.js';
import { spawnSyncHidden } from '../../src/spawn.js';
import { withHome } from '../support/cli-home.js';
import { asArray, get, text } from '../support/json.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { sweep } from '../support/sweep.js';

export function testTheLspCommandFindsTheEditorsPort(): void {
  const project = mkdtempSync(join(tmpdir(), 'gdharness-lsp-records-'));
  try {
    const directory = join(project, '.godot', 'gdharness-editors');
    mkdirSync(directory, { recursive: true });
    const record = (pid: number, lspPort: number, writtenAtMs: number, protocol = 1): string =>
      JSON.stringify({ protocol, pid, lsp_port: lspPort, dap_port: 6006, written_at_ms: writtenAtMs });
    writeFileSync(join(directory, '101.json'), record(101, 6101, 5000));
    writeFileSync(join(directory, '102.json'), record(102, 6102, 9000));
    writeFileSync(join(directory, '103.json'), record(103, 6103, 7000, 2));
    writeFileSync(join(directory, '104.json'), '{"protocol": 1, "pid": 104');
    writeFileSync(join(directory, 'notes.json'), record(105, 6105, 8000));
    writeFileSync(join(directory, '106.json'), record(106, 0, 8000));
    const records = editorRecordsIn(project);
    assert.deepEqual(
      records.map((one) => [one.pid, one.lspPort]),
      [
        [102, 6102],
        [101, 6101],
      ],
      'newest first, and only the shape the addon writes',
    );
    assert.deepEqual(editorRecordsIn(join(project, 'nowhere')), [], 'a project no editor recorded');

    const startedAt = new Map([
      [101, 4000],
      [102, 11_000],
    ]);
    assert.deepEqual(
      liveEditorRecords(records, startedAt, new Map([[101, null]])).map((one) => one.pid),
      [101],
      'a process started after its record holds a reused pid',
    );
    assert.deepEqual(
      liveEditorRecords(
        records,
        new Map([
          [101, 4000],
          [102, 8500],
        ]),
        new Map([[101, '--import']]),
      ).map((one) => one.pid),
      [],
      "a gate importing the project is nobody's editor, and a command line not read is not taken as one",
    );
    assert.deepEqual(
      liveEditorRecords(records, new Map([[102, 9800]]), new Map([[102, null]])).map((one) => one.pid),
      [102],
      'started within the second some platforms round a start to',
    );

    writeFileSync(join(directory, '108.json'), record(108, 6108, 3000));
    writeFileSync(join(directory, '109.json'), record(109, 6109, 3000));
    const removed = removeLeftRecords(editorRecordsIn(project), startedAt, (pid) => pid === 109);
    assert.equal(removed, 2);
    assert.deepEqual(
      readdirSync(directory).toSorted(),
      ['101.json', '103.json', '104.json', '106.json', '109.json', 'notes.json'],
      'only the records provably left behind are deleted',
    );

    assert.deepEqual(lspPortChoices(7001, 7002, records), [{ port: 7001, from: '--port' }]);
    assert.deepEqual(lspPortChoices(undefined, 7002, records), [{ port: 7002, from: 'GDHARNESS_LSP_PORT' }]);
    const recorded = [
      { file: 'a', pid: 102, lspPort: 6102, writtenAtMs: 9000 },
      { file: 'b', pid: 101, lspPort: DEFAULT_LSP_PORT, writtenAtMs: 5000 },
    ];
    assert.deepEqual(
      lspPortChoices(undefined, null, recorded),
      [
        { port: 6102, from: 'the editor with pid 102' },
        { port: DEFAULT_LSP_PORT, from: 'the editor with pid 101' },
      ],
      'no variable leaves the editors, and the default is not tried twice',
    );
    assert.deepEqual(lspPortChoices(undefined, null, []), [
      { port: DEFAULT_LSP_PORT, from: "Godot's default" },
    ]);

    writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
    assert.deepEqual(lspOptionsOf([project, '--port', '7003', '--wait', '0'], tmpdir()), {
      projectPath: resolve(project),
      port: 7003,
      waitSeconds: 0,
    });
    assert.deepEqual(lspOptionsOf([], project), {
      projectPath: resolve(project),
      port: undefined,
      waitSeconds: LSP_WAIT_SECONDS,
    });
    for (const [args, said] of [
      [['--port', '70000'], /^--port takes a port, 1 to 65535, not 70000\.$/],
      [['--port'], /^--port takes a port, 1 to 65535, not nothing\.$/],
      [['--port', '0x1F90'], /^--port takes a port, 1 to 65535, not 0x1F90\.$/],
      [['--port', '1e3'], /^--port takes a port, 1 to 65535, not 1e3\.$/],
      [['--port', '7002.0'], /^--port takes a port, 1 to 65535, not 7002\.0\.$/],
      [['--wait', '-1'], /^--wait takes a number of seconds, not -1\.$/],
      [['--wait', ''], /^--wait takes a number of seconds, not \.$/],
      [['--wait', 'Infinity'], /^--wait takes a number of seconds, not Infinity\.$/],
      [['--verbose'], /^Unknown option --verbose\. gdharness lsp takes --port N and --wait S\.$/],
      [[project, 'other'], /^gdharness lsp takes one project, and was given .+ and other\.$/],
      [
        [join(project, '.godot')],
        /^Not a Godot project: .+ holds no project\.godot\. Run from the project directory, or name it on the command line\.$/,
      ],
    ] as const) {
      assert.throws(
        () => lspOptionsOf(args, project),
        (error: unknown) => error instanceof EngineUsageError && said.test(error.message),
        args.join(' '),
      );
    }
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

export function testCommandLineSetup(): void {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('command line setup regression skipped (Godot not found)');
    return;
  }

  const projectDir = mkdtempSync(join(tmpdir(), 'gdharness-cli-'));
  const cli = (...cliArgs: string[]): { status: number | null; stdout: string; stderr: string } => {
    const run = spawnSyncHidden(process.execPath, ['build/cli.js', ...cliArgs], {
      encoding: 'utf8',
      timeout: 180000,
      env: withHome({ ...process.env, GODOT_PATH: godotPath }, join(projectDir, '.home')),
    });
    return { status: run.status, stdout: run.stdout, stderr: run.stderr };
  };
  try {
    writeFileSync(
      join(projectDir, 'project.godot'),
      '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="CliRegression"\n',
    );

    const before = cli('doctor', projectDir);
    assert.equal(before.status, 1, `doctor fails a bare project:\n${before.stdout}${before.stderr}`);
    assert.ok(
      before.stdout
        .split(/\r?\n/)
        .includes(
          `problem: 4 addons are not installed (gdharness_editor, gdharness_runtime, auto_reload, gdharness_tests). Run  ${ownLine('setup')}`,
        ),
    );

    const setup = cli('setup', projectDir);
    assert.equal(setup.status, 0, `setup:\n${setup.stdout}${setup.stderr}`);
    assert.match(setup.stdout, /GdharnessRuntime autoload registered at /, setup.stdout);
    assert.match(setup.stdout, /No agent is connected yet[\s\S]*--<harness>\r?\n$/, setup.stdout);
    assert.doesNotMatch(setup.stdout, /Reconnect the MCP server/, setup.stdout);
    for (const addon of ['gdharness_editor', 'gdharness_runtime', 'auto_reload']) {
      assert.ok(existsSync(join(projectDir, 'addons', addon, '.gdharness-version')), `${addon} is installed`);
    }
    const written = readFileSync(join(projectDir, 'project.godot'), 'utf8');
    assert.match(written, /res:\/\/addons\/gdharness_editor\/plugin\.cfg/, 'the editor plugin is enabled');
    assert.match(written, /res:\/\/addons\/auto_reload\/plugin\.cfg/, 'and auto reload');
    const loaderEntry = /^GdharnessRuntime="res:\/\/gdharness\/loader\.gd"$/m;
    assert.match(
      written,
      loaderEntry,
      'the runtime autoload names the shipped loader, in this project alone',
    );
    assert.equal(loaderState(projectDir), 'current', 'and the loader it names is the shipped one');
    assert.match(
      setup.stdout,
      /Commit it with project\.godot/,
      'and setup says the loader is to be committed',
    );
    assert.match(
      setup.stdout,
      /^ {2}commit res:\/\/gdharness\/loader\.gd with project\.godot, since the entry names it$/m,
      'a loader that setup wrote is named as the file to commit',
    );
    assert.doesNotMatch(setup.stdout, /runtime off/, 'rather than to turn it off before an export');
    const ships =
      /^ {2}a debug export carries gdharness\/\. A check or export filter that keeps unknown top-level folders out of a debug pack has to allow it$/m;
    assert.match(setup.stdout, ships, 'and that its new folder goes into a debug export');

    const healthy = cli('doctor', projectDir, '--json');
    assert.equal(healthy.status, 0, `doctor after setup:\n${healthy.stdout}${healthy.stderr}`);
    const report: unknown = JSON.parse(healthy.stdout);
    assert.deepEqual(get(report, 'problems'), []);
    assert.equal(get(report, 'runtimeAutoload'), true);
    assert.match(
      cli('doctor', projectDir).stdout,
      /^runtime autoload: registered through res:\/\/gdharness\/loader\.gd, the loader gdharness ships$/m,
    );

    const loaderFile = join(projectDir, 'gdharness', 'loader.gd');
    writeFileSync(loaderFile, `${readFileSync(loaderFile, 'utf8')}\n# edited by hand\n`);
    const drifted = cli('doctor', projectDir);
    assert.equal(drifted.status, 1, drifted.stdout);
    assert.ok(
      drifted.stdout.includes(
        `problem: res://gdharness/loader.gd is not the loader this gdharness ships. Run  ${ownLine('setup')}  to write it again`,
      ),
      drifted.stdout,
    );
    const rewritten = cli('runtime', 'on', projectDir);
    assert.match(rewritten.stdout, /and the loader written again, since it differed/, rewritten.stdout);
    assert.doesNotMatch(rewritten.stdout, ships, 'a folder the project already ships is not news');
    assert.equal(loaderState(projectDir), 'current');
    writeFileSync(loaderFile, readFileSync(shippedLoader(), 'utf8').replaceAll('\n', '\r\n'));
    assert.equal(cli('doctor', projectDir).status, 0, 'a checkout with CRLF endings is the shipped loader');

    const turnedOff = cli('runtime', 'off', projectDir);
    assert.equal(turnedOff.status, 0, turnedOff.stdout);
    assert.match(turnedOff.stdout, /autoload removed, with res:\/\/gdharness\/loader\.gd/, turnedOff.stdout);
    assert.doesNotMatch(readFileSync(join(projectDir, 'project.godot'), 'utf8'), /GdharnessRuntime/);
    assert.equal(
      existsSync(join(projectDir, 'gdharness')),
      false,
      'the loader goes with the entry, and its folder',
    );
    assert.equal(get(JSON.parse(cli('doctor', projectDir, '--json').stdout), 'runtimeAutoload'), false);
    const backOn = cli('runtime', 'on', projectDir);
    assert.equal(backOn.status, 0, backOn.stdout);
    assert.match(backOn.stdout, ships, `runtime on bringing the folder back says so too: ${backOn.stdout}`);
    assert.match(readFileSync(join(projectDir, 'project.godot'), 'utf8'), loaderEntry);

    const projectFile = join(projectDir, 'project.godot');
    writeFileSync(
      projectFile,
      readFileSync(projectFile, 'utf8').replace(loaderEntry, `GdharnessRuntime="*res://${RUNTIME_SCRIPT}"`),
    );
    const direct = cli('doctor', projectDir);
    assert.equal(direct.status, 1, direct.stdout);
    assert.ok(
      direct.stdout.includes(
        `problem: the GdharnessRuntime autoload names the addon's own script, which a clone or an export without addons/ boots as a missing script. Run  ${ownLine('setup')}  to point it at res://gdharness/loader.gd, the loader it writes`,
      ),
      direct.stdout,
    );
    const moved = cli('runtime', 'on', projectDir);
    assert.match(moved.stdout, /autoload moved from the addon's own script to res:\/\/gdharness\/loader\.gd/);
    assert.match(readFileSync(projectFile, 'utf8'), loaderEntry);

    const bare = mkdtempSync(join(tmpdir(), 'gdharness-cli-bare-'));
    try {
      writeFileSync(
        join(bare, 'project.godot'),
        '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="NoRuntime"\n',
      );
      const withoutRuntime = cli('setup', bare, '--no-runtime');
      assert.equal(withoutRuntime.status, 0, `setup --no-runtime:\n${withoutRuntime.stdout}`);
      assert.doesNotMatch(readFileSync(join(bare, 'project.godot'), 'utf8'), /GdharnessRuntime/);
    } finally {
      sweep(bare);
    }

    const skillDirs = (): string[] =>
      ['.agents', '.claude', '.github', '.cursor', '.kiro', '.cline', '.opencode']
        .map((dir) => join(projectDir, dir, 'skills', 'gdharness'))
        .filter((path) => existsSync(path))
        .toSorted();
    const guard = join(projectDir, 'boot');
    mkdirSync(guard, { recursive: true });
    writeFileSync(
      join(guard, 'gdharness_loader.gd'),
      `extends Node\n\n\nfunc _ready() -> void:\n\tif OS.has_feature("template"):\n\t\treturn\n\tload("res://${RUNTIME_SCRIPT}")\n`,
    );
    const project = join(projectDir, 'project.godot');
    writeFileSync(
      project,
      readFileSync(project, 'utf8').replace(
        loaderEntry,
        'GdharnessRuntime="*res://boot/gdharness_loader.gd"',
      ),
    );

    const windsurf = join(projectDir, '.home', '.codeium', 'windsurf', 'mcp_config.json');
    const elsewhere = join(projectDir, '.home', 'another-project');
    mkdirSync(dirname(windsurf), { recursive: true });
    const machineWide = `${JSON.stringify(
      {
        mcpServers: {
          other: { command: 'theirs' },
          gdharness: {
            command: 'npx',
            args: ['-y', 'gdharness@1.0.0'],
            env: { GDHARNESS_PROJECT: elsewhere },
          },
        },
      },
      null,
      2,
    )}\n`;
    writeFileSync(windsurf, machineWide);

    const beforeUpgrade = skillDirs();
    const upgraded = cli('upgrade', projectDir);
    assert.equal(upgraded.status, 0, `upgrade:\n${upgraded.stdout}${upgraded.stderr}`);
    assert.equal(
      readFileSync(windsurf, 'utf8'),
      machineWide,
      'a machine-wide entry serving another project is left alone',
    );
    assert.ok(
      upgraded.stdout.includes(
        `Windsurf: left alone. Its config is machine-wide and serves ${elsewhere}. Pass --windsurf`,
      ),
      `and the upgrade says which project it serves: ${upgraded.stdout}`,
    );

    const pointed = cli('upgrade', projectDir, '--windsurf');
    assert.equal(pointed.status, 0, `upgrade --windsurf:\n${pointed.stdout}${pointed.stderr}`);
    const repointed: unknown = JSON.parse(readFileSync(windsurf, 'utf8'));
    assert.ok(
      isSameDirectory(
        text(get(repointed, 'mcpServers', 'gdharness', 'env', 'GDHARNESS_PROJECT')),
        projectDir,
      ),
      `named, the entry serves this project: ${JSON.stringify(repointed)}`,
    );
    assert.deepEqual(get(repointed, 'mcpServers', 'other'), { command: 'theirs' });
    const pointedAt = readFileSync(windsurf, 'utf8');
    assert.match(
      upgraded.stdout,
      /Nothing for the editor: this upgrade left the editor addons the same code/,
      upgraded.stdout,
    );
    assert.doesNotMatch(upgraded.stdout, /Restart/, upgraded.stdout);
    assert.match(
      readFileSync(project, 'utf8'),
      /GdharnessRuntime="\*res:\/\/boot\/gdharness_loader\.gd"/,
      'an upgrade leaves an autoload it did not write where the project put it',
    );
    assert.match(
      upgraded.stdout,
      /boot\/gdharness_loader\.gd/,
      'and names it, since being specific about five replacements and silent about this one is what cost a project a day',
    );
    writeFileSync(
      project,
      readFileSync(project, 'utf8').replace(
        /GdharnessRuntime="\*res:\/\/boot\/gdharness_loader\.gd"/,
        'GdharnessLoader="*res://boot/gdharness_loader.gd"',
      ),
    );
    const underAnotherName = cli('runtime', 'on', projectDir);
    assert.equal(underAnotherName.status, 0, `runtime on:\n${underAnotherName.stdout}`);
    assert.doesNotMatch(
      readFileSync(project, 'utf8'),
      /GdharnessRuntime=/,
      'a loader registered under another name is not joined by a second entry',
    );
    assert.match(underAnotherName.stdout, /GdharnessLoader autoload already names/, underAnotherName.stdout);
    assert.ok(
      underAnotherName.stdout.includes(
        `gdharness ships a loader that does the same: take the GdharnessLoader entry out of project.godot's [autoload] and delete res://boot/gdharness_loader.gd, then run  ${ownLine('runtime on')}  in a shell, which writes`,
      ),
      `and it says how to use the shipped loader instead: ${underAnotherName.stdout}`,
    );

    const seen = cli('doctor', projectDir);
    assert.match(
      seen.stdout,
      /runtime autoload: registered through res:\/\/boot\/gdharness_loader\.gd, as GdharnessLoader/,
      `doctor names the entry that brings it up: ${seen.stdout}`,
    );

    const off = cli('runtime', 'off', projectDir);
    assert.equal(off.status, 0, `runtime off:\n${off.stdout}${off.stderr}`);
    assert.match(off.stdout, /nothing to remove/, off.stdout);
    assert.match(
      off.stdout,
      /GdharnessLoader names res:\/\/boot\/gdharness_loader\.gd/,
      `the loader still bringing it up is said out loud: ${off.stdout}`,
    );

    writeFileSync(
      project,
      readFileSync(project, 'utf8').replace(
        /GdharnessLoader="\*res:\/\/boot\/gdharness_loader\.gd"/,
        'GdharnessRuntime="*res://boot/gdharness_loader.gd"',
      ),
    );

    rmSync(join(guard, 'gdharness_loader.gd'));
    const orphaned = cli('runtime', 'on', projectDir);
    assert.equal(orphaned.status, 0, `runtime on:\n${orphaned.stdout}${orphaned.stderr}`);
    assert.match(
      readFileSync(project, 'utf8'),
      /GdharnessRuntime="\*res:\/\/boot\/gdharness_loader\.gd"/,
      'a missing wrapper is still the project’s line to own',
    );
    assert.match(
      orphaned.stdout,
      /that file is not in this project/,
      'and the answer says the entry names nothing, rather than reading as approval',
    );
    assert.match(
      orphaned.stdout,
      /take the GdharnessRuntime entry out of project\.godot's \[autoload\] and delete res:\/\/boot\/gdharness_loader\.gd/,
      orphaned.stdout,
    );

    writeFileSync(
      project,
      readFileSync(project, 'utf8').replace(
        /GdharnessRuntime="\*res:\/\/boot\/gdharness_loader\.gd"/,
        `GdharnessRuntime="res://${RUNTIME_AUTOLOAD.path}"`,
      ),
    );
    assert.deepEqual(
      skillDirs(),
      beforeUpgrade,
      'an upgrade should write the skill where the install put it, and nowhere else',
    );
    assert.equal(get(JSON.parse(cli('doctor', projectDir, '--json').stdout), 'runtimeAutoload'), true);

    writeFileSync(join(projectDir, 'late.gd'), 'class_name LateArrival\nextends Node\n');
    const stale = cli('doctor', projectDir);
    assert.equal(stale.status, 1, 'a stale class cache is a problem');
    assert.match(stale.stdout, /class cache: stale for LateArrival/);
    assert.ok(
      stale.stdout.includes(
        `the class cache does not list LateArrival. Run project_import refresh_classes or  ${ownLine('classes')}`,
      ),
      stale.stdout,
    );
    assert.equal(cli('classes', projectDir).status, 0);
    assert.equal(cli('doctor', projectDir).status, 0, 'and rebuilding it is the cure');

    const shared = join(projectDir, '.cursor', 'mcp.json');
    mkdirSync(dirname(shared), { recursive: true });
    writeFileSync(shared, JSON.stringify({ mcpServers: { other: { command: 'theirs' } } }), 'utf8');
    const setupAgain = cli('setup', projectDir, '--cursor');
    assert.equal(setupAgain.status, 0, `setup again:\n${setupAgain.stdout}${setupAgain.stderr}`);
    assert.match(
      setupAgain.stdout,
      /GdharnessRuntime autoload already registered at /,
      'a setup over one already done says so, as the plugins do, rather than reporting a registration',
    );
    assert.doesNotMatch(
      setupAgain.stdout,
      /commit res:\/\/gdharness\/loader\.gd/,
      'and a loader already current is not asked to be committed again',
    );
    assert.ok(existsSync(join(projectDir, '.agents', 'skills', 'gdharness', 'SKILL.md')), 'the skill is in');

    assert.match(
      readFileSync(join(projectDir, '.godot', 'global_script_class_cache.cfg'), 'utf8'),
      /addons\/gdharness_tests\//,
      'setup lists the classes the test addon declares',
    );
    const removed = cli('uninstall', projectDir);
    assert.equal(removed.status, 0, `uninstall:\n${removed.stdout}${removed.stderr}`);
    assert.equal(
      readFileSync(windsurf, 'utf8'),
      pointedAt,
      'an uninstall leaves a machine-wide config as it was, even one serving this project',
    );
    assert.match(removed.stdout, /Windsurf: left alone\. Its config is machine-wide/, removed.stdout);
    for (const addon of ['gdharness_editor', 'gdharness_runtime', 'auto_reload']) {
      assert.equal(existsSync(join(projectDir, 'addons', addon)), false, `${addon} is gone`);
    }
    assert.match(
      removed.stdout,
      /removed .*[\\/]addons\r?\n/,
      'the addons directory setup made is named as removed',
    );
    assert.equal(existsSync(join(projectDir, 'addons')), false, 'and is gone, holding nothing else');
    assert.match(removed.stdout, /class list rebuilt: \d+ classes/, removed.stdout);
    const classList = readFileSync(join(projectDir, '.godot', 'global_script_class_cache.cfg'), 'utf8');
    assert.doesNotMatch(classList, /addons\/gdharness/, classList);
    const stripped = readFileSync(join(projectDir, 'project.godot'), 'utf8');
    assert.doesNotMatch(stripped, /GdharnessRuntime/, 'the autoload is gone');
    assert.equal(existsSync(join(projectDir, 'gdharness')), false, 'with the loader it named');
    assert.match(removed.stdout, /autoload removed, with res:\/\/gdharness\/loader\.gd/, removed.stdout);
    assert.doesNotMatch(stripped, /gdharness_editor\/plugin\.cfg/, 'and the editor plugin is off');
    assert.equal(existsSync(join(projectDir, '.agents')), false, 'the directory the skill made is gone');
    const theirs: unknown = JSON.parse(readFileSync(shared, 'utf8'));
    assert.deepEqual(
      get(theirs, 'mcpServers'),
      { other: { command: 'theirs' } },
      'their server survives ours',
    );

    const again = cli('uninstall', projectDir);
    assert.equal(again.status, 0, `a second uninstall:\n${again.stdout}${again.stderr}`);
    assert.match(again.stdout, /Nothing of gdharness was in this project/, 'and says so plainly');
    assert.doesNotMatch(again.stdout, /autoload removed/, 'rather than reporting work it did not do');

    const reinstalled = cli('setup', projectDir);
    assert.equal(
      reinstalled.status,
      0,
      `setup for the loader case:\n${reinstalled.stdout}${reinstalled.stderr}`,
    );
    mkdirSync(guard, { recursive: true });
    writeFileSync(
      join(guard, 'gdharness_loader.gd'),
      `extends Node\nconst RUNTIME = "res://${RUNTIME_SCRIPT}"\n`,
    );
    writeFileSync(
      project,
      readFileSync(project, 'utf8').replace(loaderEntry, 'GdharnessLoader="*res://boot/gdharness_loader.gd"'),
    );
    assert.match(
      readFileSync(project, 'utf8'),
      /GdharnessLoader=/,
      'the fixture has the loader and not our entry',
    );
    assert.equal(loaderState(projectDir), 'current', 'and the shipped loader, which nothing names now');
    const throughALoader = cli('uninstall', projectDir);
    assert.equal(
      throughALoader.status,
      0,
      `uninstall beside a loader:\n${throughALoader.stdout}${throughALoader.stderr}`,
    );
    assert.equal(existsSync(join(projectDir, 'addons')), false, 'the addons are removed');
    assert.equal(existsSync(join(projectDir, 'gdharness')), false, 'and the shipped loader nothing named');
    assert.match(throughALoader.stdout, /removed res:\/\/gdharness\/loader\.gd, which no autoload named/);
    assert.doesNotMatch(throughALoader.stdout, /GdharnessRuntime autoload removed/, throughALoader.stdout);
    assert.match(
      readFileSync(project, 'utf8'),
      /GdharnessLoader="\*res:\/\/boot\/gdharness_loader\.gd"/,
      "the loader is the project's line and stays",
    );
    assert.match(
      throughALoader.stdout,
      /GdharnessLoader names res:\/\/boot\/gdharness_loader\.gd, .*left in place\. The addon it brings up is gone now/,
      `and the answer says it stayed, and what it now brings up: ${throughALoader.stdout}`,
    );
  } finally {
    sweep(projectDir);
  }
}

function answersVersion(command: string): SpawnSyncReturns<string> {
  const options = { encoding: 'utf8' as const, timeout: 60000 };
  if (process.platform === 'win32' && command.toLowerCase().endsWith('.cmd')) {
    return spawnSyncHidden(
      process.env['ComSpec'] ?? 'cmd.exe',
      ['/d', '/s', '/c', `"${command}" --version`],
      {
        ...options,
        windowsVerbatimArguments: true,
      },
    );
  }
  return spawnSyncHidden(command, ['--version'], options);
}

export function testSetupClosesOnWhatIsLeftToDo(): void {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('setup closing words regression skipped (Godot not found)');
    return;
  }
  const projectDir = mkdtempSync(join(tmpdir(), 'gdharness-closing-'));
  const closing = (...flags: string[]): string => {
    const run = spawnSyncHidden(process.execPath, ['build/cli.js', 'setup', projectDir, ...flags], {
      encoding: 'utf8',
      timeout: 180000,
      env: { ...withHome(process.env, join(projectDir, '.home')), GODOT_PATH: godotPath },
    });
    assert.equal(run.status, 0, `${run.stdout}${run.stderr}`);
    assert.equal(
      run.stdout.includes('keep .cursor/mcp.json out of git'),
      flags.includes('--cursor'),
      run.stdout,
    );
    return run.stdout.slice(run.stdout.search(/\n(Two|Three) things/)).replaceAll('\r\n', '\n');
  };
  const said = (first: string, second: string): string =>
    `\nTwo things this cannot do for you:\n  1. ${first}\n  2. ${second}\n\nThe runtime autoload names res://gdharness/loader.gd, which brings up the runtime the runtime_*\ntools talk to in a debug build that has the addon. It does nothing in a clone without addons/,\nand a release export leaves it out. Commit it with project.godot.\n\nTo list fewer tools, set GDHARNESS_TOOLS in the server entry: lean, or families such as scene,editor.\n`;
  try {
    writeFileSync(join(projectDir, 'project.godot'), 'config_version=5\n');
    const unconnected = closing();
    const expected = said(
      'Connect an agent, with a command listed below.',
      'Restart an open editor, or open the project.',
    );
    assert.ok(unconnected.startsWith(`${expected}\n`), unconnected);
    const restarted = 'Restart an open editor, or open the project. Then editor_status should answer.';
    assert.equal(closing('--cursor'), said('Restart your agent in this folder.', restarted));
    assert.equal(
      closing('--cursor'),
      said('Reconnect the MCP server in your harness, so it spawns this version.', restarted),
    );
    if (spawnSyncHidden('git', ['init'], { cwd: projectDir, encoding: 'utf8' }).status === 0) {
      const inGit = closing('--no-connect');
      assert.match(
        inGit,
        /3\. Commit res:\/\/gdharness\/loader\.gd with project\.godot, since git does not carry it yet\./,
      );
    }
  } finally {
    sweep(projectDir);
  }
}

export function testTheWrittenConfigNamesAProgramThatStarts(): void {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('written config regression skipped (Godot not found)');
    return;
  }

  const projectDir = mkdtempSync(join(tmpdir(), 'gdharness-config-'));
  try {
    writeFileSync(
      join(projectDir, 'project.godot'),
      '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="ConfigRegression"\n',
    );

    const setup = spawnSyncHidden(process.execPath, ['build/cli.js', 'setup', projectDir, '--claude-code'], {
      encoding: 'utf8',
      timeout: 180000,
      env: withHome({ ...process.env, GODOT_PATH: godotPath }, join(projectDir, '.home')),
    });
    assert.equal(setup.status, 0, `setup --claude-code:\n${setup.stdout}${setup.stderr}`);

    const written: unknown = JSON.parse(readFileSync(join(projectDir, '.mcp.json'), 'utf8'));
    const entry = get(get(written, 'mcpServers'), 'gdharness');
    const command = text(get(entry, 'command'));
    const spawnArgs = asArray(get(entry, 'args')).map((one) => text(one));

    assert.ok(
      isAbsolute(command) && existsSync(command),
      `the runner that installed us should be named by its path, got ${command}`,
    );
    assert.match(
      spawnArgs.at(-1) ?? '',
      /^gdharness@\d+\.\d+\.\d+/,
      `and the pinned version should be the last argument, got ${JSON.stringify(spawnArgs)}`,
    );

    const started = answersVersion(command);
    assert.equal(started.status, 0, `${command} --version: ${started.error?.message ?? started.stderr}`);

    const godotForTheServer = text(get(get(entry, 'env'), 'GODOT_PATH'));
    assert.ok(
      isAbsolute(godotForTheServer) && existsSync(godotForTheServer),
      `and the engine it carries should exist, got ${godotForTheServer}`,
    );
  } finally {
    sweep(projectDir);
  }
}

export function testAHarnessIsToldHowLongACallRunsAndKeepsTheUsersOwn(): void {
  const launch = launchFor('9.9.9', '/opt/godot/godot', '/game', 'npx');
  const expected = {
    codex: ['tool_timeout_sec = 600', 'tool_timeout_sec = 45'],
    'mistral-vibe': ['tool_timeout_sec = 600', 'tool_timeout_sec = 45'],
    goose: ['timeout: 600', 'timeout: 45'],
    hermes: ['timeout: 600', 'timeout: 45'],
    'amazon-q': ['"timeout": 600000', '"timeout": 45'],
  };
  for (const [id, [fresh = '', theirs = '']] of Object.entries(expected)) {
    const harness = harnessById(id);
    assert.ok(harness, id);
    const root = mkdtempSync(join(tmpdir(), 'gdharness-timeout-'));
    const local = { ...harness, scope: 'project' as const, file: 'config' };
    const path = join(root, 'config');
    try {
      connect(local, root, launch);
      const written = readFileSync(path, 'utf8');
      assert.ok(written.includes(fresh), `${id}: ${written}`);
      writeFileSync(path, written.replace(fresh, theirs), 'utf8');
      connect(local, root, launch);
      const again = readFileSync(path, 'utf8');
      assert.ok(again.includes(theirs) && !again.includes(fresh), `${id}: ${again}`);
    } finally {
      sweep(root);
    }
  }
  const nanobot = harnessById('nanobot');
  assert.ok(nanobot);
  assert.match(entryBlock(nanobot, launch), /"toolTimeout": 600/);
}
