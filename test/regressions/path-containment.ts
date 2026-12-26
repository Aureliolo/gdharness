import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { resPathOf } from '../../src/command-values.js';
import { EngineUsageError } from '../../src/errors.js';
import {
  isWithinRoot,
  relativeWithin,
  resolveWithinProject,
  sameEntry,
  sameIdentity,
} from '../../src/paths.js';
import { resourcePathOf } from '../../src/resource-paths.js';
import { get, text } from '../support/json.js';
import { standInEngine } from '../support/regression/playing-editor.js';
import { withStdioServer } from '../support/regression/stdio-server.js';
import { sweep } from '../support/sweep.js';

export function testTwoFilesWhoseIdsCollideAsPlainNumbersAreNotOne(): void {
  const near = 2n ** 53n;
  assert.equal(Number(near), Number(near + 1n), 'the two ids are one plain number');
  assert.equal(sameIdentity({ ino: near, dev: 1n }, { ino: near + 1n, dev: 1n }), false);
  assert.equal(sameIdentity({ ino: near, dev: 1n }, { ino: near, dev: 1n }), true);
  assert.equal(sameIdentity({ ino: near, dev: 1n }, { ino: near, dev: 2n }), false);
  const holder = mkdtempSync(join(tmpdir(), 'gdharness-same-entry-'));
  try {
    const first = join(holder, 'a.txt');
    writeFileSync(first, 'a');
    writeFileSync(join(holder, 'b.txt'), 'b');
    assert.equal(sameEntry(first, join(holder, '.', 'a.txt')), true, 'one file by two spellings');
    assert.equal(sameEntry(first, join(holder, 'b.txt')), false, 'two files');
    assert.equal(sameEntry(first, join(holder, 'missing.txt')), false, 'a file that is not there');
  } finally {
    rmSync(holder, { recursive: true, force: true });
  }
}

export function testProjectPathsAreContained(): void {
  const onWindows = process.platform === 'win32';
  const root = onWindows ? 'C:\\game' : '/srv/game';

  assertHostilePathsAreRefused(root, onWindows);
  assertAUidIsRefusedForTheEngineToJudge(root);
  assertAnAbsolutePathIsOfferedTheEndOfItsOwn(root, onWindows);
  assertPathsBesideTheProjectAreRefused();
  assertOrdinaryPathsAreContained(root, onWindows);
  assertASiblingSharingTheProjectNameIsOutside(root, onWindows);
}

function assertHostilePathsAreRefused(root: string, onWindows: boolean): void {
  const refused = [
    '../../../../etc/passwd',
    'scenes/../../outside.tscn',
    'res://../../outside.gd',
    'user://savegame.dat',
    '',
    '.',
    '/etc/shadow/../passwd',
    '/../etc/passwd',
    '/etc/passwd',
    '\\Windows\\win.ini',
    'res:///etc/passwd',
    ...(onWindows
      ? ['C:\\Windows\\win.ini', 'C:/Windows/win.ini', 'D:\\other\\payload.gd', '\\\\server\\share\\x.gd']
      : []),
    root,
    `${root}-old${onWindows ? '\\' : '/'}player.gd`,
    `${root}${onWindows ? '\\' : '/'}..${onWindows ? '\\' : '/'}outside.gd`,
  ];

  for (const candidate of refused) {
    const answer = resolveWithinProject(root, candidate);
    assert.ok(!answer.ok, `${JSON.stringify(candidate)} should not resolve inside ${root}`);
    assert.match(
      answer.reason,
      /empty|null byte|scheme|absolute|outside the project|project directory itself/,
      `${JSON.stringify(candidate)} should be refused with a reason that says why`,
    );
  }
}

function assertAUidIsRefusedForTheEngineToJudge(root: string): void {
  for (const uid of ['uid://bsrmp7ti1112c', 'res://uid://bsrmp7ti1112c']) {
    const answer = resolveWithinProject(root, uid);
    assert.ok(!answer.ok, `${uid} should not be contained without the engine`);
    assert.match(
      answer.reason,
      /is a UID, and a file is judged here by where it is on disk.*Give the file's res:\/\/ path/,
    );
    assert.doesNotMatch(answer.reason, /somewhere other than this project/);
  }
}

