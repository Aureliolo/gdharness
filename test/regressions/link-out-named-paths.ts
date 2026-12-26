import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { planFileMove } from '../../src/file-move.js';
import { runImport } from '../../src/headless.js';
import { insideProject, linkOutOf, resolveWithinProject } from '../../src/paths.js';
import { renameSymbol } from '../../src/rename-symbol.js';
import { applyRewrites } from '../../src/rewrites.js';
import { projectSourceOf } from '../../src/server/profile.js';
import { scriptsToDiagnose } from '../../src/server/script-diagnostics.js';
import { casesOutOfPath } from '../../src/test-selection.js';
import { asArray, get, text } from '../support/json.js';
import type { JsonRpcMessage } from '../support/json-rpc.js';
import { parseTextContent } from '../support/json-rpc.js';
import { moveProject } from '../support/regression/move-projects.js';
import { standInEngine } from '../support/regression/playing-editor.js';
import {
  engineSaying,
  NO_LANGUAGE_SERVER,
  renameProject,
  renameReadings,
} from '../support/regression/rename-projects.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { tmpDir, writeTree } from '../support/regression/scene-trees.js';
import { withStdioServer } from '../support/regression/stdio-server.js';
import { reservePort, ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

function projectLinkedOut(project: string): { outside: string; fileLinked: boolean } {
  const outside = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-outside-'));
  writeTree(outside, {
    'o.gd': 'class_name Shared\nextends Node\nvar t: Told = null\nconst G = "res://game.gd"\n',
    'p.gd': 'extends Node\nvar t: Told = null\n',
    'b.res': 'RSCN res://game.gd',
  });
  symlinkSync(outside, join(project, 'shared'), 'junction');
  let fileLinked = true;
  try {
    symlinkSync(join(outside, 'p.gd'), join(project, 'linked.gd'), 'file');
  } catch {
    fileLinked = false;
  }
  return { outside, fileLinked };
}

export async function testARenameLeavesAloneWhatLiesBehindALinkOutOfTheProject(): Promise<void> {
  const project = renameProject();
  const moving = moveProject();
  const { outside, fileLinked } = projectLinkedOut(project);
  try {
    const before = (name: string): string => readFileSync(join(outside, name), 'utf8');
    const kept = { o: before('o.gd'), p: before('p.gd') };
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
    const { changed } = renameReadings(outcome.report);
    assert.ok(changed.includes('res://told.gd:1'), `the rename ran: ${JSON.stringify(changed)}`);
    applyRewrites(outcome.rewrites);
    assert.deepEqual([before('o.gd'), before('p.gd')], [kept.o, kept.p], 'nothing behind a link is written');
    const ignored = asArray(get(outcome.report, 'leftAlone')).filter(
      (one) => text(get(one, 'kind')) === 'ignored',
    );
    const named = (path: string): unknown[] => ignored.filter((one) => get(one, 'file') === path);
    assert.equal(named('res://shared/').length, 1, JSON.stringify(ignored));
    assert.match(text(get(named('res://shared/')[0], 'why')), /a link that leads out of the project/);
    assert.equal(named('res://shared/o.gd').length, 0, 'nothing behind the link is listed');
    if (fileLinked) {
      assert.equal(named('res://linked.gd').length, 1, 'a file link out is named too');
    } else {
      console.log('  skipped the file link: the platform refuses one');
    }

    symlinkSync(outside, join(moving, 'shared'), 'junction');
    const move = planFileMove(moving, join(moving, 'game.gd'), join(moving, 'moved_game.gd'));
    assert.ok(move.ok, `the move was refused: ${JSON.stringify(move)}`);
    const said = asArray(get(move.report, 'leftAlone')).map((one) => text(get(one, 'file')));
    assert.deepEqual(
      said.filter((file) => file.startsWith('res://shared')),
      ['res://shared/'],
      'the link is named once and no binary resource behind it',
    );
    assert.equal(before('o.gd'), kept.o, 'the move wrote nothing behind the link');

    const behind = planFileMove(project, join(project, 'shared', 'o.gd'), join(project, 'o.gd'));
    assert.ok(!behind.ok, 'a file behind a link is not moved');
    assert.match(behind.reason, /shared[\\/]o\.gd is not inside the project\./);
    assert.ok(existsSync(join(outside, 'o.gd')), 'and stays where it is');
    const own = planFileMove(project, project, join(project, 'elsewhere'));
    assert.ok(
      !own.ok && own.reason.includes('The project directory itself cannot be moved'),
      'the folder itself',
    );

    const symbol = await renameSymbol(
      {
        projectPath: project,
        scriptPath: join(project, 'shared', 'o.gd'),
        symbol: 'Shared',
        newName: 'Common',
        newScriptPath: null,
      },
      { namesTaken: engineSaying(), ...NO_LANGUAGE_SERVER },
    );
    assert.ok(!symbol.ok, 'a script behind a link is not renamed');
    assert.match(symbol.reason, /shared[\\/]o\.gd is not inside the project\./);
    assert.doesNotMatch(symbol.reason, /\.gdignore|project\.godot|starts with a dot/);
    assert.equal(before('o.gd'), kept.o);

    mkdirSync(join(project, 'held'));
    symlinkSync(outside, join(project, 'held', 'far'), 'junction');
    const heldRefused = scriptsToDiagnose(project, 'res://held');
    assert.ok(
      !heldRefused.ok && heldRefused.reason.includes('held/far is a link that leads out of the project'),
      JSON.stringify(heldRefused),
    );
    assert.deepEqual(scriptsToDiagnose(project, 'res://shared'), { ok: true, value: null });

    mkdirSync(join(project, 'real'));
    symlinkSync(join(project, 'real'), join(project, 'inner'), 'junction');
    assert.equal(linkOutOf(project, join(project, 'shared', 'o.gd')), 'res://shared/');
    assert.equal(linkOutOf(project, join(project, 'inner', 'i.gd')), null);
    assert.equal(linkOutOf(project, join(outside, 'o.gd')), null);
    if (fileLinked) {
      assert.equal(linkOutOf(project, join(project, 'linked.gd')), 'res://linked.gd');
    }
  } finally {
    sweep(project, moving, outside);
  }
}

function namedPathProject(): { project: string; outside: string; fileLinks: boolean } {
  const sandbox = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-named-'));
  const project = join(sandbox, 'project');
  const outside = join(sandbox, 'outside');
  writeTree(project, {
    'project.godot': 'config_version=5\n',
    'a.gd': 'extends Node\n',
    'real/r.gd': 'extends Node\n',
    'linked.gdx/x.gd': 'extends Node\n',
  });
  writeTree(outside, { 'o.gd': 'extends Node\n', 'tool/plugin.cfg': '[plugin]\n' });
  const junction = (target: string, name: string): void => {
    symlinkSync(target, join(project, name), 'junction');
  };
  junction(join(project, 'real'), 'link');
  junction(outside, 'shared');
  junction(join(project, 'real', 'old'), 'gone');
  junction(join(outside, 'later'), 'later');
  junction(join(project, 'ring2'), 'ring1');
  junction(join(project, 'ring1'), 'ring2');
  junction(join(project, 'real'), 'my link');
  junction(outside, 'out link');
  symlinkSync(join(project, 'real'), join(outside, 'back'), 'junction');
  symlinkSync(project, join(sandbox, 'alias'), 'junction');
  mkdirSync(join(project, 'addons'));
  junction(join(outside, 'tool'), join('addons', 'tool'));
  let fileLinks = true;
  try {
    symlinkSync(join(outside, 'o.gd'), join(project, 'linked.gd'), 'file');
    symlinkSync(join(outside, 'made.gd'), join(project, 'made.gd'), 'file');
  } catch {
    fileLinks = false;
  }
  return { project, outside, fileLinks };
}

export async function testANamedPathBehindALinkOutIsRefused(): Promise<void> {
  const { project, outside, fileLinks } = namedPathProject();
  try {
    const refusal = (given: string, link: string): string =>
      `Path '${given}' leads out of the project through the link ${link}, and only what is inside the project is taken here.`;
    const reasonOf = (given: string, options?: { root?: boolean }): string => {
      const found = resolveWithinProject(project, given, options);
      return found.ok ? `accepted ${found.absolutePath}` : found.reason;
    };
    assert.equal(reasonOf('res://shared/o.gd'), refusal('res://shared/o.gd', 'res://shared/'));
    assert.equal(reasonOf('res://shared', { root: true }), refusal('res://shared', 'res://shared/'));
    const absolute = join(project, 'shared', 'o.gd');
    assert.equal(reasonOf(absolute), refusal(absolute, 'res://shared/'));
    assert.equal(reasonOf('res://shared/new/x.gd'), refusal('res://shared/new/x.gd', 'res://shared/'));
    if (fileLinks) {
      assert.equal(reasonOf('res://linked.gd'), refusal('res://linked.gd', 'res://linked.gd'));
      assert.equal(reasonOf('res://made.gd'), refusal('res://made.gd', 'res://made.gd'));
    } else {
      console.log('  skipped the file links: the platform refuses one');
    }
    assert.deepEqual(resolveWithinProject(project, 'res://linked.gdx/x.gd'), {
      ok: true,
      absolutePath: join(project, 'linked.gdx', 'x.gd'),
      relativePath: 'linked.gdx/x.gd',
    });
    assert.deepEqual(resolveWithinProject(project, 'res://link/r.gd'), {
      ok: true,
      absolutePath: join(project, 'link', 'r.gd'),
      relativePath: 'link/r.gd',
    });
    rmSync(join(project, 'real', 'old'), { recursive: true, force: true });
    assert.equal(resolveWithinProject(project, 'res://gone/x.gd').ok, true, 'a link whose target is gone');
    assert.equal(reasonOf('res://later/x.gd'), refusal('res://later/x.gd', 'res://later/'));
    assert.equal(reasonOf('res://later', { root: true }), refusal('res://later', 'res://later/'));
    assert.equal(linkOutOf(project, join(project, 'later', 'x.gd')), 'res://later/');
    assert.equal(resolveWithinProject(project, 'res://ring1/x.gd').ok, true, 'a ring of links');
    assert.equal(resolveWithinProject(project, 'res://shared/back/r.gd').ok, true, 'out and back in');
    assert.equal(resolveWithinProject(project, 'res://my link/r.gd').ok, true, 'a link with a space');
    assert.equal(reasonOf('res://out link/o.gd'), refusal('res://out link/o.gd', 'res://out link/'));

    const named = [join(dirname(project), 'alias')];
    if (process.platform === 'win32') {
      named.push(project.toUpperCase());
    }
    for (const root of named) {
      for (const [given, options] of [
        ['res://ring1/x.gd', undefined],
        ['res://ring1', { root: true }],
        ['res://link/r.gd', undefined],
        ['res://gone/x.gd', undefined],
        ['res://shared/back/r.gd', undefined],
        ['res://my link/r.gd', undefined],
      ] as const) {
        const found = resolveWithinProject(root, given, options);
        assert.ok(found.ok, `${root} ${given}: ${JSON.stringify(found)}`);
      }
      const refused = resolveWithinProject(root, 'res://shared/o.gd');
      assert.ok(!refused.ok && refused.reason.includes('through the link res://shared/'), root);
    }

    for (const given of ['res://shared/o.gd', 'res://later/x.gd', 'addons/tool/plugin.cfg']) {
      const found = resolveWithinProject(project, given, { forTheEngine: true });
      assert.ok(found.ok, `${given}: ${JSON.stringify(found)}`);
    }
    assert.match(reasonOf('../outside/o.gd'), /resolves outside the project directory/);
    const stillRefused = resolveWithinProject(project, '../outside/o.gd', { forTheEngine: true });
    assert.ok(!stillRefused.ok && stillRefused.reason.includes('resolves outside the project directory'));

    assert.deepEqual(scriptsToDiagnose(project, 'res://shared'), { ok: true, value: null });
    const source = projectSourceOf(project);
    assert.equal(source('res://shared/o.gd'), null);
    assert.equal(source('res://a.gd'), 'extends Node\n');
    const split = casesOutOfPath(project, 'res://shared/o_test.gd:test_x', undefined);
    assert.ok(split.ok, JSON.stringify(split));
    assert.deepEqual(split.path, ['res://shared/o_test.gd']);

    await withStdioServer(
      async (call) => {
        const through = 'through the link res://shared/';
        const answers = [
          await call('script_diagnostics', { projectPath: project, scriptPath: 'res://shared/o.gd' }),
          await call('script_diagnostics', { projectPath: project, scriptPath: ['res://shared/o.gd'] }),
          await call('script_edit', {
            op: 'rename',
            projectPath: project,
            scriptPath: 'res://shared/o.gd',
            symbol: 'Shared',
            newName: 'Common',
          }),
          await call('project_search', { projectPath: project, query: 'extends', path: 'res://shared' }),
        ];
        for (const answer of answers) {
          assert.ok(answer.includes(through), answer);
        }
        const inARing = await call('project_search', {
          projectPath: join(dirname(project), 'alias'),
          query: 'extends',
          path: 'res://ring1/x.gd',
        });
        assert.match(inARing, /^There is nothing at res:\/\/ring1\/x\.gd to search\./, inARing);
        const kept = readdirSync(outside).toSorted();
        const moves = [
          await call('resource_edit', {
            op: 'move',
            projectPath: project,
            resourcePath: 'res://a.gd',
            newPath: 'res://shared/a.gd',
          }),
          await call('resource_edit', {
            op: 'move',
            projectPath: project,
            resourcePath: 'res://a.gd',
            newPath: 'res://later/a.gd',
          }),
          await call('script_edit', {
            op: 'rename',
            projectPath: project,
            scriptPath: 'res://a.gd',
            symbol: 'A',
            newName: 'B',
            newScriptPath: 'res://shared/a.gd',
          }),
        ];
        for (const [at, link] of [
          [0, 'res://shared/'],
          [1, 'res://later/'],
          [2, 'res://shared/'],
        ] as const) {
          const said = String(moves[at]);
          assert.ok(said.includes(`through the link ${link}`), said);
        }
        const fromBehind = [
          await call('resource_edit', {
            op: 'move',
            projectPath: project,
            resourcePath: 'res://shared/o.gd',
            newPath: 'res://moved.gd',
          }),
          await call('script_edit', {
            op: 'rename',
            projectPath: project,
            scriptPath: 'res://shared/o.gd',
            symbol: 'Shared',
            newName: 'Common',
          }),
        ];
        assert.ok(fromBehind[0]?.includes('through the link res://shared/'), String(fromBehind[0]));
        assert.ok(fromBehind[0]?.endsWith('Move it in the folder it lives in.'), String(fromBehind[0]));
        assert.ok(
          fromBehind[1]?.includes('Rename it in the project that holds the script.'),
          String(fromBehind[1]),
        );
        const fromGone = [
          await call('resource_edit', {
            op: 'move',
            projectPath: project,
            resourcePath: 'res://later/x.gd',
            newPath: 'res://moved.gd',
          }),
          await call('script_edit', {
            op: 'rename',
            projectPath: project,
            scriptPath: 'res://later/x.gd',
            symbol: 'X',
            newName: 'Y',
          }),
        ];
        for (const said of fromGone) {
          assert.ok(
            said.endsWith(
              "Path 'res://later/x.gd' leads out of the project through the link res://later/, and only what is inside the project is taken here.",
            ),
            said,
          );
        }
        const breakpoint = await call('debug_breakpoint', {
          op: 'set',
          projectPath: project,
          scriptPath: 'res://shared/o.gd',
          line: 1,
        });
        assert.equal(
          get(JSON.parse(breakpoint) as unknown, 'lineNotChecked'),
          'Line 1 of res://shared/o.gd was not checked, since the script lies behind the link res://shared/, which leads out of the project.',
          breakpoint,
        );
        assert.ok(existsSync(join(project, 'a.gd')), 'a.gd stays where it was');
        assert.deepEqual(readdirSync(outside).toSorted(), kept, 'nothing was written outside');
        assert.deepEqual(kept, ['back', 'o.gd', 'tool']);

        const taken = [
          await call('project_export', {
            op: 'run',
            projectPath: project,
            preset: 'Windows',
            outputPath: 'res://shared/game.exe',
          }),
          await call('project_settings', {
            op: 'disable_plugin',
            projectPath: project,
            pluginName: 'tool',
          }),
        ];
        for (const answer of taken) {
          assert.doesNotMatch(answer, /through the link/, answer);
        }
        assert.match(taken[0] ?? '', /export_presets\.cfg/, `the export went past the path: ${taken[0]}`);
      },
      { GODOT_PATH: standInEngine() },
    );
    await aFileBehindALinkIsReadByTheEngine(project, outside);
  } finally {
    sweep(dirname(project));
  }
}

export function testAnAbsolutePathInsideTheProjectIsSpeltAsTheDiskSpellsIt(): void {
  const project = tmpDir();
  try {
    writeTree(project, { 'project.godot': 'config_version=5\n', 'real/r.gd': 'extends Node\n' });
    if (!existsSync(join(project, 'REAL', 'R.GD'))) {
      console.log('  skipped: this disk tells names apart by case');
      return;
    }
    const found = resolveWithinProject(project, join(project, 'REAL', 'R.GD'));
    assert.ok(found.ok, JSON.stringify(found));
    assert.equal(found.relativePath, 'real/r.gd');
    const named = resolveWithinProject(project, 'res://REAL/R.GD');
    assert.ok(
      named.ok && named.relativePath === 'REAL/R.GD',
      'a res:// path keeps the spelling it was given',
    );
  } finally {
    sweep(project);
  }
}

export function testAnAbsolutePathIsRespeltOnlyWhereCaseIsIgnored(): void {
  const project = tmpDir();
  try {
    writeTree(project, { 'project.godot': 'config_version=5\n', 'Real/r.gd': 'extends Node\n' });
    const folderIgnoresCase = existsSync(join(project, 'real'));
    for (const ignoring of [true, false]) {
      assert.equal(insideProject(project, join(project, 'Real', 'r.gd'), ignoring), 'Real/r.gd');
    }
    assert.equal(
      insideProject(project, join(project, 'real', 'new.gd'), false),
      'real/new.gd',
      'where case matters, a folder of another case is not the one named',
    );
    if (folderIgnoresCase) {
      assert.equal(insideProject(project, join(project, 'real', 'new.gd'), true), 'Real/new.gd');
    } else {
      console.log('  skipped the respelling branch: this disk tells names apart by case');
    }
  } finally {
    sweep(project);
  }
}

async function aFileBehindALinkIsReadByTheEngine(project: string, outside: string): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('  skipped the engine reads behind a link: Godot not found');
    return;
  }
  writeTree(outside, {
    's.tscn':
      '[gd_scene load_steps=6 format=3]\n\n' +
      '[sub_resource type="Animation" id="Animation_walk"]\n\n' +
      '[sub_resource type="AnimationLibrary" id="AnimationLibrary_a"]\n' +
      '_data = {\n&"walk": SubResource("Animation_walk")\n}\n\n' +
      '[sub_resource type="AnimationNodeAnimation" id="AnimationNodeAnimation_walk"]\nanimation = &"walk"\n\n' +
      '[sub_resource type="AnimationNodeStateMachine" id="AnimationNodeStateMachine_a"]\n' +
      'states/walk/node = SubResource("AnimationNodeAnimation_walk")\n\n' +
      '[node name="S" type="Node2D"]\n\n' +
      '[node name="Player" type="AnimationPlayer" parent="."]\nlibraries/ = SubResource("AnimationLibrary_a")\n\n' +
      '[node name="Tree" type="AnimationTree" parent="."]\n' +
      'tree_root = SubResource("AnimationNodeStateMachine_a")\nanim_player = NodePath("../Player")\n',
    'r.tres': '[gd_resource type="Gradient" format=3]\n\n[resource]\n',
  });
  writeTree(project, { 'real/Level.tscn': '[gd_scene format=3]\n\n[node name="L" type="Node2D"]\n' });
  const imported = await runImport(godotPath, project);
  assert.ok(imported.ok, `the fixture's first import failed: ${JSON.stringify(imported)}`);
  const server = new ServerProcess({
    env: {
      GODOT_PATH: godotPath,
      GDHARNESS_PROJECT: project,
      GDHARNESS_BRIDGE_PORT: String(await reservePort()),
      GDHARNESS_LSP_PORT: String(await reservePort()),
      GDHARNESS_RUNTIME_DIR: mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-linked-rt-')),
    },
  });
  const call = async (name: string, args: Record<string, unknown>): Promise<JsonRpcMessage> =>
    await server.request('tools/call', { name, arguments: { projectPath: project, ...args } }, 240_000);
  try {
    await server.initialize('linked-read');
    const refused = 'must name a file inside the project';
    const tree = parseTextContent(await call('scene_tree', { scenePath: 'res://shared/s.tscn' }));
    assert.equal(get(tree, 'tree', 'name'), 'S', JSON.stringify(tree));
    if (process.platform === 'win32') {
      const cased = parseTextContent(await call('scene_tree', { scenePath: 'res://REAL/level.tscn' }));
      assert.equal(get(cased, 'tree', 'name'), 'L', JSON.stringify(cased));
      assert.equal(get(cased, 'engine_messages'), undefined, JSON.stringify(cased));
    }
    const resource = parseTextContent(
      await call('resource_edit', { op: 'read', resourcePath: 'res://shared/r.tres' }),
    );
    assert.equal(get(resource, 'resourceType'), 'Gradient', JSON.stringify(resource));
    const animations = parseTextContent(
      await call('scene_animation', {
        op: 'read',
        scenePath: 'res://shared/s.tscn',
        playerNodePath: 'Player',
      }),
    );
    assert.deepEqual(
      asArray(get(animations, 'animations')).map((entry) => get(entry, 'animationName')),
      ['walk'],
      JSON.stringify(animations),
    );
    const states = parseTextContent(
      await call('scene_animation', {
        op: 'read_states',
        scenePath: 'res://shared/s.tscn',
        animTreePath: 'Tree',
      }),
    );
    assert.ok(
      asArray(get(states, 'states')).some((state) => get(state, 'stateName') === 'walk'),
      JSON.stringify(states),
    );
    for (const answer of [tree, resource, animations, states]) {
      assert.ok(!JSON.stringify(answer).includes(refused), JSON.stringify(answer));
    }
  } finally {
    await server.stop();
  }
}
