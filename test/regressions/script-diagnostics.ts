import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { WebSocket } from 'ws';
import { contradictedDiagnostics, externalMemberIn } from '../../src/class-cache.js';
import { VERSION_MARKER } from '../../src/project-scan.js';
import { scriptsToDiagnose } from '../../src/server/script-diagnostics.js';
import { asArray, get, text } from '../support/json.js';
import type { JsonRpcMessage } from '../support/json-rpc.js';
import { parseTextContent, textOf } from '../support/json-rpc.js';
import { greetAsAStandInEditor } from '../support/regression/fake-editor.js';
import { GODOT_SYMBOLS, withFakeLanguageServer } from '../support/regression/fake-language-server.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { reservePort, ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

/**
 * #926: script_diagnostics answers several scripts in one call. A change across seventeen scripts
 * was one call each, so four were asked about and thirteen waited for the unit tier.
 *
 * The stand-in language server publishes one error for every file except the quiet one, which it
 * takes in and says nothing about, and one listed script is not there: the two are named with why,
 * and the rest are still answered. A server nobody is listening for is the same answer for every
 * script, so it refuses the call once.
 */
export async function testDiagnosticsAnswerSeveralScripts(): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-diagnose-several-'));
  const outside = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-diagnose-outside-'));
  try {
    writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
    const script = (path: string): void => {
      mkdirSync(join(project, dirname(path)), { recursive: true });
      writeFileSync(join(project, path), 'extends Node\n');
    };
    for (const path of [
      'scripts/a.gd',
      'scripts/quiet.gd',
      'scripts/sub/b.gd',
      'scripts/ignored/c.gd',
      'scripts/.hidden/d.gd',
      'ui/shop.gd',
    ]) {
      script(path);
    }
    writeFileSync(join(project, 'scripts', 'ignored', '.gdignore'), '');
    writeFileSync(join(project, 'scripts', 'notes.txt'), 'not a script\n');
    mkdirSync(join(project, 'empty'));
    // An addon gdharness installed is stepped over as every other walk steps over it, and read when
    // it is the folder named.
    script('addons/gdharness_editor/plugin.gd');
    script('addons/gdharness_editor/tools/scene_tools.gd');
    writeFileSync(join(project, 'addons', 'gdharness_editor', VERSION_MARKER), '1.0.0\n');
    script('addons/theirs/thing.gd');
    // A folder holding only what the walk steps over, as a project's addons folder holding only
    // gdharness's addons does.
    script('kit/gdharness_runtime/runtime.gd');
    writeFileSync(join(project, 'kit', 'gdharness_runtime', VERSION_MARKER), '1.0.0\n');
    script('kit/old/legacy.gd');
    writeFileSync(join(project, 'kit', 'old', '.gdignore'), '');
    // A folder holding a project of its own, a link back up the tree and a link out of the project,
    // each with a script the walk must not take in.
    script('nests/inner/x.gd');
    writeFileSync(join(project, 'nests', 'inner', 'project.godot'), 'config_version=5\n');
    writeFileSync(join(outside, 'away.gd'), 'extends Node\n');
    mkdirSync(join(project, 'links'));
    symlinkSync(join(project, 'links'), join(project, 'links', 'up'), 'junction');
    symlinkSync(outside, join(project, 'links', 'away'), 'junction');

    // Which scripts a call names, without a language server.
    assert.deepEqual(
      scriptsToDiagnose(project, 'scripts/a.gd'),
      { ok: true, value: null },
      'one file is one script',
    );
    assert.deepEqual(
      scriptsToDiagnose(project, 'scripts/gone.gd'),
      { ok: true, value: null },
      'as is one not there',
    );
    assert.deepEqual(scriptsToDiagnose(project, 'res://scripts'), {
      ok: true,
      value: ['res://scripts/a.gd', 'res://scripts/quiet.gd', 'res://scripts/sub/b.gd'],
    });
    // The project itself is a folder too, which is how a caller asks for every script in it.
    const everyScript = [
      'res://addons/theirs/thing.gd',
      'res://scripts/a.gd',
      'res://scripts/quiet.gd',
      'res://scripts/sub/b.gd',
      'res://ui/shop.gd',
    ];
    for (const root of ['res://', '.', ['res://']]) {
      assert.deepEqual(
        scriptsToDiagnose(project, root),
        { ok: true, value: everyScript },
        `${JSON.stringify(root)} names every script in the project`,
      );
    }
    assert.deepEqual(
      scriptsToDiagnose(project, 'addons/gdharness_editor'),
      {
        ok: true,
        value: [
          'res://addons/gdharness_editor/plugin.gd',
          'res://addons/gdharness_editor/tools/scene_tools.gd',
        ],
      },
      'an installed addon named is read',
    );
    assert.deepEqual(scriptsToDiagnose(project, ['ui', 'scripts/sub', 'ui/shop.gd', 'scripts/gone.gd']), {
      ok: true,
      value: ['res://ui/shop.gd', 'res://scripts/sub/b.gd', 'res://scripts/gone.gd'],
    });
    for (const [given, reason] of [
      [[], /^scriptPath is an empty list/],
      [['ui', 5], /^scriptPath\[1\] is 5, not a script or a folder/],
      [['../elsewhere'], /outside the project/],
      [['empty'], /^No \.gd script is under empty\.$/],
      [
        ['scripts/ignored'],
        /^No \.gd script is under scripts\/ignored that a folder walk takes in: scripts\/ignored holds a \.gdignore, so the engine never loads what is under it, and a script there is checked when the script is named\.$/,
      ],
      [
        ['kit', 'empty'],
        /^No \.gd script is under kit that a folder walk takes in: kit\/gdharness_runtime is an addon gdharness installed, whose scripts are checked when it is named; kit\/old holds a \.gdignore, so the engine never loads what is under it, and a script there is checked when the script is named\. No \.gd script is under empty\.$/,
      ],
      [
        ['nests'],
        /^No \.gd script is under nests that a folder walk takes in: nests\/inner holds a project\.godot of its own, so the engine never loads what is under it as part of this project, and a script there is checked when the script is named\.$/,
      ],
      [
        ['links'],
        /^No \.gd script is under links that a folder walk takes in: links\/away is a link that leads out of the project, so nothing behind it is read; links\/up is a link back up the tree or to nothing, so nothing behind it is read\.$/,
      ],
    ] as const) {
      const refused = scriptsToDiagnose(project, given);
      assert.ok(
        !refused.ok && reason.test(refused.reason),
        `${JSON.stringify(given)}: ${JSON.stringify(refused)}`,
      );
    }
    mkdirSync(join(project, 'many'));
    for (let at = 0; at < 301; at += 1) {
      writeFileSync(join(project, 'many', `s${String(at).padStart(3, '0')}.gd`), 'extends Node\n');
    }
    // #936: no count is refused, since a flat folder has no narrower folders to name instead.
    const many = scriptsToDiagnose(project, 'many');
    assert.equal(many.ok && many.value?.length, 301, JSON.stringify(many).slice(0, 300));

    // And a folder with nothing to report is answered by its paths, not by an entry each saying so.
    await withFakeLanguageServer(
      (uri) => uri,
      async (lspPort) => {
        const server = new ServerProcess({
          env: {
            GDHARNESS_BRIDGE_PORT: String(await reservePort()),
            GDHARNESS_LSP_PORT: String(lspPort),
            GODOT_PATH: join(tmpdir(), 'gdharness-no-such-godot'),
          },
        });
        try {
          await server.initialize('regression-test');
          const folder = parseTextContent(
            await server.request(
              'tools/call',
              {
                name: 'script_diagnostics',
                arguments: { projectPath: project, scriptPath: ['many', 'ui/shop.gd'] },
              },
              120_000,
            ),
          );
          const nothing = asArray(get(folder, 'nothingReported'));
          assert.deepEqual(
            {
              clean: get(folder, 'clean'),
              scriptsChecked: get(folder, 'scriptsChecked'),
              errors: get(folder, 'errors'),
              scripts: get(folder, 'scripts'),
              nothingReported: nothing.length,
              first: nothing[0],
              last: nothing.at(-1),
            },
            {
              clean: true,
              scriptsChecked: 302,
              errors: 0,
              scripts: [],
              nothingReported: 302,
              first: 'res://many/s000.gd',
              last: 'res://ui/shop.gd',
            },
            JSON.stringify(folder).slice(0, 600),
          );
          assert.equal(get(folder, 'underGdignore'), undefined, 'none of these is under a .gdignore');
          // A script under a .gdignore named on purpose is checked, and said to be one the engine
          // never loads, alone and among others.
          for (const scriptPath of ['scripts/ignored/c.gd', ['ui/shop.gd', 'res://scripts/ignored/c.gd']]) {
            const named = parseTextContent(
              await server.request('tools/call', {
                name: 'script_diagnostics',
                arguments: { projectPath: project, scriptPath },
              }),
            );
            assert.deepEqual(
              [get(named, 'clean'), get(named, 'underGdignore')],
              [true, ['res://scripts/ignored/c.gd']],
              JSON.stringify(named),
            );
            assert.match(text(get(named, 'underGdignoreNote')), /^The engine never loads a script under/);
          }
          // One in a nested project is listed under its own name, and one in an installed addon,
          // which the engine loads, under neither.
          for (const scriptPath of ['nests/inner/x.gd', ['ui/shop.gd', 'res://nests/inner/x.gd']]) {
            const named = parseTextContent(
              await server.request('tools/call', {
                name: 'script_diagnostics',
                arguments: { projectPath: project, scriptPath },
              }),
            );
            assert.deepEqual(
              [get(named, 'inNestedProject'), get(named, 'underGdignore')],
              [['res://nests/inner/x.gd'], undefined],
              JSON.stringify(named),
            );
            assert.match(text(get(named, 'inNestedProjectNote')), /^The engine never loads a script in/);
          }
          const loaded = parseTextContent(
            await server.request('tools/call', {
              name: 'script_diagnostics',
              arguments: { projectPath: project, scriptPath: 'addons/gdharness_editor/plugin.gd' },
            }),
          );
          assert.deepEqual(
            [get(loaded, 'inNestedProject'), get(loaded, 'underGdignore')],
            [undefined, undefined],
            JSON.stringify(loaded),
          );
        } finally {
          await server.stop();
        }
      },
      undefined,
      [],
    );
    rmSync(join(project, 'many'), { recursive: true, force: true });

    await withFakeLanguageServer(
      (uri) => (uri.includes('quiet') ? null : uri),
      async (lspPort) => {
        const bridgePort = await reservePort();
        const server = new ServerProcess({
          env: {
            GDHARNESS_BRIDGE_PORT: String(bridgePort),
            GDHARNESS_LSP_PORT: String(lspPort),
            GODOT_PATH: join(tmpdir(), 'gdharness-no-such-godot'),
          },
        });
        let editor: WebSocket | null = null;
        try {
          await server.initialize('regression-test');
          // An editor of the project on the bridge, as there is when its language server answers.
          editor = await greetAsAStandInEditor(server, bridgePort, project);
          const several = parseTextContent(
            await server.request(
              'tools/call',
              {
                name: 'script_diagnostics',
                arguments: { projectPath: project, scriptPath: ['scripts', 'scripts/gone.gd'] },
                _meta: { progressToken: 'several' },
              },
              60_000,
            ),
          );
          const said = JSON.stringify(several);
          assert.deepEqual(
            {
              clean: get(several, 'clean'),
              scriptsChecked: get(several, 'scriptsChecked'),
              errors: get(several, 'errors'),
              warnings: get(several, 'warnings'),
              scriptsNotRead: get(several, 'scriptsNotRead'),
              paths: asArray(get(several, 'scripts')).map((entry) => get(entry, 'scriptPath')),
              nothingReported: get(several, 'nothingReported'),
            },
            {
              clean: false,
              scriptsChecked: 4,
              errors: 2,
              warnings: 0,
              scriptsNotRead: 2,
              paths: [
                'res://scripts/a.gd',
                'res://scripts/quiet.gd',
                'res://scripts/sub/b.gd',
                'res://scripts/gone.gd',
              ],
              nothingReported: [],
            },
            said,
          );
          const [first, quiet, , gone] = asArray(get(several, 'scripts'));
          assert.deepEqual(
            {
              clean: get(first, 'clean'),
              errors: get(first, 'errors'),
              diagnostics: asArray(get(first, 'diagnostics')).length,
            },
            { clean: false, errors: 1, diagnostics: 1 },
            `each script in the shape one is answered in: ${said}`,
          );
          assert.match(text(get(quiet, 'error')), /published no diagnostics/, said);
          assert.match(text(get(gone, 'error')), /does not exist/, said);
          assert.deepEqual(
            server.notifications
              .filter((message) => message.method === 'notifications/progress')
              .map((message) => get(message.params, 'message')),
            [
              '1 of 4: res://scripts/a.gd',
              '2 of 4: res://scripts/quiet.gd',
              '3 of 4: res://scripts/sub/b.gd',
              '4 of 4: res://scripts/gone.gd',
            ],
            'told as each script is asked about',
          );

          // One script is answered in the shape it always was.
          const one = parseTextContent(
            await server.request('tools/call', {
              name: 'script_diagnostics',
              arguments: { projectPath: project, scriptPath: 'ui/shop.gd' },
            }),
          );
          assert.deepEqual(
            { scriptPath: get(one, 'scriptPath'), errors: get(one, 'errors'), scripts: get(one, 'scripts') },
            { scriptPath: 'ui/shop.gd', errors: 1, scripts: undefined },
            JSON.stringify(one),
          );
        } finally {
          editor?.close();
          await server.stop();
        }
      },
    );

    // Nobody listening and no engine to compile the scripts instead: refused once, with both reasons,
    // as the call for one script is.
    const closed = new ServerProcess({
      env: {
        GDHARNESS_BRIDGE_PORT: String(await reservePort()),
        GDHARNESS_LSP_PORT: String(await reservePort()),
        GODOT_PATH: join(tmpdir(), 'gdharness-no-such-godot'),
      },
    });
    try {
      await closed.initialize('regression-test');
      const refused =
        textOf(
          await closed.request(
            'tools/call',
            {
              name: 'script_diagnostics',
              arguments: { projectPath: project, scriptPath: ['scripts', 'ui'] },
            },
            60_000,
          ),
        ) ?? '';
      assert.match(
        refused,
        /^Diagnostics unavailable: Godot LSP is unavailable on port \d+.* No headless engine could compile the scripts instead: .*gdharness-no-such-godot/s,
        refused,
      );
      assert.doesNotMatch(refused, /"scripts"/, refused);
    } finally {
      await closed.stop();
    }
  } finally {
    sweep(project);
    sweep(outside);
  }
}

