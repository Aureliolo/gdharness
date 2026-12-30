import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { reportConnection } from '../../src/cli/connections.js';
import { doctorReport } from '../../src/cli/doctor.js';
import { groupByFile } from '../../src/harness-detection.js';
import { harnessById } from '../../src/harnesses.js';
import { ownLine } from '../../src/server-version.js';
import { RUNTIME_AUTOLOAD, writeLoader } from '../../src/setup.js';
import { spawnSyncHidden } from '../../src/spawn.js';
import { countGoneFilesOf, encodedUidCache, mendBeforeStart } from '../../src/uid-cache.js';
import { withHome } from '../support/cli-home.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { sweep } from '../support/sweep.js';

function printedBy(act: () => void): string {
  const said: string[] = [];
  const log = console.log;
  console.log = (line: string): void => {
    said.push(line);
  };
  try {
    act();
  } finally {
    console.log = log;
  }
  return said.join('\n');
}

function cli(
  project: string,
  command: string,
  ...flags: string[]
): { status: number | null; stdout: string; stderr: string } {
  return cliAtHome(join(project, '.home'), project, command, ...flags);
}

function cliAtHome(
  home: string,
  project: string,
  command: string,
  ...flags: string[]
): { status: number | null; stdout: string; stderr: string } {
  return spawnSyncHidden(
    process.execPath,
    [join(process.cwd(), 'build', 'cli.js'), command, project, ...flags],
    { encoding: 'utf8', timeout: 60000, env: withHome(process.env, home) },
  );
}

export function testDoctorReportForABugNamesNoLocalPath(): void {
  const project = mkdtempSync(join(tmpdir(), 'gdharness-report-'));
  try {
    writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
    writeFileSync(join(project, '.mcp.json'), JSON.stringify({ mcpServers: { gdharness: {} } }));
    for (const flags of [['--report'], ['--report', '--json']]) {
      const { stdout } = cli(project, 'doctor', ...flags);
      assert.ok(stdout.includes('<project>'), stdout);
      assert.ok(!stdout.includes(basename(project)), stdout);
    }
    const refused = cli(project, 'uninstall', '--dry-run');
    assert.equal(refused.status, 2, refused.stderr);
    assert.match(refused.stderr, /--dry-run is a flag of setup alone, so nothing was done/);
    assert.ok(existsSync(join(project, '.mcp.json')), 'and nothing was taken out');
  } finally {
    sweep(project);
  }
}

