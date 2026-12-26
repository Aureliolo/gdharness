import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { ownLine } from '../../src/server-version.js';
import type { ProjectReport } from '../../src/setup.js';
import {
  ADDONS,
  autoloadIsOurs,
  inspectProject,
  RUNTIME_AUTOLOAD,
  RUNTIME_SCRIPT,
  shippedLoader,
} from '../../src/setup.js';
import type { SpawnSyncReturns } from '../../src/spawn.js';
import { spawnSyncHidden } from '../../src/spawn.js';
import { withHome } from '../support/cli-home.js';
import { asArray, get, text } from '../support/json.js';
import { sweep } from '../support/sweep.js';

export function testAnAutoloadGitWillNotCarry(): void {
  const project = mkdtempSync(join(tmpdir(), 'gdharness-ignored-'));
  // A git hook in a linked worktree exports these, and git reads them before the working
  // directory: `git init` would set `core.bare` on the repository the suite was run from.
  const env = { ...process.env };
  delete env['GIT_DIR'];
  delete env['GIT_WORK_TREE'];
  delete env['GIT_INDEX_FILE'];
  const git = (...gitArgs: string[]): SpawnSyncReturns<string> =>
    spawnSyncHidden('git', gitArgs, { cwd: project, encoding: 'utf8', timeout: 60000, env });
  const doctor = (where: string, ...more: string[]): SpawnSyncReturns<string> =>
    spawnSyncHidden(process.execPath, [join(process.cwd(), 'build', 'cli.js'), 'doctor', ...more], {
      encoding: 'utf8',
      cwd: where,
      timeout: 60000,
      env: withHome(env, join(project, '.home')),
    });
  const report = (where: string): unknown => JSON.parse(doctor(where, '--json').stdout);
  const troubles = (where: string): string[] =>
    asArray(get(report(where), 'problems'))
      .map(text)
      .filter((problem) => problem.includes('autoload names'));
  const ignoredOf = (where: string): unknown => get(report(where), 'ignoredAutoloads');
  try {
    if (git('init').status !== 0) {
      console.log('autoload tracking regression skipped (no git)');
      return;
    }
    writeFileSync(join(project, '.gitignore'), 'addons/\n');
    writeFileSync(
      join(project, 'project.godot'),
      'config_version=5\n\n[autoload]\n\nIgnored="*res://addons/thing/autoload.gd"\n' +
        'NeverAdded="*res://scripts/forgotten.gd"\n' +
        'Committed="*res://scripts/loader.gd"\n',
    );
    mkdirSync(join(project, 'addons', 'thing'), { recursive: true });
    mkdirSync(join(project, 'scripts'), { recursive: true });
    writeFileSync(join(project, 'addons', 'thing', 'autoload.gd'), 'extends Node\n');
    writeFileSync(join(project, 'scripts', 'forgotten.gd'), 'extends Node\n');
    writeFileSync(join(project, 'scripts', 'loader.gd'), 'extends Node\n');
    assert.equal(git('add', 'scripts/loader.gd').status, 0);

    const said = troubles(project);
    assert.deepEqual(
      said,
      [
        'the NeverAdded autoload names res://scripts/forgotten.gd, which git does not carry, so a clone boots with a missing script. Commit that file, or point the autoload at one the project tracks',
      ],
      'the one nobody added is the fault, and neither the ignored nor the committed one is',
    );
    assert.deepEqual(ignoredOf(project), [{ name: 'Ignored', path: 'addons/thing/autoload.gd' }]);
    const read = doctor(project);
    assert.match(
      read.stdout,
      /^autoload Ignored: res:\/\/addons\/thing\/autoload\.gd is ignored by git, so a clone has it only once the project's own install step has put it there$/m,
    );
    const problems = asArray(get(report(project), 'problems')).map(text);
    assert.ok(problems.length > 0, 'the fixture has its other problems, so the report was read');
    assert.deepEqual(
      problems.filter((problem) => problem.includes('addons/thing')),
      [],
      problems.join(' | '),
    );

    assert.equal(git('add', '-f', 'addons/thing/autoload.gd').status, 0);
    const forced = troubles(project);
    assert.equal(forced.length, 1, `only the one nobody added is left: ${forced.join(' | ')}`);
    assert.match(forced[0] ?? '', /NeverAdded/);
    assert.deepEqual(ignoredOf(project), [], 'a file in the index is not one git ignores');

    const elsewhere = mkdtempSync(join(tmpdir(), 'gdharness-nogit-'));
    try {
      const outside = spawnSyncHidden('git', ['rev-parse', '--git-dir'], {
        cwd: elsewhere,
        encoding: 'utf8',
        env,
      });
      if (outside.status !== 0) {
        cpSync(join(project, 'project.godot'), join(elsewhere, 'project.godot'));
        mkdirSync(join(elsewhere, 'addons', 'thing'), { recursive: true });
        mkdirSync(join(elsewhere, 'scripts'), { recursive: true });
        writeFileSync(join(elsewhere, 'addons', 'thing', 'autoload.gd'), 'extends Node\n');
        writeFileSync(join(elsewhere, 'scripts', 'forgotten.gd'), 'extends Node\n');
        writeFileSync(join(elsewhere, 'scripts', 'loader.gd'), 'extends Node\n');
        assert.deepEqual(troubles(elsewhere), [], 'no repository is no verdict');
        assert.deepEqual(ignoredOf(elsewhere), [], 'and nothing is ignored where nothing is asked');
      }
    } finally {
      sweep(elsewhere);
    }
  } finally {
    sweep(project);
  }
}

