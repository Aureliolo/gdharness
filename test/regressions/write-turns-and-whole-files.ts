import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { holderOf, lockIsFree, ownStart } from '../../src/file-lock.js';
import { runImport } from '../../src/headless.js';
import { startTimesOf } from '../../src/process-children.js';
import { spawnHidden } from '../../src/spawn.js';
import { HELD_FILE_MS, writeWhole } from '../../src/whole-file.js';
import { inTurnFor, tryTake, writeLockOf } from '../../src/write-turns.js';
import { get } from '../support/json.js';
import { parseTextContent } from '../support/json-rpc.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { delay } from '../support/regression/waiting.js';
import { reservePort, ServerProcess } from '../support/server.js';

export async function testTwoWritesToOneSceneAtOnceBothLand(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('writes at once regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-at-once-'));
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-at-once-rt-'));
  const files: Record<string, string> = {
    'project.godot': 'config_version=5\n\n[application]\n\nconfig/name="AtOnce"\n',
    'slow.gd': 'extends Node2D\n\n\nfunc _init() -> void:\n\tOS.delay_msec(3000)\n',
    'floor.tscn':
      '[gd_scene format=3]\n\n[ext_resource type="Script" path="res://slow.gd" id="1_slow"]\n\n' +
      '[node name="Floor" type="Node2D"]\nscript = ExtResource("1_slow")\n',
  };
  for (const [path, content] of Object.entries(files)) {
    writeFileSync(join(project, path), content);
  }
  const server = new ServerProcess({
    env: {
      GODOT_PATH: godotPath,
      GDHARNESS_PROJECT: project,
      GDHARNESS_BRIDGE_PORT: String(await reservePort()),
      GDHARNESS_LSP_PORT: String(await reservePort()),
      GDHARNESS_RUNTIME_DIR: runtimeDir,
    },
  });
  const add = async (
    nodeName: string,
    nodeType: string,
    properties: Record<string, unknown>,
  ): Promise<unknown> => {
    const result = await server.request(
      'tools/call',
      {
        name: 'scene_node',
        arguments: {
          projectPath: project,
          op: 'add',
          scenePath: 'floor.tscn',
          parentNodePath: '.',
          nodeType,
          nodeName,
          properties,
        },
      },
      240_000,
    );
    const parsed = parseTextContent(result);
    assert.ok(parsed !== null, `scene_node add answered: ${JSON.stringify(result)}`);
    return parsed;
  };
  const scene = (): string => readFileSync(join(project, 'floor.tscn'), 'utf8');
  try {
    const imported = await runImport(godotPath, project);
    assert.ok(imported.ok, `the fixture's first import failed: ${JSON.stringify(imported)}`);
    await server.initialize('at-once-engine');

    const [ink, shade] = await Promise.all([
      add('FloorInk', 'Line2D', { width: 1.5, antialiased: true }),
      add('FloorShade', 'Polygon2D', { use_parent_material: true }),
    ]);
    assert.deepEqual([get(ink, 'nodePath'), get(shade, 'nodePath')], ['FloorInk', 'FloorShade']);
    for (const answer of [ink, shade]) {
      assert.equal(
        get(answer, 'alsoSaved'),
        undefined,
        `neither saves the other's node: ${JSON.stringify(answer)}`,
      );
    }
    const sections = scene().split('\n\n');
    const of = (name: string): string => sections.find((one) => one.startsWith(`[node name="${name}"`)) ?? '';
    assert.match(of('FloorInk'), /^width = 1\.5$/m, scene());
    assert.match(of('FloorInk'), /^antialiased = true$/m, scene());
    assert.match(of('FloorShade'), /^use_parent_material = true$/m, scene());
    assert.doesNotMatch(of('FloorShade'), /antialiased/, scene());
  } finally {
    await server.stop();
    rmSync(project, { recursive: true, force: true });
    rmSync(runtimeDir, { recursive: true, force: true });
  }
}

export async function testAWriteWaitsForAnotherProcesssTurn(): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-turns-'));
  const file = join(project, 'floor.tscn');
  const lock = writeLockOf(project, file);
  const other = spawnHidden(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
  try {
    const pid = other.pid ?? 0;
    const started = (await startTimesOf([pid])).get(pid);
    assert.ok(started !== undefined, `the stand-in's start is read: ${String(pid)}`);
    mkdirSync(dirname(lock), { recursive: true });
    writeFileSync(lock, JSON.stringify({ pid, started }));
    const write = (): Promise<{ at: number; holder: number | undefined }> =>
      Promise.resolve({ at: Date.now(), holder: holderOf(readFileSync(lock, 'utf8'))?.pid });
    const turn = inTurnFor(project, file, write);
    await delay(1500);
    const given = Date.now();
    rmSync(lock, { force: true });
    const ran = await turn;
    assert.ok(
      ran.at >= given,
      `the write waited for the other process's turn: ran ${String(ran.at)}, given ${String(given)}`,
    );
    assert.equal(ran.holder, process.pid, 'and wrote in a turn of its own');
    assert.equal(existsSync(lock), false, 'which it gave back');

    const exited = new Promise((resolved) => {
      other.once('exit', resolved);
    });
    other.kill();
    await exited;
    writeFileSync(lock, JSON.stringify({ pid, started }));
    const from = Date.now();
    const taken = await inTurnFor(project, file, write);
    assert.ok(
      taken.at - from < 1000,
      `a gone holder's turn is taken over at once: ${String(taken.at - from)} ms`,
    );
    assert.equal(taken.holder, process.pid, 'as a turn of its own');
    assert.equal(existsSync(lock), false, 'and given back');
  } finally {
    other.kill();
    rmSync(project, { recursive: true, force: true });
  }
}