function assertAnAbsolutePathIsOfferedTheEndOfItsOwn(root: string, onWindows: boolean): void {
  for (const [candidate, example] of [
    ['/home/me/builds/game.exe', 'builds/game.exe'],
    ['\\Windows\\none.ini', 'Windows/none.ini'],
    ['/game.pck', 'game.pck'],
    ['/', 'scenes/main.tscn'],
    ...(onWindows ? [] : [['/srv/escape.png', 'escape.png']]),
    ['/srv/other/x.png', 'other/x.png'],
    ...(onWindows ? [['C:\\Users\\me\\out\\game.exe', 'out/game.exe']] : []),
  ]) {
    const answer = resolveWithinProject(root, String(candidate));
    assert.ok(!answer.ok, `${candidate} should not be contained`);
    assert.equal(
      answer.reason,
      `Path '${candidate}' is absolute and outside the project. Give a path inside it, such as '${example}'.`,
    );
  }
}

function assertPathsBesideTheProjectAreRefused(): void {
  const holding = realpathSync(mkdtempSync(join(tmpdir(), 'gdharness-beside-')));
  try {
    const real = join(holding, 'real');
    mkdirSync(join(real, 'game'), { recursive: true });
    symlinkSync(real, join(holding, 'link'), 'junction');
    const given = join(holding, 'link', 'escape.png');
    const beside = resolveWithinProject(join(real, 'game'), given);
    assert.equal(
      beside.ok ? 'contained' : beside.reason,
      `Path '${given}' is absolute and outside the project. Give a path inside it, such as 'escape.png'.`,
    );
    const saves = join(holding, 'app_userdata', 'Game');
    mkdirSync(saves, { recursive: true });
    for (const there of [join(saves, 'save.json'), join(real, 'notes.txt')]) {
      writeFileSync(there, '{}');
      const read = resolveWithinProject(join(real, 'game'), there);
      assert.equal(
        read.ok ? 'contained' : read.reason,
        `Path '${there}' names a file outside the project, and only paths inside it are taken here. Read that file with a file reader of your own, or give a path inside the project.`,
      );
    }
  } finally {
    sweep(holding);
  }
}

function assertOrdinaryPathsAreContained(root: string, onWindows: boolean): void {
  const accepted: [string, string][] = [
    ['scenes/main.tscn', 'scenes/main.tscn'],
    ['res://scenes/main.tscn', 'scenes/main.tscn'],
    ['scenes/./main.tscn', 'scenes/main.tscn'],
    ['scenes/sub/../main.tscn', 'scenes/main.tscn'],
    ['archive..old.gd', 'archive..old.gd'],
    ['..config/player.gd', '..config/player.gd'],
    ...(onWindows ? [['scenes\\main.tscn', 'scenes/main.tscn'] as [string, string]] : []),
    [`${root}${onWindows ? '\\' : '/'}scenes${onWindows ? '\\' : '/'}main.tscn`, 'scenes/main.tscn'],
    ...(onWindows ? [['C:/game/scenes/main.tscn', 'scenes/main.tscn'] as [string, string]] : []),
  ];

  for (const [candidate, expected] of accepted) {
    const answer = resolveWithinProject(root, candidate);
    assert.ok(answer.ok, `${JSON.stringify(candidate)} names a file inside the project`);
    assert.equal(
      answer.relativePath,
      expected,
      `${JSON.stringify(candidate)} should reach the engine as a project-relative path`,
    );
    assert.equal(
      answer.absolutePath,
      join(root, ...expected.split('/')),
      `${JSON.stringify(candidate)} should resolve to the file under the project root`,
    );
  }
}

function assertASiblingSharingTheProjectNameIsOutside(root: string, onWindows: boolean): void {
  assert.equal(
    isWithinRoot(root, `${root}-old${onWindows ? '\\' : '/'}player.gd`),
    false,
    'a sibling directory sharing the project name prefix is outside the project',
  );
  assert.equal(
    isWithinRoot(root, join(root, 'scenes', 'main.tscn')),
    true,
    'a file under the project root is inside it',
  );
}

