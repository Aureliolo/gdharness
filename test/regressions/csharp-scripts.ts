import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { diagnosticsIn } from '../../src/csharp-build.js';
import { CSHARP_SERVER_INSTALL, csharpServerProgram } from '../../src/csharp-lsp.js';
import { foldedRepeats, GameLog } from '../../src/game-log.js';
import { spawnSyncHidden } from '../../src/spawn.js';
import { get } from '../support/json.js';
import { type JsonRpcMessage, parseTextContent, textOf } from '../support/json-rpc.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { type ServerOptions, ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

const PLAYER = [
  'using Godot;',
  '',
  '[GlobalClass]',
  'public partial class Player : Node2D',
  '{',
  '    [Signal]',
  '    public delegate void HitEventHandler(int damage);',
  '',
  '    [Export]',
  '    public float Speed = 2.5f, Jump = 4f;',
  '',
  '    public override void _Ready()',
  '    {',
  '        GD.Print("} class Fake {");',
  '    }',
  '}',
  '',
].join('\n');

async function inProject(
  files: Record<string, string>,
  use: (
    call: (name: string, args: Record<string, unknown>) => Promise<JsonRpcMessage>,
    at: string,
  ) => Promise<void>,
  options: ServerOptions = {},
): Promise<void> {
  const project = mkdtempSync(join(tmpdir(), 'gdharness-csharp-'));
  const all = { 'project.godot': 'config_version=5\n', ...files };
  for (const [name, text] of Object.entries(all)) {
    writeFileSync(join(project, name), text);
  }
  const server = new ServerProcess(options);
  try {
    await server.initialize();
    await use(async (name, args) => {
      const params = { name, arguments: { projectPath: project, ...args } };
      return await server.request('tools/call', params, ENGINE_CALL_TIMEOUT_MS);
    }, project);
  } finally {
    await server.end();
    sweep(project);
  }
}

export async function testACsharpScriptIsReadAndChanged(): Promise<void> {
  await inProject({ 'Player.cs': PLAYER }, async (call, project) => {
    const before = parseTextContent(await call('script_info', { scriptPath: 'Player.cs' }));
    assert.equal(get(before, 'class_name'), 'Player');
    assert.equal(get(before, 'extends'), 'Node2D');
    assert.equal(get(before, 'signals', 0, 'name'), 'Hit');
    assert.equal(get(before, 'variables', 0, 'default_value'), '2.5f');
    assert.equal(get(before, 'variables', 1, 'name'), 'Jump');
    assert.equal(get(before, 'variables', 1, 'default_value'), '4f');

    await call('script_edit', {
      op: 'modify',
      scriptPath: 'Player.cs',
      modifications: [
        { type: 'add_variable', name: 'Health', varType: 'int', defaultValue: '3', isExport: true },
      ],
    });
    await call('script_edit', { op: 'create', scriptPath: 'Enemy.cs', extends: 'CharacterBody2D' });
    const after = parseTextContent(await call('script_info', { scriptPath: 'Player.cs' }));
    assert.match(readFileSync(join(project, 'Player.cs'), 'utf8'), /\[Export\]\s+public int Health = 3;/);
    assert.equal(get(after, 'functions', 0, 'name'), '_Ready');
    assert.match(
      readFileSync(join(project, 'Enemy.cs'), 'utf8'),
      /public partial class Enemy : CharacterBody2D/,
    );
  });
}

export async function testACsharpErrorIsReportedByFileAndLine(): Promise<void> {
  await inProject(
    { 'Broken.cs': 'class Broken\n{\n    int Count() => missing;\n}\n', 'Fine.cs': 'class Fine\n{\n}\n' },
    async (call, project) => {
      const unbuildable = textOf(await call('script_diagnostics', { scriptPath: 'Broken.cs' }));
      assert.match(unbuildable ?? '', /no \.csproj.*godotengine\.org\/download/s);

      if (spawnSyncHidden('dotnet', ['--version']).status !== 0) {
        assert.equal(process.env['CI'], undefined, 'CI has the .NET SDK');
        console.log('C# build regression skipped (dotnet not found)');
        return;
      }
      writeFileSync(
        join(project, 'game.csproj'),
        '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup>' +
          '<TargetFramework>net$(BundledNETCoreAppTargetFrameworkVersion)</TargetFramework>' +
          '</PropertyGroup></Project>\n',
      );
      const built = parseTextContent(await call('script_diagnostics', { scriptPath: 'Broken.cs' }));
      const answered = JSON.stringify(built);
      assert.equal(get(built, 'clean'), false, answered);
      assert.equal(get(built, 'diagnostics', 0, 'code'), 'CS0103', answered);
      assert.equal(get(built, 'diagnostics', 0, 'line'), 3, answered);

      const other = parseTextContent(await call('script_diagnostics', { scriptPath: 'Fine.cs' }));
      assert.equal(get(other, 'clean'), false, JSON.stringify(other));
      assert.match(String(get(other, 'note')), /errors in res:\/\/Broken\.cs/, JSON.stringify(other));
    },
  );
}

export async function testABuildPathSpelledAnotherWayIsTheProjectsScript(): Promise<void> {
  await inProject({ 'Broken.cs': '' }, (_call, project) => {
    const linked = `${project}-linked`;
    symlinkSync(project, linked, 'junction');
    try {
      for (const [asked, printed] of [
        [linked, project],
        [project, linked],
      ] as const) {
        const line = `${join(printed, 'Broken.cs')}(3,20): error CS0103: no such name [${join(printed, 'game.csproj')}]`;
        const [found] = diagnosticsIn(asked, line);
        assert.equal(found?.file, 'res://Broken.cs', line);
      }
    } finally {
      rmSync(linked, { recursive: true, force: true });
    }
    return Promise.resolve();
  });
}

