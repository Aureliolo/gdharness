import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { commandProjectRefusal, isGodotProject, notAGodotProject } from '../../src/paths.js';
import { ownLine } from '../../src/server-version.js';
import { spawnSyncHidden } from '../../src/spawn.js';
import { withHome } from '../support/cli-home.js';
import { asArray, get, text } from '../support/json.js';
import { withStdioServer } from '../support/regression/stdio-server.js';
import { sweep } from '../support/sweep.js';

export async function testAFolderNamedProjectGodotIsNoProject(): Promise<void> {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-folder-project-'));
  try {
    const folder = join(root, 'folder');
    const empty = join(root, 'empty');
    const real = join(root, 'real');
    mkdirSync(join(folder, 'project.godot'), { recursive: true });
    mkdirSync(empty);
    mkdirSync(real);
    writeFileSync(join(real, 'project.godot'), 'config_version=5\n');
    const folderWhy = 'holds a folder named project.godot where the project file belongs';
    assert.deepEqual(
      [notAGodotProject(folder), notAGodotProject(empty), notAGodotProject(real)],
      [folderWhy, 'holds no project.godot', null],
    );
    assert.deepEqual([isGodotProject(folder), isGodotProject(real)], [false, true]);
    const refusal = `Not a Godot project: ${folder} ${folderWhy}. Run from the project directory, or name it on the command line.`;
    assert.equal(commandProjectRefusal(folder), refusal);
    assert.equal(commandProjectRefusal(real), null);

    await withStdioServer(async (call) => {
      const said = await call('project_info', { projectPath: folder });
      assert.ok(said.startsWith(`Not a Godot project: ${folder} ${folderWhy}.`), said);
      const known = await call('project_info', { projectPath: real });
      assert.doesNotMatch(known, /Not a Godot project/, known);
    });

    const ran = spawnSyncHidden(process.execPath, [join(process.cwd(), 'build', 'cli.js'), 'test'], {
      cwd: folder,
      encoding: 'utf8',
    });
    assert.equal(ran.status, 2, `${ran.stdout}${ran.stderr}`);
    assert.ok(`${ran.stdout}${ran.stderr}`.includes(refusal), `${ran.stdout}${ran.stderr}`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

export function testProjectDefaultsToTheWorkingDirectory(): void {
  const sandbox = mkdtempSync(join(tmpdir(), 'gdharness-cwd-'));
  const project = join(sandbox, 'game');
  const elsewhere = join(sandbox, 'not-a-project');
  const cli = (cwd: string): { status: number | null; output: string } => {
    const run = spawnSyncHidden(process.execPath, [join(process.cwd(), 'build', 'cli.js'), 'doctor'], {
      encoding: 'utf8',
      cwd,
      timeout: 60000,
      env: withHome(process.env, join(sandbox, 'home')),
    });
    return { status: run.status, output: `${run.stdout}${run.stderr}` };
  };
  try {
    mkdirSync(project, { recursive: true });
    mkdirSync(elsewhere, { recursive: true });
    writeFileSync(join(project, 'project.godot'), 'config_version=5\n');

    const here = cli(project);
    assert.match(
      here.output,
      /4 addons are not installed \(gdharness_editor, /,
      `doctor with no argument should report on the directory it ran in: ${here.output}`,
    );

    const flagged = spawnSyncHidden(
      process.execPath,
      [join(process.cwd(), 'build', 'cli.js'), 'doctor', '--json'],
      { encoding: 'utf8', cwd: project, timeout: 60000, env: withHome(process.env, join(sandbox, 'home')) },
    );
    const report: unknown = JSON.parse(flagged.stdout);
    assert.equal(
      basename(text(get(report, 'projectPath'))),
      'game',
      `a flag is not a path: ${flagged.stdout}${flagged.stderr}`,
    );
    assert.ok(
      asArray(get(report, 'problems')).length > 0,
      'and the report is about that project, not an empty answer',
    );

    const run = (line: readonly string[]) =>
      spawnSyncHidden(process.execPath, [join(process.cwd(), 'build', 'cli.js'), ...line], {
        encoding: 'utf8',
        cwd: project,
        timeout: 60000,
        env: withHome(process.env, join(sandbox, 'home')),
      });
    const help = run(['help']).stdout;
    for (const flag of ['--no-runtime', '--no-connect', '--no-skill', '--yes', '--json']) {
      assert.ok(help.includes(flag), `gdharness help, which the refusal names, lists ${flag}: ${help}`);
    }
    assert.match(run(['harnesses']).stdout, /--cursor/, 'and gdharness harnesses lists the harness flags');
    for (const [typo, offered] of [
      [['setup', '--curser'], ' Did you mean --cursor?'],
      [['doctor', '--jsonn'], ' Did you mean --json?'],
      [['uninstall', '--claude'], ' Did you mean --claude-code?'],
      [['setup', '--zzzz'], ''],
    ] as const) {
      const refused = run(typo);
      assert.equal(
        refused.stderr.trim(),
        `gdharness: Unknown option ${typo[1]}.${offered} ${ownLine('help')}  lists each command's flags, and  ${ownLine('harnesses')}  lists the harness flags.`,
        `${typo.join(' ')} should be refused, naming where the flags are listed`,
      );
      assert.equal(refused.status, 2, 'as a usage error');
      assert.ok(
        !existsSync(join(project, 'addons')),
        `${typo.join(' ')} should have written nothing before refusing`,
      );
    }
    for (const asked of [
      ['doctor', '--help'],
      ['setup', '-h'],
      ['runtime', '--help'],
      ['test', '--help'],
    ]) {
      const answered = run(asked);
      assert.equal(answered.status, 0, `${asked.join(' ')} should succeed: ${answered.stderr}`);
      assert.equal(answered.stdout, help, `${asked.join(' ')} should print gdharness help`);
      assert.ok(!existsSync(join(project, 'addons')), `${asked.join(' ')} should have written nothing`);
    }
    assert.equal(
      run(['runtime']).stderr.trim(),
      `gdharness: gdharness runtime takes on or off. Example: ${ownLine('runtime on path/to/project')}`,
    );
    assert.equal(
      run(['runtime', 'maybe']).stderr.trim(),
      `gdharness: gdharness runtime takes on or off, not maybe. Example: ${ownLine('runtime on path/to/project')}`,
    );

    const nowhere = cli(elsewhere);
    assert.match(
      nowhere.output,
      /Not a Godot project/,
      `and refuse where there is no project.godot: ${nowhere.output}`,
    );
    assert.equal(nowhere.status, 2, 'as a usage error rather than a project with problems');
  } finally {
    sweep(sandbox);
  }
}