export function testAnAutoloadNamingAFileThatIsNotThere(): void {
  const project = mkdtempSync(join(tmpdir(), 'gdharness-gone-'));
  const doctor = (...more: string[]): SpawnSyncReturns<string> =>
    spawnSyncHidden(process.execPath, [join(process.cwd(), 'build', 'cli.js'), 'doctor', ...more], {
      encoding: 'utf8',
      cwd: project,
      timeout: 60000,
      env: withHome(process.env, join(project, '.home')),
    });
  try {
    mkdirSync(join(project, '.godot'), { recursive: true });
    writeFileSync(join(project, '.godot', 'global_script_class_cache.cfg'), 'list=Array[Dictionary]([])\n');
    writeFileSync(
      join(project, 'project.godot'),
      'config_version=5\n\n[autoload]\n\n' +
        'GdharnessLoader="*res://tools/gdharness_loader.gd"\n' +
        'Gone="*res://tools/not_here.gd"\n' +
        `${RUNTIME_AUTOLOAD.name}="*res://${RUNTIME_SCRIPT}"\n`,
    );

    const json = doctor('--json');
    assert.equal(json.status, 1, `a project that boots with a missing script is not clean: ${json.stdout}`);
    const report: unknown = JSON.parse(json.stdout);
    const said = asArray(get(report, 'problems')).map(text);
    assert.match(
      said.join('\n'),
      /GdharnessLoader autoload names res:\/\/tools\/gdharness_loader\.gd, which is not in this project/,
      'the loader that is gone is named',
    );
    assert.match(
      said.join('\n'),
      /Gone autoload names res:\/\/tools\/not_here\.gd, which is not in this project/,
      'and so is any other entry naming nothing',
    );
    assert.equal(
      said.filter((problem) => problem.includes(RUNTIME_SCRIPT)).length,
      0,
      `our own script is covered by the addon line and not said twice: ${said.join(' | ')}`,
    );
    assert.deepEqual(
      said.filter((problem) => problem.includes('not installed')),
      [`${ADDONS.length} addons are not installed (${ADDONS.join(', ')}). Run  ${ownLine('setup')}`],
      'which is the line that covers it, one line naming every addon',
    );
    const loader = get(report, 'runtimeLoaderAutoload');
    assert.equal(get(loader, 'exists'), false, 'and the loader entry says its file is not there');

    const plain = doctor();
    assert.match(
      plain.stdout,
      /runtime autoload: registered through res:\/\/tools\/gdharness_loader\.gd, as GdharnessLoader, and that file is not in this project/,
      'the status line says so as well, rather than naming a file as though it could be opened',
    );

    mkdirSync(join(project, 'tools'), { recursive: true });
    writeFileSync(
      join(project, 'tools', 'gdharness_loader.gd'),
      `extends Node\nconst RUNTIME = "res://${RUNTIME_SCRIPT}"\n`,
    );
    const restored: unknown = JSON.parse(doctor('--json').stdout);
    assert.equal(get(get(restored, 'runtimeLoaderAutoload'), 'exists'), true, 'restored, the file is there');
    assert.doesNotMatch(
      asArray(get(restored, 'problems')).map(text).join('\n'),
      /gdharness_loader\.gd, which is not in this project/,
      'and is no longer reported as missing',
    );
    assert.match(
      asArray(get(restored, 'problems')).map(text).join('\n'),
      /Gone autoload names res:\/\/tools\/not_here\.gd, which is not in this project/,
      'while the one still missing still is',
    );
  } finally {
    sweep(project);
  }
}