/**
 * With no language server of the project to ask, the scripts are compiled by a headless engine and
 * answered in the language server's shape, and the answer says so. Without it, a caller with no
 * editor open had no way to learn that a script did not compile short of running the game.
 */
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
  // One warning raised to an error by the project, so the engine reports it while compiling.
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
  // Warnings at warn level only, so it compiles, and so does what loads it, until a warning is raised.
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
  // It compiles, and loads by path what is not there: a load() of each, and none of the others.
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
      // A load( inside a string is no call, alone on its line or with a quote further on.
      '\tvar _said: String = \'load("res://said/only.ogg")\'',
      '\tif "load(" in _said:',
      '\t\t_said = _said.to_lower()',
      '\tprint("done")',
      // Written before it is loaded, so the script looks after it.
      '\tvar _made: FileAccess = FileAccess.open("res://made/here.tres", FileAccess.WRITE)',
      '\tvar _back: Resource = load("res://made/here.tres")',
      '',
    ].join('\n'),
  );
  // The project has never been opened, so no class cache lists the class it declares, which is
  // the state a fresh clone is in.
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
    // The class the cache lacks is put in it before the engine compiles anything, so what uses it
    // compiles, and the answer names it.
    assert.deepEqual(get(answered, 'classesRebuiltFirst'), ['FixtureStash'], shown);
    assert.match(text(get(answered, 'languageServer')), /^Godot LSP is unavailable on port \d+/, shown);
    assert.match(
      text(get(answered, 'note')),
      /^No editor of this project is open to ask, so a headless engine compiled the scripts .* A second engine reports the warnings, at the levels the project sets, .* warnings is null when that engine could not answer\. editor_launch with hidden: true .* reports both with their columns\.$/,
      shown,
    );
    // A warning the project sets to warn comes back as a warning at its line, in the editor's words.
    // One the project raises to an error comes back once, as the error the compile reported. One
    // the script ignores does not come back.
    const warned = parseTextContent(await diagnose('warned/warned.gd'));
    // What a script loads is read on the way, and its warnings are its own, not the loader's. Nor
    // does the compile failure raising them give the loader a warning of its own.
    const user = parseTextContent(await diagnose('warned/user.gd'));
    // Taken out again, since the project's own checks below count its scripts.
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
    // Three syntax errors, of which the engine reads only the first. Taken out again after, since
    // the project's own checks below count its scripts.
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

    // A language server that answers the first script and is gone before the second: the rest are
    // compiled by the engine, and the answer says which checked how many rather than naming one.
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
    // A class the rebuild cannot list, a script extending itself, is named as the cache's fault for
    // the script using it, and the cache is not rebuilt for it again on the next call. A script
    // failing for anything else is told nothing of the cache.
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

    // A script that is not there is named by its res:// path with the nearest the project holds,
    // and one outside the project is told how to name one inside it.
    assert.equal(
      textOf(await diagnose('checked/brokn.gd')),
      'Script file does not exist: res://checked/brokn.gd. The nearest .gd file is res://checked/broken.gd.',
    );
    // In a list it is named so too, with the rest compiled, rather than answered by the engine as
    // a script it could not load.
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
    // A file that is not a script is refused as that, alone or in a list, rather than read as one
    // with nothing wrong in it.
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

    // Input actions read by a name the input map lacks: jump on two lines and move_left are named,
    // and none of a project action, an engine ui_ action, one a script adds itself, a name built at
    // run time, one in a comment and one inside a string.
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

    // The health and validation sections compile what script_diagnostics does and follow every
    // reference, where the health check had read only comments and called the scripts passed.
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
      // Six scripts, two of which fail: compiled counts the four that compiled, the one using the
      // class the cache was rebuilt for among them.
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

    // A cache emptied since, as a branch switch can leave it, is rebuilt the same way.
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

