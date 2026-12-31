import assert from 'node:assert/strict';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { csharpExceptionsInto } from '../../src/csharp-exception.js';
import { renameCsharp } from '../../src/csharp-rename.js';
import { GameDebugger } from '../../src/game-debugger.js';
import { foldedRepeats, GameLog, type LogEntry } from '../../src/game-log.js';
import { framedCommand } from '../../src/godot-variant.js';
import { saidOnce } from '../../src/server/headless-ops.js';
import { spawnSyncHidden } from '../../src/spawn.js';
import { asArray, get, text } from '../support/json.js';
import { parseTextContent, textOf } from '../support/json-rpc.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { standInEngine, withAPlayingEditor } from '../support/regression/playing-editor.js';
import { delay } from '../support/regression/waiting.js';
import { ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

const PROJECT = 'config_version=5\n\n[application]\nrun/main_scene="res://main.tscn"\n';
const SCENE = '[gd_scene format=3]\n\n[node name="Main" type="Node"]\n';

function written(files: Record<string, string>): string {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-csharp-run-'));
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(project, name)), { recursive: true });
    writeFileSync(join(project, name), content);
  }
  return project;
}

export async function testACsharpExceptionTheDebuggerHearsIsTheRunsError(): Promise<void> {
  const project = written({ 'project.godot': PROJECT });
  const transcript = join(project, 'run.log');
  writeFileSync(transcript, '');
  let accepted: () => void = () => undefined;
  const taken = new Promise<void>((settle) => {
    accepted = settle;
  });
  const peer = await GameDebugger.open(
    [],
    [
      {
        connected: () => {
          accepted();
        },
        message: () => undefined,
      },
    ],
    () => undefined,
    null,
    true,
    csharpExceptionsInto(project, transcript),
  );
  const game = createConnection({ host: '127.0.0.1', port: peer.port });
  const asked: Buffer[] = [];
  game.on('data', (chunk) => asked.push(Buffer.from(chunk)));
  try {
    await taken;
    const source = join(project, 'Probe.cs');
    const type = 'System.InvalidOperationException';
    game.write(
      framedCommand('error', [
        0,
        0,
        0,
        0,
        'res://Probe.cs',
        'void Probe.Fail(string)',
        17,
        type,
        `${type}: probe failed at frame 90`,
        false,
        6,
        source,
        'void Probe.Fail(string)',
        17,
        '/root/godot/GodotSharp/.godot/mono/x.cs',
        'generated',
        1,
      ]),
    );
    const until = Date.now() + 5_000;
    while (!Buffer.concat(asked).includes('break') && Date.now() < until) {
      await delay(20);
    }
    assert.ok(Buffer.concat(asked).includes('break'), 'stop at the first error asks the game to stop');
    game.write(framedCommand('debug_enter', [true, 'Breakpoint', true, 1]));
    let refused = '';
    while (!refused.includes('C# exception') && Date.now() < until) {
      await delay(20);
      refused = JSON.stringify(await peer.ask({ op: 'stack' }));
    }
    assert.match(refused, /held after the frame that threw a C# exception/);

    const log = new GameLog();
    log.append('transcript', readFileSync(transcript, 'utf8'));
    const errors = foldedRepeats(log.all).filter((entry) => entry.severity === 'error');
    assert.deepEqual(
      errors.map((entry) => [entry.text, entry.script, entry.line]),
      [[`${type}: probe failed at frame 90`, 'res://Probe.cs', 17]],
    );
    assert.match(errors[0]?.detail?.join('\n') ?? '', /C# backtrace.*res:\/\/Probe\.cs:17/s);
  } finally {
    game.destroy();
    peer.close();
    sweep(project);
  }
}

export async function testACsharpGameIsStartedHereRatherThanPlayedByTheEditor(): Promise<void> {
  let plays = 0;
  await withAPlayingEditor(
    () => (tool) => {
      plays += tool === 'play_scene' ? 1 : 0;
      return tool === 'playing_status' ? { ok: true, playing: false } : { ok: true };
    },
    async ({ server, project }) => {
      writeFileSync(join(project, 'Game.csproj'), '<Project />\n');
      mkdirSync(join(project, '.godot/mono/temp/bin/Debug'), { recursive: true });
      const assembly = join(project, '.godot/mono/temp/bin/Debug/Game.dll');
      writeFileSync(assembly, '');
      const later = new Date(Date.now() + 60_000);
      utimesSync(assembly, later, later);
      const answer = parseTextContent(
        await server.request(
          'tools/call',
          {
            name: 'editor_run',
            arguments: { projectPath: project, op: 'start', headless: false, runtimeWaitMs: 500 },
          },
          ENGINE_CALL_TIMEOUT_MS,
        ),
      );
      assert.deepEqual([get(answer, 'through'), plays], ['gdharness', 0], JSON.stringify(answer));
      assert.match(text(get(answer, 'message')), /The editor keeps a C# exception in its debugger/);
      assert.ok(asArray(get(answer, 'arguments')).length > 0);
      await server.request('tools/call', { name: 'editor_run', arguments: { op: 'stop' } });
    },
  );
}

// A program in dotnet's place: it prints what it is told to and fails.
function standInDotnet(): string {
  const directory = written({
    'dotnet.ts': "process.stdout.write(process.env['STAND_IN_DOTNET_SAYS'] ?? '');\nprocess.exit(1);\n",
  });
  const program = join(directory, process.platform === 'win32' ? 'dotnet.exe' : 'dotnet');
  const source = join(directory, 'dotnet.ts');
  const built = spawnSyncHidden(process.execPath, ['build', '--compile', source, '--outfile', program], {
    encoding: 'utf8',
  });
  assert.equal(built.status, 0, `${built.stdout}${built.stderr}`);
  chmodSync(program, 0o755);
  return directory;
}

export async function testACsharpProjectThatDoesNotBuildIsNotPlayedAsItWasLastBuilt(): Promise<void> {
  const project = written({
    'project.godot': PROJECT,
    'main.tscn': SCENE,
    'Game.csproj': '<Project />\n',
    'Broken.cs': 'class Broken {}\n',
  });
  const dotnet = standInDotnet();
  const server = new ServerProcess({
    env: {
      GODOT_PATH: standInEngine(),
      DOTNET_ROOT: dotnet,
      STAND_IN_DOTNET_SAYS: `${join(project, 'Broken.cs')}(3,20): error CS0103: no such name [Game.csproj]\n`,
    },
  });
  try {
    await server.initialize();
    const call = async (name: string, args: Record<string, unknown>) =>
      await server.request(
        'tools/call',
        { name, arguments: { projectPath: project, ...args } },
        ENGINE_CALL_TIMEOUT_MS,
      );
    const started = await call('editor_run', { op: 'start' });
    assert.match(
      textOf(started) ?? '',
      /^Nothing was run\. The C# build failed:\nres:\/\/Broken\.cs\(3,20\): CS0103/,
    );
    const added = await call('scene_node', {
      op: 'add',
      scenePath: 'main.tscn',
      nodeType: 'Node2D',
      nodeName: 'P',
    });
    assert.match(textOf(added) ?? '', /^The C# build failed:\nres:\/\/Broken\.cs/);
  } finally {
    await server.end();
    sweep(project);
    sweep(dotnet);
  }
}

export function testAnEngineMessageSaidAgainIsAnsweredOnce(): void {
  const said = (index: number, from: string): LogEntry => ({
    index,
    severity: 'error',
    source: 'stderr',
    text: 'Cannot instantiate C# script',
    detail: ['at: can_instantiate (csharp_script.cpp:1)', from],
  });
  const once = saidOnce([said(1, 'open'), said(2, 'restore'), said(3, 'open')]);
  assert.deepEqual(
    once.map((entry) => [entry.index, get(entry, 'times')]),
    [[1, 3]],
  );
}

export async function testARenamedSignalNamesTheGeneratedUsesItLeft(): Promise<void> {
  const script = [
    'public partial class User',
    '{',
    '    public delegate void ScoredEventHandler(int points);',
    '    void Go()',
    '    {',
    '        EmitSignal(SignalName.Scored, 1);',
    '        EmitSignalScored(2);',
    '        Scored += OnScored;',
    '    }',
    '}',
    '',
  ].join('\n');
  const project = written({ 'project.godot': PROJECT, 'User.cs': script });
  const at = { line: 2, character: 25 };
  const client = {
    initialize: () => Promise.resolve(),
    getDocumentSymbols: () =>
      Promise.resolve([
        {
          name: 'User',
          kind: 5,
          selectionRange: { start: { line: 0, character: 21 } },
          children: [{ name: 'ScoredEventHandler', kind: 10, selectionRange: { start: at } }],
        },
      ]),
    rename: () =>
      Promise.resolve([
        {
          uri: pathToFileURL(join(project, 'User.cs')).href,
          start: at,
          end: { line: 2, character: 25 + 'ScoredEventHandler'.length },
          newText: 'PointedEventHandler',
        },
      ]),
  };
  try {
    const outcome = await renameCsharp(
      {
        projectPath: project,
        scriptPath: join(project, 'User.cs'),
        symbol: 'ScoredEventHandler',
        newName: 'PointedEventHandler',
        newScriptPath: null,
      },
      client,
    );
    assert.ok(outcome.ok, JSON.stringify(outcome));
    const left = JSON.stringify(outcome.report['leftAlone']);
    for (const line of [6, 7, 8]) {
      assert.match(left, new RegExp(`User\\.cs[^}]*\\b${line}\\b`), left);
    }
  } finally {
    sweep(project);
  }
}

export async function testACsharpBreakpointIsRefusedWithWhatToUseInstead(): Promise<void> {
  const project = written({ 'project.godot': PROJECT, 'Probe.cs': 'class Probe\n{\n}\n' });
  const server = new ServerProcess();
  try {
    await server.initialize();
    const said = await server.request('tools/call', {
      name: 'debug_breakpoint',
      arguments: { projectPath: project, op: 'set', scriptPath: 'Probe.cs', line: 2 },
    });
    assert.match(textOf(said) ?? '', /^No C# breakpoint can be set yet: .*GD\.Print.*runtime_inspect/);
  } finally {
    await server.end();
    sweep(project);
  }
}
