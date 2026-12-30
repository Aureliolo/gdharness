import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { installMergeDriver, removeMergeDriver } from '../../src/merge-driver.js';
import { mergeGodotText } from '../../src/scene-merge.js';
import { spawnSyncHidden } from '../../src/spawn.js';
import { withHome } from '../support/cli-home.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { sweep } from '../support/sweep.js';

const HEAD = '[gd_scene load_steps=2 format=3 uid="uid://mergecase"]\n';
const SHAPE = '[sub_resource type="RectangleShape2D" id="RectangleShape2D_a"]\nsize = Vector2(1, 1)\n';
const ROOT = '[node name="Main" type="Node2D"]\n';
const BASE = `${HEAD}\n${SHAPE}\n${ROOT}\n[node name="Body" type="CollisionShape2D" parent="."]\nshape = SubResource("RectangleShape2D_a")\n`;

/** Both sides add a node with a sub-resource of its own under one clashing id. */
function withAdded(name: string, size: number): string {
  const shape = `[sub_resource type="RectangleShape2D" id="RectangleShape2D_b"]\nsize = Vector2(${size}, ${size})\n`;
  const node = `[node name="${name}" type="CollisionShape2D" parent="."]\nshape = SubResource("RectangleShape2D_b")\n`;
  return `${BASE.replace('load_steps=2', 'load_steps=3').replace(ROOT, () => `${shape}\n${ROOT}`)}\n${node}`;
}

const moved = (x: number): string =>
  BASE.replace('parent="."]\n', () => `parent="."]\nposition = Vector2(${x}, 0)\n`);

export function testScenesAreMergedByMeaning(): void {
  const merged = mergeGodotText(BASE, withAdded('Left', 2), withAdded('Right', 3), 'res://main.tscn', 7);
  assert.deepEqual(merged, {
    conflicts: 0,
    text: `[gd_scene load_steps=4 format=3 uid="uid://mergecase"]

${SHAPE}
[sub_resource type="RectangleShape2D" id="RectangleShape2D_b"]
size = Vector2(2, 2)

[sub_resource type="RectangleShape2D" id="RectangleShape2D_b_2"]
size = Vector2(3, 3)

[node name="Main" type="Node2D"]

[node name="Body" type="CollisionShape2D" parent="."]
shape = SubResource("RectangleShape2D_a")

[node name="Left" type="CollisionShape2D" parent="."]
shape = SubResource("RectangleShape2D_b")

[node name="Right" type="CollisionShape2D" parent="."]
shape = SubResource("RectangleShape2D_b_2")
`,
  });

  assert.deepEqual(mergeGodotText(BASE, moved(1), moved(2), 'res://main.tscn', 7), {
    conflicts: 1,
    text: moved(1).replace(
      'position = Vector2(1, 0)\n',
      '<<<<<<< ours\nposition = Vector2(1, 0)\n=======\nposition = Vector2(2, 0)\n>>>>>>> theirs\n',
    ),
  });

  // A node deleted on one side that the other hangs a child from is a person's call.
  const bare = `${HEAD}\n${SHAPE}\n${ROOT}`;
  const child = `${BASE}\n[node name="Kid" type="Node2D" parent="Body"]\n`;
  const orphaned = mergeGodotText(BASE, bare, child, 'res://main.tscn', 7);
  assert.equal(orphaned?.conflicts, 1, JSON.stringify(orphaned));
  assert.ok(orphaned.text.includes('=======\n[node name="Body"'), orphaned.text);

  assert.equal(mergeGodotText(BASE, `${BASE}what is this\n`, moved(2), 'res://main.tscn', 7), null);

  const settings = 'config_version=5\n\n[application]\n\nconfig/name="Game"\n';
  assert.deepEqual(
    mergeGodotText(
      settings,
      `${settings}run/max_fps=60\n`,
      `${settings}\n[autoload]\n\nMusic="*res://music.gd"\n`,
      'project.godot',
      7,
    ),
    {
      conflicts: 0,
      text: `${settings}run/max_fps=60\n\n[autoload]\n\nMusic="*res://music.gd"\n`,
    },
  );
}

function git(project: string, ...args: string[]): { status: number | null; stdout: string } {
  return spawnSyncHidden('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], {
    cwd: project,
    encoding: 'utf8',
  });
}

