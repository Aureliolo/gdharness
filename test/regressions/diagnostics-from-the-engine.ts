import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSyncHidden } from '../../src/spawn.js';
import { asArray, get, text } from '../support/json.js';
import type { JsonRpcMessage } from '../support/json-rpc.js';
import { parseTextContent, textOf } from '../support/json-rpc.js';
import { GODOT_SYMBOLS, withFakeLanguageServer } from '../support/regression/fake-language-server.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { reservePort, ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

export async function testDiagnosticsWithoutAnEditorComeFromTheEngine(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('engine diagnostics regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-engine-diagnostics-'));
  const runtimeDir = mkdtempSync(join(tmpdir(), 'gdharness-engine-diagnostics-rt-'));
  writeFileSync(
    join(project, 'project.godot'),
    'config_version=5\n\n[application]\n\nconfig/name="Checked"\n\n[debug]\n\ngdscript/warnings/integer_division=2\n',
  );
  mkdirSync(join(project, 'warned'));
  writeFileSync(
    join(project, 'warned', 'warned.gd'),
    [
      'extends Node',
      '',
      '',
      'func total(unused_flag: bool) -> int:',
      '\tvar spare: int = 3',
      '\treturn 7 / 2',
      '',
      '',
      '@warning_ignore("unused_parameter")',
      'func quiet(ignored: int) -> void:',
      '\tpass',
      '',
    ].join('\n'),
  );
  writeFileSync(
    join(project, 'warned', 'mild.gd'),
    'extends Node\n\n\nfunc spare(unused: int) -> void:\n\tpass\n',
  );
  writeFileSync(
    join(project, 'warned', 'user.gd'),
    'extends Node\n\nconst Mild = preload("res://warned/mild.gd")\n',
  );
  mkdirSync(join(project, 'checked'));
  writeFileSync(
    join(project, 'checked', 'broken.gd'),
    'extends Node\n\n\nfunc hit() -> void:\n\trage()\n\tprint(undefined_thing)\n',
  );
  writeFileSync(
    join(project, 'checked', 'dependent.gd'),
    'extends Node\n\nconst Broken = preload("res://checked/broken.gd")\n',
  );
  writeFileSync(
    join(project, 'checked', 'fine.gd'),
    [
      'extends Node',
      '',
      'var settings: ConfigFile = ConfigFile.new()',
      '',
      '',
      'func _ready() -> void:',
      '\tvar _theme: Resource = load("res://audio/theme.ogg")',
      '\tvar _gone: Resource = ResourceLoader.load("gone.ogg")',
      '\tvar _here: Resource = load("res://checked/fine.gd")',
      '\tif ResourceLoader.exists("res://maybe.ogg"):',
      '\t\tvar _maybe: Resource = load("res://maybe.ogg")',
      '\tvar _read: Error = settings.load("res://settings.cfg")',
      '\tvar _folder: String = "res://levels/"',
      '\t# load("res://in/a/comment.ogg")',
      '\tvar _said: String = \'load("res://said/only.ogg")\'',
      '\tif "load(" in _said:',
      '\t\t_said = _said.to_lower()',
      '\tprint("done")',
      '\tvar _made: FileAccess = FileAccess.open("res://made/here.tres", FileAccess.WRITE)',
      '\tvar _back: Resource = load("res://made/here.tres")',
      '',
    ].join('\n'),
  );
  // A project never opened has no class cache listing its classes, as in a fresh clone.
  writeFileSync(join(project, 'checked', 'stash.gd'), 'class_name FixtureStash\nextends Node\n');
  writeFileSync(join(project, 'checked', 'holder.gd'), 'extends Node\n\nvar held: FixtureStash\n');
  writeFileSync(
    join(project, 'stage.tscn'),
    '[gd_scene format=3]\n\n[ext_resource type="Texture2D" path="res://gone.png" id="1_gone"]\n\n[node name="Stage" type="Sprite2D"]\ntexture = ExtResource("1_gone")\n',
  );
  const server = new ServerProcess({
    env: {
      GODOT_PATH: engine,
      GDHARNESS_RUNTIME_DIR: runtimeDir,
      GDHARNESS_BRIDGE_PORT: String(await reservePort()),
      GDHARNESS_LSP_PORT: String(await reservePort()),
    },
  });
  const diagnose = async (scriptPath: unknown): Promise<JsonRpcMessage> =>
    await server.request(
      'tools/call',
      { name: 'script_diagnostics', arguments: { projectPath: project, scriptPath } },
      ENGINE_CALL_TIMEOUT_MS,
    );
  try {
    await server.initialize('regression-test');
    const one = await diagnose('checked/broken.gd');
    const shown = textOf(one) ?? JSON.stringify(one);
    const answered = parseTextContent(one);
    assert.deepEqual(
      [
        get(answered, 'scriptPath'),
        get(answered, 'clean'),
        get(answered, 'errors'),
        get(answered, 'warnings'),
      ],
      ['checked/broken.gd', false, 2, 0],
      `one script compiled by the engine, its warnings read as well: ${shown}`,
    );
    assert.deepEqual(
      get(answered, 'diagnostics'),
      [
        { severity: 'error', message: 'Parse Error: Function "rage()" not found in base self.', line: 5 },
        {
          severity: 'error',
          message: 'Parse Error: Identifier "undefined_thing" not declared in the current scope.',
          line: 6,
        },
      ],
      `each error at its line: ${shown}`,
    );
    assert.equal(get(answered, 'checkedBy'), 'engine', shown);
    assert.deepEqual(get(answered, 'classesRebuiltFirst'), ['FixtureStash'], shown);
    assert.match(text(get(answered, 'languageServer')), /^Godot LSP is unavailable on port \d+/, shown);
    assert.match(
      text(get(answered, 'note')),
      /^No editor of this project is open to ask, so a headless engine compiled the scripts .* A second engine reports the warnings, at the levels the project sets, .* warnings is null when that engine could not answer\. editor_launch with hidden: true .* reports both with their columns\.$/,
      shown,
    );
    const warned = parseTextContent(await diagnose('warned/warned.gd'));
    const user = parseTextContent(await diagnose('warned/user.gd'));
    rmSync(join(project, 'warned'), { recursive: true });
    assert.deepEqual(
      [get(user, 'clean'), get(user, 'warnings'), get(user, 'diagnostics')],
      [true, 0, []],
      `a script is not given the warnings of what it loads: ${JSON.stringify(user)}`,
    );
    assert.deepEqual(
      [get(warned, 'clean'), get(warned, 'errors'), get(warned, 'warnings'), get(warned, 'diagnostics')],
      [
        false,
        1,
        2,
        [
          {
            severity: 'warning',
            message:
              'The parameter "unused_flag" is never used in the function "total()". If this is intended, prefix it with an underscore: "_unused_flag".',
            line: 4,
          },
          {
            severity: 'warning',
            message:
              'The local variable "spare" is declared but never used in the block. If this is intended, prefix it with an underscore: "_spare".',
            line: 5,
          },
          {
            severity: 'error',
            message:
              'Parse Error: Integer division. Decimal part will be discarded. (Warning treated as error.)',
            line: 6,
          },
        ],
      ],
      `the engine's warnings at the project's levels: ${JSON.stringify(warned)}`,
    );
    // The engine reads only the first of three syntax errors.
    writeFileSync(
      join(project, 'checked', 'unfinished.gd'),
      'extends Node\n\n\nfunc broken(:\n\tvar x = \n\tif x\n\t\tpass\n',
    );
    const unfinished = parseTextContent(await diagnose('checked/unfinished.gd'));
    rmSync(join(project, 'checked', 'unfinished.gd'));
    assert.deepEqual(
      get(unfinished, 'diagnostics'),
      [{ severity: 'error', message: 'Parse Error: Expected parameter name.', line: 4 }],
      JSON.stringify(unfinished),
    );
    assert.match(
      text(get(unfinished, 'note')),
      /but stops reading a script at its first syntax error, so an error after one shows once it is fixed, and so do its warnings, since a script that does not parse is not checked for any\./,
      JSON.stringify(unfinished),
    );

    const folder = await diagnose('checked');
    const all = parseTextContent(folder);
    const said = textOf(folder) ?? JSON.stringify(folder);
    assert.deepEqual(
      [
        get(all, 'clean'),
        get(all, 'scriptsChecked'),
        get(all, 'errors'),
        get(all, 'warnings'),
        get(all, 'nothingReported'),
        get(all, 'checkedBy'),
      ],
      [
        false,
        5,
        3,
        0,
        ['res://checked/fine.gd', 'res://checked/holder.gd', 'res://checked/stash.gd'],
        'engine',
      ],
      `a folder compiled whole, an engine past each failure, the clean scripts named apart: ${said}`,
    );
    const entryFor = (scriptPath: string): unknown =>
      asArray(get(all, 'scripts')).find((entry) => get(entry, 'scriptPath') === scriptPath);

    await withFakeLanguageServer(
      (uri) => uri,
      async (lspPort) => {
        const parted = new ServerProcess({
          env: {
            GODOT_PATH: engine,
            GDHARNESS_RUNTIME_DIR: runtimeDir,
            GDHARNESS_BRIDGE_PORT: String(await reservePort()),
            GDHARNESS_LSP_PORT: String(lspPort),
          },
        });
        try {
          await parted.initialize('regression-test');
          const mixed = await parted.request(
            'tools/call',
            {
              name: 'script_diagnostics',
              arguments: { projectPath: project, scriptPath: ['checked/fine.gd', 'checked/broken.gd'] },
            },
            ENGINE_CALL_TIMEOUT_MS,
          );
          const both = parseTextContent(mixed);
          assert.deepEqual(
            [
              get(both, 'scriptsChecked'),
              get(both, 'nothingReported'),
              get(both, 'errors'),
              get(both, 'checkedBy'),
              get(both, 'checkedByLanguageServer'),
            ],
            [2, ['res://checked/fine.gd'], 2, 'language server, then engine', 1],
            textOf(mixed) ?? JSON.stringify(mixed),
          );
        } finally {
          await parted.stop();
        }
      },
      undefined,
      [],
      undefined,
      0,
      0,
      GODOT_SYMBOLS,
      1,
    );
    const dependent = entryFor('res://checked/dependent.gd');
    assert.deepEqual(
      [get(dependent, 'diagnostics'), get(dependent, 'dependenciesWithErrors')],
      [
        [{ severity: 'error', message: 'Compile Error: Failed to compile depended scripts.' }],
        ['res://checked/broken.gd'],
      ],
      `a script failing for what it loads says which, without a line of its own: ${said}`,
    );
    assert.equal(
      get(all, 'classesRebuiltFirst'),
      undefined,
      `a cache already current is left alone: ${said}`,
    );
    mkdirSync(join(project, 'looped'));
    writeFileSync(
      join(project, 'looped', 'loop.gd'),
      'class_name FixtureLoop\nextends "res://looped/loop.gd"\n',
    );
    writeFileSync(join(project, 'looped', 'holder.gd'), 'extends Node\n\nvar held: FixtureLoop\n');
    const classCache = join(project, '.godot', 'global_script_class_cache.cfg');
    const looped = parseTextContent(await diagnose('looped/holder.gd'));
    const rebuiltAt = statSync(classCache).mtimeMs;
    const again = parseTextContent(await diagnose('looped/holder.gd'));
    const againAt = statSync(classCache).mtimeMs;
    rmSync(join(project, 'looped'), { recursive: true });
    assert.deepEqual(
      [get(looped, 'typesMissingFromTheClassCache'), get(looped, 'classesRebuiltFirst')],
      [[{ type: 'FixtureLoop', declaredIn: 'res://looped/loop.gd' }], undefined],
      JSON.stringify(looped),
    );
    assert.match(
      text(get(looped, 'staleAnalysis')),
      /^FixtureLoop \(res:\/\/looped\/loop\.gd\) is declared in this project and missing from \.godot\/global_script_class_cache\.cfg, .* The cache was rebuilt from the declarations on disk before these scripts were compiled, and the rebuild could not list it\. project_import refresh_classes names why under skipped\.$/,
      JSON.stringify(looped),
    );
    assert.deepEqual(
      [get(again, 'typesMissingFromTheClassCache'), againAt],
      [get(looped, 'typesMissingFromTheClassCache'), rebuiltAt],
      `the same answer, with the cache not written again: ${JSON.stringify(again)}`,
    );
    assert.deepEqual(
      [
        get(dependent, 'typesMissingFromTheClassCache'),
        get(entryFor('res://checked/broken.gd'), 'staleAnalysis'),
      ],
      [undefined, undefined],
      said,
    );

    assert.equal(
      textOf(await diagnose('checked/brokn.gd')),
      'Script file does not exist: res://checked/brokn.gd. The nearest .gd file is res://checked/broken.gd.',
    );
    const withMissing = parseTextContent(await diagnose(['checked/broken.gd', 'checked/brokn.gd']));
    assert.deepEqual(
      {
        scriptsNotRead: get(withMissing, 'scriptsNotRead'),
        entries: asArray(get(withMissing, 'scripts')).map((entry) => [
          get(entry, 'scriptPath'),
          get(entry, 'error') ?? get(entry, 'errors'),
        ]),
      },
      {
        scriptsNotRead: 1,
        entries: [
          [
            'res://checked/brokn.gd',
            'Script file does not exist: res://checked/brokn.gd. The nearest .gd file is res://checked/broken.gd.',
          ],
          ['res://checked/broken.gd', 2],
        ],
      },
      JSON.stringify(withMissing),
    );
    writeFileSync(
      join(project, 'checked', 'stage.tscn'),
      '[gd_scene format=3]\n\n[node name="Stage" type="Node"]\n',
    );
    writeFileSync(join(project, 'checked', 'notes.txt'), 'not code\n');
    assert.equal(
      textOf(await diagnose('checked/stage.tscn')),
      "res://checked/stage.tscn is not a GDScript file, and the language server reads .gd files only: scene_tree reads a scene's nodes, and with properties the script each carries.",
    );
    const notScripts = parseTextContent(await diagnose(['checked/stage.tscn', 'checked/notes.txt']));
    assert.deepEqual(
      {
        clean: get(notScripts, 'clean'),
        scriptsNotRead: get(notScripts, 'scriptsNotRead'),
        refused: asArray(get(notScripts, 'scripts')).map((entry) => get(entry, 'error')),
        nothingReported: get(notScripts, 'nothingReported'),
      },
      {
        clean: false,
        scriptsNotRead: 2,
        refused: [
          "res://checked/stage.tscn is not a GDScript file, and the language server reads .gd files only: scene_tree reads a scene's nodes, and with properties the script each carries.",
          'res://checked/notes.txt is not a GDScript file, and the language server reads .gd files only.',
        ],
        nothingReported: [],
      },
      JSON.stringify(notScripts),
    );
    const outside = textOf(await diagnose(join(tmpdir(), 'elsewhere.gd'))) ?? '';
    assert.match(
      outside,
      /is absolute and outside the project\. Give a path inside it, such as 'elsewhere\.gd'\./,
      outside,
    );
    assert.match(outside, /Next:\n- Give the path relative to the project/, outside);
    const info = await server.request(
      'tools/call',
      { name: 'script_info', arguments: { projectPath: project, scriptPath: 'checked/holdr.gd' } },
      ENGINE_CALL_TIMEOUT_MS,
    );
    assert.match(
      textOf(info) ?? '',
      /Script file does not exist: res:\/\/checked\/holdr\.gd\. The nearest \.gd file is res:\/\/checked\/holder\.gd\./,
      textOf(info) ?? '',
    );

    mkdirSync(join(project, 'controls'));
    writeFileSync(
      join(project, 'controls', 'player.gd'),
      [
        'extends Node',
        '',
        '',
        'func _ready() -> void:',
        '\tInputMap.add_action("made_here")',
        '\tvar moving: Vector2 = Input.get_vector("move_left", "move_right", &"ui_up", \'ui_down\')',
        '\tif Input.is_action_just_pressed("jump") or Input.is_action_pressed(&"made_here"):',
        '\t\tprint(moving)',
        '\tvar built: String = "dash" + str(1)',
        '\tif Input.is_action_pressed(built) or Input.is_action_pressed("jump" + "_twice"):',
        '\t\tprint(built)',
        '\t# Input.is_action_pressed("in_a_comment")',
        '\tvar said: String = \'Input.is_action_pressed("in_a_string")\'',
        '\tprint(said)',
        '',
        '',
        'func _unhandled_input(event: InputEvent) -> void:',
        '\tif event.is_action_pressed("jump"):',
        '\t\tprint(event)',
        '',
      ].join('\n'),
    );
    writeFileSync(
      join(project, 'project.godot'),
      `${readFileSync(join(project, 'project.godot'), 'utf8')}\n[input]\n\nmove_right={"deadzone": 0.5, "events": []}\n`,
    );

    const projectInfo = await server.request(
      'tools/call',
      { name: 'project_info', arguments: { projectPath: project, include: ['health', 'validation'] } },
      ENGINE_CALL_TIMEOUT_MS,
    );
    const judged = parseTextContent(projectInfo);
    const shownInfo = textOf(projectInfo) ?? '';
    const scriptsCheck = get(judged, 'health', 'checks', 'scripts');
    assert.deepEqual(
      [
        get(scriptsCheck, 'passed'),
        get(scriptsCheck, 'compiled'),
        asArray(get(scriptsCheck, 'details')).length,
      ],
      [false, 4, 2],
      `the scripts that compiled, each failure a detail: ${shownInfo}`,
    );
    assert.ok(
      asArray(get(scriptsCheck, 'details')).includes(
        'res://checked/broken.gd does not compile: line 5, Parse Error: Function "rage()" not found in base self. (and 1 more)',
      ),
      shownInfo,
    );
    assert.deepEqual(
      get(judged, 'health', 'checks', 'references', 'details'),
      [
        'res://audio/theme.ogg does not exist, and res://checked/fine.gd refers to it',
        'res://checked/gone.ogg does not exist, and res://checked/fine.gd refers to it',
        'res://gone.png does not exist, and res://stage.tscn refers to it',
        'jump is not an input action of this project, and res://controls/player.gd:7, res://controls/player.gd:18 read it',
        'move_left is not an input action of this project, and res://controls/player.gd:6 reads it',
      ],
      shownInfo,
    );
    assert.deepEqual(
      asArray(get(judged, 'validation', 'issues')).map((issue) => get(issue, 'check')),
      [
        'main_scene',
        'compiles',
        'compiles',
        'references',
        'references',
        'references',
        'input_actions',
        'input_actions',
      ],
      shownInfo,
    );
    assert.equal(get(judged, 'validation', 'valid'), false, shownInfo);

    writeFileSync(join(project, '.godot', 'global_script_class_cache.cfg'), 'list=[]\n');
    const behind = parseTextContent(await diagnose('checked/holder.gd'));
    assert.deepEqual(
      [get(behind, 'clean'), get(behind, 'classesRebuiltFirst')],
      [true, ['FixtureStash']],
      JSON.stringify(behind),
    );
  } finally {
    await server.stop();
    sweep(project, runtimeDir);
  }
}

