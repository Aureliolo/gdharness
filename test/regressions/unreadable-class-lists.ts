import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { staleClassNames } from '../../src/class-cache.js';
import type { OperationParams } from '../../src/tool-args.js';
import { textOf } from '../support/json-rpc.js';
import { listedPaths, rebuildClassList } from '../support/regression/class-list-operations.js';
import { godotClassList } from '../support/regression/imported-files.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { writeTree } from '../support/regression/scene-trees.js';
import { reservePort, ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

function alphaBetaList(betaAt: string): string {
  return godotClassList([
    ['Alpha', 'RefCounted', 'res://a.gd'],
    ['Beta', 'RefCounted', betaAt],
  ]);
}

function cutClassList(betaAt: string): string {
  const whole = alphaBetaList(betaAt);
  return `${whole.slice(0, whole.lastIndexOf(']'))}\n`;
}

const UNREADABLE_LIST_SAID =
  "The engine could not read the class list, so this call ran knowing no class_name, and an error naming one of the project's classes comes from that.";

const UNREADABLE_LIST_REBUILT = `${UNREADABLE_LIST_SAID} The list has been rebuilt from the scripts, so the next call knows them.`;

const UNREADABLE_LIST_NOT_REBUILT = `${UNREADABLE_LIST_SAID} Rebuilding the list failed, and is tried again once the list file changes: `;

function projectOverAClassList(prefix: string, list: string): string {
  const project = mkdtempSync(join(realpathSync(tmpdir()), prefix));
  writeTree(project, {
    'project.godot': 'config_version=5\n\n[application]\n\nconfig/name="OverAList"\n',
    'a.gd': 'class_name Alpha\nvar x := 1\n',
    'b.gd': 'class_name Beta\nvar x := 1\n',
    'c.gd': 'extends RefCounted\n\n\nfunc make() -> RefCounted:\n\treturn Alpha.new()\n',
    '.godot/global_script_class_cache.cfg': list,
  });
  return project;
}

async function withAServerOn(
  project: string,
  run: (
    server: ServerProcess,
    call: (name: string, args: OperationParams) => Promise<string>,
  ) => Promise<void>,
  env: Record<string, string> = {},
): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    sweep(project);
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('class list server regression skipped (Godot not found)');
    return;
  }
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-over-list-rt-'));
  const server = new ServerProcess({
    env: {
      GODOT_PATH: godotPath,
      GDHARNESS_PROJECT: project,
      GDHARNESS_RUNTIME_DIR: runtimeDir,
      GDHARNESS_BRIDGE_PORT: String(await reservePort()),
      GDHARNESS_LSP_PORT: String(await reservePort()),
      ...env,
    },
  });
  const call = async (name: string, args: OperationParams): Promise<string> => {
    const response = await server.request(
      'tools/call',
      { name, arguments: { projectPath: project, ...args } },
      ENGINE_CALL_TIMEOUT_MS,
    );
    return textOf(response) ?? JSON.stringify(response);
  };
  try {
    await server.initialize('over-a-list');
    await run(server, call);
  } finally {
    await server.stop();
    sweep(project);
    sweep(runtimeDir);
  }
}

const NODE2D_INHERITANCE = { op: 'inheritance', className: 'Node2D' } as const;

export async function testAnOperationOnAnUnreadableClassListRebuildsIt(): Promise<void> {
  const project = projectOverAClassList('gdharness-cut-mend-', cutClassList('res://b.gd'));
  await withAServerOn(project, async (_server, call) => {
    assert.deepEqual(staleClassNames(project), [], 'no reading of the files tells the list is unreadable');
    const first = await call('editor_classes', NODE2D_INHERITANCE);
    assert.ok(first.includes(UNREADABLE_LIST_REBUILT), first);
    assert.equal(first.split('ConfigFile parse error').length - 1, 1, first);
    assert.deepEqual(
      listedPaths(project),
      new Map([
        ['Alpha', 'res://a.gd'],
        ['Beta', 'res://b.gd'],
      ]),
    );
    const second = await call('editor_classes', NODE2D_INHERITANCE);
    assert.ok(!second.includes('could not read the class list'), second);
  });
}

export async function testScriptDiagnosticsSaysItsErrorsCameFromAnUnreadableClassList(): Promise<void> {
  const project = projectOverAClassList('gdharness-cut-diag-', cutClassList('res://b.gd'));
  await withAServerOn(project, async (_server, call) => {
    const first = await call('script_diagnostics', { scriptPath: 'res://c.gd' });
    assert.ok(first.includes(UNREADABLE_LIST_REBUILT), first);
    const second = await call('script_diagnostics', { scriptPath: 'res://c.gd' });
    assert.ok(!second.includes('could not read the class list'), second);
    assert.match(second, /"clean":\s*true/);
  });
}