/** Two branches off BASE, one change each, merged the way a person merges them. */
function mergedByGit(project: string, ours: string, theirs: string): { status: number | null; text: string } {
  const scene = join(project, 'main.tscn');
  const commit = (branch: string, text: string): void => {
    git(project, 'checkout', '-q', '-B', branch, 'start');
    writeFileSync(scene, text);
    git(project, 'commit', '-q', '-am', branch);
  };
  commit('theirs', theirs);
  commit('ours', ours);
  const { status } = git(project, 'merge', '-q', '--no-edit', 'theirs');
  const text = readFileSync(scene, 'utf8');
  git(project, 'reset', '-q', '--hard');
  return { status, text };
}

function repository(prefix: string): string {
  const project = mkdtempSync(join(realpathSync(tmpdir()), prefix));
  writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
  writeFileSync(join(project, 'main.tscn'), BASE);
  writeFileSync(join(project, '.gitattributes'), '*.png binary\n');
  git(project, 'init', '-q');
  git(project, 'config', 'core.autocrlf', 'false');
  return project;
}

export function testMergeDriverGoesInAndComesOut(): void {
  const project = repository('gdharness-merge-install-');
  try {
    const attributes = (): string => readFileSync(join(project, '.gitattributes'), 'utf8');
    installMergeDriver(project);
    installMergeDriver(project);
    assert.equal(
      attributes(),
      '*.png binary\n*.tscn merge=gdharness\n*.tres merge=gdharness\nproject.godot merge=gdharness\n',
    );
    assert.match(git(project, 'config', 'merge.gdharness.driver').stdout, /merge-driver %O %A %B %L %P/);

    assert.equal(removeMergeDriver(project), true);
    assert.equal(attributes(), '*.png binary\n');
    assert.equal(git(project, 'config', 'merge.gdharness.driver').stdout, '');
  } finally {
    sweep(project);
  }
}

export function testAnInstalledMergeDriverMergesScenesGodotLoads(): void {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('installed merge driver regression skipped (Godot not found)');
    return;
  }
  const project = repository('gdharness-merge-engine-');
  try {
    const setUp = spawnSyncHidden(
      process.execPath,
      [resolve('build', 'cli.js'), 'setup', project, '--merge', '--no-connect', '--no-skill', '--yes'],
      {
        encoding: 'utf8',
        timeout: 240_000,
        env: withHome({ ...process.env, GODOT_PATH: godotPath }, join(project, '.home')),
      },
    );
    assert.equal(setUp.status, 0, `${setUp.stdout}${setUp.stderr}`);
    writeFileSync(join(project, '.gitignore'), '.godot/\n.home/\naddons/\n');
    git(project, 'add', '-A');
    git(project, 'commit', '-q', '-m', 'start');
    git(project, 'tag', 'start');

    const clean = mergedByGit(project, withAdded('Left', 2), withAdded('Right', 3));
    assert.equal(clean.status, 0, clean.text);
    writeFileSync(join(project, 'merged.tscn'), clean.text);
    writeFileSync(
      join(project, 'check.gd'),
      'extends SceneTree\n\nfunc _init() -> void:\n\tvar made: Node = (load("res://merged.tscn") as PackedScene).instantiate()\n' +
        '\tfor name: String in ["Left", "Right"]:\n\t\tvar node: CollisionShape2D = made.get_node(name)\n' +
        '\t\tprint(name, " ", (node.shape as RectangleShape2D).size.x)\n\tmade.free()\n\tquit()\n',
    );
    const loaded = spawnSyncHidden(
      godotPath,
      ['--headless', '--path', project, '--script', 'res://check.gd'],
      { encoding: 'utf8', timeout: 120_000 },
    );
    assert.match(loaded.stdout, /Left 2(\.0)?\r?\nRight 3(\.0)?\r?\n/, `${loaded.stdout}${loaded.stderr}`);

    const clash = mergedByGit(project, moved(1), moved(2));
    assert.equal(clash.status, 1, clash.text);
    assert.ok(clash.text.includes('<<<<<<< ours\nposition = Vector2(1, 0)\n=======\n'), clash.text);

    // A clone holds .gitattributes and no driver, and merges as git always has.
    git(project, 'config', '--remove-section', 'merge.gdharness');
    assert.equal(mergedByGit(project, withAdded('Left', 2), withAdded('Right', 3)).status, 1);
    assert.ok(existsSync(join(project, '.gitattributes')));
  } finally {
    sweep(project);
  }
}
