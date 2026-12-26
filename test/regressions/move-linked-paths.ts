import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { planFileMove } from '../../src/file-move.js';
import { ignoredTexts, linksOut, projectTexts } from '../../src/project-scan.js';
import type { RenameServices } from '../../src/rename-context.js';
import { renameSymbol } from '../../src/rename-symbol.js';
import { applyRewrites } from '../../src/rewrites.js';
import { get } from '../support/json.js';
import { engineSaying, NO_LANGUAGE_SERVER, renameReadings } from '../support/regression/rename-projects.js';
import { linkTo, tmpDir, writeTree } from '../support/regression/scene-trees.js';
import { sweep } from '../support/sweep.js';

const HERO = 'class_name Hero\nextends Node\n\nvar speed: int = 1\n';

const USES_HERO = (head: string): string =>
  `${head}extends Node\n\nvar h: Hero = Hero.new()\n\n\nfunc f() -> int:\n\treturn h.speed\n`;

const KIT_HEAD = 'class_name Kit\nconst SELF := preload("res://kit/sub/s.gd")\n';

function filesReported(report: Record<string, unknown>): string[] {
  const lines = renameReadings(report).changed;
  return [...new Set(lines.map((line) => line.slice(0, line.lastIndexOf(':'))))].toSorted();
}

export async function testAMoveFollowsEveryPathItsFileIsReachedBy(): Promise<void> {
  const root = tmpDir();
  const project = join(root, 'project');
  const scene = (path: string): string =>
    `[gd_scene format=3]\n\n[ext_resource type="Script" path="${path}" id="1"]\n\n[node name="Main" type="Node"]\nscript = ExtResource("1")\n`;
  writeTree(project, {
    'project.godot': '',
    'real/r.gd': 'class_name Runner\nextends Node\n',
    'main.tscn': scene('res://real/r.gd'),
    'user.gd': 'extends Node\nconst R = preload("res://real/r.gd")\nvar r: Runner\n',
    'link_user.gd': 'extends Node\nconst R = preload("res://link/r.gd")\n',
    'kit/.gdignore': '',
    'kit/sub/s.gd': 'class_name Kit\nextends Node\n',
    'kit.tscn': scene('res://via1/s.gd'),
    'kit_user.gd': 'extends Node\nconst K = preload("res://via1/s.gd")\nvar k: Kit\n',
  });
  try {
    const made = [
      linkTo(join(project, 'real'), join(project, 'link')),
      linkTo(join(project, 'kit', 'sub'), join(project, 'via1')),
      linkTo(join(project, 'kit', 'sub'), join(project, 'via2')),
    ];
    assert.ok(!made.includes(false), 'the platform makes a link to a folder');
    const renamedTo = async (script: string, symbol: string, to: string, path: string): Promise<string[]> => {
      const outcome = await renameSymbol(
        { projectPath: project, scriptPath: script, symbol, newName: to, newScriptPath: join(project, path) },
        { namesTaken: engineSaying(), ...NO_LANGUAGE_SERVER },
      );
      assert.ok(outcome.ok, JSON.stringify(outcome));
      return filesReported(outcome.report);
    };
    assert.deepEqual(
      await renamedTo(join(project, 'link', 'r.gd'), 'Runner', 'Racer', 'racer.gd'),
      ['res://link/r.gd', 'res://link_user.gd', 'res://main.tscn', 'res://user.gd'],
      'named through the link, the paths naming its real place follow it',
    );
    const real = planFileMove(project, join(project, 'link', 'r.gd'), join(project, 'moved.gd'));
    assert.ok(real.ok, JSON.stringify(real));
    assert.deepEqual(
      filesReported(real.report),
      ['res://link_user.gd', 'res://main.tscn', 'res://user.gd'],
      'a move named through the link takes the path through it as well as the real one',
    );
    assert.deepEqual(
      await renamedTo(join(project, 'via2', 's.gd'), 'Kit', 'Gear', 'gear.gd'),
      ['res://kit.tscn', 'res://kit_user.gd', 'res://via2/s.gd'],
      'named through one link, the paths through the other follow it',
    );
    const moved = planFileMove(project, join(project, 'via2', 's.gd'), join(project, 'gear.gd'));
    assert.ok(moved.ok, JSON.stringify(moved));
    assert.deepEqual(
      filesReported(moved.report),
      ['res://kit.tscn', 'res://kit_user.gd'],
      'a move named through one link takes the paths through the other',
    );
    assert.deepEqual(
      moved.moved.map((file) => file.from),
      ['res://kit/sub/s.gd'],
      'and moves the file once',
    );
  } finally {
    sweep(root);
  }
}

