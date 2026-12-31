import { mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveGodotPath } from './scene-projects.js';

export function engineOr(what: string): string | undefined {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log(`${what} regression skipped (Godot not found)`);
  }
  return godotPath ?? undefined;
}

export function aProject(prefix: string): string {
  const project = mkdtempSync(join(realpathSync(tmpdir()), prefix));
  writeFileSync(
    join(project, 'project.godot'),
    'config_version=5\n\n[application]\nconfig/name="Locked"\nrun/main_scene="res://main.tscn"\n\n' +
      '[autoload]\n\nGdharnessRuntime="*res://addons/gdharness_runtime/runtime_autoload.gd"\n',
  );
  writeFileSync(join(project, 'main.tscn'), '[gd_scene format=3]\n\n[node name="Main" type="Node"]\n');
  return project;
}