/** Calls sent together on a project whose class cache lacks a class share one rebuild of it. */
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

/**
 * testAStaleEnumMemberIsNamed asked of the server: `script_diagnostics` answers a stale enum member with the member
 * under contradictedByTheFile and the reload in staleAnalysis. The stand-in language server
 * publishes the two messages game-b's reproduction returned, the member and its follow-on, and
 * the class cache and declaring file are the project's own, so what is checked is the answer a
 * caller reads rather than the functions that build it.
 */
export async function testDiagnosticsNameAStaleEnumMember(): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-stale-enum-'));
  try {
    writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
    mkdirSync(join(project, '.godot'), { recursive: true });
    mkdirSync(join(project, 'core'), { recursive: true });
    // Token depends on Rope and Bell on nothing, so a lever offered for Bell's stale method must not
    // name Rope, which only the enum member's script depends on.
    writeFileSync(
      join(project, 'core', 'token.gd'),
      'class_name Token\nextends RefCounted\n\nenum Kind { LUCK, ZZ_PROBE }\n\nvar rope: Rope = null\n',
    );
    writeFileSync(join(project, 'core', 'rope.gd'), 'class_name Rope\nextends RefCounted\n');
    writeFileSync(
      join(project, 'core', 'bell.gd'),
      'class_name Bell\nextends Node\n\n\nfunc toll() -> int:\n\treturn 1\n',
    );
    writeFileSync(
      join(project, 'probe.gd'),
      'extends Node\n\n\nfunc kind() -> Token.Kind:\n\treturn Token.Kind.ZZ_PROBE\n',
    );
    writeFileSync(
      join(project, '.godot', 'global_script_class_cache.cfg'),
      [
        'list=[{\n"class": &"Token",\n"path": "res://core/token.gd"\n}, ',
        '{\n"class": &"Rope",\n"path": "res://core/rope.gd"\n}, ',
        '{\n"class": &"Bell",\n"path": "res://core/bell.gd"\n}]\n',
      ].join(''),
    );
    await withFakeLanguageServer(
      (uri) => uri,
      async (lspPort) => {
        const server = new ServerProcess({
          env: {
            GDHARNESS_BRIDGE_PORT: String(await reservePort()),
            GDHARNESS_LSP_PORT: String(lspPort),
            GODOT_PATH: join(tmpdir(), 'gdharness-no-such-godot'),
          },
        });
        try {
          await server.initialize('regression-test');
          const answer = parseTextContent(
            await server.request('tools/call', {
              name: 'script_diagnostics',
              arguments: { projectPath: project, scriptPath: 'res://probe.gd' },
            }),
          );
          assert.equal(get(answer, 'errors'), 3, `every diagnostic is passed on: ${JSON.stringify(answer)}`);
          assert.deepEqual(
            get(answer, 'contradictedByTheFile'),
            [
              {
                kind: 'enum member',
                member: 'ZZ_PROBE',
                type: 'Token',
                enum: 'Kind',
                declaredIn: 'res://core/token.gd',
              },
              { kind: 'method', member: 'toll', type: 'Bell', declaredIn: 'res://core/bell.gd' },
            ],
            `the members the files declare are named, and the follow-on is not: ${JSON.stringify(answer)}`,
          );
          const said = String(get(answer, 'staleAnalysis'));
          assert.match(
            said,
            /For Token\.Kind\.ZZ_PROBE, run editor_rescan with reloadScript set to res:\/\/core\/token\.gd first\./,
            'and the remedy is the reload of the script that declares it',
          );
          assert.match(said, /depend on no other global class/, `Bell's lever is its own: ${said}`);
          assert.doesNotMatch(said, /changing Rope/, `and does not borrow Token's dependency: ${said}`);
        } finally {
          await server.stop();
        }
      },
      undefined,
      [
        'Cannot find member "ZZ_PROBE" in base "Token.Kind".',
        'The argument 3 of the function "per()" requires the subtype "Token.Kind" but the supertype "Variant" was provided.',
        'The method "toll()" is not present on the inferred type "Bell".',
      ],
    );
  } finally {
    sweep(project);
  }
}