export async function testCallsSentTogetherShareOneClassRebuild(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('shared class rebuild regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-shared-rebuild-'));
  const runtimeDir = mkdtempSync(join(tmpdir(), 'gdharness-shared-rebuild-rt-'));
  writeFileSync(join(project, 'project.godot'), 'config_version=5\n\n[application]\nconfig/name="Shared"\n');
  writeFileSync(join(project, 'stash.gd'), 'class_name FixtureShared\nextends Node\n');
  writeFileSync(join(project, 'holder.gd'), 'extends Node\n\nvar held: FixtureShared\n');
  const server = new ServerProcess({
    env: {
      GODOT_PATH: engine,
      GDHARNESS_RUNTIME_DIR: runtimeDir,
      GDHARNESS_BRIDGE_PORT: String(await reservePort()),
      GDHARNESS_LSP_PORT: String(await reservePort()),
      GDHARNESS_DEBUG: '1',
    },
  });
  const depends = async (resourcePath: string): Promise<JsonRpcMessage> =>
    await server.request(
      'tools/call',
      { name: 'project_dependencies', arguments: { projectPath: project, resourcePath } },
      ENGINE_CALL_TIMEOUT_MS,
    );
  try {
    await server.initialize('regression-test');
    const answers = await Promise.all([depends('holder.gd'), depends('stash.gd')]);
    const shown = answers.map((answer) => textOf(answer) ?? JSON.stringify(answer)).join('\n');
    assert.deepEqual(
      answers.map((answer) => get(parseTextContent(answer), 'classesRebuiltFirst')),
      [['FixtureShared'], ['FixtureShared']],
      `each call says the class was put in the cache before it ran: ${shown}`,
    );
    const rebuilds = server.stderr
      .split('\n')
      .filter((line) => line.includes('Running refresh_class_cache in'));
    assert.equal(rebuilds.length, 1, `one rebuild engine for both calls:\n${rebuilds.join('\n')}\n${shown}`);
  } finally {
    await server.stop();
    sweep(project, runtimeDir);
  }
}

