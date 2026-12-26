import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { applyFileMove, planFileMove } from '../../src/file-move.js';
import { VERSION_MARKER } from '../../src/project-scan.js';
import { renameSymbol } from '../../src/rename-symbol.js';
import { applyRewrites } from '../../src/rewrites.js';
import { asArray, get, text } from '../support/json.js';
import { MOVE_FIXTURE, movedIn, moveProject } from '../support/regression/move-projects.js';
import {
  engineSaying,
  NO_LANGUAGE_SERVER,
  renameProjectWith,
  renameReadings,
} from '../support/regression/rename-projects.js';
import { writeTree } from '../support/regression/scene-trees.js';
import { sweep } from '../support/sweep.js';

export function testAMovedFileTakesItsSidecars(): void {
  const project = moveProject();
  const read = (path: string): string => readFileSync(join(project, path), 'utf8');
  try {
    const image = movedIn(project, 'art/hero.png', 'art/heroes/hero.png');
    assert.ok(
      !existsSync(join(project, 'art', 'hero.png')) && !existsSync(join(project, 'art', 'hero.png.import')),
    );
    assert.deepEqual(readFileSync(join(project, 'art', 'heroes', 'hero.png')), MOVE_FIXTURE['art/hero.png']);
    assert.match(read('art/heroes/hero.png.import'), /source_file="res:\/\/art\/heroes\/hero\.png"/);
    assert.match(read('art/heroes/hero.png.import'), /uid="uid:\/\/bart"/);
    assert.match(read('scenes/hero.tscn'), /path="res:\/\/art\/heroes\/hero\.png"/);
    assert.deepEqual(get(image.report, 'moved', 'alongside'), ['res://art/heroes/hero.png.import']);

    const script = movedIn(project, 'game.gd', 'autoload/game.gd');
    assert.equal(read('autoload/game.gd.uid'), MOVE_FIXTURE['game.gd.uid']);
    assert.ok(!existsSync(join(project, 'game.gd.uid')));
    assert.match(read('project.godot'), /^Game="\*res:\/\/autoload\/game\.gd"$/m);
    assert.deepEqual(get(script.report, 'moved', 'alongside'), ['res://autoload/game.gd.uid']);
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

export function testAMovedDirectoryTakesEverythingInIt(): void {
  const project = moveProject();
  const read = (path: string): string => readFileSync(join(project, path), 'utf8');
  try {
    const outcome = movedIn(project, 'scenes', 'levels');
    assert.ok(!existsSync(join(project, 'scenes')), 'the directory is gone from where it was');
    assert.deepEqual(readdirSync(join(project, 'levels')).toSorted(), [
      'hero.tscn',
      'main.tscn',
      'old.scn',
      'spawner.gd',
      'spawner.gd.uid',
    ]);
    assert.deepEqual(get(outcome.report, 'moved'), {
      from: 'res://scenes',
      to: 'res://levels',
      files: 5,
      paths: [
        'res://levels/hero.tscn',
        'res://levels/main.tscn',
        'res://levels/old.scn',
        'res://levels/spawner.gd',
        'res://levels/spawner.gd.uid',
      ],
    });
    assert.match(read('project.godot'), /^run\/main_scene="res:\/\/levels\/main\.tscn"$/m);
    assert.match(read('levels/main.tscn'), /path="res:\/\/levels\/hero\.tscn"/);
    assert.equal(read('levels/spawner.gd'), MOVE_FIXTURE['scenes/spawner.gd']);
    assert.match(read('game.gd'), /"res:\/\/levels\/hero\.tscn"/);
    assert.deepEqual(
      asArray(get(outcome.report, 'leftAlone')).filter((one) => get(one, 'file') === 'res://game.gd'),
      [],
      'a longer name only beginning with the moved one is not a mention of it',
    );
    const binary = asArray(get(outcome.report, 'leftAlone')).find((one) => get(one, 'kind') === 'binary');
    assert.equal(
      get(binary, 'file'),
      'res://levels/old.scn',
      'a binary scene that moved with what it names still names the old path, at its new place',
    );
    assert.deepEqual(
      asArray(get(outcome.report, 'changed'))
        .map((one) => text(get(one, 'file')))
        .toSorted(),
      ['res://game.gd', 'res://levels/main.tscn', 'res://project.godot'],
      'a changed file is named where it now is, and one whose relative path still reads the same is not changed',
    );
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

export function testAMoveThatCannotBeMadeIsRefused(): void {
  const project = moveProject();
  try {
    mkdirSync(join(project, '.hidden'));
    mkdirSync(join(project, '.godot'));
    writeFileSync(join(project, '.godot', 'uid_cache.bin'), '');
    mkdirSync(join(project, 'kit'));
    writeFileSync(join(project, 'kit', '.gdignore'), '');
    mkdirSync(join(project, 'addons', 'gdharness_editor'), { recursive: true });
    writeFileSync(join(project, 'addons', 'gdharness_editor', VERSION_MARKER), '1.0.0\n');
    writeFileSync(join(project, 'addons', 'gdharness_editor', 'plugin.gd'), 'extends Node\n');
    const refusals: [string, string, RegExp][] = [
      ['.', 'elsewhere', /The project directory itself cannot be moved/],
      ['scenes/gone.tscn', 'levels/gone.tscn', /There is nothing at res:\/\/scenes\/gone\.tscn to move/],
      ['scenes/hero.tscn', 'scenes/main.tscn', /res:\/\/scenes\/main\.tscn already exists/],
      ['scenes', 'scenes/inner', /res:\/\/scenes cannot be moved into itself/],
      [
        'project.godot',
        'config/project.godot',
        /belongs to the engine where it is: it marks the project's root/,
      ],
      ['.godot', 'cache', /belongs to the engine where it is: \.godot is the engine's own cache/],
      ['.godot/uid_cache.bin', 'uid_cache.bin', /belongs to the engine where it is: \.godot is the engine's/],
      ['scenes/hero.tscn', '.hidden/hero.tscn', /under \.hidden, and the engine passes over/],
      ['scenes/hero.tscn', 'kit/hero.tscn', /holding a \.gdignore/],
      [
        'scenes/hero.tscn',
        'scenes/hero.scn',
        /picks how to read a file by its extension: give newPath the extension it has, \.tscn/,
      ],
      ['game.gd.uid', 'other.gd.uid', /res:\/\/game\.gd\.uid belongs to res:\/\/game\.gd and moves with it/],
      ['art/hero.png.import', 'hero.png.import', /belongs to res:\/\/art\/hero\.png/],
      [
        'addons/gdharness_editor/plugin.gd',
        'plugin.gd',
        /inside res:\/\/addons\/gdharness_editor, which gdharness installs/,
      ],
    ];
    for (const [from, to, reason] of refusals) {
      const outcome = planFileMove(project, join(project, from), join(project, to));
      assert.ok(!outcome.ok, `${from} to ${to} should be refused`);
      assert.match(outcome.reason, reason, `${from} to ${to}`);
    }
    const outside = planFileMove(project, join(project, 'game.gd'), join(project, '..', 'game.gd'));
    assert.ok(!outside.ok);
    assert.match(outside.reason, /newPath must be a path inside the project/);
    for (const [path, content] of Object.entries(MOVE_FIXTURE)) {
      assert.deepEqual(readFileSync(join(project, path)), Buffer.from(content), `${path} is as it was`);
    }
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

export function testAMoveWritesEveryFileOrNone(): void {
  const project = moveProject();
  const read = (path: string): string => readFileSync(join(project, path), 'utf8');
  try {
    const stale = planFileMove(
      project,
      join(project, 'scenes', 'hero.tscn'),
      join(project, 'actors', 'hero.tscn'),
    );
    assert.ok(stale.ok);
    writeFileSync(join(project, 'game.gd'), `${String(MOVE_FIXTURE['game.gd'])}# edited meanwhile\n`);
    assert.throws(() => {
      applyFileMove(stale);
    }, /res:\/\/game\.gd changed on disk while the move was being worked out, so nothing was written/);
    assert.equal(read('scenes/main.tscn'), MOVE_FIXTURE['scenes/main.tscn'], 'nothing was written');
    assert.ok(existsSync(join(project, 'scenes', 'hero.tscn')));

    writeFileSync(
      join(project, 'scenes', 'hero.gd'),
      'extends Node\n\nconst SELF := preload("res://scenes/hero.gd")\n',
    );
    const blocked = planFileMove(
      project,
      join(project, 'scenes', 'hero.gd'),
      join(project, 'actors', 'deep', 'hero.gd'),
    );
    assert.ok(blocked.ok, JSON.stringify(blocked));
    chmodSync(join(project, 'scenes', 'hero.gd'), 0o444);
    try {
      assert.throws(
        () => {
          applyFileMove(blocked);
        },
        /EPERM|EACCES/,
        'the write into the read-only file fails',
      );
    } finally {
      chmodSync(join(project, 'scenes', 'hero.gd'), 0o666);
    }
    assert.equal(read('scenes/main.tscn'), MOVE_FIXTURE['scenes/main.tscn'], 'the rewrites were put back');
    assert.ok(existsSync(join(project, 'scenes', 'hero.gd')), 'and the file is where it was');
    assert.ok(!existsSync(join(project, 'actors')), 'the directories made for it are gone');
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

export function testAMoveStopsAtAFileAlreadyAtItsTarget(): void {
  const project = moveProject();
  try {
    mkdirSync(join(project, 'sprites'));
    writeFileSync(join(project, 'sprites', 'hero.png.import'), 'taken\n');
    const sidecar = planFileMove(
      project,
      join(project, 'art', 'hero.png'),
      join(project, 'sprites', 'hero.png'),
    );
    assert.ok(!sidecar.ok, 'the import file is in the way');
    assert.match(
      sidecar.reason,
      /res:\/\/sprites\/hero\.png\.import already exists, so nothing was moved there/,
    );

    const planned = planFileMove(
      project,
      join(project, 'scenes', 'hero.tscn'),
      join(project, 'actors', 'hero.tscn'),
    );
    assert.ok(planned.ok, JSON.stringify(planned));
    mkdirSync(join(project, 'actors'));
    writeFileSync(join(project, 'actors', 'hero.tscn'), 'taken\n');
    assert.throws(() => {
      applyFileMove(planned);
    }, /res:\/\/actors\/hero\.tscn already exists, so nothing was written/);
    assert.equal(readFileSync(join(project, 'actors', 'hero.tscn'), 'utf8'), 'taken\n');
    assert.ok(existsSync(join(project, 'scenes', 'hero.tscn')), 'the file is where it was');
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

export function testAFailedMoveLeavesNoStagingFile(): void {
  const project = moveProject();
  try {
    const outcome = planFileMove(
      project,
      join(project, 'scenes', 'hero.tscn'),
      join(project, 'actors', 'hero.tscn'),
    );
    assert.ok(outcome.ok, JSON.stringify(outcome));
    assert.ok(outcome.inPlace.some((rewrite) => rewrite.path === 'res://game.gd'));
    // Windows refuses a rename over a read-only file, so there the staged copy is written and the
    // rename fails. Linux and macOS allow that rename, so there the folder refuses the staged copy.
    const onWindows = process.platform === 'win32';
    const held = onWindows ? join(project, 'game.gd') : project;
    chmodSync(held, onWindows ? 0o444 : 0o555);
    try {
      assert.throws(() => {
        applyFileMove(outcome);
      }, /EPERM|EACCES/);
    } finally {
      chmodSync(held, onWindows ? 0o666 : 0o755);
    }
    assert.equal(readFileSync(join(project, 'game.gd'), 'utf8'), MOVE_FIXTURE['game.gd']);
    const left = readdirSync(project, { recursive: true }).map(String);
    assert.deepEqual(
      left.filter((path) => path.endsWith('.gdharness-move')),
      [],
    );
    assert.ok(left.includes('game.gd'), 'the move ran far enough to rewrite and fail');
    assert.ok(!existsSync(join(project, 'actors')));
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

export function testAMovePlanRefusesATargetTheWritesCannotUse(): void {
  const project = moveProject();
  try {
    writeFileSync(join(project, 'blocked'), 'a file where a directory has to be');
    const below = planFileMove(
      project,
      join(project, 'scenes', 'hero.tscn'),
      join(project, 'blocked', 'hero.tscn'),
    );
    assert.ok(!below.ok);
    assert.match(
      below.reason,
      /res:\/\/blocked is a file, so res:\/\/blocked\/hero\.tscn cannot go below it/,
    );

    writeFileSync(join(project, 'art', 'new.png.import'), 'an orphan sidecar');
    const sidecar = planFileMove(project, join(project, 'art', 'hero.png'), join(project, 'art', 'new.png'));
    assert.ok(!sidecar.ok);
    assert.match(sidecar.reason, /res:\/\/art\/new\.png\.import already exists/);

    mkdirSync(join(project, 'addons', 'gdharness_editor'), { recursive: true });
    writeFileSync(join(project, 'addons', 'gdharness_editor', '.gdharness-version'), '1.0.0\n');
    const addons = planFileMove(project, join(project, 'addons'), join(project, 'vendor'));
    assert.ok(!addons.ok);
    assert.match(addons.reason, /res:\/\/addons holds res:\/\/addons\/gdharness_editor/);
    assert.ok(existsSync(join(project, 'addons', 'gdharness_editor')));
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

export function testAMoveRefusesToRewriteAFileThatIsNotUtf8(): void {
  const project = moveProject();
  try {
    const latin = Buffer.concat([
      Buffer.from('extends Node\n# caf', 'ascii'),
      Buffer.from([0xe9]),
      Buffer.from('\nconst HERO := preload("res://scenes/hero.tscn")\n', 'ascii'),
    ]);
    writeFileSync(join(project, 'menu.gd'), latin);
    const outcome = planFileMove(
      project,
      join(project, 'scenes', 'hero.tscn'),
      join(project, 'actors', 'hero.tscn'),
    );
    assert.ok(!outcome.ok);
    assert.match(outcome.reason, /res:\/\/menu\.gd is not valid UTF-8/);
    assert.deepEqual(readFileSync(join(project, 'menu.gd')), latin);
    assert.ok(existsSync(join(project, 'scenes', 'hero.tscn')));
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

export function testAMoveTargetNamedWithTwoLeadingDotsIsInsideTheProject(): void {
  const project = moveProject();
  try {
    const outcome = planFileMove(project, join(project, 'game.gd'), join(project, '..game.gd'));
    assert.ok(!outcome.ok);
    assert.doesNotMatch(outcome.reason, /newPath must be a path inside the project/);
    assert.match(outcome.reason, /res:\/\/\.\.game\.gd is under \.\.game\.gd/);
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

export function testAMoveCanChangeOnlyTheCase(): void {
  const project = moveProject();
  try {
    movedIn(project, 'scenes/hero.tscn', 'scenes/Hero.tscn');
    assert.ok(
      readdirSync(join(project, 'scenes')).includes('Hero.tscn'),
      String(readdirSync(join(project, 'scenes'))),
    );
    assert.ok(!readdirSync(join(project, 'scenes')).includes('hero.tscn'));
    assert.match(
      readFileSync(join(project, 'scenes', 'main.tscn'), 'utf8'),
      /path="res:\/\/scenes\/Hero\.tscn"/,
    );
    movedIn(project, 'art', 'Art');
    assert.ok(readdirSync(project).includes('Art'), String(readdirSync(project)));
    assert.match(readFileSync(join(project, 'scenes', 'Hero.tscn'), 'utf8'), /path="res:\/\/Art\/hero\.png"/);
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

export function testAMoveListsNoBinaryResourceOfAFolderHoldingAProject(): void {
  const project = moveProject();
  try {
    writeTree(project, {
      'game_copy/project.godot': 'config_version=5\n',
      'game_copy/baked.scn': 'RSCN res://game.gd',
      'baked.scn': 'RSCN res://game.gd',
    });
    const outcome = planFileMove(project, join(project, 'game.gd'), join(project, 'moved_game.gd'));
    assert.ok(outcome.ok, `the move was refused: ${JSON.stringify(outcome)}`);
    const said = JSON.stringify(get(outcome.report, 'leftAlone'));
    assert.ok(said.includes('res://baked.scn'), `the project's own binary resource is listed: ${said}`);
    assert.ok(!said.includes('game_copy'), `and the nested project's is not: ${said}`);
  } finally {
    sweep(project);
  }
}

export async function testANestedProjectIsListedAndLeftUnchangedByARename(): Promise<void> {
  const mod = ['extends "res://told.gd"', '', 'var made: Told = Told.new()', ''].join('\n');
  const project = renameProjectWith({
    'game_copy/project.godot': 'config_version=5\n',
    'game_copy/mod.gd': mod,
    'kit/.gdignore': '',
    'kit/mod.gd': mod,
  });
  try {
    const outcome = await renameSymbol(
      {
        projectPath: project,
        scriptPath: join(project, 'told.gd'),
        symbol: 'Told',
        newName: 'Phrasing',
        newScriptPath: null,
      },
      { namesTaken: engineSaying(), ...NO_LANGUAGE_SERVER },
    );
    assert.ok(outcome.ok, `the rename was refused: ${JSON.stringify(outcome)}`);
    const { changed, left } = renameReadings(outcome.report);
    assert.ok(changed.includes('res://told.gd:1'), `the declaration is changed: ${JSON.stringify(changed)}`);
    assert.ok(
      !changed.some((one) => one.startsWith('res://game_copy/') || one.startsWith('res://kit/')),
      `nothing in the nested project or under the .gdignore is changed: ${JSON.stringify(changed)}`,
    );
    assert.deepEqual(
      left.filter((one) => one.startsWith('res://game_copy/') || one.startsWith('res://kit/')),
      ['res://game_copy/mod.gd:3:ignored', 'res://kit/mod.gd:3:ignored'],
    );
    const why = asArray(get(outcome.report, 'leftAlone'))
      .filter((one) => text(get(one, 'kind')) === 'ignored')
      .map((one) => text(get(one, 'why')));
    assert.deepEqual(why, [
      'in a folder holding a project.godot of its own, which the engine does not load as part of this project, so it was not changed',
      'under a directory holding a .gdignore, which the engine does not load, so it was not changed',
    ]);
    applyRewrites(outcome.rewrites);
    assert.equal(readFileSync(join(project, 'game_copy', 'mod.gd'), 'utf8'), mod);
  } finally {
    sweep(project);
  }
}

export async function testARenameOfAScriptInANestedProjectIsRefused(): Promise<void> {
  const project = renameProjectWith({
    'game_copy/project.godot': 'config_version=5\n',
    'game_copy/ghost.gd': 'class_name Ghost\nextends Node\n',
  });
  try {
    const outcome = await renameSymbol(
      {
        projectPath: project,
        scriptPath: join(project, 'game_copy', 'ghost.gd'),
        symbol: 'Ghost',
        newName: 'Spirit',
        newScriptPath: null,
      },
      { namesTaken: engineSaying(), ...NO_LANGUAGE_SERVER },
    );
    assert.ok(!outcome.ok, 'the rename is refused');
    assert.match(outcome.reason, /is not among the scripts the engine sees: .* a project\.godot of its own/);
  } finally {
    sweep(project);
  }
}

export function testAMoveIntoAFolderHoldingAProjectIsRefused(): void {
  const project = moveProject();
  try {
    writeTree(project, {
      'game_copy/project.godot': 'config_version=5\n',
      'addons/gdharness_editor/plugin.gd': 'extends Node\n',
      [`addons/gdharness_editor/${VERSION_MARKER}`]: '1.0.0\n',
    });
    const outcome = planFileMove(
      project,
      join(project, 'scenes/hero.tscn'),
      join(project, 'game_copy/hero.tscn'),
    );
    assert.ok(!outcome.ok, 'the move is refused');
    assert.match(outcome.reason, /under a directory holding a project\.godot of its own/);
    assert.ok(existsSync(join(project, 'scenes', 'hero.tscn')), 'nothing moved');
    writeTree(project, { 'kit/.gdignore': '' });
    const ignored = planFileMove(project, join(project, 'scenes/hero.tscn'), join(project, 'kit/hero.tscn'));
    assert.ok(!ignored.ok, 'a move under a .gdignore is refused');
    assert.match(ignored.reason, /under a directory holding a \.gdignore, which the engine does not load/);
    const toAddon = planFileMove(
      project,
      join(project, 'scenes/hero.tscn'),
      join(project, 'addons/gdharness_editor/hero.tscn'),
    );
    assert.ok(
      toAddon.ok || !toAddon.reason.includes('the engine does not'),
      `an installed addon is loaded: ${JSON.stringify(toAddon)}`,
    );
  } finally {
    sweep(project);
  }
}