export function testAMovedBinaryIsNamedByEveryPathItIsReachedBy(): void {
  const root = tmpDir();
  const project = join(root, 'project');
  const scene = (path: string): string =>
    `[gd_scene format=3]\n\n[ext_resource type="Texture2D" path="${path}" id="1"]\n\n[node name="Main" type="Sprite2D"]\ntexture = ExtResource("1")\n`;
  writeTree(project, {
    'project.godot': '',
    'real/icon.png': 'not really a png',
    'real/icon.png.import': '[deps]\nsource_file="res://real/icon.png"\n',
    'main.tscn': scene('res://link/icon.png'),
    'other.tscn': scene('res://real/icon.png'),
  });
  try {
    assert.ok(linkTo(join(project, 'real'), join(project, 'link')), 'the platform makes a link to a folder');
    const mentioning = (outcome: ReturnType<typeof planFileMove>, path: string): string => {
      assert.ok(outcome.ok, JSON.stringify(outcome));
      const rewrite = outcome.inPlace.find((one) => one.path === path);
      assert.ok(rewrite !== undefined, `${path} is rewritten`);
      return rewrite.after;
    };
    for (const through of ['link', 'real']) {
      const outcome = planFileMove(project, join(project, through, 'icon.png'), join(project, 'moved.png'));
      assert.ok(outcome.ok, JSON.stringify(outcome));
      assert.match(mentioning(outcome, 'res://main.tscn'), /path="res:\/\/moved\.png"/, `through ${through}`);
      assert.match(
        mentioning(outcome, 'res://other.tscn'),
        /path="res:\/\/moved\.png"/,
        `through ${through}`,
      );
      assert.deepEqual(
        outcome.moved.map((file) => file.from).toSorted(),
        ['res://real/icon.png', 'res://real/icon.png.import'],
        'the file and its sidecar move once each',
      );
    }
    const folder = planFileMove(project, join(project, 'link'), join(project, 'gone'));
    assert.match(mentioning(folder, 'res://main.tscn'), /path="res:\/\/gone\/icon\.png"/);
    assert.match(mentioning(folder, 'res://other.tscn'), /path="res:\/\/gone\/icon\.png"/);
  } finally {
    sweep(root);
  }
}

export function testALinkInsideAMovedFolderMovesWithIt(): void {
  const root = tmpDir();
  const project = join(root, 'project');
  const scene = (paths: string[]): string =>
    `[gd_scene format=3]\n\n${paths.map((path, index) => `[ext_resource type="Script" path="${path}" id="${String(index + 1)}"]\n`).join('')}\n[node name="Main" type="Node"]\n`;
  writeTree(project, {
    'project.godot': '',
    'pack/p.gd': 'extends Node\n',
    'shared/a.gd': 'extends Node\n',
    'main.tscn': scene(['res://pack/lnk/a.gd', 'res://shared/a.gd', 'res://pack/p.gd']),
  });
  try {
    assert.ok(linkTo(join(project, 'shared'), join(project, 'pack', 'lnk')), 'the platform makes a link');
    const outcome = planFileMove(project, join(project, 'pack'), join(project, 'newpack'));
    assert.ok(outcome.ok, JSON.stringify(outcome));
    assert.deepEqual(
      outcome.moved.map((file) => `${file.from} -> ${file.to}`),
      ['res://pack/p.gd -> res://newpack/p.gd'],
      'the files behind the link do not move, and nothing garbled is listed',
    );
    const scened = outcome.inPlace.find((one) => one.path === 'res://main.tscn')?.after ?? '';
    assert.match(
      scened,
      /path="res:\/\/newpack\/lnk\/a\.gd"/,
      'the path through the link follows the folder',
    );
    assert.match(scened, /path="res:\/\/shared\/a\.gd"/, 'the path to the real place stays');
    assert.match(scened, /path="res:\/\/newpack\/p\.gd"/);
    assert.deepEqual(outcome.report['leftAlone'] ?? [], [], 'nothing is left naming the old folder');
  } finally {
    sweep(root);
  }
}

