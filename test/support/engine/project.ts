import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sweep } from '../sweep.js';
import { runScript } from './scripts.js';

export function shippedScripts(): string[] {
  return ['operations', 'addons', 'loader'].flatMap((root) => scriptsUnder(join('src', 'godot', root), root));
}

export function fixtureScripts(): string[] {
  return scriptsUnder(join('test', 'support', 'gd'), 'fixtures');
}

function scriptsUnder(directory: string, root: string): string[] {
  return readdirSync(directory, { recursive: true, encoding: 'utf8' })
    .filter((entry) => entry.endsWith('.gd'))
    .map((entry) => `res://${root}/${entry.replaceAll('\\', '/')}`);
}

export function everyWarning(godotPath: string): string[] {
  const dir = mkdtempSync(join(tmpdir(), 'gdharness-warnings-'));
  try {
    writeFileSync(
      join(dir, 'project.godot'),
      [
        '; Engine configuration file.',
        'config_version=5',
        '',
        '[application]',
        'config/name="Warnings"',
        '',
      ].join('\n'),
    );
    writeFileSync(
      join(dir, 'warnings.gd'),
      [
        'extends SceneTree',
        '',
        '',
        'func _init() -> void:',
        '\tvar names: Array[String] = []',
        '\tfor property: Dictionary in ProjectSettings.get_property_list():',
        '\t\tvar setting: String = str(property.get("name", ""))',
        '\t\tif not setting.begins_with("debug/gdscript/warnings/"):',
        '\t\t\tcontinue',
        '\t\tvar kind: int = property.get("type", TYPE_NIL)',
        '\t\tif kind != TYPE_INT:',
        '\t\t\tcontinue',
        '\t\tnames.append(setting.get_slice("/", 3))',
        '\tnames.sort()',
        '\tprint("WARNINGS:" + ",".join(names))',
        '\tquit(0)',
        '',
      ].join('\n'),
    );
    const run = runScript(godotPath, dir, join(dir, 'warnings.gd'));
    const said = [run.stdout, run.stderr].join('\n');
    const line = run.stdout.split('\n').find((printed) => printed.startsWith('WARNINGS:')) ?? '';
    const names = line
      .slice('WARNINGS:'.length)
      .split(',')
      .filter((name) => name !== '');
    assert.ok(
      names.length >= 49,
      `the engine should have named every warning it takes a level for: ${names.length}\n${said}`,
    );
    for (const wanted of ['unsafe_call_argument', 'return_value_discarded']) {
      assert.ok(names.includes(wanted), `the derived warnings should include ${wanted}: ${said}`);
    }
    return names;
  } finally {
    sweep(dir);
  }
}

export function createProject(godotPath: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'gdharness-engine-'));

  cpSync('src/godot/addons', join(dir, 'addons'), { recursive: true });
  for (const addon of readdirSync('src/godot/addons')) {
    writeFileSync(join(dir, 'addons', addon, '.gdharness-version'), '0.0.0\n');
  }
  cpSync('src/godot/operations', join(dir, 'operations'), { recursive: true });
  cpSync('src/godot/loader', join(dir, 'loader'), { recursive: true });

  writeFileSync(
    join(dir, 'project.godot'),
    [
      '; Engine configuration file.',
      'config_version=5',
      '',
      '[application]',
      'config/name="GdharnessEngineFixture"',
      '',
      '[debug]',
      // Godot exempts res://addons from warnings by default. Emptied so the shipped addons are checked.
      'gdscript/warnings/directory_rules={}',
      ...everyWarning(godotPath).map((warning) => `gdscript/warnings/${warning}=2`),
      '',
    ].join('\n'),
  );

  return dir;
}
