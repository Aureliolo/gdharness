import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSyncHidden } from '../../src/spawn.js';
import { asArray } from '../support/json.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { writeTree } from '../support/regression/scene-trees.js';
import { sweep } from '../support/sweep.js';

export function testTheAddonJudgesALinkChainByWhereItEnds(): void {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('link chain regression skipped (Godot not found)');
    return;
  }
  const sandbox = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-chain-'));
  const project = join(sandbox, 'project');
  const outside = join(sandbox, 'outside');
  try {
    cpSync('src/godot/addons/gdharness_editor', join(project, 'addons', 'gdharness_editor'), {
      recursive: true,
    });
    writeTree(project, { 'project.godot': 'config_version=5\n', 'real/a.tres': '', 'other/b.tres': '' });
    writeTree(outside, { 'c.tres': '', 'deeper/d.tres': '' });
    const links: [string, string][] = [
      [outside, join(project, 'shared')],
      [join(project, 'real'), join(outside, 'back')],
      [join(outside, 'deeper'), join(project, 'real', 'again')],
      [join(project, 'nowhere'), join(project, 'real', 'hole')],
      [join(outside, 'loop2'), join(outside, 'loop1')],
      [join(outside, 'loop1'), join(outside, 'loop2')],
      [join(outside, 'nowhere'), join(outside, 'gone')],
    ];
    for (const [target, at] of links) {
      symlinkSync(target, at, 'junction');
    }
    const paths = [
      'res://shared/back/a.tres',
      'res://shared/c.tres',
      'res://shared/back/again/d.tres',
      'res://shared/loop1/x.tres',
      'res://shared/gone/x.tres',
      'res://shared/back/hole/x.tres',
      'res://other/b.tres',
      'res://shared/',
    ];
    writeFileSync(
      join(project, 'runner.gd'),
      [
        'extends SceneTree',
        '',
        'const GdhDiskPaths = preload("res://addons/gdharness_editor/disk_paths.gd")',
        '',
        '',
        'func _init() -> void:',
        '\tvar links: PackedStringArray = ["res://shared/"]',
        `\tvar paths: Array[String] = ${JSON.stringify(paths)}`,
        '\tvar refused: Array[bool] = []',
        '\tfor path: String in paths:',
        '\t\trefused.append(not GdhDiskPaths.out_through_link(path, links).is_empty())',
        '\tprint("CHAIN " + JSON.stringify(refused))',
        '\tquit(0)',
        '',
      ].join('\n'),
    );
    const run = spawnSyncHidden(godotPath, ['--headless', '--path', project, '--script', 'res://runner.gd'], {
      encoding: 'utf8',
      timeout: 120000,
    });
    const said = `${run.stdout}\n${run.stderr}`;
    const answered = /CHAIN (\[.*\])/.exec(said)?.[1];
    assert.ok(answered !== undefined, said);
    assert.deepEqual(
      JSON.parse(answered),
      [false, true, true, true, true, true, false, true],
      `${paths.join(' ')}: ${said}`,
    );
  } finally {
    sweep(sandbox);
  }
}

export function testTheAddonJudgesALinkChainWhereTheProjectIsSpeltAnotherWay(): void {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('link chain spelling regression skipped (Godot not found)');
    return;
  }
  if (process.platform !== 'win32') {
    console.log('link chain spelling regression skipped (a drive substitution is Windows only)');
    return;
  }
  const letter = 'WVUTSRQPONMLKJIHGF'.split('').find((candidate) => !existsSync(`${candidate}:/`));
  if (letter === undefined) {
    console.log('link chain spelling regression skipped (no free drive letter)');
    return;
  }
  const drive = `${letter}:`;
  const sandbox = chainSandbox();
  let mapped = false;
  try {
    mapped = spawnSyncHidden('subst', [drive, sandbox], { encoding: 'utf8' }).status === 0;
    if (!mapped) {
      console.log('link chain spelling regression skipped (the platform refused a drive substitution)');
      return;
    }
    const project = `${drive}/project`;
    const outside = `${drive}/outside`;
    symlinkSync(outside, `${project}/shared`, 'junction');
    symlinkSync(`${project}/real`, `${outside}/back`, 'junction');
    assert.deepEqual(
      chainJudged(godotPath, project, ['res://shared/back/a.tres', 'res://shared/c.tres']),
      [false, true],
      'back into the project is inside, and c.tres is outside',
    );
  } finally {
    if (mapped) {
      spawnSyncHidden('subst', [drive, '/d'], { encoding: 'utf8' });
    }
    sweep(sandbox);
  }
}

function chainJudged(godotPath: string, project: string, paths: readonly string[]): boolean[] {
  writeFileSync(
    `${project}/runner.gd`,
    [
      'extends SceneTree',
      '',
      'const GdhDiskPaths = preload("res://addons/gdharness_editor/disk_paths.gd")',
      '',
      '',
      'func _init() -> void:',
      '\tvar links: PackedStringArray = ["res://shared/"]',
      `\tvar paths: Array[String] = ${JSON.stringify(paths)}`,
      '\tvar refused: Array[bool] = []',
      '\tfor path: String in paths:',
      '\t\trefused.append(not GdhDiskPaths.out_through_link(path, links).is_empty())',
      '\tprint("JUDGED " + JSON.stringify(refused))',
      '\tquit(0)',
      '',
    ].join('\n'),
  );
  const run = spawnSyncHidden(godotPath, ['--headless', '--path', project, '--script', 'res://runner.gd'], {
    encoding: 'utf8',
    timeout: 120000,
  });
  const said = `${run.stdout}\n${run.stderr}`;
  const answered = /JUDGED (\[.*\])/.exec(said)?.[1];
  assert.ok(answered !== undefined, said);
  return asArray(JSON.parse(answered)).map(Boolean);
}