export async function testACsharpExceptionNamesTheProjectScript(): Promise<void> {
  await inProject({ 'Main.cs': '' }, (_call, project) => {
    const log = new GameLog();
    log.append(
      'stderr',
      [
        'ERROR: System.NullReferenceException: Object reference not set to an instance of an object.',
        `   at Main.Boom() in ${join(project, 'Main.cs')}:line 16`,
        '   at: void Godot.NativeInterop.ExceptionUtils.LogException(System.Exception) (/root/godot/a.cs:118)',
        '',
      ].join('\n'),
    );
    const [raised] = foldedRepeats(log.all);
    assert.equal(raised?.script, 'res://Main.cs');
    assert.equal(raised.line, 16);
    return Promise.resolve();
  });
}

export async function testACsharpScriptOnAnEngineWithoutCsharpNamesTheDotnetBuild(): Promise<void> {
  if (!resolveGodotPath()) {
    assert.equal(process.env['GDHARNESS_REQUIRE_GODOT'], undefined, 'GODOT_PATH names no existing file');
    console.log('C# attach regression skipped (Godot not found)');
    return;
  }
  const scene = '[gd_scene format=3]\n\n[node name="Main" type="Node"]\n';
  await inProject({ 'main.tscn': scene, 'Player.cs': PLAYER }, async (call) => {
    const said = textOf(
      await call('scene_node', {
        op: 'add',
        scenePath: 'main.tscn',
        nodeType: 'Node2D',
        nodeName: 'P',
        properties: { script: 'res://Player.cs' },
      }),
    );
    assert.match(said ?? '', /no C# support.*godotengine\.org/s);
  });
}

const PLAIN_CSPROJ =
  '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup>' +
  '<TargetFramework>net$(BundledNETCoreAppTargetFrameworkVersion)</TargetFramework>' +
  '</PropertyGroup></Project>\n';

export async function testCsharpUsesAreFoundAndRenamedAcrossScriptsAndScenes(): Promise<void> {
  if (csharpServerProgram() === null) {
    const installed =
      process.env['CI'] && process.env['GDHARNESS_REQUIRE_GODOT'] && process.platform === 'linux';
    assert.ok(!installed, 'the Linux engine leg installs the C# language server');
    console.log('C# language server regression skipped (roslyn-language-server not found)');
    return;
  }
  const scene = [
    '[gd_scene format=3]',
    '',
    '[ext_resource type="Script" path="res://Player.cs" id="1"]',
    '',
    '[node name="Main" type="Node"]',
    'script = ExtResource("1")',
    'Speed = 5',
    '',
  ].join('\n');
  await inProject(
    {
      'game.csproj': PLAIN_CSPROJ,
      'Player.cs': 'public partial class Player\n{\n    public int Speed = 1;\n}\n',
      'Enemy.cs': 'public class Enemy\n{\n    void Chase(Player p) => p.Speed = 3;\n}\n',
      'main.tscn': scene,
    },
    async (call, project) => {
      const at = { scriptPath: 'Enemy.cs', line: 3, character: 31 };
      const defined = parseTextContent(await call('script_info', { op: 'definition', ...at }));
      assert.equal(get(defined, 'definitions', 0, 'file'), 'res://Player.cs', JSON.stringify(defined));
      assert.equal(get(defined, 'definitions', 0, 'line'), 3, JSON.stringify(defined));
      const used = parseTextContent(await call('script_info', { op: 'references', ...at }));
      assert.match(
        JSON.stringify(used),
        /res:\/\/Player\.cs.*res:\/\/Enemy\.cs|res:\/\/Enemy\.cs.*res:\/\/Player\.cs/,
      );

      const rename = { op: 'rename', scriptPath: 'Player.cs', symbol: 'Speed', newName: 'Pace' };
      const preview = JSON.stringify(
        parseTextContent(await call('script_edit', { ...rename, preview: true })),
      );
      assert.match(preview, /main\.tscn/);
      assert.equal(readFileSync(join(project, 'main.tscn'), 'utf8'), scene);

      const done = textOf(await call('script_edit', rename)) ?? '';
      assert.match(readFileSync(join(project, 'Player.cs'), 'utf8'), /int Pace = 1;/, done);
      assert.match(readFileSync(join(project, 'Enemy.cs'), 'utf8'), /p\.Pace = 3/, done);
      assert.match(readFileSync(join(project, 'main.tscn'), 'utf8'), /^Pace = 5$/m, done);
    },
  );
}

export async function testWithNoCsharpServerTheRefusalNamesTheInstall(): Promise<void> {
  await inProject(
    { 'game.csproj': PLAIN_CSPROJ, 'Player.cs': PLAYER },
    async (call) => {
      for (const [name, args] of [
        ['script_info', { op: 'references', scriptPath: 'Player.cs', line: 4, character: 22 }],
        ['script_edit', { op: 'rename', scriptPath: 'Player.cs', symbol: 'Speed', newName: 'Pace' }],
      ] as const) {
        const said = textOf(await call(name, args)) ?? '';
        assert.ok(said.includes(CSHARP_SERVER_INSTALL), said);
      }
    },
    { env: { GDHARNESS_CSHARP_LSP: 'none-installed' } },
  );
}