export function testThePluginHookHandsBackAnEditsCompileErrors(): void {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-hook-'));
  const edited = (file: string): { status: number | null; stderr: string } =>
    spawnSyncHidden(process.execPath, [join(process.cwd(), 'build', 'cli.js'), 'hook'], {
      input: JSON.stringify({ cwd: project, tool_name: 'Edit', tool_input: { file_path: file } }),
      encoding: 'utf8',
      timeout: ENGINE_CALL_TIMEOUT_MS,
    });
  try {
    writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
    writeFileSync(join(project, 'notes.md'), 'func (\n');
    writeFileSync(join(project, 'broken.gd'), 'extends Node\n\n\nfunc hit() -> void:\n\trage()\n');
    writeFileSync(join(project, 'whole.gd'), 'extends Node\n');
    const other = edited(join(project, 'notes.md'));
    assert.equal(other.status, 0, other.stderr);
    assert.equal(other.stderr, '');
    if (!resolveGodotPath()) {
      if (process.env['GDHARNESS_REQUIRE_GODOT']) {
        throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
      }
      console.log('plugin hook regression skipped (Godot not found)');
      return;
    }
    const broken = edited('broken.gd');
    assert.equal(broken.status, 2, broken.stderr);
    assert.match(broken.stderr, /res:\/\/broken\.gd does not compile:\n {2}line 5: .*rage/);
    const whole = edited(join(project, 'whole.gd'));
    assert.equal(whole.status, 0, whole.stderr);
  } finally {
    sweep(project);
  }
}