export function testAFileInsideTheProjectIsContainedWhateverWayItsFolderIsSpelled(): void {
  const holding = realpathSync(mkdtempSync(join(tmpdir(), 'gdharness-spelled-')));
  try {
    const real = join(holding, 'real');
    const project = join(real, 'my game');
    mkdirSync(join(project, 'scenes'), { recursive: true });
    mkdirSync(`${project}-beside`, { recursive: true });
    writeFileSync(join(project, 'scenes', 'main.tscn'), '');
    const link = join(holding, 'link');
    symlinkSync(real, link, 'junction');
    const onWindows = process.platform === 'win32';
    const spellings = [
      join(link, 'my game', 'scenes', 'main.tscn'),
      join(project, 'scenes', '..', 'scenes', 'main.tscn'),
      ...(onWindows
        ? [
            `${project.replaceAll('\\', '/')}/scenes/main.tscn`,
            `\\\\?\\${join(project, 'scenes', 'main.tscn')}`,
            join(project, 'scenes', 'main.tscn').toUpperCase(),
            join(project, 'scenes', 'main.tscn').toLowerCase(),
          ]
        : []),
    ];
    for (const given of [project, join(link, 'my game')]) {
      for (const spelled of spellings) {
        const answer = resolveWithinProject(given, spelled);
        assert.deepEqual(
          answer.ok ? answer.relativePath.toLowerCase() : answer.reason,
          'scenes/main.tscn',
          `${spelled} inside ${given}`,
        );
      }
    }
    const beside = resolveWithinProject(project, join(`${project}-beside`, 'main.tscn'));
    assert.equal(beside.ok, false, 'a sibling folder sharing the start of the name is outside');
    const above = resolveWithinProject(project, join(link, 'my game', '..', 'main.tscn'));
    assert.equal(above.ok, false, 'a file one step above the project is outside');

    const root = join(holding, 'my game');
    assert.deepEqual(
      [
        relativeWithin(root, join(root, '..config', 'a.gd')),
        relativeWithin(root, join(root, 'a', 'b.gd')),
        relativeWithin(root, root),
        relativeWithin(root, `${root}${sep}`),
        relativeWithin(root, join(root, '..', 'a.gd')),
        relativeWithin(root, `${root}-beside${sep}a.gd`),
        ...(onWindows
          ? [
              relativeWithin(root, '\\\\server\\share\\a.gd'),
              relativeWithin(root, 'D:\\a.gd'),
              relativeWithin(root.toUpperCase(), join(root, 'x.gd').toLowerCase()),
            ]
          : []),
      ],
      ['..config/a.gd', 'a/b.gd', '', '', null, null, ...(onWindows ? [null, null, 'x.gd'] : [])],
    );
    assert.equal(
      resourcePathOf(project, join(project, '..config', 'a.gd')),
      'res://..config/a.gd',
      'a project folder named with two leading dots is inside the project',
    );
    assert.equal(
      resPathOf(join('..config', 'a.gd'), project, holding),
      'res://..config/a.gd',
      'a launch entry in a folder named with two leading dots is inside the project',
    );
    assert.throws(
      () => resPathOf(join('..', 'a.gd'), project, holding),
      EngineUsageError,
      'and one a step up is not',
    );
    assert.equal(resourcePathOf(project, project), null, 'the project folder is no file of it');
    assert.equal(resourcePathOf(project, `${project}-beside${sep}a.gd`), null, 'nor is a sibling');
  } finally {
    sweep(holding);
  }
}