export function testADryRunOfSetupWritesNothing(): void {
  if (!resolveGodotPath()) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('setup dry run regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(tmpdir(), 'gdharness-dry-run-'));
  const home = mkdtempSync(join(tmpdir(), 'gdharness-dry-run-home-'));
  try {
    const settings = 'config_version=5\n';
    writeFileSync(join(project, 'project.godot'), settings);
    const ran = cliAtHome(home, project, 'setup', '--dry-run', '--qwen');
    assert.equal(ran.status, 0, ran.stderr);
    assert.match(ran.stdout, /install addons\/gdharness_editor/);
    assert.match(ran.stdout, /Qwen Code: would add this to .*settings\.json/);
    assert.match(ran.stdout, /"GDHARNESS_PROJECT"/);
    assert.deepEqual(readdirSync(project), ['project.godot']);
    assert.equal(readFileSync(join(project, 'project.godot'), 'utf8'), settings);
  } finally {
    sweep(project);
    sweep(home);
  }
}

export function testDoctorNamesTheAgentConfigsOfAProject(): void {
  const project = mkdtempSync(join(tmpdir(), 'gdharness-agents-'));
  try {
    writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
    const none = cli(project, 'doctor');
    assert.ok(
      none.stdout.includes(
        `\nagent config: no agent of this project is connected. Run  ${ownLine(`setup "${project}" --<harness>`)}\n`,
      ),
      none.stdout,
    );

    const config = join(project, '.mcp.json');
    writeFileSync(config, JSON.stringify({ mcpServers: { gdharness: { command: 'npx' } } }));
    const one = cli(project, 'doctor');
    assert.ok(one.stdout.includes(`\nagent config holding gdharness: ${config}\n`), one.stdout);
    assert.equal(one.status, none.status, 'the line is not a problem');
  } finally {
    sweep(project);
  }
}

export function testSetupAsksForTheLoaderItWroteToBeCommitted(): void {
  const project = mkdtempSync(join(tmpdir(), 'gdharness-commit-loader-'));
  const env = { ...process.env };
  delete env['GIT_DIR'];
  delete env['GIT_WORK_TREE'];
  delete env['GIT_INDEX_FILE'];
  const exitCode = process.exitCode;
  try {
    if (spawnSyncHidden('git', ['init'], { cwd: project, env, encoding: 'utf8' }).status !== 0) {
      console.log('loader commit regression skipped (no git)');
      return;
    }
    writeLoader(project);
    writeFileSync(join(project, 'other.gd'), 'extends Node\n');
    writeFileSync(
      join(project, 'project.godot'),
      `config_version=5\n\n[autoload]\n\n${RUNTIME_AUTOLOAD.name}="res://${RUNTIME_AUTOLOAD.path}"\nOther="*res://other.gd"\n`,
    );
    const loader = /problem: the GdharnessRuntime autoload names res:\/\/gdharness\/loader\.gd, which git/;
    const other = /problem: the Other autoload names res:\/\/other\.gd, which git does not carry/;

    let held = false;
    const wrote = printedBy(() => {
      held = doctorReport(project, { settingUp: true }).commitLoader;
    });
    assert.equal(held, true, wrote);
    assert.doesNotMatch(wrote, loader);
    assert.match(wrote, other);

    const read = printedBy(() => {
      held = doctorReport(project).commitLoader;
    });
    assert.equal(held, false, read);
    assert.match(read, loader);
    assert.match(read, other);
  } finally {
    process.exitCode = exitCode ?? 0;
    sweep(project);
  }
}

export function testOnlyAFirstWriteOfAConfigAsksForApproval(): void {
  const project = mkdtempSync(join(tmpdir(), 'gdharness-approval-'));
  try {
    const harness = harnessById('claude-code');
    assert.ok(harness !== undefined);
    const [group] = groupByFile([harness], project);
    assert.ok(group !== undefined);
    const launch = { command: 'npx', args: [], env: {} };
    const upgrade = (): string =>
      printedBy(() => {
        reportConnection(group, launch, project, { upgrading: true });
      });
    assert.match(upgrade(), /written [\s\S]*Approve the server/);
    const replaced = upgrade();
    assert.match(replaced, /replaced /);
    assert.doesNotMatch(replaced, /Approve the server/);
    const setup = printedBy(() => {
      reportConnection(group, launch, project);
    });
    assert.match(setup, /replaced [\s\S]*Approve the server/);
  } finally {
    sweep(project);
  }
}

export function testUninstallCountsItsOwnFilesInTheUidCacheLine(): void {
  const project = mkdtempSync(join(tmpdir(), 'gdharness-counted-'));
  const write = process.stderr.write.bind(process.stderr);
  const reset = countGoneFilesOf((path) => path.startsWith('res://addons/gdharness_editor/'));
  try {
    writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
    mkdirSync(join(project, '.godot'));
    const cache = join(project, '.godot', 'uid_cache.bin');
    writeFileSync(
      cache,
      encodedUidCache([
        [1n, 'res://addons/gdharness_editor/plugin.gd'],
        [2n, 'res://gone.gd'],
        [3n, 'res://addons/gdharness_editor/bridge_client.gd'],
      ]),
    );
    const said: string[] = [];
    process.stderr.write = (line: string): boolean => {
      said.push(line);
      return true;
    };
    mendBeforeStart(['--path', project], undefined);
    process.stderr.write = write;
    assert.deepEqual(said, [
      `uid cache: dropped what names a file gone from ${cache}: res://gone.gd, 2 of gdharness's own scripts\n`,
    ]);
  } finally {
    process.stderr.write = write;
    reset();
    sweep(project);
  }
}

export function testUninstallDeletesItsOwnFilesUnderDotGodot(): void {
  const project = mkdtempSync(join(tmpdir(), 'gdharness-leftovers-'));
  try {
    writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
    const engine = join(project, '.godot');
    for (const folder of ['gdharness', 'gdharness-editors', 'gdharness-writes', 'editor']) {
      mkdirSync(join(engine, folder), { recursive: true });
    }
    writeFileSync(join(engine, 'gdharness-boot.json'), '{}');
    const removed = cli(project, 'uninstall');
    assert.equal(removed.status, 0, removed.stdout);
    for (const name of ['gdharness', 'gdharness-boot.json', 'gdharness-editors', 'gdharness-writes']) {
      assert.ok(removed.stdout.includes(`removed ${join(engine, name)}\n`), removed.stdout);
      assert.equal(existsSync(join(engine, name)), false, name);
    }
    assert.ok(existsSync(join(engine, 'editor')), "the engine's own folder stays");
  } finally {
    sweep(project);
  }
}