/**
 * #945: a member the type inherits from a project base class is found in the base, and a diagnostic
 * naming only the member is read against its line. game-b's 270 stale scripts denied a constant
 * declared in a base class the named type extends, with `Could not resolve external class member`
 * and no type. They also denied a static function inherited the same way. Four scripts, whose
 * members sat in the named type's own file, were the only ones given a remedy, and following it
 * cleared all 274.
 *
 * PartKinds reaches its base by a relative path and Store by name, the two ways a script extends
 * another. A member nothing in the chain declares is still passed on, and a chain that loops ends.
 */
export async function testDiagnosticsFindAMemberInAProjectBase(): Promise<void> {
  const classes = new Map([
    ['A', 'res://a.gd'],
    ['B', 'res://b.gd'],
  ]);
  const looping = (path: string): string =>
    path === 'res://a.gd' ? 'class_name A\nextends B\n' : 'class_name B\nextends A\n';
  assert.deepEqual(
    contradictedDiagnostics(['Cannot find member "NOWHERE" in base "A".'], classes, looping),
    [],
    'a chain that loops ends, finding nothing',
  );
  assert.equal(
    externalMemberIn(
      'Could not resolve external class member "MAX".',
      '\treturn Held.MAX',
      new Map([['Kept', 'x']]),
    ),
    null,
    'a member reached through something other than a class is left unread',
  );

  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-stale-base-'));
  try {
    writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
    mkdirSync(join(project, '.godot'), { recursive: true });
    mkdirSync(join(project, 'core'), { recursive: true });
    writeFileSync(
      join(project, 'core', 'price_list.gd'),
      'class_name PriceList\nextends RefCounted\n\n\nstatic func item_sells() -> int:\n\treturn 1\n',
    );
    writeFileSync(join(project, 'core', 'store.gd'), 'class_name Store\nextends PriceList\n');
    writeFileSync(
      join(project, 'core', 'part_reads.gd'),
      'class_name PartReads\nextends RefCounted\n\nconst READ_PER_RUN: int = 3\n',
    );
    writeFileSync(join(project, 'core', 'part_kinds.gd'), 'class_name PartKinds\nextends "part_reads.gd"\n');
    writeFileSync(
      join(project, 'probe.gd'),
      'extends Node\n\n\nfunc sold() -> int:\n\treturn PartKinds.READ_PER_RUN + Store.item_sells() + Store.never_sold()\n',
    );
    writeFileSync(
      join(project, '.godot', 'global_script_class_cache.cfg'),
      [
        'list=[{\n"class": &"PriceList",\n"path": "res://core/price_list.gd"\n}, ',
        '{\n"class": &"Store",\n"path": "res://core/store.gd"\n}, ',
        '{\n"class": &"PartReads",\n"path": "res://core/part_reads.gd"\n}, ',
        '{\n"class": &"PartKinds",\n"path": "res://core/part_kinds.gd"\n}]\n',
      ].join(''),
    );
    await withFakeLanguageServer(
      (uri) => uri,
      async (lspPort) => {
        const server = new ServerProcess({
          env: {
            GDHARNESS_LSP_PORT: String(lspPort),
            GODOT_PATH: join(tmpdir(), 'gdharness-no-such-godot'),
          },
        });
        try {
          await server.initialize('regression-test');
          const answer = parseTextContent(
            await server.request('tools/call', {
              name: 'script_diagnostics',
              arguments: { projectPath: project, scriptPath: 'res://probe.gd' },
            }),
          );
          assert.deepEqual(
            get(answer, 'contradictedByTheFile'),
            [
              {
                kind: 'static method',
                member: 'item_sells',
                type: 'Store',
                declaredIn: 'res://core/price_list.gd',
              },
              {
                kind: 'member',
                member: 'READ_PER_RUN',
                type: 'PartKinds',
                declaredIn: 'res://core/part_reads.gd',
              },
            ],
            `each found in the base that declares it, and never_sold in none: ${JSON.stringify(answer)}`,
          );
          const said = String(get(answer, 'staleAnalysis'));
          assert.match(
            said,
            /res:\/\/core\/price_list\.gd/,
            `the remedy reloads the declaring base: ${said}`,
          );
          assert.match(said, /res:\/\/core\/part_reads\.gd/, said);
        } finally {
          await server.stop();
        }
      },
      undefined,
      [
        { message: 'Could not resolve external class member "READ_PER_RUN".', line: 4, character: 18 },
        'Static function "item_sells()" not found in base "Store".',
        'Static function "never_sold()" not found in base "Store".',
      ],
    );
  } finally {
    sweep(project);
  }
}