function chainSandbox(): string {
  const sandbox = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-spelling-'));
  writeTree(join(sandbox, 'project'), { 'project.godot': 'config_version=5\n', 'real/a.tres': '' });
  writeTree(join(sandbox, 'outside'), { 'c.tres': '' });
  cpSync('src/godot/addons/gdharness_editor', join(sandbox, 'project', 'addons', 'gdharness_editor'), {
    recursive: true,
  });
  return sandbox;
}

export function testTheAddonJudgesALinkChainWhereTheProjectIsOpenedThroughALink(): void {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('link chain open-through-a-link regression skipped (Godot not found)');
    return;
  }
  const sandbox = chainSandbox();
  try {
    const opened = join(sandbox, 'opened');
    symlinkSync(join(sandbox, 'project'), opened, 'junction');
    symlinkSync(join(sandbox, 'outside'), join(opened, 'shared'), 'junction');
    symlinkSync(join(opened, 'real'), join(sandbox, 'outside', 'back'), 'junction');
    assert.deepEqual(
      chainJudged(godotPath, opened, ['res://shared/back/a.tres', 'res://shared/c.tres']),
      [false, true],
      'back into the project is inside, and c.tres is outside',
    );
  } finally {
    sweep(sandbox);
  }
}

export function testALinkToAMissingTargetIsAChainThatCannotBeFollowed(): void {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('missing link target regression skipped (Godot not found)');
    return;
  }
  const sandbox = chainSandbox();
  try {
    const project = join(sandbox, 'project');
    symlinkSync(join(sandbox, 'outside'), join(project, 'shared'), 'junction');
    try {
      symlinkSync(join(project, 'nowhere'), join(sandbox, 'outside', 'ghost'), 'dir');
    } catch {
      console.log('missing link target regression skipped (the platform refused a link)');
      return;
    }
    assert.deepEqual(
      chainJudged(godotPath, project, ['res://shared/ghost/x.tres', 'res://shared/c.tres']),
      [true, true],
      'a link into a folder that is not there is refused, though its target is inside the project',
    );
  } finally {
    sweep(sandbox);
  }
}

export function testALinkChainTooLongToFollowIsNotSaidToLeadOut(): void {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('long link chain regression skipped (Godot not found)');
    return;
  }
  const sandbox = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-long-chain-'));
  const project = join(sandbox, 'project');
  const outside = join(sandbox, 'outside');
  try {
    cpSync('src/godot/addons/gdharness_editor', join(project, 'addons', 'gdharness_editor'), {
      recursive: true,
    });
    writeTree(project, { 'project.godot': 'config_version=5\n', 'real/a.tres': '' });
    writeTree(outside, { 'c.tres': '' });
    symlinkSync(outside, join(project, 'shared'), 'junction');
    symlinkSync(project, join(outside, 'self'), 'junction');
    symlinkSync(project, join(project, 'loopback'), 'junction');
    const pairs = (count: number): string => 'shared/self/'.repeat(count);
    const paths = [
      `res://${pairs(20)}real/a.tres`,
      `res://loopback/${pairs(20)}real/a.tres`,
      `res://${pairs(20)}shared/c.tres`,
      `res://${pairs(1)}shared/c.tres`,
    ];
    writeFileSync(
      join(project, 'runner.gd'),
      [
        'extends SceneTree',
        '',
        'const GdhDiskPaths = preload("res://addons/gdharness_editor/disk_paths.gd")',
        '',
        '',
        'func _init() -> void:',
        '\tvar links: PackedStringArray = ["res://shared/", "res://loopback/"]',
        `\tvar paths: Array[String] = ${JSON.stringify(paths)}`,
        '\tvar said: Array[String] = []',
        '\tfor given: String in paths:',
        '\t\tsaid.append(GdhDiskPaths.out_through_link(given, links))',
        '\tprint("LONG " + JSON.stringify(said))',
        '\tquit(0)',
        '',
      ].join('\n'),
    );
    const run = spawnSyncHidden(godotPath, ['--headless', '--path', project, '--script', 'res://runner.gd'], {
      encoding: 'utf8',
      timeout: 120000,
    });
    const output = `${run.stdout}\n${run.stderr}`;
    const answered = /LONG (\[.*\])/.exec(output)?.[1];
    assert.ok(answered !== undefined, output);
    const said = asArray(JSON.parse(answered)).map(String);
    assert.equal(said[0], '', output);
    assert.match(said[1] ?? '', /cannot be followed to the end/, `41 links ending inside: ${said[1]}`);
    assert.doesNotMatch(said[1] ?? '', /leads out of the project through/, said[1] ?? '');
    assert.match(said[2] ?? '', /cannot be followed to the end/, `41 links ending outside: ${said[2]}`);
    assert.match(
      said[3] ?? '',
      /leads out of the project through the link/,
      `3 links ending outside: ${said[3]}`,
    );
  } finally {
    sweep(sandbox);
  }
}
