import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnHidden } from '../../src/spawn.js';
import { MetProcesses } from '../support/met.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { delay, isAlive } from '../support/regression/waiting.js';
import { sweep } from '../support/sweep.js';

export async function testAQuietSceneIsNotServed(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('quiet scene regression skipped (Godot not found)');
    return;
  }
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-quiet-scenes-'));
  const project = join(scratch, 'project');
  const ended = new MetProcesses();
  try {
    mkdirSync(join(project, 'tests'), { recursive: true });
    mkdirSync(join(project, 'ui'), { recursive: true });
    cpSync(
      join('src', 'godot', 'addons', 'gdharness_runtime'),
      join(project, 'addons', 'gdharness_runtime'),
      {
        recursive: true,
      },
    );
    const settings =
      'config_version=5\n\n[application]\nconfig/name="Quiet"\n\n[autoload]\n\nGdharnessRuntime="*res://addons/gdharness_runtime/runtime_autoload.gd"\n';
    const quiet = `${settings}\n[gdharness]\n\nruntime/quiet_scenes_under=PackedStringArray("res://tests/")\n`;
    writeFileSync(
      join(project, 'scene.gd'),
      [
        'extends Node',
        '',
        '',
        'func _ready() -> void:',
        '\tprint("SCENE READY ", scene_file_path)',
        '\tif OS.get_environment("SPAWN_WORKER") == "1":',
        '\t\tvar worker_args: PackedStringArray = ["--headless", "--path", ProjectSettings.globalize_path("res://"), "res://tests/worker.tscn"]',
        '\t\tprint("WORKER ", OS.create_process(OS.get_executable_path(), worker_args))',
        '\tawait get_tree().create_timer(2.0).timeout',
        '\tget_tree().quit()',
        '',
      ].join('\n'),
    );
    writeFileSync(
      join(project, 'worker.gd'),
      [
        'extends Node',
        '',
        '',
        'func _ready() -> void:',
        '\tvar _made: Error = DirAccess.make_dir_absolute(OS.get_environment("WORKER_NOTES").path_join("ready"))',
        '\tawait get_tree().create_timer(2.0).timeout',
        '\tget_tree().quit()',
        '',
      ].join('\n'),
    );
    const scene = (script: string): string =>
      `[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://${script}" id="1"]\n\n[node name="Main" type="Node"]\nscript = ExtResource("1")\n`;
    writeFileSync(join(project, 'tests', 'bench_run.tscn'), scene('scene.gd'));
    writeFileSync(join(project, 'tests', 'worker.tscn'), scene('worker.gd'));
    writeFileSync(join(project, 'ui', 'match.tscn'), scene('scene.gd'));

    const { GDHARNESS_PROFILE_FROM_START: _inherited, ...base } = process.env;
    let runs = 0;
    const run = async (
      sceneArgument: string,
      projectSettings: string,
      extra: Record<string, string> = {},
    ): Promise<{ said: string; announced: boolean; runtime: string; notes: string }> => {
      runs += 1;
      const runtime = join(scratch, `runtime-${String(runs)}`);
      const notes = join(scratch, `notes-${String(runs)}`);
      mkdirSync(runtime);
      mkdirSync(notes);
      writeFileSync(join(project, 'project.godot'), projectSettings);
      const game = spawnHidden(engine, ['--headless', '--path', project, sceneArgument], {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...base, GDHARNESS_RUNTIME_DIR: runtime, WORKER_NOTES: notes, ...extra },
      });
      let said = '';
      game.stdout.on('data', (chunk: Buffer) => {
        said += String(chunk);
      });
      game.stderr.on('data', (chunk: Buffer) => {
        said += String(chunk);
      });
      const pid = game.pid ?? 0;
      await ended.meet(pid);
      let announced = false;
      for (let waited = 0; waited < 60_000 && game.exitCode === null; waited += 100) {
        announced ||= existsSync(join(runtime, `runtime-${String(pid)}.json`));
        await delay(100);
      }
      return { said, announced, runtime, notes };
    };
    const listening = '[gdharness] runtime listening on';
    const ranQuietly = (what: string, ran: { said: string; announced: boolean }, path: string): void => {
      assert.ok(ran.said.includes(`SCENE READY ${path}`), `${what}: the scene ran:\n${ran.said}`);
      assert.ok(!ran.said.includes(listening), `${what}: and nothing listened:\n${ran.said}`);
      assert.equal(ran.announced, false, `${what}: nor announced:\n${ran.said}`);
    };
    const served = (what: string, ran: { said: string; announced: boolean }, path: string): void => {
      assert.ok(ran.said.includes(`SCENE READY ${path}`), `${what}: the scene ran:\n${ran.said}`);
      assert.ok(ran.said.includes(listening), `${what}: and the runtime listened:\n${ran.said}`);
      assert.equal(ran.announced, true, `${what}: and announced:\n${ran.said}`);
    };

    const bench = 'res://tests/bench_run.tscn';
    ranQuietly('a bench', await run(bench, quiet), bench);
    ranQuietly(
      'a bench named by its absolute path',
      await run(join(project, 'tests', 'bench_run.tscn'), quiet),
      bench,
    );

    const profiled = await run(bench, quiet, { GDHARNESS_PROFILE_FROM_START: '1', SPAWN_WORKER: '1' });
    served('a bench profiled from its start', profiled, bench);
    const worker = Number(/WORKER (\d+)/.exec(profiled.said)?.[1] ?? '0');
    assert.ok(worker > 0, `the profiled bench started a worker:\n${profiled.said}`);
    await ended.meet(worker);
    let workerAnnounced = false;
    for (let waited = 0; waited < 60_000 && isAlive(worker); waited += 100) {
      workerAnnounced ||= existsSync(join(profiled.runtime, `runtime-${String(worker)}.json`));
      await delay(100);
    }
    assert.ok(existsSync(join(profiled.notes, 'ready')), 'the worker ran its scene');
    assert.equal(
      workerAnnounced,
      false,
      'and the worker, which inherits the bench environment, did not announce',
    );

    served('a screen', await run('res://ui/match.tscn', quiet), 'res://ui/match.tscn');
    served('a bench with no quiet folders', await run(bench, settings), bench);
  } finally {
    await ended.end();
    sweep(scratch);
  }
}