export function testAMovedScriptKeepsItsRelativePathsOnAWalkedRoute(): void {
  const root = tmpDir();
  const project = join(root, 'project');
  writeTree(project, {
    'project.godot': '',
    'kit/.gdignore': '',
    'kit/sub/s.gd': 'extends Node\nconst H = preload("h.gd")\n',
    'kit/sub/h.gd': 'extends Node\n',
  });
  try {
    const made = [
      linkTo(join(project, 'kit', 'sub'), join(project, 'via1')),
      linkTo(join(project, 'kit', 'sub'), join(project, 'via2')),
    ];
    assert.ok(!made.includes(false), 'the platform makes a link to a folder');
    const outcome = planFileMove(project, join(project, 'via2', 's.gd'), join(project, 'gear.gd'));
    assert.ok(outcome.ok, JSON.stringify(outcome));
    const after = outcome.moved.find((file) => file.from === 'res://kit/sub/s.gd')?.text?.after ?? '';
    assert.match(after, /preload\("via[12]\/h\.gd"\)/, after);
    assert.ok(!after.includes('kit/'), `no path under the .gdignore: ${after}`);
  } finally {
    sweep(root);
  }
}

function projectWithTwoPaths(): { root: string; project: string } {
  const root = tmpDir();
  const project = join(root, 'project');
  writeTree(project, {
    'project.godot': '',
    'hero.gd': HERO,
    'real/r.gd': USES_HERO(''),
    'kit/.gdignore': '',
    'kit/sub/s.gd': USES_HERO(KIT_HEAD),
    'other/.gdignore': '',
    'other/x.gd': 'extends Node\n# Hero\n',
    'kit/deep/project.godot': '',
    'kit/deep/d.gd': 'extends Node\n',
  });
  writeTree(root, { 'outside/o.gd': USES_HERO('') });
  const made = [
    linkTo(join(project, 'real'), join(project, 'link')),
    linkTo(join(project, 'kit', 'sub'), join(project, 'via1')),
    linkTo(join(project, 'kit', 'sub'), join(project, 'via2')),
    linkTo(join(project, 'other'), join(project, 'kit', 'lnk')),
    linkTo(join(project, 'kit'), join(project, 'other', 'back')),
    linkTo(join(project, 'other'), join(project, 'aaa')),
    linkTo(join(root, 'outside'), join(project, 'shared')),
    linkTo(join(root, 'outside'), join(project, 'kit', 'far')),
  ];
  assert.ok(!made.includes(false), 'the platform makes a link to a folder');
  return { root, project };
}

async function renamedIn(
  project: string,
  request: { script: string; symbol: string; to: string },
  services: Pick<RenameServices, 'references' | 'definitions'> = NO_LANGUAGE_SERVER,
): Promise<Extract<Awaited<ReturnType<typeof renameSymbol>>, { ok: true }>> {
  const outcome = await renameSymbol(
    {
      projectPath: project,
      scriptPath: request.script,
      symbol: request.symbol,
      newName: request.to,
      newScriptPath: null,
    },
    { namesTaken: engineSaying(), ...services },
  );
  assert.ok(outcome.ok, `the rename of ${request.symbol} was refused: ${JSON.stringify(outcome)}`);
  return outcome;
}

function referencesToSpeed(project: string): Pick<RenameServices, 'references' | 'definitions'> {
  const place = (file: string, source: string): { file: string; line: number; character: number } => {
    const lines = source.split('\n');
    const line = lines.findIndex((one) => one.includes('speed'));
    return { file, line, character: lines[line]?.indexOf('speed') ?? 0 };
  };
  const answer = [
    place(join(project, 'hero.gd'), HERO),
    place(join(project, 'real', 'r.gd'), USES_HERO('')),
    place(join(project, 'kit', 'sub', 's.gd'), USES_HERO(KIT_HEAD)),
  ];
  return {
    references: async () => await Promise.resolve(answer),
    definitions: async () => await Promise.resolve([]),
  };
}