function inspectedFrom(projectGodot: string, files: Record<string, string> = {}): ProjectReport {
  const project = mkdtempSync(join(tmpdir(), 'gdharness-inspect-'));
  try {
    mkdirSync(join(project, '.godot'), { recursive: true });
    writeFileSync(join(project, '.godot', 'global_script_class_cache.cfg'), 'list=Array[Dictionary]([])\n');
    writeFileSync(join(project, 'project.godot'), projectGodot);
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(project, path)), { recursive: true });
      writeFileSync(join(project, path), content);
    }
    return inspectProject(project);
  } finally {
    sweep(project);
  }
}

export function testTheRuntimeAutoloadIsFoundByWhatItNames(): void {
  const head = 'config_version=5\n\n';
  const loader = `res://${RUNTIME_AUTOLOAD.path}`;
  const registered = (report: ProjectReport): [boolean, string | null, string | null] => [
    report.runtimeAutoload,
    report.runtimeAutoloadPath,
    report.runtimeLoaderAutoload?.name ?? null,
  ];
  assert.deepEqual(registered(inspectedFrom(`${head}[application]\nconfig/name="X"\n`)), [false, null, null]);
  assert.deepEqual(
    registered(inspectedFrom(`${head}[autoload]\n\n${RUNTIME_AUTOLOAD.name}="*${loader}"\n\n[display]\n`)),
    [true, loader, null],
    'the entry itself is read, with the section followed by another',
  );
  assert.deepEqual(
    registered(inspectedFrom(`${head}[autoload]\n\n;${RUNTIME_AUTOLOAD.name}="*${loader}"\n`)),
    [false, null, null],
    'a commented entry registers nothing',
  );
  assert.deepEqual(
    registered(
      inspectedFrom(`${head}[autoload]\n\nGdharnessNotes="*res://tools/notes.gd"\n`, {
        'tools/notes.gd': 'extends Node\n',
      }),
    ),
    [false, null, null],
    'an autoload whose name holds the word is not the runtime',
  );
  assert.deepEqual(
    registered(
      inspectedFrom(`${head}[autoload]\n\nOther="*res://tools/gdharness_notes.gd"\n`, {
        'tools/gdharness_notes.gd': 'extends Node\n',
      }),
    ),
    [false, null, null],
    'nor is a script of the project that only has gdharness in its filename',
  );
  assert.deepEqual(
    registered(
      inspectedFrom(`${head}[autoload]\n\nBoot="*res://${RUNTIME_SCRIPT}"\n`.replaceAll('\n', '\r\n')),
    ),
    [true, null, 'Boot'],
    'the addon script under another name is ours, in a file with Windows line ends',
  );
  assert.deepEqual(
    registered(
      inspectedFrom(`${head}[autoload]\n\nBoot="*${loader}"\n`, {
        [RUNTIME_AUTOLOAD.path]: readFileSync(shippedLoader(), 'utf8'),
      }),
    ),
    [true, null, 'Boot'],
    'the shipped loader under another name is ours, as the last section of the file',
  );
  const gone = inspectedFrom(`${head}[autoload]\n\nBoot="*res://${RUNTIME_SCRIPT}"\n`);
  assert.equal(gone.runtimeLoaderAutoload?.exists, false, 'and says its file is not there when it is not');
  assert.deepEqual(
    registered(inspectedFrom(`${head}[autoload]\n\nLoad="*res://tools/gdharness_loader.gd"\n`)),
    [true, null, 'Load'],
    'a loader known only by its name, with its file gone, is still taken for one',
  );
}

export function testAnAutoloadNamedByUidIsResolvedOrReported(): void {
  const uid = readFileSync(`${shippedLoader()}.uid`, 'utf8').trim();
  const report = inspectedFrom(
    `config_version=5\n\n[autoload]\n\n${RUNTIME_AUTOLOAD.name}="*${uid}"\nGone="*uid://dgq6lk2yqnw4a"\n`,
    {
      [RUNTIME_AUTOLOAD.path]: readFileSync(shippedLoader(), 'utf8'),
      [`${RUNTIME_AUTOLOAD.path}.uid`]: `${uid}\n`,
    },
  );
  assert.equal(
    report.runtimeAutoloadPath,
    `res://${RUNTIME_AUTOLOAD.path}`,
    'the runtime entry names its file',
  );
  assert.equal(autoloadIsOurs(report.runtimeAutoloadPath), true, 'so it is read as ours');
  const said = report.problems.join('\n');
  assert.doesNotMatch(said, /which is not in this project/, 'the loader that is there is not called missing');
  assert.match(
    said,
    /the Gone autoload names uid:\/\/dgq6lk2yqnw4a, which no file in this project declares/,
    'and the entry no file declares is named',
  );
}