export async function testAClassListWrittenBefore44IsRebuilt(): Promise<void> {
  const before44 = alphaBetaList('res://b.gd').replaceAll('"is_abstract": false,\n"is_tool": false,\n', '');
  const project = projectOverAClassList('gdharness-list-43-', before44);
  await withAServerOn(project, async (_server, call) => {
    assert.deepEqual(staleClassNames(project), []);
    const first = await call('editor_classes', NODE2D_INHERITANCE);
    assert.ok(first.includes(UNREADABLE_LIST_REBUILT), first);
    assert.match(
      readFileSync(join(project, '.godot', 'global_script_class_cache.cfg'), 'utf8'),
      /"is_tool": false/,
    );
    const second = await call('editor_classes', NODE2D_INHERITANCE);
    assert.ok(!second.includes('could not read the class list'), second);
  });
}

export async function testAClassListNoRebuildCanWriteIsTriedOnce(): Promise<void> {
  const project = projectOverAClassList('gdharness-cut-locked-', cutClassList('res://b.gd'));
  const listFile = join(project, '.godot', 'global_script_class_cache.cfg');
  chmodSync(listFile, 0o444);
  try {
    await withAServerOn(
      project,
      async (server, call) => {
        for (const round of [1, 2, 3]) {
          const answer = await call('editor_classes', NODE2D_INHERITANCE);
          assert.ok(answer.includes(UNREADABLE_LIST_NOT_REBUILT), `call ${round}: ${answer}`);
        }
        assert.equal(server.stderr.split('Running refresh_class_cache in').length - 1, 1, server.stderr);
        chmodSync(listFile, 0o644);
      },
      { GDHARNESS_DEBUG: '1' },
    );
  } finally {
    if (existsSync(listFile)) {
      chmodSync(listFile, 0o644);
    }
  }
}

export async function testARebuildOverAListLoadedWithoutItsKeyAnswersEveryClassAdded(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('keyless class list regression skipped (Godot not found)');
    return;
  }
  const whole = alphaBetaList('res://b.gd');
  for (const [what, list] of [
    ['a byte order mark', `﻿${whole}`],
    ['a stray word', `junk\n${whole}`],
    ['a section header', `[classes]\n${whole}`],
    ['a list written before 4.4', whole.replaceAll('"is_abstract": false,\n"is_tool": false,\n', '')],
  ] as const) {
    const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-keyless-list-'));
    try {
      writeTree(project, {
        'project.godot': 'config_version=5\n\n[application]\n\nconfig/name="Keyless"\n',
        'a.gd': 'class_name Alpha\nvar x := 1\n',
        'b.gd': 'class_name Beta\nvar x := 1\n',
        '.godot/global_script_class_cache.cfg': list,
      });
      const outcome = await rebuildClassList(godotPath, project);
      assert.ok(outcome.ok, JSON.stringify(outcome));
      const { added, removed, changed, unreadableList } = outcome.payload;
      assert.deepEqual(
        { added, removed, changed, unreadableList },
        { added: ['Alpha', 'Beta'], removed: [], changed: [], unreadableList: true },
        what,
      );
    } finally {
      sweep(project);
    }
  }
}

export async function testARebuildOverACutListAnswersAGoneScriptsClassRemoved(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('cut list gone class regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-cut-gone-'));
  try {
    const whole = godotClassList([
      ['Alpha', 'RefCounted', 'res://a.gd'],
      ['Beta', 'RefCounted', 'res://b.gd'],
      ['Gamma', 'RefCounted', 'res://gone.gd'],
    ]);
    writeTree(project, {
      'project.godot': 'config_version=5\n\n[application]\n\nconfig/name="CutGone"\n',
      'a.gd': 'class_name Alpha\nvar x := 1\n',
      'b.gd': 'class_name Beta\nvar x := 1\n',
      '.godot/global_script_class_cache.cfg': `${whole.slice(0, whole.lastIndexOf(']'))}\n`,
    });
    const outcome = await rebuildClassList(godotPath, project);
    assert.ok(outcome.ok, JSON.stringify(outcome));
    const { added, removed, changed, unreadableList } = outcome.payload;
    assert.deepEqual(
      { added, removed, changed, unreadableList },
      { added: ['Alpha', 'Beta'], removed: ['Gamma'], changed: [], unreadableList: true },
    );
  } finally {
    sweep(project);
  }
}

export async function testARebuildOverAListTheEngineCannotReadAnswersEveryClassAdded(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('unreadable class list regression skipped (Godot not found)');
    return;
  }
  for (const [betaFile, betaAt] of [
    ['b.gd', 'res://b.gd'],
    ['b2.gd', 'res://b.gd'],
  ] as const) {
    const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-cut-rebuilt-'));
    try {
      writeTree(project, {
        'project.godot': 'config_version=5\n\n[application]\n\nconfig/name="CutRebuilt"\n',
        'a.gd': 'class_name Alpha\nvar x := 1\n',
        [betaFile]: 'class_name Beta\nvar x := 1\n',
        '.godot/global_script_class_cache.cfg': cutClassList(betaAt),
      });
      const outcome = await rebuildClassList(godotPath, project);
      assert.ok(outcome.ok, JSON.stringify(outcome));
      const { added, removed, changed, unreadableList } = outcome.payload;
      assert.deepEqual(
        { added, removed, changed, unreadableList },
        { added: ['Alpha', 'Beta'], removed: [], changed: [], unreadableList: true },
        `Beta declared in ${betaFile}`,
      );
      assert.deepEqual(staleClassNames(project), []);
    } finally {
      sweep(project);
    }
  }
}