export async function testToolsRefusePathsOutsideTheProject(): Promise<void> {
  const sandbox = mkdtempSync(join(tmpdir(), 'gdharness-containment-'));
  const projectPath = join(sandbox, 'project');
  mkdirSync(projectPath, { recursive: true });
  writeFileSync(join(projectPath, 'project.godot'), 'config_version=5\n');
  writeFileSync(join(projectPath, 'inside.gd'), 'extends Node\n');
  writeFileSync(join(projectPath, 'export_presets.cfg'), '[preset.0]\n\nname="Linux"\nplatform="Linux"\n');
  writeFileSync(join(sandbox, 'outside.gd'), 'extends Node\n');
  writeFileSync(join(sandbox, 'outside.png'), 'not a png');

  const outsideScript = '../outside.gd';
  const hostile: [string, Record<string, unknown>][] = [
    ['script_edit', { op: 'create', scriptPath: '../escaped.gd' }],
    [
      'script_edit',
      { op: 'modify', scriptPath: outsideScript, modifications: [{ type: 'add_signal', name: 'died' }] },
    ],
    ['script_info', { scriptPath: outsideScript }],
    ['project_import', { op: 'uid', resourcePath: '../outside.png' }],
    ['project_import', { op: 'status', resourcePath: '../outside.png' }],
    ['project_import', { op: 'options', resourcePath: '../outside.png' }],
    ['project_import', { op: 'set_options', resourcePath: '../outside.png', options: { flag: true } }],
    ['project_import', { op: 'reimport', resourcePath: '../outside.png' }],
    ['project_dependencies', { resourcePath: outsideScript }],
    ['project_dependencies', { direction: 'reverse', resourcePath: '../outside.png' }],
    ['project_settings', { op: 'add_autoload', name: 'Escaped', path: outsideScript }],
    ['project_settings', { op: 'set_main_scene', scenePath: '../outside.tscn' }],
    ['editor_run', { scene: '../outside.tscn' }],
    ['project_export', { op: 'run', preset: 'Linux', outputPath: '../escaped.bin' }],
    ['project_settings', { op: 'enable_plugin', pluginName: '../../outsideplugin' }],
    ['project_settings', { op: 'disable_plugin', pluginName: '../../outsideplugin' }],
    ['scene_tree', { scenePath: '../outside.tscn' }],
    ['scene_node', { op: 'get', scenePath: '../outside.tscn', nodePath: '.' }],
    [
      'scene_node',
      {
        op: 'set',
        scenePath: 'inside.tscn',
        nodePath: 'S',
        properties: { texture: 'res://../outside.png' },
      },
    ],
    ['scene_create', { op: 'save_as', scenePath: 'inside.tscn', newPath: '../copy.tscn' }],
    ['scene_create', { op: 'save', scenePath: '../outside.tscn', from: 'editor' }],
    ['resource_edit', { op: 'create', resourcePath: '../outside.tres', resourceType: 'Resource' }],
    [
      'resource_edit',
      { op: 'create', resourcePath: 'inside.tres', resourceType: 'Resource', script: '/etc/x.gd' },
    ],
  ];

  const absoluteOutput = process.platform === 'win32' ? 'C:\\Windows\\Temp\\pwn.exe' : '/tmp/pwn.bin';

  try {
    await withStdioServer(
      async (call, request) => {
        for (const [tool, args] of hostile) {
          const answer = await call(tool, { projectPath, ...args });
          assert.match(
            answer,
            /is absolute|resolves outside the project directory/,
            `${tool} should refuse ${JSON.stringify(args)}`,
          );
        }

        assert.match(
          await call('project_export', {
            projectPath,
            op: 'run',
            preset: 'Linux',
            outputPath: absoluteOutput,
          }),
          /is absolute|resolves outside the project directory/,
          'project_export should refuse an absolute destination outside the project',
        );

        const accepted: [string, Record<string, unknown>, RegExp][] = [
          ['script_edit', { op: 'create', scriptPath: 'scripts/player.gd' }, /create_script failed \(exit/],
          ['project_import', { op: 'uid', resourcePath: 'inside.gd' }, /get_uid failed \(exit/],
          ['script_info', { scriptPath: 'inside.gd' }, /get_script_info failed \(exit/],
          [
            'project_export',
            { op: 'run', preset: 'Linux', outputPath: 'builds/game.bin' },
            /did not produce builds\/game\.bin/,
          ],
        ];
        for (const [tool, args, reached] of accepted) {
          assert.match(
            await call(tool, { projectPath, ...args }),
            reached,
            `${tool} should accept ${JSON.stringify(args)} and ask the engine`,
          );
        }

        assert.ok(
          existsSync(join(projectPath, 'builds')),
          'project_export should create the directory its outputPath names',
        );

        assert.match(
          await call('script_diagnostics', { projectPath, scriptPath: '../outside.gd' }),
          /resolves outside the project directory/,
          'script_diagnostics should refuse a script outside the project',
        );

        const escaped = await request('resources/read', {
          uri: 'godot://script/..%2f..%2foutside.gd',
        });
        assert.match(
          escaped.error?.message ?? text(get(escaped.result, 'contents', 0, 'text')),
          /is absolute|resolves outside the project directory/,
          'a godot:// URI with an encoded traversal should be refused',
        );
      },
      { GODOT_PATH: standInEngine() },
    );
  } finally {
    sweep(sandbox);
  }
}