export async function testAFileTwoPathsReachIsRenamedOnce(): Promise<void> {
  const { root, project } = projectWithTwoPaths();
  try {
    const kitPath = (spelling: string): string => join(project, spelling, 's.gd');
    const kitRename = async (script: string): Promise<string[]> =>
      filesReported((await renamedIn(project, { script, symbol: 'Kit', to: 'Gear' })).report);

    assert.deepEqual(
      [
        projectTexts(project).find((file) => file.path === 'res://real/r.gd')?.realPath,
        projectTexts(project).some((file) => file.path === 'res://link/r.gd'),
      ],
      [undefined, false],
      'the file under its own path, and not under the link',
    );
    const named = projectTexts(project, ['res://link/r.gd']);
    assert.deepEqual(
      [
        named.find((file) => file.path === 'res://link/r.gd')?.realPath,
        named.some((file) => file.path === 'res://real/r.gd'),
      ],
      ['res://real/r.gd', false],
      'the file under the path named, which says where it lives',
    );

    assert.deepEqual(await kitRename(kitPath('via2')), ['res://via2/s.gd'], 'the path the caller gave');
    assert.deepEqual(
      await kitRename(join(project, 'kit', 'sub', 's.gd')),
      ['res://via1/s.gd'],
      'the first link path when the caller named the real one',
    );
    const viaOne = projectTexts(project).find((file) => file.path === 'res://via1/s.gd');
    assert.equal(viaOne?.realPath, 'res://kit/sub/s.gd');
    assert.ok(
      !ignoredTexts(project).some((file) => file.path === 'res://kit/sub/s.gd'),
      'a file the project reaches is no copy left alone',
    );

    if (process.platform === 'win32' || process.platform === 'darwin') {
      assert.deepEqual(await kitRename(kitPath('Via2')), ['res://via2/s.gd']);
      assert.ok(
        projectTexts(project, ['res://Via2/s.gd']).some((file) => file.path === 'res://via2/s.gd'),
        'the walk spells the path, not the caller',
      );
    } else {
      console.log('skipped: this file system tells case apart, so no path in another case opens');
    }

    const member = await renamedIn(
      project,
      { script: join(project, 'hero.gd'), symbol: 'speed', to: 'pace' },
      referencesToSpeed(project),
    );
    assert.deepEqual(filesReported(member.report), ['res://hero.gd', 'res://real/r.gd', 'res://via1/s.gd']);

    const files = [...projectTexts(project), ...ignoredTexts(project)].map((file) => file.path);
    assert.ok(!files.some((path) => path.endsWith('/o.gd')), `nothing outside is read: ${files.join(', ')}`);
    assert.deepEqual(
      ignoredTexts(project)
        .filter((file) => file.path.endsWith('x.gd') || file.path.endsWith('d.gd'))
        .map((file) => [file.path, file.why, file.folder]),
      [
        ['res://other/x.gd', 'gdignore', 'res://other/'],
        ['res://kit/deep/d.gd', 'gdignore', 'res://kit/'],
      ],
      'each copy once, with the topmost left-out folder above it and its reason',
    );
    writeTree(root, { 'outside/f.gd': '' });
    const fileLinked = linkTo(join(root, 'outside', 'f.gd'), join(project, 'flink.gd'), 'file');
    assert.deepEqual(linksOut(project), fileLinked ? ['res://flink.gd', 'res://shared/'] : ['res://shared/']);
    if (!fileLinked) {
      console.log('skipped: this platform refuses a link to a file');
    }

    const moved = planFileMove(project, join(project, 'kit', 'sub', 's.gd'), join(project, 't.gd'));
    assert.ok(moved.ok, JSON.stringify(moved));
    assert.deepEqual(
      [moved.inPlace.length, filesReported(moved.report), moved.moved.map((one) => one.to)],
      [0, ['res://t.gd'], ['res://t.gd']],
    );

    const outcome = await renamedIn(project, {
      script: join(project, 'hero.gd'),
      symbol: 'Hero',
      to: 'Champion',
    });
    const left = JSON.stringify(get(outcome.report, 'leftAlone') ?? []);
    assert.deepEqual(filesReported(outcome.report), ['res://hero.gd', 'res://real/r.gd', 'res://via1/s.gd']);
    assert.equal(get(get(outcome.report, 'summary'), 'filesChanged'), 3);
    assert.ok(!/real\/r\.gd|link\/r\.gd/.test(left), `left alone names neither path: ${left}`);
    applyRewrites(outcome.rewrites);
    assert.match(readFileSync(join(project, 'real', 'r.gd'), 'utf8'), /var h: Champion = Champion\.new\(\)/);
  } finally {
    sweep(root);
  }
}