export async function testATurnJustTakenIsWaitedForWithoutAskingWhoHoldsIt(): Promise<void> {
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-turns-'));
  const lock = join(scratch, 'one.lock');
  try {
    const held = JSON.stringify({ pid: process.pid, started: ownStart() });
    writeFileSync(lock, held);
    const starts = new Map<number, number | undefined>();
    assert.equal(await tryTake(lock, held, starts), false, 'the turn is held');
    assert.equal(starts.size, 0, 'and a fresh one is not looked up, which is slow on a busy Windows');
    await delay(1100);
    assert.equal(await tryTake(lock, held, starts), false, 'the turn is still held');
    assert.ok(starts.has(process.pid), 'and by now its holder is looked up');
    const free = (started: number): boolean =>
      lockIsFree(
        held,
        0,
        0,
        () => true,
        () => started,
      );
    assert.equal(free(ownStart() - 60_000), false, 'a holder that was slow to start still holds it');
    assert.equal(free(ownStart() + 60_000), true, 'a later process under the same pid does not');
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

export async function testAWriteReportsATurnItCouldNotGiveBack(): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-turns-'));
  const file = join(project, 'floor.tscn');
  const lock = writeLockOf(project, file);
  try {
    await assert.rejects(
      inTurnFor(project, file, () => {
        rmSync(lock, { force: true });
        mkdirSync(join(lock, 'held'), { recursive: true });
        return Promise.resolve('written');
      }),
      (error: unknown) =>
        error instanceof Error &&
        error.message.includes(`lock file ${lock} could not be removed`) &&
        error.message.includes(`later writes to ${file}`),
      'a turn that cannot be given back is named, with the lock to remove',
    );
    rmSync(lock, { recursive: true, force: true });

    const answer = await inTurnFor(project, file, () => {
      rmSync(lock, { force: true });
      mkdirSync(join(lock, 'held'), { recursive: true });
      setTimeout(() => {
        rmSync(lock, { recursive: true, force: true });
      }, 150);
      return Promise.resolve('written');
    });
    assert.equal(answer, 'written', 'a give-back that succeeds on a later try is not an error');
    assert.equal(existsSync(lock), false, 'and the lock is gone');

    await assert.rejects(
      inTurnFor(project, file, () => Promise.reject(new Error('the write failed'))),
      /the write failed/,
    );
    assert.equal(existsSync(lock), false, 'a failed write gives its turn back');
    assert.equal(
      await inTurnFor(project, file, () => Promise.resolve('next')),
      'next',
      'and the next one runs',
    );
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

export async function testAWholeFileWriteAnswersAtOnceWhereTheTargetRefusesAndSweepsDeadPartials(): Promise<void> {
  const folder = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-whole-'));
  try {
    const note = join(folder, 'note.json');
    assert.equal(writeWhole(note, 'first'), true);
    assert.equal(readFileSync(note, 'utf8'), 'first', 'a new file is written');
    assert.equal(writeWhole(note, 'second'), true);
    assert.equal(readFileSync(note, 'utf8'), 'second', 'an existing file is replaced whole');
    assert.deepEqual(readdirSync(folder), ['note.json'], 'with no partial file left');

    const timed = (run: () => boolean): { answer: boolean; ms: number } => {
      const from = Date.now();
      return { answer: run(), ms: Date.now() - from };
    };
    const missing = timed(() => writeWhole(join(folder, 'absent', 'note.json'), 'x'));
    assert.deepEqual(
      [missing.answer, missing.ms < HELD_FILE_MS],
      [false, true],
      'a missing folder answers false',
    );
    mkdirSync(join(folder, 'a-directory'));
    const asFolder = timed(() => writeWhole(join(folder, 'a-directory'), 'x'));
    assert.deepEqual(
      [asFolder.answer, asFolder.ms < HELD_FILE_MS],
      [false, true],
      `a folder answers false at once: ${String(asFolder.ms)} ms`,
    );
    // Only Windows refuses a rename over a read-only file.
    const refusedNames = ['a-directory', 'note.json'];
    if (process.platform === 'win32') {
      const locked = join(folder, 'read-only.json');
      writeFileSync(locked, 'old');
      chmodSync(locked, 0o444);
      const asLocked = timed(() => writeWhole(locked, 'new'));
      chmodSync(locked, 0o666);
      assert.deepEqual(
        [asLocked.answer, asLocked.ms < HELD_FILE_MS],
        [false, true],
        `a read-only file answers false at once: ${String(asLocked.ms)} ms`,
      );
      assert.equal(readFileSync(locked, 'utf8'), 'old', 'and keeps its text');
      refusedNames.push('read-only.json');
    }
    assert.deepEqual(
      readdirSync(folder).toSorted(),
      refusedNames.toSorted(),
      'no refused write leaves a partial file',
    );

    const gone = spawnHidden(process.execPath, ['-e', ''], { stdio: 'ignore' });
    const live = spawnHidden(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
    try {
      const ended = new Promise((resolved) => {
        gone.once('exit', resolved);
      });
      await ended;
      const deadPartial = join(folder, `other.json.${String(gone.pid)}.partial`);
      const livePartial = join(folder, `other.json.${String(live.pid)}.partial`);
      const unrelated = join(folder, `unrelated.json.${String(gone.pid)}.partial`);
      for (const one of [deadPartial, livePartial, unrelated]) writeFileSync(one, 'half');
      assert.equal(writeWhole(join(folder, 'other.json'), 'whole'), true);
      assert.equal(existsSync(deadPartial), false, "a dead writer's partial file is removed");
      assert.equal(existsSync(livePartial), true, "a live process's partial file is kept");
      assert.equal(existsSync(unrelated), true, 'and so is the partial of another note');
    } finally {
      live.kill();
    }
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}
